# 非安全项逐项修复与上线说明

> **2026-12-22 维护说明**　本文记录旧版上线过程。当前发行版按 [README](../README.md#分批启用持久化调度) 分租户启用 Scheduler，通知可切换至独立 Notifier。迁移仅支持 `MIGRATION_FOREIGN_KEY_MODE=application`。下方涉及创建或补齐外键的历史步骤已经失效，请按[无外键升级](../README.md#无外键升级)操作。漏执行默认跳过，可由任务级策略覆盖。业务请求用 `X-Run-Id` 跨尝试去重，`X-Execution-Id` 标识一次尝试。

本次范围为生产审查后的非安全项。原始报告是修复前基线；安全相关开放策略未纳入这批修改。

| 项目 | 实现 |
|---|---|
| 领取持久化 | 计划推进、pending 执行记录、领取标识与配额同事务提交，消除无执行记录的提交空窗 |
| 唯一开跑 | pending 条件更新同时写 started_at，校验领取标识/期限；重复调用跟随已有执行 |
| 总容量 | scheduled、并行重叠、manual/queued 共用一个返回数量预算 |
| 重试恢复 | 上一 attempt 的失败与下一 pending attempt/重试时刻同事务提交；等待时关停保留下一次重试 |
| 迁移失败 | 命名锁互斥；失败/未完成迁移阻断；历史文件缺失和校验和漂移阻断；保留旧版校验和兼容 |
| Worker 监控 | Worker 自己提供 /metrics；readyz 纳入近期 active Worker，领取循环停滞会标 stalled |
| 整定 | 超期与关停中的请求记 interrupted，不宣称业务失败；保留原因；支持操作者核验后确认结果 |
| 重启策略 | 启动只回收/对账，不全局丢弃到期计划；常规领取合并重复调度积压，一次性到期仍领取 |
| 暂停/取消 | 暂停影响未来计划；新增显式取消 pending 操作；已开跑的请求继续跟踪，不声称远端回滚 |
| PATCH | 重复传相同 taskType 不再重建/清空原请求配置 |
| 通知代次 | 完成与失败回写必须匹配此次领取期限；旧发送者不能覆盖新领取状态；Webhook 释放响应体 |
| 关停/发布 | 领取与提交间设置关停屏障；统一排空时间预算；外层 PM2/容器留足宽限；迁移与启动分离 |
| 长期数据 | 归档保存 hard_deadline_at 和领取/重试证据；新增最终保留期限和批量清理 |

**数据库升级**

本次有三份增量迁移：持久化领取字段、missed 停用原因、归档时间索引。发布前备份并独立执行迁移。不要直接只替换应用代码。`prisma generate` 随镜像构建执行。

```bash
./scripts/deploy.sh --image=scheduled:<本次版本> --env=.env.production --port=8080
```

部署脚本会先构建指定版本镜像，再单独运行迁移和 seed，成功后替换应用并等待 readyz；不再仅凭 Web 存活就输出部署成功。`--no-build` 使用已经存在的镜像，不会再次构建。

entrypoint 默认只启动服务。旧的“容器启动顺便迁移/seed”流程仅在明确设置 `RUN_MIGRATIONS_ON_STARTUP=true` / `RUN_SEED_ON_STARTUP=true` 时启用。直接执行 compose up 的首次安装需先手动迁移和 seed。

迁移器使用 GET_LOCK。MySQL 8 已实测；OceanBase 需采用支持该函数的版本并在实际环境验证。OceanBase 官方列出从 4.3.1 引入这些命名锁函数：[4.3.1 发布说明](https://docs.oceanbase.com/oceanbase-database/V4.4.2-oceanbase-4.3.1-ce)。旧版本不会自动降级为无锁执行。

发现失败迁移时，先检查 `_prisma_migrations.logs` 与实际表结构。DDL 可能部分生效；修复/回滚实际结构后再显式处理迁移历史。不要通过删除失败记录后盲目重启绕过。

**旧版初始化迁移的外键权限错误**

初始化外键、Token 归属外键及重复附件字段的完整定向恢复步骤见
[三条历史迁移错误恢复](migration-recovery-2026-10-21.md)。这些恢复需要严格模式；兼容模式仅用于保持旧启动行为。
账号权限固定且没有 REFERENCES 时，使用 `MIGRATION_FOREIGN_KEY_MODE=application`、
`MIGRATION_HISTORY_MODE=strict`，由应用维护关联，不需要授权；不要切换为 legacy 来代替结构恢复。

如需保持旧部署“有历史记录就跳过，未记录的新迁移照常执行”的行为，可显式设置：

```dotenv
RUN_MIGRATIONS_ON_STARTUP=true
RUN_SEED_ON_STARTUP=true
USE_PRISMA_MIGRATE=false
MIGRATION_HISTORY_MODE=legacy
```

`MIGRATION_HISTORY_MODE` 默认 `strict`，仅作用于 JS 迁移脚本。`legacy` 仅兼容旧版 JS
脚本特有校验和匹配、且 `finished_at` 非空的失败历史记录，涵盖初始化、owner_token 等迁移。
该模式会输出警告、保留原历史记录，不自动补外键或修改已有数据；它不会确认数据库结构完整。
缺失字段、索引或外键可能仍影响业务行为，需单独安排核验。此模式不跳过新迁移：
没有历史记录的迁移仍执行，执行错误仍阻止启动，新版脚本产生的未完成/失败记录也仍阻止启动。
历史 SQL 校验和不一致、文件缺失以及未结束的旧迁移同样不放行。
如果选择补齐外键和修复历史，恢复 `MIGRATION_HISTORY_MODE=strict` 并使用具备权限的迁移账号。

旧版 JS 迁移器会在失败时也填写 `finished_at`，下一次启动跳过已有记录。升级后可能因此暴露
`20260820072048_init` 的历史 `REFERENCES command denied to user ...` 错误。
修复版只对该初始化迁移、旧版校验和、已结束且零步骤的外键权限错误启用自动恢复：
先校验全部迁移文件的校验和和历史记录，再检查初始化表的基础列与已有外键定义，
仅补建缺失外键，不重放 CREATE TABLE，不删除数据。所有外键验证通过后，在同一事务内将
原失败记录标记为已处理（`rolled_back_at`）并新增成功记录，保留原始错误供审计。
中途失败时已添加的外键可能保留；重新运行会跳过它们，原迁移记录仍保持失败状态。
其他迁移失败、字段缺失、同名外键定义不符或校验和不符仍然阻止部署。

迁移账号必须有 REFERENCES 权限。若仍缺权限，由数据库管理员对**实际业务库**授权，
或用具备权限的专用迁移账号单独运行迁移；应用运行账号可以保持原权限。
以下授权中的库名必须替换为实际库名，账号需与错误中显示的一致：

```sql
GRANT REFERENCES ON `实际库名`.* TO 'hxagent'@'%';
```

授权后重新执行原部署流程，迁移器会尝试恢复，不需要删除历史记录或重建数据库。
若已有数据违反外键约束，需先处理相应孤儿数据，脚本不会自行删除数据。
代码修复不会授予数据库权限，也不能保证未授权账号能够完成恢复。
已完成且无错误日志的基线迁移允许 `applied_steps_count=0`；该弃用计数不再被用作成功与否的判据。

2026-10-21 已在隔离 MySQL 8 验证：缺少 REFERENCES 时保持原失败记录；授权后补建 7 个
初始化外键并完成后续全部迁移，已有租户数据与原错误日志保留；重复部署新增迁移数为 0。
OceanBase 实际环境尚需验证。迁移脚本回归测试覆盖了部分恢复后重试、外键定义冲突、
最终校验失败、历史记录事务回滚和驱动返回大写元数据字段名的情况。

**运行与整定**

- Worker `/metrics` 默认监听 127.0.0.1:9464；生产 Compose 在容器网络开放 9464。每个 Worker 容器单独抓取，不能把 Web 注册表当成 Worker 数据。
- Prometheus 示例位于 `deploy/prometheus.yml` 与 `deploy/scheduled-alerts.yml`，需要接入实际监控网络和告警接收器；仅提交文件不会使告警自动送达。
- `/api/v1/readyz` 现在验证数据库、邮件和近期正常调度的 Worker；`/healthz` 仍只表示 Web 存活。
- interrupted 表示业务结果未知。先按 executionId 核验下游流水，再在任务详情确认“核验成功/核验失败”，或调用 `POST /api/v1/executions/:id/resolve`，body 为 `{ "status": "succeeded", "note": "核验依据" }`。确认会留操作者与原始错误审计，不重发 HTTP 或业务通知。
- 显式取消：`POST /api/v1/tasks/:id/cancel-pending`，返回取消条数；界面也有“取消待执行”。暂停未来触发与取消已有 pending 是两个操作。
- 后续调度规则调整：启动恢复不直接推进计划，由正常领取循环统一判断迟到。未入队计划超过 `WORKER_MISFIRE_GRACE_MS`（默认 30 秒）自动跳过并推进未来触发；一次性任务停用为 missed，留下 missed/skipped 审计，不消耗配额。已有 pending、排队、重试和运行中的执行保留。`npx tsx scripts/discard-missed.ts --discard-overdue` 仍为显式维护工具，不要加进每个副本启动流程。
- HTTP 和通知跨网络调用仍可能发生“对方成功、本地未知”。接收方应按逻辑事件/执行 ID 去重；本次修复不承诺分布式副作用恰好一次。

**配置与数据保留**

- `RETENTION_DAYS`：活表终态保留，默认 90 天。
- `ARCHIVE_RETENTION_DAYS`：从原始 created_at 计算的最终保留，默认 365 天，实际不会短于活表保留。维护轮次批量删除超期归档。这是新增的生产数据清理策略，上线前按业务审计要求配置。
- 未终态和通知死信不自动清除，避免丢失补发机会。死信应设值班处理时限，先排查后 redrive；长期未处理会持续触发告警。
- `SHUTDOWN_GRACE_MS` 上限 45 秒；PM2 至少等待 60 秒，生产 Compose 默认 90 秒，保证外层不提前切断应用排空。

应用回滚示例：`./scripts/deploy.sh --image=scheduled:<已验证旧版本> --no-build --skip-migrate`。仅在已验证旧应用兼容当前新增 schema 时使用；回滚镜像不会撤销 schema 和已清理的数据。回滚前记录当前镜像版本，并保留数据库备份。

**验证入口**

```bash
# 仅允许本机回环地址且库名以 _test 或 _audit 结尾。
# runner 覆盖测试密钥与外部服务配置，强制 json 邮件，不继承业务数据库。
node scripts/test-isolated.mjs 'mysql://audit:<测试密码>@127.0.0.1:<测试端口>/scheduled_test?connectionLimit=25&timezone=Z' tests/unit tests/integration tests/contract --coverage
npm run test:runtime
npx tsc --noEmit --incremental false
docker build -t scheduled:<验收版本> .
```

现有集成测试存在全局领取/对账操作，因此 runner 强制文件顺序执行。新增 CI 使用专用 MySQL 服务运行上述回归并构建应用。真实容量、外部 SMTP、生产库恢复演练与网关配置仍需在目标环境验收；没有据此宣称已达到生产高可用。

本次本机验收：50 个测试文件、470 个测试全部通过；配置统计范围内的行/语句覆盖率 85.67%、分支 80.38%、函数 90.07%。主应用类型检查通过。覆盖率沿用仓库的排除配置，不能当作所有 UI、入口和 TSX 文件的全量覆盖率。

生产镜像在 Node 22.23.1 下完成构建及实际启动验收。临时容器中的 readyz、一次性任务恰好发起一次、配额计数、真实 Worker 指标、取消 pending、人工确认结果均通过实际 HTTP API 冒烟。Compose 配置、部署 Bash 与迁移脚本语法检查通过；三个新增基础模块的 lint 通过。验收脚本为 `scripts/verify-production-smoke.mjs`，只允许测试/审计库。既有全仓 lint 基线问题未在本次批量清理。
