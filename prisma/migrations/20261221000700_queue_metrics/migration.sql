ALTER TABLE task ADD COLUMN consecutive_failures INT NOT NULL DEFAULT 0,
  ADD INDEX task_consecutive_failures_idx (consecutive_failures);
CREATE INDEX task_run_created_at_idx ON task_run (created_at);
CREATE INDEX task_execution_status_created_at_idx ON task_execution (status, created_at);
