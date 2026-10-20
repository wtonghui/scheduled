ALTER TABLE `task_execution`
  ADD COLUMN `claim_token` VARCHAR(36) NULL,
  ADD COLUMN `claim_expires_at` DATETIME(6) NULL,
  ADD COLUMN `next_attempt_at` DATETIME(6) NULL,
  ADD INDEX `task_execution_pending_claim_idx` (`status`, `next_attempt_at`, `claim_expires_at`);

ALTER TABLE `task_execution_archive`
  ADD COLUMN `claim_token` VARCHAR(36) NULL,
  ADD COLUMN `claim_expires_at` DATETIME(6) NULL,
  ADD COLUMN `next_attempt_at` DATETIME(6) NULL;
