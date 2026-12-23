import { Prisma } from "@prisma/client";

// 迁移期默认计划沿用 task.id。调用者在同一事务中已锁定并写入 task。
export async function syncDefaultSchedules(tx: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return;
  await tx.$executeRaw`INSERT INTO task_schedule (id, task_id, tenant_id, version, enabled, cron,
    schedule_interval_seconds, run_at, timezone, starts_at,
    ends_at, skip_holidays, holiday_policy, overlap_policy,
    max_runs, consumed_runs, next_run_at)
    SELECT id, id, tenant_id, version, enabled, cron,
    schedule_interval_seconds, run_at, timezone, starts_at,
    ends_at, skip_holidays, holiday_policy, overlap_policy,
    max_runs, consumed_runs, next_run_at
    FROM task WHERE id IN (${Prisma.join(ids)})
    ON DUPLICATE KEY UPDATE
    version=VALUES(version), enabled=VALUES(enabled), cron=VALUES(cron), schedule_interval_seconds=VALUES(schedule_interval_seconds),
    run_at=VALUES(run_at), timezone=VALUES(timezone), starts_at=VALUES(starts_at), ends_at=VALUES(ends_at),
    skip_holidays=VALUES(skip_holidays), holiday_policy=VALUES(holiday_policy), overlap_policy=VALUES(overlap_policy), max_runs=VALUES(max_runs),
    consumed_runs=VALUES(consumed_runs), next_run_at=VALUES(next_run_at)`;
}
