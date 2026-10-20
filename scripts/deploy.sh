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
else
  echo "跳过迁移：仅用于已核验 schema 向后兼容的应用回滚"
fi
"${COMPOSE[@]}" up -d --no-build

for ((attempt=0; attempt<60; attempt++)); do
  if curl --fail --silent --max-time 5 "http://localhost:${PORT}/api/v1/readyz" >/dev/null; then
    echo "部署验证通过（数据库、邮件、Worker 就绪）：$IMAGE"
    exit 0
  fi
  sleep 5
done
echo "部署验收失败：就绪检查未通过"
"${COMPOSE[@]}" logs --tail=60
exit 1
