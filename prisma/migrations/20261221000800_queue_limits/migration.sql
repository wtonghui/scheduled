ALTER TABLE tenant ADD COLUMN concurrency_limit INT NULL;
ALTER TABLE task ADD COLUMN concurrency_limit INT NULL,
  ADD COLUMN priority INT NOT NULL DEFAULT 0,
  ADD COLUMN business_group VARCHAR(64) NULL;
ALTER TABLE task_run ADD COLUMN downstream_host VARCHAR(255) NULL,
  ADD INDEX task_run_downstream_host_status_idx (downstream_host, status);
CREATE TABLE downstream_limit (
  hostname VARCHAR(255) NOT NULL PRIMARY KEY,
  concurrency_limit INT NOT NULL
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
