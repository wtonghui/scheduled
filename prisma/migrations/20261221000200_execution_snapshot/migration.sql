ALTER TABLE task_execution ADD COLUMN execution_snapshot LONGBLOB NULL;
ALTER TABLE task_execution_archive ADD COLUMN execution_snapshot LONGBLOB NULL;
