import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { lastAttempt } from "@/modules/operations/incidents";

// 先按逻辑执行分页，再读取该页的所有尝试，避免在一条重试链中间截断。
export async function listRunChains(tenantId: string, taskId: string, page: number, executionId?: string) {
  const focus = executionId ? Prisma.sql`AND COALESCE(e.logical_run_id,e.id)=(
    SELECT COALESCE(f.logical_run_id,f.id) FROM task_execution f WHERE f.id=${executionId} AND f.task_id=${taskId}
  )` : Prisma.empty;
  const heads = await prisma.$queryRaw<{ keyId: string; status: string }[]>`
    SELECT COALESCE(e.logical_run_id,e.id) AS keyId, COALESCE(r.status,e.status) AS status
    FROM task_execution e JOIN task t ON e.task_id=t.id
    LEFT JOIN task_run r ON r.id=e.run_id AND r.tenant_id=t.tenant_id
    WHERE e.task_id=${taskId} AND t.tenant_id=${tenantId} AND ${lastAttempt} ${focus}
    ORDER BY e.created_at DESC,e.id DESC LIMIT 21 OFFSET ${(page-1)*20}`;
  const keys = heads.slice(0,20).map(h => h.keyId);
  if (!keys.length) return { items: [], more: false };
  const attempts = await prisma.taskExecution.findMany({
    where: { taskId, task: { tenantId }, OR: [{ logicalRunId: { in: keys } }, { logicalRunId: null, id: { in: keys } }] },
    select: { id: true, logicalRunId: true, scheduledAt: true, startedAt: true, finishedAt: true,
      durationMs: true, attempt: true, claimWorker: true, taskVersion: true, status: true, trigger: true, error: true,
      callbackJobId: true, hardDeadlineAt: true },
    orderBy: { attempt: "asc" },
  });
  const mail = await prisma.emailLog.findMany({
    where: { tenantId, runId: { in: attempts.map(a => a.id) } }, select: { runId: true, status: true },
  });
  const items = heads.slice(0,20).flatMap(head => {
    const chain = attempts.filter(a => (a.logicalRunId ?? a.id) === head.keyId);
    const final = chain.at(-1);
    if (!final) return [];
    return [{ ...final, logicalRunId: head.keyId, status: head.status,
      emailStatus: mail.find(m => m.runId === final.id)?.status ?? null, attempts: chain }];
  });
  return { items, more: heads.length > 20 };
}
