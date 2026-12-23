/**
 * 生产容器内 PM2 配置（docker-entrypoint.sh 以 pm2-runtime 前台加载，PM2 即 PID1）。
 * - web：next start（Node 服务）
 * - worker：tsx 常驻（调度/执行/中继）
 * Each container runs one worker; scale containers with distinct metric endpoints.
 */
require("dotenv/config");
module.exports = {
  apps: [
    ...(process.env.NOTIFIER_MODE === "standalone" ? [{
      name: "notifier",
      cwd: "/app",
      script: "node_modules/.bin/tsx",
      args: "notifier/index.ts",
      autorestart: true,
      restart_delay: 2000,
      kill_timeout: Math.max(60000, Number(process.env.SHUTDOWN_GRACE_MS || 10000) + 20000),
    }] : []),
    {
      name: "web",
      cwd: "/app",
      script: "node_modules/.bin/next",
      args: "start",
      autorestart: true,
      max_restarts: 20,
      restart_delay: 2000,
      kill_timeout: 60000,
      time: true,
    },
    {
      name: "scheduler",
      cwd: "/app",
      script: "node_modules/.bin/tsx",
      args: "scheduler/index.ts",
      autorestart: true,
      restart_delay: 2000,
      kill_timeout: 30000,
    },
    {
      name: "worker",
      cwd: "/app",
      script: "node_modules/.bin/tsx",
      args: "worker/index.ts",
      autorestart: true,
      max_restarts: 20,
      restart_delay: 2000,
      kill_timeout: Math.max(60000, Number(process.env.SHUTDOWN_GRACE_MS || 10000) + 20000),
      time: true,
    },
  ],
};
