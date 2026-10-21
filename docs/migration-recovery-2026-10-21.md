# 三条历史迁移错误的恢复

适用日志：初始化迁移的 `REFERENCES ... tenant`、任务归属迁移的
`REFERENCES ... api_token/apitoken`、附件迁移的 `Duplicate column name 'attachment_filename'`。
修复代码不代表线上数据库已经恢复；需要在目标数据库执行下面的迁移步骤。

## 1. 数据库管理员补足迁移权限

先保留数据库备份。将下面的库名替换为实际业务库名，账号与错误中的账号保持一致：

```sql
GRANT REFERENCES ON `实际库名`.* TO 'hxagent'@'%';
```

也可以用已具备权限的专用迁移账号执行后面的恢复命令；此时仅迁移容器使用该账号，
应用运行账号保持原值。不要把数据库管理员密码写入镜像。

## 2. 使用修复版本执行严格迁移

重新构建并上传包含修复代码的镜像。下面用 `scheduled:repair-three-logs` 代表该镜像。
Docker `--env-file` 文件需使用无外围引号的 `KEY=value` 格式，沿用原加密密钥和实际连接信息。

```bash
docker run --rm \
  --env-file /opt/scheduled/.env.docker \
  -e MIGRATION_HISTORY_MODE=strict \
  --entrypoint node \
  scheduled:repair-three-logs \
  scripts/migrate-deploy.mjs
```

必须使用 `strict`；`legacy` 只跳过部分旧错误，不会执行这些恢复。
OceanBase 使用这个 JS 脚本，不需要切换为 Prisma Rust 迁移引擎。

恢复过程：

- 初始化：检查基础列和已有外键，只补建缺失外键，不重建已有表。
- Token 归属：确认 `owner_token_id` 是非空 VARCHAR(191)，校验 Token 存在且属于同一租户，
  验证或补齐索引和外键。不会重新运行原迁移的全表回填，不改变已有任务归属。
- 附件：分别检查 `email_log` 和 `email_log_archive`；已有可空 VARCHAR(191) 列直接保留，
  只给缺失列的表添加字段。两表定义都验证通过后才解决历史记录。
- 历史：保留原错误记录，将其标为已处理（`rolled_back_at`），另写成功记录。
  结构修复失败时不写成功历史；已经成功的 DDL 会在重试时被识别和保留。

如果任务归属存在空值、无效 Token、跨租户引用，或已有字段/索引定义不符，恢复会停止，
不会擅自更改任务归属、缩短字段或删除业务数据。根据实际业务归属修正数据后再运行。
仅匹配上述迁移名称和对应错误的记录会启用定向恢复；其他错误仍须独立排查。

## 3. 核对恢复结果再启动应用

以下查询用于查看尚未解决的错误，不能只看所有非空 `logs`，因为原日志会保留供审计：

```sql
SELECT migration_name, finished_at, rolled_back_at, logs
FROM `_prisma_migrations`
WHERE rolled_back_at IS NULL
  AND (finished_at IS NULL OR (logs IS NOT NULL AND logs <> ''))
ORDER BY started_at;
```

期望这三条失败记录不再出现在结果里。确认迁移命令成功后，用原环境配置启动修复版应用，
再检查 `/api/v1/readyz`。应用下一次启动读取的是新增成功记录，不会重复补建这些结构。

## 验收证据

在隔离 MySQL 8 同时复现三条错误，使用无 REFERENCES 权限的账号验证恢复被阻止且三条原记录不变；
授权后一次执行恢复 7 个初始化外键、1 个归属外键和归档表附件字段。
已有任务仍归原 Token，两个附件字段均为可空 VARCHAR(191)，三条原错误记录保留供审计；
再次执行新增迁移数为 0。OceanBase 实际环境尚未执行此验收。
