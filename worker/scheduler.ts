import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { config } from "../src/lib/config";
import { createPool } from "../src/lib/concurrency";
import { computeNextRun } from "../src/lib/cron";
import { prisma } from "../src/lib/db";
import { type HolidayPolicy, adjustForHolidays } from "../src/lib/holiday";
import { logger } from "../src/lib/logger";
import { orphanReconciledTotal, taskClaimDurationMs } from "../src/lib/metrics";
import { buildNotifyConfigSnapshot } from "../src/modules/notification/service";
import type { RunTaskDefinition } from "../src/modules/execution/service";
import { enqueueAutoStop } from "../src/modules/webhook/task-events";

/**
 * 调度器（research.md §2 / FR-005/FR-014/FR-012）：
 * - 到期任务领取（三段式）：READ（无事务候选+计数+推进计算）→ WRITE（单短事务条件认领）
 *   → SETTLE（失败重读定夺）。归属唯一靠写谓词（tick 等值/maxRuns/endsAt/租约），
 *   单语句原子，任意 MySQL/MariaDB 版本、多 pod 同一语义。
 * - 手动运行（run-now）领取：status='pending' AND trigger='manual' 的执行行。
 *   manual 是带外的普通调用：不读不写 task 租约（与定时 tick 的 skip/queue 约束脱钩）；
 *   对账判活与 scheduled 同一本账——执行行自带 hard_deadline_at（开跑门写定），不需要代理证据。
 * - 重启对账 + 租约回收（T038）。
 */

export type ClaimItem =
  | { kind: "scheduled"; task: RunTaskDefinition; scheduledAt: Date; executionId?: string; claimToken?: string }
  | {
      kind: "manual";
      task: RunTaskDefinition;
      scheduledAt: Date;
      executionId: string;
      claimToken?: string;
      /** 执行行 trigger：manual=带外调用（不碰 task 租约）；queued=调度家族（拿租约续租） */
      trigger: "manual" | "queued" | "scheduled";
    };

/**
 * 自动停用原因（写时定夺，与 TaskStopReason 枚举同值）：
 * run_once_done 单次跑完 / ends_at 到截止 / max_runs 到次数 / no_future_schedule 无未来计划 / missed 单次漏执行。
 * 优先级与 planDueRow 一致：先 maxRuns 再 endsAt（共存时谁先命中记谁）。
 */
export type AutoStopReason = "run_once_done" | "ends_at" | "max_runs" | "no_future_schedule" | "missed";

export type { RunTaskDefinition };

interface DueRow {
  id: string;
  version: number;
  cron: string | null;
  runAt: Date | null;
  scheduleIntervalSeconds: number | null;
  timezone: string;
  overlapPolicy: string;
  endsAt: Date | null;
  maxRuns: number | bigint | null;
  consumedRuns: number | bigint;
  skipHolidays: boolean;
  holidayPolicy: string;
  taskType: string;
  timeoutMs: number | bigint;
  maxAttempts: number | bigint;
  retryDelayMs: number | bigint | null;
  payload: unknown;
  payloadSecrets: Uint8Array | string | null;
  nextRunAt: Date;
  tenantId: string;
  taskName: string;
  recipients: string;
  notifyOn: string;
  webhookUrl: string | null;
  webhookSecret: Uint8Array | string | null;
  emailSubjectTemplate: string | null;
  emailBodyTemplate: string | null;
  emailSubjectTemplateFailed: string | null;
  emailBodyTemplateFailed: string | null;
  emailAttachmentUrlTemplate: string | null;
  execSignSecret: Uint8Array | string | null;
  systemUserId: string | null;
}

function parseJsonColumn(value: unknown, fallback: unknown = {}): unknown {
  if (value == null) {
    return fallback;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return fallback;
    }
  }
  return value;
}

function toBytes(value: Uint8Array | string | null): Uint8Array | null {
  if (value == null) {
    return null;
  }
  return typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
}

function toTaskDefinition(row: DueRow): RunTaskDefinition {
  return {
    id: row.id,
    tenantId: row.tenantId,
    taskName: row.taskName,
    taskType: row.taskType === "noop" ? "noop" : "http",
    payload: (parseJsonColumn(row.payload, {}) as Record<string, unknown>) ?? {},
    payloadSecrets: toBytes(row.payloadSecrets),
    timeoutMs: Number(row.timeoutMs),
    maxAttempts: Number(row.maxAttempts),
    retryDelayMs: row.retryDelayMs == null ? null : Number(row.retryDelayMs),
    recipients: (parseJsonColumn(row.recipients, []) as string[]) ?? [],
    notifyOn: (parseJsonColumn(row.notifyOn, []) as string[]) ?? [],
    webhookUrl: row.webhookUrl,
    webhookSecret: toBytes(row.webhookSecret),
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailBodyTemplate: row.emailBodyTemplate,
    emailSubjectTemplateFailed: row.emailSubjectTemplateFailed,
    emailBodyTemplateFailed: row.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: row.emailAttachmentUrlTemplate,
    execSignSecret: toBytes(row.execSignSecret),
    systemUserId: row.systemUserId ?? null,
  };
}

const TASK_COLUMNS = Prisma.sql`
  id, version, cron, run_at AS runAt, schedule_interval_seconds AS scheduleIntervalSeconds,
  timezone, overlap_policy AS overlapPolicy, ends_at AS endsAt, max_runs AS maxRuns,
  consumed_runs AS consumedRuns,
  skip_holidays AS skipHolidays, holiday_policy AS holidayPolicy,
  task_type AS taskType, timeout_ms AS timeoutMs, max_attempts AS maxAttempts,
  retry_delay_ms AS retryDelayMs,
  payload, payload_secrets AS payloadSecrets, next_run_at AS nextRunAt,
  tenant_id AS tenantId, name AS taskName, recipients, notify_on AS notifyOn,
  webhook_url AS webhookUrl, webhook_secret AS webhookSecret,
  email_subject_template AS emailSubjectTemplate,
  email_body_template AS emailBodyTemplate,
  email_subject_template_failed AS emailSubjectTemplateFailed,
  email_body_template_failed AS emailBodyTemplateFailed,
  email_attachment_url_template AS emailAttachmentUrlTemplate,
  exec_sign_secret AS execSignSecret, system_user_id AS systemUserId
`;

/**
 * claim 时点冻结通知配置：执行行带 notify_snapshot 落库，作为"这个 run 开始时
 * 收件人/notifyOn/模板是什么"的审计快照。对账不再据此发通知（结果未知一律静默，
 * emailExpected/webhookExpected=false），它只用于事后解释旧 run 的通知配置口径。
 */
function notifySnapshotForClaim(row: DueRow): Prisma.InputJsonValue {
  return buildNotifyConfigSnapshot({
    tenantId: row.tenantId,
    taskName: row.taskName,
    recipients: (parseJsonColumn(row.recipients, []) as string[]) ?? [],
    notifyOn: (parseJsonColumn(row.notifyOn, []) as string[]) ?? [],
    webhookUrl: row.webhookUrl,
    systemUserId: row.systemUserId ?? null,
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailBodyTemplate: row.emailBodyTemplate,
    emailSubjectTemplateFailed: row.emailSubjectTemplateFailed,
    emailBodyTemplateFailed: row.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: row.emailAttachmentUrlTemplate,
  }) as unknown as Prisma.InputJsonValue;
}

/** 假日调整（skipHolidays=false 直接返回原值，零开销；失败 fail-open 在 holiday 模块内）。 */
async function applyTaskHolidays(
  next: Date | null,
  row: {
    cron: string | null;
    scheduleIntervalSeconds: number | null;
    timezone: string;
    skipHolidays: boolean;
    holidayPolicy: string;
  },
): Promise<Date | null> {
  if (!next || !row.skipHolidays) {
    return next;
  }
  const schedule = { cron: row.cron, scheduleIntervalSeconds: row.scheduleIntervalSeconds };
  return adjustForHolidays({
    candidate: next,
    policy: (row.holidayPolicy as HolidayPolicy) ?? "drop",
    timezone: row.timezone,
    nextAfter: (d) => computeNextRun(schedule, d, row.timezone),
  });
}

/** 调度触发执行行补跑宽限期：created_at 距今超过该秒数才允许被别实例（补跑）领取，
 * 防「创建→转 running」微秒窗口被并发实例顺手偷走。 */
const PENDING_RECLAIM_GRACE_SECONDS = 5;

/** 到期任务候选查询（无锁 plain SELECT；归属由写阶段条件 UPDATE 裁决，见 claimDueItems）。 */
function dueTasksSelectSql(batchSize: number): Prisma.Sql {
  return Prisma.sql`
    SELECT ${TASK_COLUMNS}
    FROM task
    WHERE enabled = 1 AND next_run_at <= NOW()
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
        AND (te.next_attempt_at IS NULL OR te.next_attempt_at <= NOW(3))
        AND (te.claim_expires_at IS NULL OR te.claim_expires_at < NOW(3))
        AND (te.\`trigger\` IN ('manual', 'queued') OR te.next_attempt_at IS NOT NULL
              OR te.created_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
      ORDER BY te.created_at ASC
      LIMIT ?`,
    params: [PENDING_RECLAIM_GRACE_SECONDS, batchSize],
  };
}

interface DuePlan {
  row: DueRow;
  tick: Date;
  advanceTo: Date | null;
  action: "claim" | "disable" | "skip";
  /** 停用原因：disable 必有；claim/skip 仅 advanceTo==null 时有。 */
  stopReason: AutoStopReason | null;
}

/**
 * 自动停用原因判定（纯函数，供 claim/对账共用）：
 * advanceTo 非空 → 任务继续，无原因；为空 → 按 maxRuns → endsAt → runAt → 无未来计划判定。
 */
export function resolveAutoStopReason(
  row: {
    runAt: Date | null;
    endsAt: Date | null;
    maxRuns: number | bigint | null;
    consumedRuns: number | bigint;
  },
  tick: Date,
  rawNext: Date | null,
  advanceTo: Date | null,
): AutoStopReason | null {
  if (advanceTo) {
    return null;
  }
  if (row.maxRuns != null && Number(row.consumedRuns ?? 0) >= Number(row.maxRuns)) {
    return "max_runs";
  }
  if (row.endsAt && tick.getTime() > row.endsAt.getTime()) {
    return "ends_at";
  }
  // 下次已超截止（tick 仍在窗口内，本轮跑完即止）
  if (row.endsAt && rawNext && rawNext.getTime() > row.endsAt.getTime()) {
    return "ends_at";
  }
  if (row.runAt) {
    return "run_once_done";
  }
  return "no_future_schedule";
}

/**
 * 推进计算（READ 阶段，无事务）：配额读 consumedRuns 列（建议性预检，省掉无用 holiday 调用），
 * 写阶段谓词裁决。先假日调整再判结束规则（被顺延/跳过的 tick 不占配额，超 endsAt 才停）。
 */
async function planDueRow(row: DueRow, now: Date): Promise<DuePlan> {
  const tick = new Date(row.nextRunAt);
  // maxRuns 计已执行次数：用尽则本轮不跑（跑了就超配额）
  if (row.maxRuns != null && Number(row.consumedRuns ?? 0) >= Number(row.maxRuns)) {
    return { row, tick, advanceTo: null, action: "disable", stopReason: "max_runs" };
  }
  // endsAt 按本轮 tick 判定；窗口内的 tick 还需满足领取宽限期才能执行。
  if (row.endsAt && tick.getTime() > row.endsAt.getTime()) {
    return { row, tick, advanceTo: null, action: "disable", stopReason: "ends_at" };
  }
  const rawNext = computeNextRun(
    { cron: row.cron, scheduleIntervalSeconds: row.scheduleIntervalSeconds },
    now,
    row.timezone,
  );
  // next==null 不拦宽限期内的执行；过时计划则跳过，一次性任务记 missed。
  const next = await applyTaskHolidays(rawNext, row);
  const advanceTo = next && row.endsAt && next.getTime() > row.endsAt.getTime() ? null : next;
  if (now.getTime() - tick.getTime() > config.WORKER_MISFIRE_GRACE_MS) {
    return {
      row, tick, advanceTo, action: "skip",
      stopReason: advanceTo ? null : row.runAt ? "missed" : row.endsAt && next ? "ends_at" : "no_future_schedule",
    };
  }
  return {
    row,
    tick,
    advanceTo,
    action: "claim",
    stopReason: resolveAutoStopReason(row, tick, next, advanceTo),
  };
}

/** 跳过未入队的过时计划；推进和审计同事务，既有 pending/running 执行不受影响。 */
async function skipMissedPlan(
  tx: Prisma.TransactionClient, plan: DuePlan, workerId: string, now: Date,
): Promise<void> {
  const { row, tick, advanceTo, stopReason } = plan;
  const changed = await tx.task.updateMany({
    // version 防止 holiday 查询期间用户改配置/停用后被旧快照覆盖；tick 防多实例重复推进。
    where: { id: row.id, enabled: true, version: row.version, nextRunAt: tick },
    data: {
      nextRunAt: advanceTo, enabled: advanceTo !== null,
      disabledReason: stopReason,
      disabledAt: advanceTo ? null : now,
      disabledBy: advanceTo ? null : workerId,
    },
  });
  if (changed.count === 0) return;
  if (!advanceTo) await enqueueAutoStop(tx, row.id, workerId);
  await tx.taskExecution.create({ data: {
    taskId: row.id, idempotencyKey: `${row.id}:${tick.toISOString()}:missed`,
    scheduledAt: tick, attempt: 1, trigger: "missed", status: "skipped", finishedAt: now,
    error: { class: "misfire", message: "schedule exceeded claim grace period; skipped without execution", graceMs: config.WORKER_MISFIRE_GRACE_MS },
  } });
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
      AND next_run_at = ${tick}
      AND (claimed_until IS NULL OR claimed_until < NOW())
      AND (ends_at IS NULL OR ${tick} <= ends_at)
      AND (max_runs IS NULL OR consumed_runs < max_runs)
  `;
}

async function persistScheduledClaim(
  tx: Prisma.TransactionClient, row: DueRow, tick: Date, leaseSeconds: number,
): Promise<{ executionId: string; claimToken: string }> {
  const claimToken = randomUUID();
  const execution = await tx.taskExecution.create({ data: {
    taskId: row.id,
    idempotencyKey: `${row.id}:${tick.toISOString()}:a1`,
    scheduledAt: tick, attempt: 1, trigger: "scheduled", status: "pending",
    systemUserId: row.systemUserId, notifySnapshot: notifySnapshotForClaim(row), claimToken,
  } });
  await tx.$executeRaw`UPDATE task_execution
    SET claim_expires_at = DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND)
    WHERE id = ${execution.id}`;
  await tx.task.update({ where: { id: row.id }, data: { consumedRuns: { increment: 1 } } });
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
      const changed = await tx.task.updateMany({
        where: { id: row.id, nextRunAt: tick },
        data: {
          nextRunAt: null,
          enabled: false,
          disabledReason: "max_runs",
          disabledAt: new Date(),
          disabledBy: workerId,
        },
      });
      if (changed.count) await enqueueAutoStop(tx, row.id, workerId);
      return;
    }
    if (fresh.endsAt && tick.getTime() > fresh.endsAt.getTime()) {
      const changed = await tx.task.updateMany({
        where: { id: row.id, nextRunAt: tick },
        data: {
          nextRunAt: null,
          enabled: false,
          disabledReason: "ends_at",
          disabledAt: new Date(),
          disabledBy: workerId,
        },
      });
      if (changed.count) await enqueueAutoStop(tx, row.id, workerId);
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
  // queued 租约初筛（建议；裁决在写阶段 NOT EXISTS 谓词）
  const leaseUntil = new Map<string, number | null>();
  const queuedTaskIds = [
    ...new Set(manual.filter((m) => m.trigger === "queued").map((m) => m.taskId)),
  ];
  if (queuedTaskIds.length > 0) {
    const leases = (await prisma.$queryRaw(
      Prisma.sql`SELECT id, claimed_until AS claimedUntil FROM task WHERE id IN (${Prisma.join(queuedTaskIds)})`,
    )) as Array<{ id: string; claimedUntil: Date | null }>;
    for (const l of leases) {
      leaseUntil.set(l.id, l.claimedUntil ? l.claimedUntil.getTime() : null);
    }
  }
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
      if (items.length >= batchSize) break;
      if (handled.has(plan.row.id)) {
        continue;
      }
      handled.add(plan.row.id);
      if (plan.action === "skip") {
        await skipMissedPlan(tx, plan, workerId, now);
        continue;
      }
      if (plan.action === "disable") {
        // 停用条件写时重验（READ 快照可能已过期：用户放宽 endsAt/maxRuns 后谓词不成立则 0 行跳过，下轮正常领取）
        const changed = await tx.$executeRaw(
          Prisma.sql`UPDATE task SET next_run_at = NULL, enabled = 0,
              disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}
            WHERE id = ${plan.row.id} AND next_run_at = ${plan.tick}
            AND ((max_runs IS NOT NULL AND consumed_runs >= max_runs)
              OR (ends_at IS NOT NULL AND ${plan.tick} > ends_at))`,
        );
        if (changed) await enqueueAutoStop(tx, plan.row.id, workerId);
        continue;
      }
      // 归属判定：谓词全中才命中；被别实例抢先则 affectedRows=0 → settle 定夺
      const claimed = await tx.$executeRaw(claimDueSql(plan, workerId, leaseSeconds));
      if (claimed === 0) {
        failures.push(plan);
        continue;
      }
      if (!plan.advanceTo) await enqueueAutoStop(tx, plan.row.id, workerId);
      items.push({
        kind: "scheduled",
        task: toTaskDefinition(plan.row),
        scheduledAt: plan.tick,
        ...(await persistScheduledClaim(tx, plan.row, plan.tick, leaseSeconds)),
      });
    }

    // 2) 被租约挡住的到期任务（上次仍在跑）：按 overlapPolicy 处理
    for (const plan of blockedPlans) {
      const { row, tick, advanceTo } = plan;
      if (handled.has(row.id)) {
        continue; // due 侧已处理同 tick（读分两次的交错窗口）
      }
      handled.add(row.id);
      if (plan.action === "skip") {
        await skipMissedPlan(tx, plan, workerId, now);
        continue;
      }
      if (plan.action === "disable") {
        // 同上：停用条件写时重验，用户放宽配置后 0 行跳过
        const changed = await tx.$executeRaw(
          Prisma.sql`UPDATE task SET next_run_at = NULL, enabled = 0,
              disabled_reason = ${plan.stopReason}, disabled_at = NOW(), disabled_by = ${workerId}
            WHERE id = ${row.id} AND next_run_at = ${tick}
            AND ((max_runs IS NOT NULL AND consumed_runs >= max_runs)
              OR (ends_at IS NOT NULL AND ${tick} > ends_at))`,
        );
        if (changed) await enqueueAutoStop(tx, row.id, workerId);
        continue;
      }
      if (row.overlapPolicy === "run") {
        if (items.length >= batchSize) continue;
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
              AND (ends_at IS NULL OR ${tick} <= ends_at)
              AND (max_runs IS NULL OR consumed_runs < max_runs)
          `,
        );
        if (claimed === 0) {
          failures.push(plan);
          continue;
        }
        if (!advanceTo) await enqueueAutoStop(tx, row.id, workerId);
        items.push({
          kind: "scheduled",
          task: toTaskDefinition(row),
          scheduledAt: tick,
          ...(await persistScheduledClaim(tx, row, tick, leaseSeconds)),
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
            AND (ends_at IS NULL OR ${tick} <= ends_at)
            AND (max_runs IS NULL OR consumed_runs < max_runs)`,
      );
      if (advanced === 0) {
        failures.push(plan);
        continue;
      }
      if (!advanceTo) await enqueueAutoStop(tx, row.id, workerId);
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
            scheduledAt: { lt: tick },
          },
          data: { status: "skipped" },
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
        // 初筛（租约有效则等）+ 原子谓词双保险：写瞬间租约仍有效则认领失败，不抢跑
        const until = leaseUntil.get(exec.taskId);
        if (until != null && until > Date.now()) {
          continue;
        }
        const claimed = await tx.$executeRaw(
          Prisma.sql`UPDATE task_execution SET claim_token = ${claimToken},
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
            UPDATE task SET claimed_by = ${workerId},
              claimed_until = DATE_ADD(NOW(), INTERVAL ${leaseSeconds} SECOND)
            WHERE id = ${row.id}
          `,
        );
        // 快照改按本领取时刻刷新（create 时点可能早于真正运行，配置被编辑过）
        await tx.taskExecution.update({
          where: { id: exec.id },
          data: { notifySnapshot: notifySnapshotForClaim(row) },
        });
        items.push({
          kind: "manual",
          task: toTaskDefinition(row),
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
      // run-now 行创建在带外（无租约语义），快照随本领取事务落库（领取时刻冻结）
      await tx.taskExecution.update({
        where: { id: exec.id },
        data: { notifySnapshot: notifySnapshotForClaim(row) },
      });
      items.push({
        kind: "manual",
        trigger: "manual",
        task: toTaskDefinition(row),
        scheduledAt: new Date(exec.scheduledAt),
        executionId: exec.id,
        claimToken,
      });
    }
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

/**
 * 对账单 flight 锁（worker_lease 固定行，多实例同时重启只放一个进去）：
 * 连接无关的原子认领——INSERT 保行存在 + 条件 UPDATE 抢锁（idle 或心跳超 TTL 才可偷），
 * 崩溃遗留的锁至多 TTL 后被后来者接管；holder 记在 claimed_run_ids，释放只放自己的。
 */
const ADVANCE_LOCK_ID = "advance-missed-runs";
const ADVANCE_LOCK_TTL_SECONDS = 120;

async function tryAcquireAdvanceLock(holder: string): Promise<boolean> {
  await prisma.$executeRaw`INSERT IGNORE INTO worker_lease (instance_id, last_heartbeat_at, status)
    VALUES (${ADVANCE_LOCK_ID}, DATE_SUB(NOW(), INTERVAL 1 HOUR), 'idle')`;
  const claimed = await prisma.$executeRaw`UPDATE worker_lease
    SET claimed_run_ids = JSON_QUOTE(${holder}), last_heartbeat_at = NOW(), status = 'locked'
    WHERE instance_id = ${ADVANCE_LOCK_ID}
      AND (status = 'idle' OR last_heartbeat_at < DATE_SUB(NOW(), INTERVAL ${ADVANCE_LOCK_TTL_SECONDS} SECOND))`;
  return claimed === 1;
}

async function releaseAdvanceLock(holder: string): Promise<void> {
  // 注意：JSON_QUOTE() 返回的是 STRING 类型，与 JSON 列直接 = 比较恒为 0（实测），
  // 必须用 JSON_UNQUOTE(列) = 明文（MySQL/MariaDB 通用；CAST AS JSON 在 MariaDB 不支持）。
  await prisma.$executeRaw`UPDATE worker_lease SET status = 'idle'
    WHERE instance_id = ${ADVANCE_LOCK_ID} AND JSON_UNQUOTE(claimed_run_ids) = ${holder}`;
}

/**
 * 重启对账：停机期间错过的运行不补跑，仅推进到下一未来运行。
 * 有界并发批量推进，避免"停机久 + 任务多"时逐条串行 update 拖慢重启（原 N+1）。
 * 语义不变：`enabled` 只在无未来运行点时置 false。
 * 并发安全：单 flight（多实例同时重启只一个执行，其余 return 0）+ 所有写带 tick guard，
 * 停用写额外带条件谓词（写瞬间用最新值重验，防旧快照在用户放宽配置后误停）。
 */
export async function advanceMissedRuns(
  now = new Date(),
  holderId?: string,
  actorId = "scheduler",
): Promise<number> {
  const holder = holderId ?? randomUUID();
  if (!(await tryAcquireAdvanceLock(holder))) {
    logger.info("advanceMissedRuns skipped (another instance holds the lock)");
    return 0;
  }
  try {
    // 租约有效（上次仍在跑）的任务不在此推进，留给领取环节按 overlapPolicy 处理（跳过审计/排队），
    // 避免对账把运行中任务的 next_run_at 提前 yank 走
    const missed = await prisma.task.findMany({
      where: {
        enabled: true,
        nextRunAt: { lte: now },
        OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }],
      },
      select: {
        id: true,
        nextRunAt: true,
        cron: true,
        runAt: true,
        scheduleIntervalSeconds: true,
        timezone: true,
        endsAt: true,
        maxRuns: true,
        consumedRuns: true,
        skipHolidays: true,
        holidayPolicy: true,
      },
    });
    if (missed.length === 0) {
      return 0;
    }
    const pool = createPool(16);
    await Promise.all(
      missed.map((task) =>
        pool.run(async () => {
          const tick = task.nextRunAt;
          if (!tick) {
            return;
          }
          // maxRuns 用尽 → 直接停用（读 consumedRuns 列，不数全表；归档不影响）。
          // 写时重验：快照过期（用户放宽 maxRuns）或 tick 已被推进则 0 行跳过。
          if (task.maxRuns != null && Number(task.consumedRuns ?? 0) >= Number(task.maxRuns)) {
            await prisma.$transaction(async (tx) => {
              const changed = await tx.$executeRaw`UPDATE task SET next_run_at = NULL, enabled = 0,
                disabled_reason = 'max_runs', disabled_at = NOW(), disabled_by = ${actorId}
              WHERE id = ${task.id} AND next_run_at = ${tick}
                AND max_runs IS NOT NULL AND consumed_runs >= max_runs`;
              if (changed) await enqueueAutoStop(tx, task.id, actorId);
            });
            return;
          }
          // endsAt：本轮 tick 仍在窗口内 → 不动，留给领取循环执行（避免对账提前停用丢 tick）；
          // tick 已超窗 → 停用（写时重验，用户延长 endsAt 后 0 行跳过）。
          if (task.endsAt) {
            const tickTime = tick.getTime();
            if (tickTime <= task.endsAt.getTime()) {
              return;
            }
            await prisma.$transaction(async (tx) => {
              const changed = await tx.$executeRaw`UPDATE task SET next_run_at = NULL, enabled = 0,
                disabled_reason = 'ends_at', disabled_at = NOW(), disabled_by = ${actorId}
              WHERE id = ${task.id} AND next_run_at = ${tick}
                AND ends_at IS NOT NULL AND ${tick} > ends_at`;
              if (changed) await enqueueAutoStop(tx, task.id, actorId);
            });
            return;
          }
          const rawNext = computeNextRun(
            { cron: task.cron, scheduleIntervalSeconds: task.scheduleIntervalSeconds },
            now,
            task.timezone,
          );
          const next = await applyTaskHolidays(rawNext, task);
          // 到此 maxRuns/endsAt 已处理（上早退），只剩无下次 → 停用（tick guard 防盖住领取循环的推进）；
          // 单次任务归 run_once_done，其余归无未来计划
          if (!next) {
            const stopReason = task.runAt ? "missed" : "no_future_schedule";
            await prisma.$transaction(async (tx) => {
            const changed = await tx.task.updateMany({
              where: { id: task.id, nextRunAt: tick },
              data: {
                nextRunAt: null,
                enabled: false,
                disabledReason: stopReason,
                disabledAt: new Date(),
                disabledBy: actorId,
              },
            });
            if (changed.count) await enqueueAutoStop(tx, task.id, actorId);
            if (changed.count) await tx.taskExecution.create({ data: {
              taskId: task.id, idempotencyKey: `${task.id}:${tick.toISOString()}:missed`,
              scheduledAt: tick, attempt: 1, trigger: "missed", status: "skipped", finishedAt: now,
              error: { class: "misfire", message: "overdue tick explicitly discarded by operator", actor: actorId },
            } });
            });
            return;
          }
          await prisma.$transaction(async (tx) => {
          const changed = await tx.task.updateMany({
            where: { id: task.id, nextRunAt: tick },
            data: { nextRunAt: next },
          });
          if (changed.count) await tx.taskExecution.create({ data: {
            taskId: task.id, idempotencyKey: `${task.id}:${tick.toISOString()}:missed`,
            scheduledAt: tick, attempt: 1, trigger: "missed", status: "skipped", finishedAt: now,
            error: { class: "misfire", message: "overdue ticks coalesced by explicit operator discard", actor: actorId },
          } });
          });
        }),
      ),
    );
    return missed.length;
  } finally {
    await releaseAdvanceLock(holder).catch((error) => {
      logger.warn({ err: (error as Error).message }, "release advance lock failed");
    });
  }
}

/** 租约回收（T038）：清扫 claimed_until < now 的孤儿领取。 */
export async function reclaimExpiredLeases(now = new Date()): Promise<number> {
  const result = await prisma.task.updateMany({
    where: { claimedUntil: { lt: now } },
    data: { claimedBy: null, claimedUntil: null },
  });
  return result.count;
}

/** Starting or scaling workers must never discard another worker's overdue backlog. */
export async function recoverWorkerState(): Promise<void> {
  await reclaimExpiredLeases();
  for (let round = 0; round < 100; round += 1) {
    if (await reconcileOrphanExecutions() === 0) break;
  }
}

export async function releaseUnstartedClaims(items: ClaimItem[]): Promise<void> {
  const tokens = items.flatMap((item) => item.claimToken ? [item.claimToken] : []);
  if (!tokens.length) return;
  await prisma.taskExecution.updateMany({ where: { status: "pending", claimToken: { in: tokens } },
    data: { claimToken: null, claimExpiresAt: null } });
}

/**
 * 执行中任务租约续期：长任务不丢租约 → 不被别实例/回收重复领取（恰好一次）。
 * 只续「自己认领」的行（claimed_by = workerId），不会拖走别人的任务。
 * 时钟单一来源：续期用 DB 时钟 DATE_ADD(NOW(), ...)，与领取/判定谓词的 NOW() 同源——
 * 应用时钟不参与租约写入（比较双方的时间戳必须写读同源，±8h 事故教训的推广）。
 * @returns 续租成功的行数（小于 ids.length 说明有任务已丢租约/被接管）。
 */
export async function renewTaskLeases(
  ids: string[],
  workerId: string,
  leaseSeconds: number,
): Promise<number> {
  if (ids.length === 0) {
    return 0;
  }
  return prisma.$executeRaw(Prisma.sql`
    UPDATE task
    SET claimed_until = DATE_ADD(NOW(), INTERVAL ${leaseSeconds} SECOND)
    WHERE id IN (${Prisma.join(ids)}) AND claimed_by = ${workerId}
  `);
}

/**
 * 孤儿执行对账（deadline 法，2026-10-19 生产级重构）：
 * 判据唯一且构造性零误杀——执行行的 hard_deadline_at 由开跑门（service.ts）写定：
 * 开跑（DB NOW(3)）+ maxExecutionLifetimeMs（retry.ts，与退避封顶公式同源）+ EXEC_OVERRUN_MARGIN_MS。
 * `NOW(3) > hard_deadline_at` 即"物理上不可能还活着"：连最坏情况的重试链都注定被
 * withTimeout 杀掉、finalize 持久化重试窗也已过。不再依赖「租约失效」「心跳掉拍」
 * 这类代理存活证据（旧实现三方证据对齐失败就会误杀活任务），manual 与调度家族一套判据。
 * 语义保持：
 * - 一律静默整定 failed（结果未知不发通知，emailExpected/webhookExpected=false）
 * - **不重跑**（HTTP 可能已发出，防双副作用）；P0-3 verdict 竞态门不变（迟到 finalize 认输）
 * - 幂等：只改仍为 running 的行
 * - 清该 task 上已过期租约（与 reclaimExpiredLeases 收敛，不改变领取语义）
 * 时钟单一来源：判定基点与 deadline 全部是 DB 时钟（NOW(3)），应用时钟不参与比较
 * （±8h 事故教训的推广：比较双方的时间戳必须写读同源）。
 * legacy 行（hard_deadline_at 为 NULL，旧版本遗留）：回退用 task 配置推导同一上界公式，
 * 由 started_at（同为 DB 时钟写）起算，无 started_at 用 created_at。
 * 处理上限 take 200/轮，积压多轮消化；循环调用到 handled==0 为止即收敛。
 */
const ORPHAN_BATCH = 200;

export async function reconcileOrphanExecutions(): Promise<number> {
  const marginSec = Math.ceil(config.EXEC_OVERRUN_MARGIN_MS / 1000);
  const rows = (await prisma.$queryRaw(Prisma.sql`
    SELECT e.id, e.task_id AS taskId, e.started_at AS startedAt, e.created_at AS createdAt,
           e.hard_deadline_at AS hardDeadlineAt
    FROM task_execution e
    JOIN task t ON t.id = e.task_id
    WHERE e.status = 'running'
      AND (
        (e.hard_deadline_at IS NOT NULL AND e.hard_deadline_at < NOW(3))
        OR
        (e.hard_deadline_at IS NULL AND TIME_TO_SEC(TIMEDIFF(NOW(3), COALESCE(e.started_at, e.created_at))) >
          /* max_attempts = 重试次数（初试之外）：总尝试 = max_attempts + 1，与 retry.ts 同源。
             未迁移的旧行（存量存的是旧“总次数”语义）此处回退窗口偏宽（多一次尝试时长），
             只影响无 hard_deadline_at 的陈旧 pending 行，方向安全（少误杀）。 */
          ROUND((t.max_attempts + 1) * (t.timeout_ms / 1000)
            + t.max_attempts * GREATEST(30000, IFNULL(t.retry_delay_ms, 1000)) / 1000
            + ${marginSec}))
      )
    ORDER BY e.created_at
    LIMIT ${ORPHAN_BATCH}
  `)) as Array<{
    id: string;
    taskId: string;
    startedAt: Date | string | null;
    createdAt: Date | string;
    hardDeadlineAt: Date | string | null;
  }>;
  if (rows.length === 0) {
    return 0;
  }
  let handled = 0;
  for (const row of rows) {
    const startedMs = Date.parse(
      row.startedAt != null ? String(row.startedAt) : String(row.createdAt),
    );
    // 措辞诚实：超界≠知道任务实际结果，只是物理上不可能还有人在写终态；结果未知，不撒谎
    const errorMessage = `interrupted: execution exceeded hard_deadline_at (row provably no longer able to finalize); deadline=${row.hardDeadlineAt ? new Date(row.hardDeadlineAt as Date).toISOString() : "null(legacy bound)"}`;
    // 一律静默整定：结果未知（超界≠失败），无从"按结果发"就不发
    //（emailExpected/webhookExpected=false，不写 outbox）；失败信号由下一次正常
    // tick 的真实终态兜底。notify_snapshot 是开跑时刻的审计快照，此处不动。
    const updated = await prisma.taskExecution.updateMany({
      where: { id: row.id, status: "running", hardDeadlineAt: row.hardDeadlineAt ? new Date(row.hardDeadlineAt) : null },
      data: {
        status: "interrupted",
        finishedAt: new Date(),
        durationMs: Number.isFinite(startedMs) ? Date.now() - startedMs : null,
        error: { class: "orphan", message: errorMessage },
        emailExpected: false,
        webhookExpected: false,
      },
    });
    if (updated.count === 0) {
      continue;
    }
    handled += 1;
    orphanReconciledTotal.inc();
    const orphanAgeMs = Number.isFinite(startedMs) ? Date.now() - startedMs : null;
    logger.warn(
      { runId: row.id, taskId: row.taskId, orphanAgeMs, hardDeadlineAt: row.hardDeadlineAt },
      "orphan running execution reconciled to failed (past hard_deadline_at; no notification: result unknown)",
    );
    // 清过期租约（若该 task 已被活 worker 接管则这步自然无行可改；不触碰新租约）
    await prisma.task.updateMany({
      where: { id: row.taskId, claimedUntil: { lt: new Date() } },
      data: { claimedBy: null, claimedUntil: null },
    });
  }
  if (handled > 0) {
    logger.warn({ handled }, "reconciled orphaned running executions");
  }
  return handled;
}

// 兼容旧名（集成测试/旧调用）
export { claimDueItems as claimDueTasks };
