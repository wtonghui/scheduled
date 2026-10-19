-- 附件展示名：渲染时点解出（上游 fileName 优先、URL 最后一段兜底）落库，
-- 中继投递（内联 Buffer / href 直链）统一用它，不再各自从 URL 推名。
ALTER TABLE `email_log`
  ADD COLUMN `attachment_filename` VARCHAR(191) NULL;

-- 归档表同列（邮件归档在 sent 后搬运，展示名与 URL 同生命周期）
ALTER TABLE `email_log_archive`
  ADD COLUMN `attachment_filename` VARCHAR(191) NULL;
