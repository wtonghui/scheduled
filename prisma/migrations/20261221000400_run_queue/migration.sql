ALTER TABLE tenant ADD COLUMN run_queue_enabled BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE task_run (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  task_id VARCHAR(191) NOT NULL,
  tenant_id VARCHAR(191) NOT NULL,
  run_key VARCHAR(255) NOT NULL,
  scheduled_at DATETIME(6) NOT NULL,
  `trigger` VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ready',
  attempt INT NOT NULL DEFAULT 1,
  next_attempt_at DATETIME(6) NOT NULL,
  claim_token VARCHAR(36) NULL,
  execution_snapshot LONGBLOB NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  finished_at DATETIME(6) NULL,
  UNIQUE INDEX task_run_run_key_key (run_key),
  INDEX task_run_status_next_attempt_at_idx (status, next_attempt_at),
  INDEX task_run_task_id_status_idx (task_id, status),
  INDEX task_run_tenant_id_status_idx (tenant_id, status),
  INDEX task_run_finished_at_idx (finished_at)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE task_execution ADD COLUMN run_id VARCHAR(36) NULL,
  ADD UNIQUE INDEX task_execution_run_id_attempt_key (run_id, attempt);
ALTER TABLE task_execution_archive ADD COLUMN run_id VARCHAR(36) NULL,
  ADD INDEX task_execution_archive_run_id_idx (run_id);
