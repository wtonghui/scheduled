-- 邮件正文列升容量：TEXT(64KB) 被模板插值的超大结果撑爆（P2000），终态+通知同事务
-- 一起失败 → 执行行卡 running。升 MEDIUMTEXT(16MB) 给合法大结果留空间；
-- 渲染层另有字符数钳制兜底（见 notification/service.tsx EMAIL_BODY_MAX_CHARS）。
ALTER TABLE `email_log` MODIFY `html` MEDIUMTEXT NULL;
ALTER TABLE `email_log` MODIFY `text` MEDIUMTEXT NULL;
