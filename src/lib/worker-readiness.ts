import { config } from "./config";
import { prisma } from "./db";

export async function isWorkerReady(now = new Date()): Promise<boolean> {
  const maxAge = Math.max(30000, config.WORKER_POLL_INTERVAL_MS * 6);
  const active = await prisma.workerLease.findFirst({
    where: { status: "active", lastHeartbeatAt: { gte: new Date(now.getTime() - maxAge) } },
    select: { instanceId: true },
  });
  return active !== null;
}
