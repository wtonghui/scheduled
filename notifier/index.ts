import "dotenv/config";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { startMetricsServer } from "../src/lib/metrics-server";
import { runNotifierRound } from "./round";

const stop = new AbortController();
function shutdown() {
  if (stop.signal.aborted) return;
  stop.abort();
  setTimeout(() => process.exit(1), config.SHUTDOWN_GRACE_MS).unref();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

async function main() {
  if (config.NOTIFIER_MODE !== "standalone") throw new Error("Set NOTIFIER_MODE=standalone on all processes first");
  const server = await startMetricsServer(config.NOTIFIER_METRICS_PORT, config.WORKER_METRICS_HOST);
  try {
    while (!stop.signal.aborted) {
      const started = Date.now();
      await runNotifierRound();
      const wait = Math.max(100, config.WORKER_POLL_INTERVAL_MS - (Date.now() - started));
      await delay(wait, undefined, { signal: stop.signal })
        .catch((error) => { if (!stop.signal.aborted) throw error; });
    }
  } finally {
    server.close();
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  logger.fatal({ err: error }, "notifier main failed");
  process.exit(1);
});
