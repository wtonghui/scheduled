import type { ClaimItem } from "../src/modules/run/claim";
import { prisma } from "../src/lib/db";
import { handoffLease } from "../src/modules/run/lifecycle";
import { Prisma } from "@prisma/client";

export async function releaseUnstartedClaims(items: ClaimItem[]): Promise<void> {
  const tokens = items.flatMap((item) => (item.claimToken ? [item.claimToken] : []));
  if (!tokens.length) return;
  await prisma.taskExecution.updateMany({
    where: { status: "pending", claimToken: { in: tokens } },
    data: { claimToken: null, claimExpiresAt: null, claimWorker: null },
  });
  for (const item of items) {
    if (item.claimToken && (item.kind === "scheduled" || (!item.runId && item.trigger !== "manual"))) {
      await releaseTaskLease(item.task.id, item.claimToken);
    }
  }
}

// task 行串行化领取和交接。并行领取的最后一代先结束时，将租约交回仍活跃的执行。
export async function releaseTaskLease(taskId: string, token: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const owner = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM task WHERE id = ${taskId} AND lease_token = ${token} FOR UPDATE`;
    if (!owner.length) return;
    await handoffLease(tx, taskId, token);
  });
}

/** 每次领取单独续期，重试等待已有的较长保留期限不可缩短。 */
export async function renewTaskLeases(
  claims: ReadonlyMap<string, string>,
  workerId: string,
  leaseSeconds: number,
): Promise<number> {
  if (!claims.size) return 0;
  const ids = Prisma.join([...new Set(claims.values())]);
  const tokens = Prisma.join([...claims.keys()]);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`UPDATE task SET claimed_until = DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND)
      WHERE id IN (${ids}) AND claimed_by = ${workerId} AND lease_token IN (${tokens})
        AND NOT EXISTS (SELECT 1 FROM task_execution e WHERE e.task_id=task.id
          AND e.claim_token=task.lease_token AND e.status='waiting_callback')`;
    return tx.$executeRaw`UPDATE task_execution
      SET claim_expires_at = GREATEST(claim_expires_at, DATE_ADD(NOW(3), INTERVAL ${leaseSeconds} SECOND))
      WHERE task_id IN (${ids}) AND claim_worker = ${workerId} AND claim_token IN (${tokens})
        AND status IN ('pending','running')`;
  });
}
