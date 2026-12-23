ALTER TABLE task
  ADD COLUMN misfire_policy VARCHAR(16) NOT NULL DEFAULT 'skip',
  ADD COLUMN misfire_grace_ms INT NULL;
ALTER TABLE task_run
  ADD COLUMN reviewed_at DATETIME(6) NULL,
  ADD COLUMN reviewed_by VARCHAR(191) NULL;
