import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { lockTask } from "@/lib/relations";
import { recordAction } from "@/modules/audit/service";

/**
 * 执行记录查询（US4 可观测性）：严格按 tenant_id 隔离。
 */

const EXECUTION_SELECT = {
  id: true,
  taskId: true,
  logicalRunId: true,
  scheduledAt: true,
  startedAt: true,
  finishedAt: true,
  status: true,
  attempt: true,
  durationMs: true,
  error: true,
  trigger: true,
  systemUserId: true,
  createdAt: true,
} satisfies Prisma.TaskExecutionSelect;

type ExecutionRow = Prisma.TaskExecutionGetPayload<{ select: typeof EXECUTION_SELECT }>;

/** An operator can confirm a downstream result; this never replays HTTP or emits business notifications. */
export async function resolveInterruptedExecution(
  tenantId: string, id: string, status: "succeeded" | "failed", note: string, actor: string,
) {
  if (!note.trim() || note.length > 2000) throw new AppError(400, "VALIDATION", "verification note is required (max 2000 characters)");
  return prisma.$transaction(async (tx) => {
    const run = await tx.taskExecution.findFirst({ where: { id, task: { tenantId } },
      select: { taskId: true, runId: true, error: true } });
    if (!run) throw new AppError(404, "NOT_FOUND", "execution not found");
    await lockTask(tx, run.taskId, tenantId);
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM task_execution
      WHERE id=${id} AND task_id=${run.taskId} AND status='interrupted' FOR UPDATE`;
    if (!locked.length) throw new AppError(409, "CONFLICT", "execution already resolved");
    const updated = await tx.taskExecution.updateMany({ where: { id, status: "interrupted" }, data: {
      status, error: {
        class: "resolved_interruption", previous: run.error,
        resolution: { status, note: note.trim(), actor, at: new Date().toISOString() },
      } as Prisma.InputJsonValue,
    } });
    if (!updated.count) throw new AppError(409, "CONFLICT", "only interrupted executions can be resolved");
    if (run.runId) {
      await tx.taskRun.update({ where: { id: run.runId, tenantId, status: "interrupted" }, data: { status } });
    }
    await recordAction(tx, tenantId, run.taskId, actor, "resolve_" + status, id);
    return tx.taskExecution.findUniqueOrThrow({ where: { id }, select: EXECUTION_SELECT });
  });
}

/**
 * 附加 emailStatus：按 runId 批量关联 email_log 行状态，与实际投递同一口径（展示层不再自判）。
 * 无 outbox 行（该 run 终态没确定要发邮件）→ null（显示层含义为"未发送"）。
 */
async function withEmailStatus(
  rows: ExecutionRow[],
): Promise<Array<ExecutionRow & { emailStatus: string | null }>> {
  if (rows.length === 0) {
    return [];
  }
  const logs = await prisma.emailLog.findMany({
    where: { runId: { in: rows.map((r) => r.id) } },
    select: { runId: true, status: true },
  });
  const byRun = new Map(logs.map((l) => [l.runId, l.status as string]));
  return rows.map((r) => ({ ...r, emailStatus: byRun.get(r.id) ?? null }));
}

/**
 * 跨租户只读：按 taskId 查执行历史（匿名浏览）。无 tenant 过滤。
 */
export async function listByTaskAny(taskId: string, page: number, pageSize: number, systemUserId?: string) {
  const where = { taskId, ...(systemUserId ? { systemUserId } : {}) } satisfies Prisma.TaskExecutionWhereInput;
  const [rows, total] = await prisma.$transaction([
    prisma.taskExecution.findMany({
      where,
      select: EXECUTION_SELECT,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.taskExecution.count({ where }),
  ]);
  return { rows: await withEmailStatus(rows), total };
}

export async function listAll(
  tenantId: string,
  page: number,
  pageSize: number,
  taskId?: string,
  status?: string,
  systemUserId?: string,
) {
  const where: Prisma.TaskExecutionWhereInput = {
    task: { tenantId },
    ...(taskId ? { taskId } : {}),
    ...(status ? { status: status as Prisma.TaskExecutionWhereInput["status"] } : {}),
    ...(systemUserId ? { systemUserId } : {}),
  };
  const [rows, total] = await prisma.$transaction([
    prisma.taskExecution.findMany({
      where,
      select: EXECUTION_SELECT,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.taskExecution.count({ where }),
  ]);
  return { rows: await withEmailStatus(rows), total };
}
