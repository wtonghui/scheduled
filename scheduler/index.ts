import "dotenv/config";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { enqueueDueRuns } from "./scanner";

const id = `scheduler-${os.hostname()}-${process.pid}`;
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop.abort());

async function main() {
  while (!stop.signal.aborted) {
    let full = false;
    try {
      full = await enqueueDueRuns(id, config.WORKER_BATCH_SIZE) === config.WORKER_BATCH_SIZE;
    } catch (error) {
      logger.error({ err: error }, "scheduler enqueue failed");
    }
    if (!full) {
      await delay(config.WORKER_POLL_INTERVAL_MS, undefined, { signal: stop.signal })
        .catch((error) => { if (!stop.signal.aborted) throw error; });
    }
  }
}

void main().finally(() => prisma.$disconnect());
