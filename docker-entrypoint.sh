#!/bin/sh
set -e

# By default the image owns the upgrade. A release runner that performs the
# same steps before starting the container can explicitly disable this block.
if [ "${RUN_UPGRADE_ON_STARTUP:-true}" = "true" ]; then
  export RUN_UPGRADE_ON_STARTUP=true
  echo "[entrypoint] upgrading database and enabling the Run queue..."
  node scripts/migrate-deploy.mjs
  node node_modules/tsx/dist/cli.mjs prisma/seed.ts
  node node_modules/tsx/dist/cli.mjs scripts/enable-run-queue.ts
  node scripts/check-relations.mjs --drop --allow-terminal-orphans
  export NOTIFIER_MODE=standalone
else
  if [ "$RUN_MIGRATIONS_ON_STARTUP" = "true" ]; then
    echo "[entrypoint] applying database migrations (JS driver, OceanBase-safe)..."
    node scripts/migrate-deploy.mjs
  fi

  if [ "$RUN_SEED_ON_STARTUP" = "true" ]; then
    echo "[entrypoint] seeding (ensureBootstrap, idempotent)..."
    node node_modules/tsx/dist/cli.mjs prisma/seed.ts
  fi
fi

echo "[entrypoint] starting pm2..."
exec node node_modules/pm2/bin/pm2-runtime ecosystem.config.cjs
