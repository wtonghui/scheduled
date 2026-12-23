-- 附件名需容纳完整邮件标题和扩展名，归档时保留原值。
ALTER TABLE `email_log` MODIFY COLUMN `attachment_filename` TEXT NULL;
ALTER TABLE `email_log_archive` MODIFY COLUMN `attachment_filename` TEXT NULL;
