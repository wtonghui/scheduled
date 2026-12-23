#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE="${DEPLOY_ENV_FILE:-.env.production}"
PORT="${DEPLOY_PORT:-8080}"
IMAGE="${SCHEDULED_IMAGE:-scheduled:$(git rev-parse --short HEAD)}"
SKIP_BUILD=0
SKIP_MIGRATE=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --no-build) SKIP_BUILD=1 ;;
    --skip-migrate) SKIP_MIGRATE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --env=*) ENV_FILE="${arg#--env=}" ;;
    --port=*) PORT="${arg#--port=}" ;;
    --image=*) IMAGE="${arg#--image=}" ;;
    *) echo "未知参数: $arg"; exit 2 ;;
  esac
done
[[ -f "$ENV_FILE" ]] || { echo "缺少环境文件: $ENV_FILE"; exit 1; }
[[ "$PORT" =~ ^[0-9]+$ ]] && ((PORT > 0 && PORT < 65536)) || { echo "端口无效"; exit 1; }
export SCHEDULED_ENV_FILE="$ENV_FILE" SCHEDULED_PORT="$PORT" SCHEDULED_IMAGE="$IMAGE"
COMPOSE=(docker compose -f docker-compose.prod.yml)
"${COMPOSE[@]}" config --quiet
echo "部署镜像: $IMAGE；端口: $PORT；环境文件: $ENV_FILE"
((DRY_RUN == 0)) || exit 0
if ((SKIP_BUILD == 0)); then docker build -t "$IMAGE" .; fi

# Apply DDL once before replacing processes. A failure keeps the old application running.
if ((SKIP_MIGRATE == 0)); then
  "${COMPOSE[@]}" run --rm --no-deps --entrypoint node scheduled scripts/migrate-deploy.mjs
  "${COMPOSE[@]}" run --rm --no-deps --entrypoint node scheduled node_modules/tsx/dist/cli.mjs prisma/seed.ts
  # The old worker does not honor the Run queue switch. Stop the entire old
  # service and let PM2 drain its worker before syncing schedules and switching.
  "${COMPOSE[@]}" stop scheduled
  "${COMPOSE[@]}" run --rm --no-deps --entrypoint node scheduled node_modules/tsx/dist/cli.mjs scripts/enable-run-queue.ts
  "${COMPOSE[@]}" run --rm --no-deps --entrypoint node scheduled scripts/check-relations.mjs --drop --allow-terminal-orphans
else
  echo "跳过迁移和队列切换：仅用于已核验兼容 Run 队列的应用回滚"
fi
"${COMPOSE[@]}" up -d --no-build

for ((attempt=0; attempt<60; attempt++)); do
  if curl --fail --silent --max-time 5 "http://localhost:${PORT}/api/v1/readyz" >/dev/null &&
    "${COMPOSE[@]}" exec -T scheduled node -e '
      const { execFileSync } = require("node:child_process");
      const output = execFileSync(process.execPath, ["node_modules/pm2/bin/pm2", "jlist"], { timeout: 5000 });
      const online = new Set(JSON.parse(output).filter(app => app.pm2_env.status === "online").map(app => app.name));
      process.exit(["web", "worker", "scheduler", "notifier"].every(name => online.has(name)) ? 0 : 1);
    ' 2>/dev/null; then
    echo "部署验证通过（Web、Scheduler、Worker、Notifier 就绪）：$IMAGE"
    exit 0
  fi
  sleep 5
done
echo "部署验收失败：就绪检查未通过"
"${COMPOSE[@]}" logs --tail=60
exit 1
