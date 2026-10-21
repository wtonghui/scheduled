# 暂时恢复最初的迁移历史检查

当前 `scripts/migrate-deploy.mjs` 默认使用 `original`，恢复最初的判断：
只查询未标记 rolled_back 的迁移名称，有同名记录就跳过，没有记录才执行迁移文件。
不检查旧记录的成功/失败状态、步骤数、校验和、重复记录或历史文件是否还存在，
不归并记录，也不修改或清除原错误日志。

## 固定权限环境的部署配置

重新构建并部署当前代码的镜像，把原来的 `strict` 显式改成 `original`：

```bash
-e RUN_MIGRATIONS_ON_STARTUP=true \
-e RUN_SEED_ON_STARTUP=true \
-e USE_PRISMA_MIGRATE=false \
-e MIGRATION_HISTORY_MODE=original \
-e MIGRATION_FOREIGN_KEY_MODE=application
```

启动日志应出现 `history_mode=original, foreign_key_mode=application`。
如果部署配置仍明确写着 strict，则仍会调用保留的严格版本，不会被默认值覆盖。

保留的运行适配包括：命名锁防并发迁移，application 模式不创建数据库外键，
新执行附件字段迁移时按字段实际状态添加缺失部分，以及应用显式清理执行记录。
历史名称采用原始的精确匹配，不自动修复多零别名；若标准名称尚无记录，则标准文件视为新迁移。

## 当前选择的具体含义

新 SQL 在本次执行中失败，仍会记录错误并退出，后面的迁移和服务启动不会继续。
但再次启动时，失败迁移已经有记录，original 会跳过它。这也是最初脚本的行为。
该模式只恢复旧启动方式，不证明数据库结构完整，不会补齐被跳过的历史迁移缺失部分。
不要把“启动检查通过”当作字段、索引和关联均已验证成功。

## 保留的严格版本

- Git 备份标签：`migration-checks-backup-20261021`，指向 `4e89818`。
- 镜像及源码保留脚本：`scripts/migrate-deploy-validated.mjs`。
- 现有严格检查、历史定向恢复、重复记录归并和已确认别名处理逻辑保持在该脚本中，原回归测试继续执行。
- 将 `MIGRATION_HISTORY_MODE` 设回 `strict`，默认入口就会委托该脚本；`legacy` 也仍采用该脚本原有的有限兼容策略。

无需清空数据库或迁移记录，也无需丢弃当前严格版本的代码。

## 验证

隔离 MySQL 8 验证了无 REFERENCES 账号的全新安装，CLI 不设置历史模式时默认 original。
随后注入失败、重复、错误校验和、多零别名和缺失文件的历史记录，再次运行成功且原记录不变；
额外的新迁移仍执行，重复运行新增迁移数为 0。已有业务数据保留，显式 strict 仍按保留版本阻断这些错误。
OceanBase 线上环境尚未执行本次验收。
