import { toTaskDefinition } from "./due-task";
import { computeNextRun } from "../src/lib/cron";
import { applyTaskHolidays, type DuePlan } from "./planner";
import { Prisma } from "@prisma/client";
import { freezeExecution, downstreamHost } from "../src/modules/run/snapshot";
import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { randomUUID } from "node:crypto";
import { logger } from "../src/lib/logger";
import { createPool } from "../src/lib/concurrency";
import { syncDefaultSchedules } from "../src/modules/schedule/repository";

/** 只对尚未入队的计划判迟到。重放先进入 Run 队列，不受本轮槽位限制。 */
export async function handleMisfire(
  tx: Prisma.TransactionClient,
  plan: DuePlan,
  workerId: string,
  now: Date,
  queued = false,
): Promise<void> {
  const { row, tick, advanceTo, stopReason, replay = [] } = plan;
  const review = row.misfirePolicy === "manual";
  const cost = review ? 0 : replay.length;
  // relationMode=prisma 时关系过滤可能先查 ID 再改行。竞争谓词必须留在同一条 UPDATE 中。
  const changed = await tx.$executeRaw`UPDATE task SET consumed_runs=consumed_runs+${cost},
    next_run_at=${advanceTo}, enabled=${advanceTo ? 1 : 0}, disabled_reason=${stopReason},
    disabled_at=${advanceTo ? null : now}, disabled_by=${advanceTo ? null : workerId}
    WHERE id=${row.id} AND tenant_id=${row.tenantId} AND enabled=1 AND version=${row.version}
      AND next_run_at=${tick} AND consumed_runs=${Number(row.consumedRuns)}
      AND EXISTS (SELECT 1 FROM tenant WHERE tenant.id=task.tenant_id AND run_queue_enabled=${queued ? 1 : 0})`;
  if (changed === 0) {
    if (queued) throw new Error("schedule changed before misfire commit");
    return;
  }
  if (replay.length) {
    if (queued && cost) await tx.taskSchedule.update({
      where: { id: row.id }, data: { consumedRuns: { increment: cost } },
    });
    const definition = toTaskDefinition(row);
    const executionSnapshot = freezeExecution(definition);
    await tx.taskRun.createMany({ data: replay.map((scheduledAt) => ({
      taskId: row.id, tenantId: row.tenantId, scheduleId: row.id,
      runKey: `${row.id}:${scheduledAt.toISOString()}`, scheduledAt, nextAttemptAt: now,
      trigger: review ? "misfire_manual" : row.misfirePolicy,
      status: review ? "review" : "ready", executionSnapshot, downstreamHost: downstreamHost(definition),
    })) });
    return;
  }
  await tx.taskExecution.create({
    data: {
      taskId: row.id,
      idempotencyKey: `${row.id}:${tick.toISOString()}:missed`,
      executionSnapshot: freezeExecution(toTaskDefinition(row)),
      scheduledAt: tick,
      attempt: 1,
      trigger: "missed",
      status: "skipped",
      finishedAt: now,
      error: {
        class: "misfire",
        message: "schedule exceeded claim grace period; skipped without execution",
        graceMs: Number(row.misfireGraceMs ?? config.WORKER_MISFIRE_GRACE_MS),
        policy: row.misfirePolicy,
      },
    },
  });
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
        version: true,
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
              await tx.$executeRaw`UPDATE task SET next_run_at = NULL, enabled = 0,
                disabled_reason = 'max_runs', disabled_at = NOW(), disabled_by = ${actorId}
              WHERE id = ${task.id} AND next_run_at = ${tick}
                AND enabled = 1 AND version = ${task.version}
                AND max_runs IS NOT NULL AND consumed_runs >= max_runs`;
              await syncDefaultSchedules(tx, [task.id]);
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
              await tx.$executeRaw`UPDATE task SET next_run_at = NULL, enabled = 0,
                disabled_reason = 'ends_at', disabled_at = NOW(), disabled_by = ${actorId}
              WHERE id = ${task.id} AND next_run_at = ${tick}
                AND enabled = 1 AND version = ${task.version}
                AND ends_at IS NOT NULL AND ${tick} > ends_at`;
              await syncDefaultSchedules(tx, [task.id]);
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
                where: { id: task.id, enabled: true, version: task.version, nextRunAt: tick },
                data: {
                  nextRunAt: null,
                  enabled: false,
                  disabledReason: stopReason,
                  disabledAt: new Date(),
                  disabledBy: actorId,
                },
              });
              if (changed.count) await syncDefaultSchedules(tx, [task.id]);
              if (changed.count)
                await tx.taskExecution.create({
                  data: {
                    taskId: task.id,
                    idempotencyKey: `${task.id}:${tick.toISOString()}:missed`,
                    scheduledAt: tick,
                    attempt: 1,
                    trigger: "missed",
                    status: "skipped",
                    finishedAt: now,
                    error: {
                      class: "misfire",
                      message: "overdue tick explicitly discarded by operator",
                      actor: actorId,
                    },
                  },
                });
            });
            return;
          }
          await prisma.$transaction(async (tx) => {
            const changed = await tx.task.updateMany({
              where: { id: task.id, enabled: true, version: task.version, nextRunAt: tick },
              data: { nextRunAt: next },
            });
            if (changed.count) await syncDefaultSchedules(tx, [task.id]);
            if (changed.count)
              await tx.taskExecution.create({
                data: {
                  taskId: task.id,
                  idempotencyKey: `${task.id}:${tick.toISOString()}:missed`,
                  scheduledAt: tick,
                  attempt: 1,
                  trigger: "missed",
                  status: "skipped",
                  finishedAt: now,
                  error: {
                    class: "misfire",
                    message: "overdue ticks coalesced by explicit operator discard",
                    actor: actorId,
                  },
                },
              });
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
