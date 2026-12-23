# Scheduled — 定时任务管理器

调度即服务：运维/外部用户通过 REST API 或 Web 控制台定义定时任务（cron 或固定间隔），到点时平台向调用方 URL 发起 HTTP 请求，任务终态发送邮件 + Webhook 回调。生产级：多租户隔离、恰好一次领取、幂等通知、SSRF 防护、敏感负载加密、可观测。

## 架构

- **Web**（Next.js 16 App Router，`src/app`）：REST API `/api/v1/*` + 控制台 Web UI。
- **Scheduler** 在启用队列的租户中读取到期计划，锁定任务，复核开关、启用状态、版本、计划时间和配额，在同一事务推进默认计划并创建 Run。
- **Worker** 轮转消费 Run 和旧路径候选。领取 Run 时在短事务中复核资源限额及可执行状态、预占名额、创建或接管 Attempt。旧路径用版本、计划时间和租约条件更新。执行前再次检查领取标识及期限，开跑时记录生效配置版本。终态与 Outbox 在同一事务提交。
- **DB** 使用 MySQL 8 或 OceanBase MySQL 模式，Prisma 7 配合 `@prisma/adapter-mariadb`。调度链路为 `task → task_schedule → task_run → task_execution`，所有关联由应用维护。

### 代码目录

```text
src/
├── app/              # Next.js 控制台与 REST API
├── modules/
│   ├── task/         # 任务定义与管理
│   ├── schedule/     # 默认计划同步与漏执行审核
│   ├── run/          # Run 队列、快照与查询
│   ├── attempt/      # 执行尝试、重试与结果持久化
│   ├── callback/     # 异步执行回调
│   ├── audit/        # 任务版本和操作历史
│   └── notification/ # 通知模板与投递记录
├── executors/        # HTTP、noop 与执行器注册
└── lib/              # 数据库连接、配置、日志和指标等公共设施
scheduler/            # 扫描到期计划、计算执行时间、处理漏执行
worker/               # 轮询领取、并发执行与租约续期
notifier/             # 消费邮件和 Webhook outbox
prisma/               # 数据模型与迁移
```

Scheduler、Worker 和 Notifier 各自从所在目录的 `index.ts` 启动。同步调用和异步提交共用 HTTP 执行器，由 `callbackTimeoutMs` 决定是否等待回调。旧版领取逻辑集中在 `worker/legacy-claim.ts`，供尚未切换到 Run 队列的租户使用。设计目标见 [架构设计](docs/架构设计.md)。

## 生产发布

单机 Compose 执行 `./scripts/deploy.sh`，自动完成增量迁移、旧容器退出、默认计划同步、Run 队列启用、存量外键处理及四进程启动和验收。详见 [生产部署](docs/deploy-prod.md)。

## 分批启用持久化调度

迁移会为每个任务建立同 ID 的默认计划，保留原定时刻、时区和已消耗次数。API 继续读写原任务字段，更新时在同一事务同步默认计划。Worker 可同时消费旧执行和新 Run。启用队列的租户由独立 Scheduler 入队，退避不占执行槽。手动执行在入队时预建首次 Attempt 以保持返回的执行 ID 兼容。

1. 完成下方无外键升级，所有实例都需使用新版本。运行 `npm run start:scheduler` 和 `npm run start:worker`，PM2 配置已包含两个入口。开发环境使用 `npm run dev:scheduler` 和 `npm run dev:worker`。
2. 初始开关关闭。停止目标租户的旧领取并排空在途执行，核对默认计划与任务的版本、下次时间和次数一致，再按租户将 `tenant.run_queue_enabled` 设为 `1`。Scheduler 和 Worker 在数据库中核对同一开关。请保留数据库连接的 `timezone=Z`。
3. 回退时先停止新入队，将目标租户的开关设为 `0`，保留兼容 Worker 排空存量 Run。不要回拨计划时间。新队列的退避到期后在下一次领取时执行，空闲轮询间隔由 `WORKER_POLL_INTERVAL_MS` 控制。

### Run 队列资源隔离

| 运行参数 | 默认值 | 范围 |
|---|---:|---|
| `WORKER_POLL_INTERVAL_MS` | 5000 | 空闲轮询间隔，Worker 完成任务会主动唤醒 |
| `WORKER_BATCH_SIZE` | 50 | Scheduler 扫描批量和 Worker 单轮领取上限 |
| `WORKER_MAX_CONCURRENCY` | 8 | 每个 Worker 的执行槽位 |
| `WORKER_LEASE_SECONDS` | 60 | 领取租约，运行中按代次续租 |
| `WORKER_MISFIRE_GRACE_MS` | 30000 | 任务未指定宽限期时生效 |

各 Worker 在有候选的租户间轮转。租户内按到期等待秒数排序，任务 `priority` 每档增加 60 秒权重，手动及恢复请求与普通任务交替获得 30 秒权重。任务可设置 `businessGroup`，用 `GET /api/v1/tasks?business_group=reports` 筛选。

运行中的 Run 占用集群名额，包含尚未开跑的已领取任务。退避、取消及终态提交时释放，超时接管复用原名额。Worker 本地槽位仍单独限制。下列限制仅覆盖 Run 队列，旧领取路径不计入。切换前须排空旧执行，已有未记录主机名的 Run 也要先排空。

- 运维设置 `tenant.concurrency_limit`，任务 API 设置 `concurrencyLimit`，均为正整数，默认 null 不限制。
- 下游按 HTTP 首次请求的主机名跨租户限制并发，忽略端口和末尾点，重定向不另计。运维可写入 `INSERT INTO downstream_limit (hostname, concurrency_limit) VALUES ('api.example.org', 4)`。不配置时不限。这里控制同时执行数，未设置每秒请求数。
- Prometheus 规则见 [scheduled-alerts.yml](deploy/scheduled-alerts.yml)。延迟按阶段统计 P95/P99，队列年龄及待核验量等集群指标跨 Worker 取最大值。

### 独立通知进程

默认 `NOTIFIER_MODE=worker`，Worker 继续消费邮件和 Webhook。切换时先停止旧投递进程并排空在途请求，在所有 Worker 和 Notifier 统一配置 `NOTIFIER_MODE=standalone`，再启动新进程。PM2 自动加启 Notifier，单独运行可用 `npm run start:notifier` 或 `npm run dev:notifier`。回退时先停独立进程，再恢复 Worker 模式。切换期间未发送的事件保留在 Outbox。

独立模式下按 [Prometheus 示例](deploy/prometheus.yml) 启用 `scheduled-notifier` 抓取，默认端口 9465，监听地址与 Worker 共用 `WORKER_METRICS_HOST`。发现通知积压时检查该端点和死信，按渠道补发。投递超时或进程在发送后崩溃仍可能触发重投，下游需按事件 ID 去重。

### HTTP 异步回调

先应用 `20261222000300_async_callback` 迁移，升级所有 Web、Scheduler 和 Worker 实例后再启用。默认同步。设置 HTTP 任务的 `callbackTimeoutMs` 为 1000–604800000 毫秒开启，传 `null` 恢复同步。`timeoutMs` 仍限制提交请求。

1. 下游保存请求头 `X-Execution-Id` 和 `X-Callback-Token`，以 HTTP 2xx 和 JSON `{"jobId":"external-1"}` 确认受理。Worker 落库后释放槽位，等待期间仍执行任务重叠策略。
2. 下游通过 HTTPS 向调度服务 `POST /api/v1/executions/{X-Execution-Id}/callback`，原样携带 `X-Callback-Token` 请求头，提交 `{"jobId":"external-1","status":"succeeded"}` 或 `{"jobId":"external-1","status":"failed","message":"失败原因"}`。凭据仅限本次尝试，避免写入日志或 URL。
3. 同结果重复提交返回 200，通知只入队一次。遇到 409 且错误码为 `NOT_READY` 时稍后重试。缺少有效 jobId 或等待超期进入 `interrupted`，从异常中心核验，系统不会自动重投。可通过 `scheduled_waiting_callbacks` 查看等待量。

## 无外键升级

MySQL 8 和 OceanBase MySQL 模式统一使用 `npm run prisma:deploy`，保留历史迁移原文与校验值，执行前过滤历史外键。旧环境需将 `MIGRATION_FOREIGN_KEY_MODE` 改为 `application`。禁止直接执行历史 SQL 或使用 Prisma 原生迁移重放。

存量库先备份并执行增量迁移，部署带关联校验的 Web、Worker 和维护脚本，停掉所有旧实例。用 `node -r dotenv/config scripts/check-relations.mjs` 检查存量引用和约束。发现孤儿记录或租户不一致时先核验并修复数据。确认仅剩旧外键后，在维护窗口运行 `node -r dotenv/config scripts/check-relations.mjs --drop`，脚本逐个删除调度表的外键并复查。完成后仅回退到具备应用层保护的版本。

## 快速开始（详见 `specs/001-scheduled-tasks/quickstart.md`）

```bash
# 1. 把 .env.example 复制为 .env 并填写
#    DATABASE_URL（保留 timezone=Z）/ APP_BOOTSTRAP_TOKEN / PAYLOAD_ENCRYPTION_KEY(32字节hex) / TOKEN_PREFIX
# 2. 依赖 + 迁移 + 种子（首个租户/管理 token，不含示例任务）
npm install
npm run prisma:generate
npm run prisma:deploy
npm run seed

# 3. 分终端启动
npm run dev:web       # http://localhost:4000
npm run dev:worker    # 执行及兼容领取，默认内置通知
npm run dev:scheduler # 启用 Run 队列时启动
# NOTIFIER_MODE=standalone 时另起 npm run dev:notifier

# 4. 签发日常 token（明文仅返回一次）
curl -X POST localhost:4000/api/v1/tokens \
  -H "x-api-token: $APP_BOOTSTRAP_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"dev","scopes":["tasks:read","tasks:write"]}'

# 5. CRUD
curl -X POST localhost:4000/api/v1/tasks -H "x-api-token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"心跳","cron":"*/5 * * * *","taskType":"http","payload":{"url":"https://example.com/health","method":"GET"},"recipients":["ops@example.com"]}'
```

## 测试

```bash
npm run test:unit        # libs / tokens / envelope（vitest）
npm run test:integration # CRUD、领取幂等、重试/超时、outbox、邮件/Webhook 中继
npm run test:e2e         # Playwright 冒烟（需 web + worker 运行）
npm run coverage         # 覆盖率门禁
```

## 主要端点（`/api/v1`）

| 端点 | 说明 |
|---|---|
| `GET/POST /tasks` | 列表 / 创建（自动归属租户） |
| `GET/PATCH/DELETE /tasks/:id` | 详情 / 更新（乐观并发 `version`→409）/ 删除 |
| `POST /tasks/:id/run-now` | 立即运行 |
| `GET /dashboard`、`GET /incidents` | 租户监控和异常处理 |
| `GET /tasks/:id/runs` | 按逻辑调度分页，可用 executionId 定位重试链 |
| `POST /tasks/batch` | 按 id 和 version 批量暂停或恢复，逐项返回结果 |
| `GET/POST /tasks/:id/history` | 查看脱敏审计、按当前版本回滚到历史配置 |
| `POST /executions/:id/resolve`、`POST /executions/:id/replay` | 人工核验、重跑已确认失败或漏执行的记录 |
| `GET/POST /tasks/:id/misfires` | 查看、批准补跑或跳过待审计划 |
| `GET /tasks/:id/executions`、`GET /executions` | 执行历史 |
| `GET /email-log`、`GET /tasks/:id/webhook-deliveries` | 通知记录 |
| `POST/GET /tokens`、`DELETE /tokens/:id`、`GET /tokens/whoami` | token 管理 |
| `GET /healthz`、`GET /readyz`、`GET /metrics` | 探针 / Prometheus 指标 |
| `GET /docs` | OpenAPI 3 文档 |

鉴权：`x-api-token` 头（`sche-`+48 base62；DB 仅存 SHA-256 哈希，`timingSafeEqual` 校验；scope `tasks:read`/`tasks:write`/`tokens:manage`）。

## 安全设计

- 多租户：所有查询强制 `tenant_id`，跨租户 404。
- 敏感负载：`payload_secrets` AES-256-GCM（`PAYLOAD_ENCRYPTION_KEY`），明文不入库/日志。
- SSRF：拒绝 loopback/RFC1918/link-local/元数据 IP；DNS 复核；重定向 ≤3 且逐跳复查（`SSRF_ALLOW_PRIVATE` 仅测试用）。
- 通知幂等：outbox + `run_id` UNIQUE；Webhook 带 `X-Scheduled-Signature: t=<unix>,v1=<hmac>` 验签。

## 运维

使用含 `tasks:read` 的令牌登录首页。业务数据按当前租户统计，Worker 在途数为集群负载。首页按北京时间和首次开跑统计，延迟不含手动执行。未来一小时统计各任务下一次触发。写操作需 `tasks:write`。

1. 持续积压时检查 Worker 心跳、在途量、各级并发上限和 Scheduler。对照到期待调度量和可执行队列长度，区分入队延迟与执行等待。
2. 在异常处理中心打开任务，展开逻辑调度查看每次尝试。结果未知时先凭 `X-Run-Id` 向下游核验，再登记结果。核验不发出新请求。重跑生成新 ID，每条失败记录只可提交一次。缺失原快照时只能选最新配置。通知死信请用「仅补发通知」。
3. 任务详情可查操作令牌 ID、时间、版本和脱敏变更。存量任务首次编辑前保存基线。回滚通过正常编辑校验创建新版本，重新计算计划，已入队快照不变。切换调度类型遵循原有配额重置规则。删除任务时清除配置密文，保留脱敏审计，可按原任务 ID 查询。

- PM2 通过 `pm2 start ecosystem.config.cjs` 启动 Web、Scheduler 和 Worker。
- 优雅关停：`SIGTERM` 停止领取 → 排空在途（`SHUTDOWN_GRACE_MS`）→ 干净退出。
- 未入队计划超过 `misfireGraceMs`（默认采用 `WORKER_MISFIRE_GRACE_MS`，30 秒）时，默认跳过并审计，不消耗次数。任务可选 `fire_once`、`catch_up` 或 `manual`。已入队的执行不会因等待超过宽限期被跳过。
- 非安全项修复、迁移/回滚、Worker 指标和人工核验流程见 [可靠性修复说明](docs/reliability-remediation-2026-10-20.md)。
