ALTER TABLE task ADD COLUMN callback_timeout_ms INT NULL;
ALTER TABLE task_execution
  MODIFY COLUMN status ENUM('pending','running','succeeded','failed','timeout','dead','interrupted','skipped','waiting_callback') NOT NULL DEFAULT 'pending',
  ADD COLUMN callback_job_id VARCHAR(191) NULL,
  ADD COLUMN callback_token_hash CHAR(64) NULL;
ALTER TABLE task_execution_archive ADD COLUMN callback_job_id VARCHAR(191) NULL;
