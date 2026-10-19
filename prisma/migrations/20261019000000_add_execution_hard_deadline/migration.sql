-- 对账判死硬期限（生产级对账方案）：执行行自带"物理上不可能还活着"的期限，
-- claim/开跑时由 DB 时钟写定；对账只认超界（hard_deadline_at < NOW(3) → 必为孤儿），
-- 不再依赖租约/心跳名单这类代理存活证据（构造性零误杀）。
ALTER TABLE `task_execution`
  ADD COLUMN `hard_deadline_at` DATETIME(6) NULL,
  ADD INDEX `task_execution_status_hard_deadline_at_idx`(`status`, `hard_deadline_at`);

-- 归档表同列（对账只看活表；归档列同步仅为保持搬运一致）。
ALTER TABLE `task_execution_archive`
  ADD COLUMN `hard_deadline_at` DATETIME(6) NULL;
