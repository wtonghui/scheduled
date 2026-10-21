-- Task lifecycle events have no execution. Keep existing execution deliveries intact.
ALTER TABLE `webhook_delivery`
  MODIFY `run_id` VARCHAR(255) NULL,
  ADD COLUMN `event_id` VARCHAR(191) NULL,
  ADD COLUMN `task_id` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `webhook_delivery_event_id_key` (`event_id`),
  ADD INDEX `webhook_delivery_task_id_idx` (`task_id`);

ALTER TABLE `webhook_delivery_archive`
  MODIFY `run_id` VARCHAR(255) NULL,
  ADD COLUMN `event_id` VARCHAR(191) NULL;
