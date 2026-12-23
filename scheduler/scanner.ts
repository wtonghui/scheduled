import { prisma } from "../src/lib/db";
import { type DueRow, EXECUTION_COLUMNS, toTaskDefinition } from "./due-task";
import { loadFieldAliasesForTokens } from "../src/modules/field-alias/service";
import { createPool } from "../src/lib/concurrency";
import { planDueRow } from "./planner";
import { handleMisfire } from "./misfire";
import { freezeExecution, downstreamHost } from "../src/modules/run/snapshot";

/** Scheduler 只推进计划和入队。每个计划一笔短事务，不在事务中查询节假日。 */
export async function enqueueDueRuns(schedulerId: string, limit: number): Promise<number> {
  const rows = await prisma.$queryRaw<DueRow[]>`
    SELECT t.id, t.tenant_id AS tenantId, t.version, s.cron, s.run_at AS runAt,
      s.schedule_interval_seconds AS scheduleIntervalSeconds, s.timezone, s.overlap_policy AS overlapPolicy,
      s.ends_at AS endsAt, s.max_runs AS maxRuns, s.consumed_runs AS consumedRuns, s.next_run_at AS nextRunAt,
      s.skip_holidays AS skipHolidays, s.holiday_policy AS holidayPolicy, ${EXECUTION_COLUMNS}
    FROM task_schedule s JOIN task t ON t.id=s.task_id AND t.tenant_id=s.tenant_id
    WHERE s.id=t.id AND s.enabled=1 AND t.enabled=1 AND s.version=t.version AND s.next_run_at<=NOW(3)
      AND EXISTS (SELECT 1 FROM tenant WHERE tenant.id=t.tenant_id AND run_queue_enabled=1)
    ORDER BY s.next_run_at, s.id LIMIT ${limit}`;
  if (!rows.length) return 0;
  const [clock] = await prisma.$queryRaw<{ now: Date }[]>`SELECT NOW(3) AS now`;
  if (!clock) throw new Error("database clock unavailable");
  const aliases = await loadFieldAliasesForTokens([...new Set(rows.map((r) => r.ownerTokenId))]);
  const pool = createPool(6);
  await Promise.all(rows.map((row) => pool.run(async () => {
    row.fieldAliases = aliases.get(row.ownerTokenId) ?? [];
    const plan = await planDueRow(row, clock.now);
    const { tick, advanceTo, stopReason } = plan;
    await prisma.$transaction(async (tx) => {
      const [current] = await tx.$queryRaw<{ busy: number; consumed: number }[]>`
        SELECT IF(claimed_until > NOW(3),1,0) AS busy, consumed_runs AS consumed
        FROM task WHERE id=${row.id} AND tenant_id=${row.tenantId} AND enabled=1
          AND version=${row.version} AND next_run_at=${tick}
          AND EXISTS (SELECT 1 FROM tenant WHERE tenant.id=task.tenant_id AND run_queue_enabled=1)
        FOR UPDATE`;
      if (!current || Number(current.consumed) !== Number(row.consumedRuns)) return;
      const advanced = await tx.taskSchedule.updateMany({
        where: { id: row.id, taskId: row.id, tenantId: row.tenantId, enabled: true,
          nextRunAt: tick, version: row.version, consumedRuns: Number(current.consumed) },
        data: { nextRunAt: advanceTo, enabled: !!advanceTo },
      });
      if (!advanced.count) return;
      if (plan.action === "misfire") return handleMisfire(tx, plan, schedulerId, clock.now, true);
      await tx.task.update({ where: { id: row.id }, data: {
        nextRunAt: advanceTo, enabled: !!advanceTo,
        disabledReason: advanceTo ? null : stopReason,
        disabledAt: advanceTo ? null : clock.now, disabledBy: advanceTo ? null : schedulerId,
      } });
      if (plan.action === "disable") return;
      const busy = row.overlapPolicy !== "run" && (Number(current.busy) || await tx.taskRun.findFirst({
        where: { taskId: row.id, trigger: { not: "manual" }, status: { in: ["ready","running","retry_wait","waiting_callback"] } },
        select: { id: true },
      }) || await tx.taskExecution.findFirst({
        where: { taskId: row.id, runId: null, trigger: { not: "manual" }, status: { in: ["pending", "running", "waiting_callback"] } },
        select: { id: true },
      }));
      const runKey = `${row.id}:${tick.toISOString()}`;
      if (busy && row.overlapPolicy === "skip") {
        await tx.taskExecution.create({ data: {
          taskId: row.id, idempotencyKey: runKey + ":skipped", scheduledAt: tick, attempt: 1,
          trigger: "skipped", status: "skipped", finishedAt: clock.now, systemUserId: row.systemUserId,
          error: { class: "overlap", message: "previous scheduled run still active" },
        } });
        return;
      }
      const trigger = busy ? "queued" : "scheduled";
      const replaced = busy ? await tx.taskRun.updateMany({
        where: { taskId: row.id, trigger: "queued", status: "ready", scheduledAt: { lt: tick } },
        data: { status: "skipped", trigger: "coalesced", finishedAt: clock.now },
      }) : { count: 0 };
      const definition = toTaskDefinition(row);
      await tx.taskRun.create({ data: {
        runKey, taskId: row.id, scheduleId: row.id, tenantId: row.tenantId, trigger, scheduledAt: tick,
        nextAttemptAt: tick, executionSnapshot: freezeExecution(definition), downstreamHost: downstreamHost(definition),
      } });
      const data = { consumedRuns: { increment: 1 - replaced.count } };
      await tx.taskSchedule.update({ where: { id: row.id }, data, select: { id: true } });
      await tx.task.update({ where: { id: row.id }, data, select: { id: true } });
    });
  })));
  return rows.length;
}
