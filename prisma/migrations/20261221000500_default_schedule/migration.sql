CREATE TABLE task_schedule (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  task_id VARCHAR(191) NOT NULL,
  tenant_id VARCHAR(191) NOT NULL,
  version INT NOT NULL,
  enabled BOOLEAN NOT NULL,
  cron VARCHAR(64) NULL,
  schedule_interval_seconds INT NULL,
  run_at DATETIME(6) NULL,
  timezone VARCHAR(64) NOT NULL,
  starts_at DATETIME(6) NULL,
  ends_at DATETIME(6) NULL,
  skip_holidays BOOLEAN NOT NULL,
  holiday_policy VARCHAR(16) NOT NULL,
  overlap_policy VARCHAR(16) NOT NULL,
  max_runs INT NULL,
  consumed_runs INT NOT NULL,
  next_run_at DATETIME(6) NULL,
  INDEX task_schedule_task_id_idx (task_id),
  INDEX task_schedule_enabled_next_run_at_idx (enabled, next_run_at),
  INDEX task_schedule_tenant_id_enabled_idx (tenant_id, enabled)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO task_schedule (id, task_id, tenant_id, version, enabled, cron,
    schedule_interval_seconds, run_at, timezone, starts_at,
    ends_at, skip_holidays, holiday_policy, overlap_policy,
    max_runs, consumed_runs, next_run_at)
SELECT id, id, tenant_id, version, enabled, cron,
    schedule_interval_seconds, run_at, timezone, starts_at,
    ends_at, skip_holidays, holiday_policy, overlap_policy,
    max_runs, consumed_runs, next_run_at FROM task;
ALTER TABLE task_run ADD COLUMN schedule_id VARCHAR(191) NULL,
  ADD INDEX task_run_schedule_id_scheduled_at_idx (schedule_id, scheduled_at);
UPDATE task_run SET schedule_id=task_id WHERE `trigger` <> 'manual';
