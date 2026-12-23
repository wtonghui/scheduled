ALTER TABLE task ADD COLUMN lease_token VARCHAR(36) NULL;
ALTER TABLE task_execution
  ADD COLUMN claim_worker VARCHAR(64) NULL,
  ADD INDEX task_execution_task_id_status_claim_expires_at_idx (task_id, status, claim_expires_at);
ALTER TABLE task_execution_archive ADD COLUMN claim_worker VARCHAR(64) NULL;
