# OceanBase 启动迁移兼容性

## 本次修复

OceanBase 4.2.1.8 / 4.2.5.2 环境报告 `FUNCTION GET_LOCK does not exist`。
原迁移脚本在读取迁移历史前就申请 MySQL 命名锁，因此新库、旧库以及三个历史模式都会失败。

两个迁移入口现在共用 `scripts/migration-lock.mjs`：

- 支持 `GET_LOCK` 的数据库继续使用原命名锁，与已经使用该锁的部署保持互斥。
- 只有服务器明确报告 `GET_LOCK` 函数不存在时，才切换到事务行锁；权限错误、连接错误和锁竞争不会被当作兼容问题忽略。
- 自动创建 `_scheduled_migration_lock` 表，使用独立连接锁住其中的固定行；业务迁移连接上的 DDL 隐式提交不会释放该锁。
- OceanBase 只调整锁连接的 Session 超时，不修改 Global 配置，不需要额外管理员权限。获取锁最多等待约 30 秒，持锁事务上限为 24 小时。
- 每 5 秒在同一事务中检查锁；锁连接断开或事务失效就中止迁移连接。正常结束或迁移失败都会回滚并关闭锁连接。进程退出后数据库释放事务锁，表内固定行保留，不代表锁仍被持有。

不增加部署环境变量。锁表需要现有的 CREATE、INSERT、SELECT 权限；迁移本身仍按各条 SQL 需要 ALTER、INDEX 等权限。无需 REFERENCES 来使用锁。

真实 OceanBase CE 4.2.1.8 验证还发现 `utf8mb4_unicode_ci` 不受支持。现在建表前通过 `SHOW COLLATION` 探测，优先沿用 `utf8mb4_unicode_ci`，否则使用已确认可用的 `utf8mb4_general_ci`。两者都不可用时，在写入迁移历史前退出。

替换仅作用于实际执行 SQL 中的排序规则声明，覆盖迁移历史表和迁移创建的新表；不修改已有表、原迁移文件或原文件 checksum 算法。这两种排序规则的字符比较细节存在区别，新增表采用当前服务器支持的规则，不能视为完全等价的排序实现。

## 部署配置

OceanBase 固定权限、由应用维护关联的环境使用：

```text
RUN_MIGRATIONS_ON_STARTUP=true
RUN_SEED_ON_STARTUP=true
USE_PRISMA_MIGRATE=false
MIGRATION_HISTORY_MODE=original
MIGRATION_FOREIGN_KEY_MODE=application
```

全新数据库也可选择 `MIGRATION_HISTORY_MODE=strict`。已有异常历史的数据库仍需先核对实际结构和历史记录；本次修复不会覆盖 checksum、清除错误日志、自动猜测迁移别名或把失败迁移标记成功。

Kubernetes 中迁移失败仍会使入口脚本退出，并由 Pod 重启策略决定是否重启。不能通过忽略错误，让服务在迁移未完成时启动。

升级时确保所有执行迁移的实例都使用本次修复后的镜像；旧镜像中的无锁迁移器无法参与新的互斥机制。

## 可重复验证

本次实际验证结果：

- OceanBase CE `5.7.25-OceanBase_CE-v4.2.1.8`，Node `22.23.1`：三个模式分别完成全部 22 个迁移，再运行均为 0；测试账号没有 REFERENCES；并发 DDL 只执行一次；终止锁连接后可重新获取锁。
- MySQL `8.0.46`，Node `22.23.1`：相同的完整安装、重复运行、并发和断线测试全部通过；排序规则继续使用 `utf8mb4_unicode_ci`。
- 单元测试 369 项通过；新增锁与排序规则模块行覆盖率均为 100%，合计分支覆盖率为 86.44%；TypeScript 检查通过。
- OceanBase 4.2.5.2 依据相同能力探测适配，尚未对该版本执行本次实库验证；未连接生产数据库。

单元回归：

```sh
npx vitest run tests/unit
```

真实数据库验证脚本只读取显式传入的测试服务器地址，不读取项目 `.env` 或 `DATABASE_URL`：

```sh
MIGRATION_COMPAT_ADMIN_URL='mysql://测试管理员:密码@测试服务器:端口' node scripts/test-migration-compat.mjs
```

仅对临时测试服务器执行。脚本创建随机命名的测试库和没有 REFERENCES 的测试账号，检查三个历史模式的完整安装、重复运行、并发 DDL 和锁连接中断；结束后清理自己创建的库与账号。MySQL 上会模拟函数缺失，但行锁、DDL 和历史操作均使用真实数据库执行。

兼容依据：

- [OceanBase 4.2.5 SELECT FOR UPDATE](https://www.oceanbase.com/docs/common-oceanbase-database-cn-1000000001500356)
- [OceanBase 4.2.5 事务控制与 DDL 隐式提交](https://www.oceanbase.com/docs/common-oceanbase-database-cn-1000000001503516)
- [OceanBase 4.2.1 事务锁等待超时](https://docs.oceanbase.com/oceanbase-database/V4.2.1-ob_trx_lock_timeout-global)

