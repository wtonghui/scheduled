import type { ClaimItem } from "../src/modules/run/claim";
import { Prisma } from "@prisma/client";
import { TASK_COLUMNS, type DueRow, notifySnapshotForClaim, toTaskDefinition } from "../scheduler/due-task";
import { type DuePlan, planDueRow } from "../scheduler/planner";
import { randomUUID } from "node:crypto";
import { freezeExecution, restoreExecution } from "../src/modules/run/snapshot";
import { prisma } from "../src/lib/db";
import { syncDefaultSchedules } from "../src/modules/schedule/repository";
import { createPool } from "../src/lib/concurrency";
import { loadFieldAliasesForTokens } from "../src/modules/field-alias/service";
import { handleMisfire } from "../scheduler/misfire";
import { taskClaimDurationMs } from "../src/lib/metrics";
import { logger } from "../src/lib/logger";

/**
 * 旧版任务领取路径（research.md §2 / FR-005/FR-014/FR-012）：
 * - 到期任务领取（三段式）：READ（无事务候选+计数+推进计算）→ WRITE（单短事务条件认领）
 *   → SETTLE（失败重读定夺）。归属唯一靠写谓词（tick 等值/maxRuns/endsAt/租约），
 *   单语句原子，任意 MySQL/MariaDB 版本、多 pod 同一语义。
 * - 手动运行（run-now）领取：status='pending' AND trigger='manual' 的执行行。
 *   manual 是带外的普通调用：不读不写 task 租约（与定时 tick 的 skip/queue 约束脱钩）；
 *   对账判活与 scheduled 同一本账——执行行自带 hard_deadline_at（开跑门写定），不需要代理证据。
 */
/** 调度触发执行行补跑宽限期：created_at 距今超过该秒数才允许被别实例（补跑）领取，
 * 防「创建→转 running」微秒窗口被并发实例顺手偷走。 */
const PENDING_RECLAIM_GRACE_SECONDS = 5;

// 切换租户后，旧入口仅排空已经创建的 Attempt。回退时活跃 Run 先排空。
const legacySchedule = Prisma.sql`EXISTS (
  SELECT 1 FROM tenant WHERE tenant.id=task.tenant_id AND run_queue_enabled=0
) AND NOT EXISTS (
  SELECT 1 FROM task_run r WHERE r.task_id=task.id AND r.status IN ('ready','running','retry_wait','waiting_callback')
    AND r.\`trigger\` <> 'manual'
)`;

/** 到期任务候选查询（无锁 plain SELECT；归属由写阶段条件 UPDATE 裁决，见 claimDueItems）。 */
function dueTasksSelectSql(batchSize: number): Prisma.Sql {
  return Prisma.sql`
    SELECT ${TASK_COLUMNS}
    FROM task
    WHERE enabled = 1 AND next_run_at <= NOW()
      AND ${legacySchedule}
      AND (claimed_until IS NULL OR claimed_until < NOW())
    ORDER BY next_run_at ASC
    LIMIT ${batchSize}
  `;
}

/** 被租约挡住的到期任务（上次仍在跑）：到期但租约有效，走 overlapPolicy 分支。 */
function blockedTasksSelectSql(batchSize: number): Prisma.Sql {
  return Prisma.sql`
    SELECT ${TASK_COLUMNS}
    FROM task
    WHERE enabled = 1 AND next_run_at <= NOW()
      AND ${legacySchedule}
      AND claimed_until IS NOT NULL AND claimed_until > NOW()
    ORDER BY next_run_at ASC
    LIMIT ${batchSize}
  `;
}

/** 手动运行/补跑/排队候选查询：pending 执行行（run-now、排队行或符合条件的陈旧遗留行）均可领取。
 * 调度触发行加「created_at 早于宽限期」门槛：正常 worker 创建→立即转 running（微秒级），
 * 只有创建者已死的陈旧 pending 才被补跑；手动/排队触发故意等待领取，不受宽限。
 * 用 $queryRawUnsafe + 反引号规避 MySQL `trigger` 保留字（Prisma.sql 模板内无法含反引号）。 */
function pendingExecutionsSelectSql(batchSize: number): { sql: string; params: number[] } {
  return {
    sql: `SELECT te.id, te.scheduled_at AS scheduledAt, te.task_id AS taskId, te.\`trigger\` AS \`trigger\`
      FROM task_execution te
      WHERE te.status = 'pending'
        AND te.run_id IS NULL
        AND (te.next_attempt_at IS NULL OR te.next_attempt_at <= NOW(3))
        AND (te.claim_expires_at IS NULL OR te.claim_expires_at < NOW(3))
        AND (te.\`trigger\` IN ('manual', 'queued') OR te.next_attempt_at IS NOT NULL
              OR te.created_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
      ORDER BY te.created_at ASC
      LIMIT ?`,
    params: [PENDING_RECLAIM_GRACE_SECONDS, batchSize],
  };
}

/**
 * 到期认领 UPDATE（方案 C 谓词 + retention 计数列）：tick 等值 guard 防过期覆盖；
 * endsAt 谓词 + consumedRuns 列比较进语句（单语句原子，配额永不超发，归档不影响）；
 * claimed_until 谓词保恰好一次。
 * tick 精度假设：next_run_at 全经 JS Date 写入（毫秒精度），DB 往返无损，等值安全。
 */
function claimDueSql(plan: DuePlan, workerId: string, leaseSeconds: number): Prisma.Sql {
  const { row, tick, advanceTo, stopReason } = plan;
  // 停用原因与停用写原子同行：继续跑则清空（重启用语义），停用则写时定夺
  const stopColumns = advanceTo
    ? Prisma.sql`, disabled_reason = NULL, disabled_at = NULL, disabled_by = NULL`
    : Prisma.sql`, disabled_reason = ${stopReason}, disabled_at = NOW(), disabled_by = ${workerId}`;
  return Prisma.sql`
    UPDATE task
    SET claimed_by = ${workerId},
        claimed_until = DATE_ADD(NOW(), INTERVAL ${leaseSeconds} SECOND),
        next_run_at = ${advanceTo},
        enabled = ${advanceTo ? 1 : 0}
        ${stopColumns}
    WHERE id = ${row.id}
      AND enabled = 1 AND version = ${row.version}
      AND ${legacySchedule}
      AND next_run_at = ${tick}
      AND (claimed_until IS NULL OR claimed_until < NOW())
      AND (ends_at IS NULL OR ${tick} <= ends_at)
      AND (max_runs IS NULL OR consumed_runs < max_runs)
  `;
}

async function persistScheduledClaim(
  tx: Prisma.TransactionClient,
  row: DueRow,
  tick: Date,
  leaseSeconds: number,
  workerId: string,
): Promise<{ executionId: string; claimToken: string }> {
  const claimToken = randomUUID();
  const execution = await tx.taskExecution.create({
    data: {
      taskId: row.id,
      idempotencyKey: `${row.id}:${tick.toISOString()}:a1`,
      scheduledAt: tick,
      attempt: 1,
      trigger: "scheduled",
      status: "pending",
      systemUserId: row.systemUserId,
      notifySnapshot: notifySnapshotForClaim(row),
      claimToken,
      claimWorker: workerId,
      executionSnapshot: freezeExecution(toTaskDefinition(row)),
    },
  });
  await tx.$executeRaw`UPDATE task_execution
    SET claim_expires_at = DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND)
    WHERE id = ${execution.id}`;
  await tx.task.update({
    where: { id: row.id },
    data: { consumedRuns: { increment: 1 }, leaseToken: claimToken },
  });
  return { executionId: execution.id, claimToken };
}

/**
 * 认领失败定夺（SETTLE 阶段，事务外，只走失败路径）：重读区分被抢先（tick 已变→不管）、
 * 配额用尽/超窗（条件停用，tick guard 防覆盖）。误判最多多打日志，不影响正确性。
 */
async function settleFailedClaim(plan: DuePlan, workerId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const { row, tick } = plan;
    const fresh = await tx.task.findUnique({
      where: { id: row.id },
      select: { nextRunAt: true, maxRuns: true, consumedRuns: true, endsAt: true, runAt: true },
    });
    if (!fresh?.nextRunAt || fresh.nextRunAt.getTime() !== tick.getTime()) {
      return; // 被别实例推进/停用/删除：不管
    }
    if (fresh.maxRuns != null && Number(fresh.consumedRuns ?? 0) >= Number(fresh.maxRuns)) {
      await tx.task.updateMany({
        where: { id: row.id, enabled: true, version: row.version, nextRunAt: tick },
        data: {
          nextRunAt: null,
          enabled: false,
          disabledReason: "max_runs",
          disabledAt: new Date(),
          disabledBy: workerId,
        },
      });
      await syncDefaultSchedules(tx, [row.id]);
      return;
    }
    if (fresh.endsAt && tick.getTime() > fresh.endsAt.getTime()) {
      await tx.task.updateMany({
        where: { id: row.id, enabled: true, version: row.version, nextRunAt: tick },
        data: {
          nextRunAt: null,
          enabled: false,
          disabledReason: "ends_at",
          disabledAt: new Date(),
          disabledBy: workerId,
        },
      });
      await syncDefaultSchedules(tx, [row.id]);
    }
    // 租约竞输：下轮再领
  });
}

/**
 * 领取到期任务 + 手动执行（三段式，任务 1 拆事务后）：
 * READ（无事务：候选 SELECT + 计数 + next/假日计算）→ WRITE（单短事务：只 UPDATE/INSERT）
 * → SETTLE（事务外：认领失败重读定夺停用/跳过）。
 * 正确性不靠事务/行锁，靠写谓词（方案 C）：tick 等值 guard 防过期覆盖；
 * maxRuns/endsAt 谓词进认领 UPDATE（单语句原子），配额永不超发；
 * queued 领取带 NOT EXISTS 租约谓词。多 pod/任意 DB 版本同一语义（SKIP LOCKED 已删）。
 * @param _skipLockedOverride 已废弃：保留签名免改调用方，无视此参数。
 */
export async function claimDueItems(
  workerId: string,
  leaseSeconds: number,
  batchSize: number,
  _skipLockedOverride?: boolean,
  preferPending = false,
): Promise<ClaimItem[]> {
  if (batchSize <= 0) return [];
  const started = Date.now();
  // 迟到判断与到期/租约 SQL 使用同一 DB 时钟，避免 worker 时钟偏差丢计划。
  const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW(3) AS now`;
  if (!clock) throw new Error("database clock unavailable");
  const now = new Date(clock.now);

  // ── READ ──
  const due = (await prisma.$queryRaw(dueTasksSelectSql(batchSize))) as DueRow[];
  const blocked = (await prisma.$queryRaw(blockedTasksSelectSql(batchSize))) as DueRow[];
  // 假日计算并行（并发 8 写死；isHoliday 自带 24h 缓存+同 tick 去重，同天同 zone 基本 1 次 API）
  const holidayPool = createPool(8);
  const plans = await Promise.all(due.map((row) => holidayPool.run(() => planDueRow(row, now))));
  const blockedPlans = await Promise.all(
    blocked.map((row) => holidayPool.run(() => planDueRow(row, now))),
  );
  const pendingQuery = pendingExecutionsSelectSql(batchSize);
  const manual = (await prisma.$queryRawUnsafe(pendingQuery.sql, ...pendingQuery.params)) as Array<{
    id: string;
    scheduledAt: Date;
    taskId: string;
    trigger: string;
  }>;
  const byId = new Map<string, DueRow>();
  if (manual.length > 0) {
    const taskRows = (await prisma.$queryRaw(
      Prisma.sql`
        SELECT ${TASK_COLUMNS}
        FROM task
        WHERE id IN (${Prisma.join(manual.map((m) => m.taskId))})
      `,
    )) as DueRow[];
    for (const row of taskRows) {
      byId.set(row.id, row);
    }
  }
  // 平台字段别名按 token 批量冻结（READ 时点）：due/blocked/manual 任务行统一回填，
  // claim 快照（notify_snapshot）与执行定义（RunTaskDefinition.fieldAliases）取同一份值。
  // 竞态说明：READ 与 WRITE 之间平台改映射的毫秒级窗口，快照落的是 READ 时点值——
  // 冻结语义成立（渲染不实时读 field_alias 表即可，不追求与 claim UPDATE 同微秒）。
  const aliasSourceRows = [...due, ...blocked, ...(manual.length > 0 ? [...byId.values()] : [])];
  if (aliasSourceRows.length > 0) {
    const aliasMap = await loadFieldAliasesForTokens([
      ...new Set(aliasSourceRows.map((row) => row.ownerTokenId)),
    ]);
    for (const row of aliasSourceRows) {
      row.fieldAliases = aliasMap.get(row.ownerTokenId) ?? [];
    }
  }
  if (!manual.length && !plans.length && !blockedPlans.length) return [];
  const dueBudget = preferPending && manual.length ? batchSize - 1 : batchSize;
  const readMs = Date.now() - started;

  // ── WRITE（单短事务）──
  const items: ClaimItem[] = [];
  const failures: DuePlan[] = [];
  // due/blocked 同 tick 去重（读分两次，租约恰好过期会两边都出现；先到先得，输家走 settle）
  const handled = new Set<string>();
  const writeStarted = Date.now();
  await prisma.$transaction(async (tx) => {
    // 1) 到期任务
    for (const plan of plans) {
      if (items.length >= dueBudget) break;
      if (handled.has(plan.row.id)) {
        continue;
      }
      handled.add(plan.row.id);
      if (plan.action === "misfire") {
        await handleMisfire(tx, plan, workerId, now);
        continue;
      }
      if (plan.action === "disable") {
        // 停用条件写时重验（READ 快照可能已过期：用户放宽 endsAt/maxRuns 后谓词不成立则 0 行跳过，下轮正常领取）
        await tx.$executeRaw(
          Prisma.sql`UPDATE task SET next_run_at = NULL, enabled = 0,
              disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}
            WHERE id = ${plan.row.id} AND next_run_at = ${plan.tick}
            AND enabled = 1 AND version = ${plan.row.version}
            AND ${legacySchedule}
            AND ((max_runs IS NOT NULL AND consumed_runs >= max_runs)
              OR (ends_at IS NOT NULL AND ${plan.tick} > ends_at))`,
        );
        continue;
      }
      // 归属判定：谓词全中才命中；被别实例抢先则 affectedRows=0 → settle 定夺
      const claimed = await tx.$executeRaw(claimDueSql(plan, workerId, leaseSeconds));
      if (claimed === 0) {
        failures.push(plan);
        continue;
      }
      items.push({
        kind: "scheduled",
        task: toTaskDefinition(plan.row),
        scheduledAt: plan.tick,
        ...(await persistScheduledClaim(tx, plan.row, plan.tick, leaseSeconds, workerId)),
      });
    }

    // 2) 被租约挡住的到期任务（上次仍在跑）：按 overlapPolicy 处理
    for (const plan of blockedPlans) {
      const { row, tick, advanceTo } = plan;
      if (handled.has(row.id)) {
        continue; // due 侧已处理同 tick（读分两次的交错窗口）
      }
      handled.add(row.id);
      if (plan.action === "misfire") {
        await handleMisfire(tx, plan, workerId, now);
        continue;
      }
      if (plan.action === "disable") {
        // 同上：停用条件写时重验，用户放宽配置后 0 行跳过
        await tx.$executeRaw(
          Prisma.sql`UPDATE task SET next_run_at = NULL, enabled = 0,
              disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}
            WHERE id = ${row.id} AND next_run_at = ${tick}
            AND enabled = 1 AND version = ${row.version}
            AND ${legacySchedule}
            AND ((max_runs IS NOT NULL AND consumed_runs >= max_runs)
              OR (ends_at IS NOT NULL AND ${tick} > ends_at))`,
        );
        continue;
      }
      if (row.overlapPolicy === "run") {
        if (items.length >= dueBudget) continue;
        // 显式允许并行：无视租约强领（用户自担双跑风险），但 tick guard + endsAt/maxRuns 谓词仍要：
        // 读写之间配额被打满时写瞬间驳回（0 行 → settle 定夺停用），配额永不超发
        // 停用原因与停用写原子同行：继续跑则清空，重启用语义
        const stopColumns =
          plan.advanceTo != null
            ? Prisma.sql`, disabled_reason = NULL, disabled_at = NULL, disabled_by = NULL`
            : Prisma.sql`, disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}`;
        const claimed = await tx.$executeRaw(
          Prisma.sql`
            UPDATE task
            SET claimed_by = ${workerId},
                claimed_until = DATE_ADD(NOW(), INTERVAL ${leaseSeconds} SECOND),
                next_run_at = ${advanceTo},
                enabled = ${advanceTo ? 1 : 0}
                ${stopColumns}
            WHERE id = ${row.id} AND next_run_at = ${tick}
              AND enabled = 1 AND version = ${row.version}
              AND ${legacySchedule}
              AND (ends_at IS NULL OR ${tick} <= ends_at)
              AND (max_runs IS NULL OR consumed_runs < max_runs)
          `,
        );
        if (claimed === 0) {
          failures.push(plan);
          continue;
        }
        items.push({
          kind: "scheduled",
          task: toTaskDefinition(row),
          scheduledAt: tick,
          ...(await persistScheduledClaim(tx, row, tick, leaseSeconds, workerId)),
        });
        continue;
      }
      // 推进时刻（tick guard 防并发复写 + endsAt/maxRuns 写时重验；读写之间配额被打满则 0 行 → settle 定夺停用）
      // advanceTo==null 则本轮推进即止（plan.stopReason 已判：下次超窗 ends_at / 单次跑完 / 无未来计划）
      const blockedStopColumns =
        advanceTo != null
          ? Prisma.sql`, disabled_reason = NULL, disabled_at = NULL, disabled_by = NULL`
          : Prisma.sql`, disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}`;
      const advanced = await tx.$executeRaw(
        Prisma.sql`UPDATE task SET next_run_at = ${advanceTo}, enabled = ${advanceTo ? 1 : 0}
            ${blockedStopColumns}
          WHERE id = ${row.id} AND next_run_at = ${tick} AND next_run_at <= NOW()
            AND enabled = 1 AND version = ${row.version}
            AND ${legacySchedule}
            AND claimed_until > NOW()
            AND (ends_at IS NULL OR ${tick} <= ends_at)
            AND (max_runs IS NULL OR consumed_runs < max_runs)`,
      );
      if (advanced === 0) {
        failures.push(plan);
        continue;
      }
      const kind = row.overlapPolicy === "queue" ? "queued" : "skipped";
      const status = row.overlapPolicy === "queue" ? "pending" : "skipped";
      // 排队合并（A1 keep-newest）：新 tick 到达前把该任务更早的未领排队行翻成 skipped，
      // 每任务至多 1 行 pending 排队——防上游卡死时积压 N 行、释放后连跑 N 次过期数据并误烧 maxRuns。
      // 单语句原子，多 pod 幂等（第二个翻不到东西）；running 行不碰（够不着 pending），该跑的照跑。
      // skipped 不计配额（翻转时已扣回 consumedRuns），故一次突发只占 1 次配额。
      if (kind === "queued") {
        const superseded = await tx.taskExecution.updateMany({
          where: {
            taskId: row.id,
            trigger: "queued",
            status: "pending",
            claimToken: null,
            attempt: 1,
            scheduledAt: { lt: tick },
          },
          data: { status: "skipped", finishedAt: now, error: { class: "overlap" } },
        });
        // 合并扣配额：被翻成 skipped 的旧排队不再占配额（skipped 不计数），按实际翻转数扣回
        if (superseded.count > 0) {
          await tx.task.update({
            where: { id: row.id },
            data: { consumedRuns: { decrement: superseded.count } },
          });
        }
      }
      try {
        // 类型化写入（列名 trigger 为保留字，raw 需反引号——模板内反引号与定界符冲突，故走 typed）
        await tx.taskExecution.create({
          data: {
            taskId: row.id,
            idempotencyKey: `${row.id}:${tick.toISOString()}:${kind}`,
            scheduledAt: tick,
            attempt: 1,
            trigger: kind,
            status: status as "pending" | "skipped",
            executionSnapshot: kind === "queued" ? freezeExecution(toTaskDefinition(row)) : null,
            systemUserId: row.systemUserId,
            notifySnapshot: notifySnapshotForClaim(row),
          },
        });
        // 配额计数：queued 排队行创建即占配额（skipped 审计行不占）；只在真实创建时 +1，P2002 不加
        if (kind === "queued") {
          await tx.task.update({
            where: { id: row.id },
            data: { consumedRuns: { increment: 1 } },
          });
        }
      } catch (error) {
        // 并发实例同 tick 双写 → 幂等键冲突，忽略（对方已留痕）
        if ((error as { code?: string }).code !== "P2002") {
          throw error;
        }
      }
    }

    // 3) 运行/补跑/排队候选：pending 执行行（run-now、排队行或陈旧遗留行）
    for (const exec of manual) {
      if (items.length >= batchSize) break;
      const row = byId.get(exec.taskId);
      if (!row) {
        continue;
      }
      const claimToken = randomUUID();
      if (exec.trigger === "queued" || exec.trigger === "scheduled") {
        await tx.$queryRaw`SELECT id FROM task WHERE id = ${exec.taskId} FOR UPDATE`;
        const claimed = await tx.$executeRaw(
          Prisma.sql`UPDATE task_execution SET claim_token = ${claimToken}, claim_worker = ${workerId},
              claim_expires_at = DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND)
            WHERE id = ${exec.id} AND status = 'pending'
            AND (claim_expires_at IS NULL OR claim_expires_at < NOW(3))
            AND (next_attempt_at IS NULL OR next_attempt_at <= NOW(3))
            AND NOT EXISTS (SELECT 1 FROM task WHERE id = ${exec.taskId} AND claimed_until > NOW())`,
        );
        if (claimed === 0) {
          continue;
        }
        // queued（调度家族）：拿租约作运行证据，续租/对账统一走 task 行
        await tx.$executeRaw(
          Prisma.sql`
            UPDATE task SET claimed_by = ${workerId}, lease_token = ${claimToken},
              claimed_until = DATE_ADD(NOW(), INTERVAL ${leaseSeconds} SECOND)
            WHERE id = ${row.id}
          `,
        );
        items.push({
          kind: "manual",
          task: await claimedDefinition(tx, exec.id, row),
          scheduledAt: new Date(exec.scheduledAt),
          executionId: exec.id,
          claimToken,
          trigger: exec.trigger,
        });
        continue;
      }
      // manual（带外普通调用）：只翻执行行 + 打开始戳，不读不写 task 租约——
      // 与定时 tick 的 skip/queue 约束彻底脱钩；存活证据改走 worker 心跳名单，
      // 对账凭名单豁免。started_at 落库供名单公示前的宽限判定。
      // 抢不到（status 已非 pending）则跳过，多实例仍恰好一次
      const manualClaimed = await tx.$executeRaw(
        Prisma.sql`UPDATE task_execution SET claim_token = ${claimToken},
            claim_expires_at = DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND)
          WHERE id = ${exec.id} AND status = 'pending'
            AND (claim_expires_at IS NULL OR claim_expires_at < NOW(3))
            AND (next_attempt_at IS NULL OR next_attempt_at <= NOW(3))`,
      );
      if (manualClaimed === 0) {
        continue;
      }
      items.push({
        kind: "manual",
        trigger: "manual",
        task: await claimedDefinition(tx, exec.id, row),
        scheduledAt: new Date(exec.scheduledAt),
        executionId: exec.id,
        claimToken,
      });
    }
    if (handled.size) await syncDefaultSchedules(tx, [...handled]);
  });
  const writeMs = Date.now() - writeStarted;

  // ── SETTLE（事务外）：认领失败重读定夺（停用/跳过），只走失败路径
  for (const plan of failures) {
    await settleFailedClaim(plan, workerId);
  }

  taskClaimDurationMs.observe({ phase: "read" }, readMs);
  taskClaimDurationMs.observe({ phase: "write" }, writeMs);
  logger.debug({ readMs, writeMs, claimed: items.length }, "claim round finished");
  return items;
}

async function claimedDefinition(tx: Prisma.TransactionClient, id: string, row: DueRow) {
  const saved = await tx.taskExecution.findUniqueOrThrow({
    where: { id }, select: { executionSnapshot: true, notifySnapshot: true },
  });
  if (saved.executionSnapshot) {
    return restoreExecution(saved.executionSnapshot, row.id, row.tenantId);
  }
  // 历史数据只在首次恢复时补快照，保留已存在的通知审计。
  const task = toTaskDefinition(row);
  await tx.taskExecution.update({
    where: { id },
    data: {
      executionSnapshot: freezeExecution(task),
      notifySnapshot: saved.notifySnapshot == null ? notifySnapshotForClaim(row) : undefined,
    },
  });
  return task;
}
