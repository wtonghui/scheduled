ALTER TABLE task ADD COLUMN retry_unknown_result BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE task_execution
  ADD COLUMN logical_run_id VARCHAR(36) NULL,
  ADD INDEX task_execution_logical_run_id_attempt_idx (logical_run_id, attempt);
ALTER TABLE task_execution_archive ADD COLUMN logical_run_id VARCHAR(36) NULL;
