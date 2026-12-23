# 生产部署与数据库运维（Docker + PM2）

单机 Docker Compose 使用一个应用容器，由 PM2 管理 Web、Scheduler、Worker 和 Notifier。复用已有 MySQL 8 或 OceanBase MySQL 模式数据库。默认入口为宿主 8080。

## 关键文件

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 多阶段生产镜像（runtime 只装 production 依赖，含 pm2/prisma/tsx） |
| `ecosystem.config.cjs` | 容器内 PM2 四个应用进程 |
| `scripts/deploy.sh` | 构建、增量迁移、队列切换、服务启动和验收 |
| `docker-compose.prod.yml` | 单容器编排：暴露 8080、`env_file: .env.production`、healthz 探活 |

## 一、前期：准备数据库（在已有 MySQL 上执行）

建库 + 最小账号授权（需 DDL 以便 migrate/seed；业务只需该库权限）：

```sql
CREATE DATABASE IF NOT EXISTS scheduled
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'scheduled'@'%' IDENTIFIED BY '<强密码>';
GRANT ALL PRIVILEGES ON scheduled.* TO 'scheduled'@'%';
FLUSH PRIVILEGES;
```

> 连接串务必带 `timezone=Z`（应用会话强制 UTC，调度自洽）。库可以通过 `SET time_zone` 自便，应用不受影响。

## 二、部署与升级

首次部署准备 `.env.production`，填写数据库、密钥和邮件配置。升级沿用现有环境文件、数据库及 `PAYLOAD_ENCRYPTION_KEY`。使用原 Compose 项目名，确保发布脚本能停止该项目的旧容器。安排同一环境的发布串行执行。

```bash
./scripts/deploy.sh
```

脚本在旧容器仍运行时应用增量迁移并初始化空库。随后停止旧容器，等待其退出，再从 `task` 同步默认计划，启用所有未切换租户的 Run 队列。脚本校验关联并移除调度应用表的存量物理外键，最后启动四个进程并检查就绪。已切换的租户跳过末次同步。平台继续使用现有 API Token。

单容器从停旧到新版就绪有短暂停机，时长取决于关停排空、数据同步和数据库 DDL。发布在停止旧容器后失败时，该服务保持停止，修复失败原因后重新运行同一部署命令。此入口适用于旧进程都由该 Compose 服务管理的部署。

## 三、验证

```bash
docker compose -f docker-compose.prod.yml ps          # 应为 healthy
curl -i http://localhost:8080/api/v1/healthz          # 存活 → 200
curl -i http://localhost:8080/api/v1/readyz           # 就绪（db+mail check）→ 200 或 503 查看 details
curl  -o /dev/null -w '%{http_code}\n' http://localhost:8080/tasks   # 200
docker compose -f docker-compose.prod.yml exec scheduled pm2 list    # 四个应用均 online
```

## 四、部署已构建镜像

使用 `./scripts/deploy.sh --no-build --image=<镜像标签>` 部署已拉取的镜像。`--skip-migrate` 仅用于已验证兼容当前 schema 和 Run 队列的镜像回退。所有正常发布都走脚本，迁移和队列切换由发布流程执行。

### Kubernetes 镜像启动升级

新镜像默认在入口执行完整升级。保留现有 ConfigMap、Secret 和镜像入口，沿用原流程导入、推送镜像并更新 Deployment 标签。只有外部发布脚本已负责迁移和切换时，才需要设置 `RUN_UPGRADE_ON_STARTUP=false`。

镜像入口和 Compose 发布脚本均使用 `--allow-terminal-orphans`。已结束的执行记录缺少任务，或 `sent`、`dead` 的邮件和 Webhook 缺少任务或执行记录时，脚本按表记录 WARN 和数量，保留数据并继续启动。判断依据是状态，不设日期截止点。待处理记录、可重试的通知、任务或租户归属冲突及其他引用异常仍会阻断启动。手工执行 `node -r dotenv/config scripts/check-relations.mjs` 可严格核查全部引用。

如果生产是单副本 Deployment，且 Web、Worker 均在同一个 Pod 内，使用 `spec.strategy.type: Recreate`，并移除该策略下原有的 `rollingUpdate` 配置。关停宽限期应覆盖现有 Worker 的排空时间。已有这项配置的环境只需更新镜像标签。

旧 Pod 退出后，新镜像的 `docker-entrypoint.sh` 依次执行增量迁移、seed、计划同步与队列启用、关联检查与存量外键移除，成功后启动 PM2 和独立 Notifier。启动失败时可查看新 Pod 日志。采用该方式时，现有 OCP 迁移/seed Job 可退出这条发布流程。单副本替换期间服务暂时不可用。独立或多副本 Worker 需要由发布流程单独协调退出后再切换。

切换保留任务 ID、所属 Token、启停状态、下一次触发、已用次数和执行历史。末次同步按 `task` 的当前数据补齐 `task_schedule`，核对后在同一事务开启队列。旧的待执行和重试记录沿用原执行 ID，由新版 Worker 接管，新到期记录由 Scheduler 写入 `task_run`。未入队计划在停机期间超过宽限期时，按任务的漏执行策略处置。

## 五、数据库备份 / 恢复（在 MySQL 侧执行）

```bash
# 备份（示例：每天 02:00 可加 crontab）
mysqldump -h <DB_HOST> -u scheduled -p scheduled \
  --single-transaction --routines --triggers \
  > backup_scheduled_$(date +%F).sql

# 恢复
mysql -h <DB_HOST> -u scheduled -p scheduled < backup_scheduled_YYYY-MM-DD.sql
```

建议：既有 MySQL 侧的日常备份策略（binlog/自动 mysqldump）由 DBA/运维统一管理，本服务不另起备份容器。

## 六、运维提示

- **连接串 `timezone=Z` 勿删**：删了容器 +08 时会话与 `NOW()` 差 8h。
- **裸 mysql2 传 Date 有 ±8h 偏移**：运维/恢复脚本请用 SQL 端时间（`DATE_ADD(NOW(), ...)`）或走 Prisma，勿裸传 JS Date。
- **日志**：`docker compose -f docker-compose.prod.yml logs -f --tail=200 scheduled`；容器内也可 `pm2 logs web` / `pm2 logs worker`。
- **密钥轮换**：`PAYLOAD_ENCRYPTION_KEY` 变更后历史密文不可读；`APP_BOOTSTRAP_TOKEN` 变更不影响已签发 token。
- 环境变量改动后须重启容器：`docker compose -f docker-compose.prod.yml restart`。
