# 三条历史迁移错误的恢复

当前部署入口已按要求暂时恢复默认 `original` 检查；本文件描述的严格恢复版本仍保留。
旧方式启动和备份位置见 [恢复最初检查逻辑](migration-original-mode-2026-10-21.md)。
需要本文件的结构验证和历史恢复时，必须明确设置 `MIGRATION_HISTORY_MODE=strict`。

适用日志：初始化迁移的 `REFERENCES ... tenant`、任务归属迁移的
`REFERENCES ... api_token/apitoken`、附件迁移的 `Duplicate column name 'attachment_filename'`。
修复代码不代表线上数据库已经恢复；需要在目标数据库执行下面的迁移步骤。

## 固定权限，不允许 REFERENCES 时

使用包含最新修复的镜像，并在原启动配置中设置：

```dotenv
RUN_MIGRATIONS_ON_STARTUP=true
RUN_SEED_ON_STARTUP=true
USE_PRISMA_MIGRATE=false
MIGRATION_HISTORY_MODE=strict
MIGRATION_FOREIGN_KEY_MODE=application
```

此模式不申请额外权限，不执行创建数据库外键的语句，不删除已经存在的外键。
字段、索引、附件字段和新迁移仍正常执行，历史 SQL 文件及其校验和不修改。
三条已知失败会核对所需字段、索引和现有数据关联，按“应用维护关联”策略解决历史记录。
恢复成功不表示数据库已补建外键，原错误记录仍保留供审计。
`legacy` 只跳过部分历史，不能替代这个模式；这里保持 `strict`。

应用删除任务时显式清理通知和执行记录，不依赖 ON DELETE CASCADE；删除前锁定任务及执行行，
防止同时开跑的执行被删除。直接创建或重试执行前检查并锁定父任务，父任务不存在则拒绝写入。
应用没有硬删除租户和 Token 的业务入口。手工 SQL 或外部程序写入不受这些应用检查保护，
运维不能把应用维护关联等同于数据库外键约束。

全新安装同样支持该模式；迁移器仅识别当前独立的 ADD CONSTRAINT FOREIGN KEY 语句，
未来出现未支持的内联外键 SQL 会拒绝部署，避免静默漏执行其他 DDL。
模式默认仍为 `database`。使用 `application` 完成后，不要直接切回 `database` 并认为外键会补建：
成功迁移不会重跑，需要单独安排关联核验和补建外键的前向迁移。

以下 REFERENCES 授权步骤仅适用于可以使用数据库外键的环境；固定权限环境不需要执行。

## 附件迁移名称多一个零、同名多条有效记录

已确认旧数据库可能使用 `202610191000000_add_email_attachment_filename`，而项目文件名为
`20261019100000_add_email_attachment_filename`。修复仅识别这个明确别名，不对任意日期或名称做模糊匹配。

迁移器将该别名和标准名的记录分组，逐条验证 SQL 校验和（兼容旧 JS 和当前算法）。
若记录来自同一份 SQL 且状态为已成功或已支持的失败，会核对活表与归档表附件字段，
只补缺失字段。在同一历史事务中将整组旧记录标为已处理，再写入一条标准名的成功记录。
原记录的名称、时间和错误日志保留，不删业务数据，也不重放已经完成的建表/回填。
初始化和归属迁移的重复尝试同样只在已支持的状态和结构验证通过时归并。

`rolled_back_at` 在这里表示旧尝试被新的成功记录取代，不表示已经执行的业务 DDL 被撤销。
任意一条校验和冲突、未知失败、字段定义冲突都会阻止归并；历史事务写入失败会回滚整个归并。
DDL 可能先于历史事务完成，重试时会识别已补字段，避免重复加列。
日志会出现 `reconciling ... verified history record(s)`，之后输出 `recovered`。
环境变量沿用上面的五项，不需要切换到 legacy，不需要清空迁移表。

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
固定权限环境在命令中再加 `-e MIGRATION_FOREIGN_KEY_MODE=application`。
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

固定权限模式另在隔离 MySQL 8 使用与用户清单相同、不含 REFERENCES 的账号完成验证：
全新数据库的全部迁移成功且物理外键数为 0；同时存在三条历史错误的另一数据库完成恢复，
保留三条原错误记录，重复执行无新增迁移。此账号运行任务 CRUD、执行器、执行可靠性及
应用关联清理共 46 项集成测试通过，涵盖无级联外键下删除任务和拒绝已删除任务的新执行。

附件历史归并另在隔离 MySQL 8、无 REFERENCES 的账号下验证：同时存在两条多零别名失败记录
和一条标准名成功记录；校验和冲突时不执行字段 DDL；模拟新增成功记录失败时，三条原记录的
有效状态完整回滚。恢复后保留原名称、错误日志和原有附件数据，补齐归档字段，后续新迁移执行成功，
再次部署新增迁移数为 0。OceanBase 实际环境尚待部署验证。
