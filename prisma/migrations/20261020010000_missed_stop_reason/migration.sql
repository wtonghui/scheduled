ALTER TABLE `task` MODIFY COLUMN `disabled_reason`
  ENUM('manual', 'run_once_done', 'ends_at', 'max_runs', 'no_future_schedule', 'unknown', 'missed') NULL;
