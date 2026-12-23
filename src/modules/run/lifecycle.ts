import type { Prisma } from "@prisma/client";

export interface RunClaim {
  id: string;
  runId: string | null;
  claimToken: string | null;
}

/** 调用者已锁定 task，Attempt 与 Run 在同一事务内结算。 */
export async function finishRun(tx: Prisma.TransactionClient, claim: RunClaim, status: string, expected = "running") {
  if (!claim.runId) return;
  const hit = await tx.$executeRaw`UPDATE task_run SET status=${status}, finished_at=NOW(3), claim_token=NULL
    WHERE id=${claim.runId} AND status=${expected} AND claim_token=${claim.claimToken}`;
  if (!hit) throw new Error("run claim changed before completion");
}

// 调用者已持有 task 行锁。旧路径的回调等待保留重叠保护，但无需 Worker 续租。
export async function handoffLease(tx: Prisma.TransactionClient, taskId: string, token: string) {
  const [active] = await tx.$queryRaw<Array<{ token: string; worker: string; untilAt: Date }>>`
    SELECT claim_token AS token, claim_worker AS worker, claim_expires_at AS untilAt
    FROM task_execution WHERE task_id=${taskId} AND status IN ('pending','running','waiting_callback')
      AND run_id IS NULL AND claim_worker IS NOT NULL AND claim_token IS NOT NULL AND claim_expires_at>NOW(3)
    ORDER BY claim_expires_at DESC LIMIT 1 FOR UPDATE`;
  await tx.$executeRaw`UPDATE task SET lease_token=${active?.token ?? null},
    claimed_by=${active?.worker ?? null}, claimed_until=${active?.untilAt ?? null}
    WHERE id=${taskId} AND lease_token=${token}`;
}
