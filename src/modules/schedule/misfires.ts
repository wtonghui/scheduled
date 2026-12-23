import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { lockTask } from "@/lib/relations";
import { syncDefaultSchedules } from "@/modules/schedule/repository";
import { recordAction } from "@/modules/audit/service";

export async function decideMisfire(
  tenantId: string, taskId: string, runId: string, action: "run" | "skip", actor: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockTask(tx, taskId, tenantId);
    const run = await tx.taskRun.findFirst({
      where: { id: runId, taskId, tenantId, trigger: "misfire_manual" },
      select: { status: true },
    });
    if (!run) throw new AppError(404, "NOT_FOUND", "misfire not found");
    if (run.status !== "review") throw new AppError(409, "CONFLICT", "misfire already reviewed");
    const status = action === "run" ? "ready" : "skipped";
    if (action === "run") {
      const charged = await tx.$executeRaw`UPDATE task SET consumed_runs=consumed_runs+1
        WHERE id=${taskId} AND tenant_id=${tenantId} AND (max_runs IS NULL OR consumed_runs<max_runs)`;
      if (!charged) throw new AppError(409, "CONFLICT", "task quota exhausted");
      await syncDefaultSchedules(tx, [taskId]);
    }
    const hit = await tx.$executeRaw`UPDATE task_run SET status=${status}, reviewed_at=NOW(3),
      reviewed_by=${actor}, next_attempt_at=NOW(3), finished_at=IF(${status}='skipped',NOW(3),NULL)
      WHERE id=${runId} AND task_id=${taskId} AND tenant_id=${tenantId} AND status='review'`;
    if (!hit) throw new AppError(409, "CONFLICT", "misfire already reviewed");
    await recordAction(tx, tenantId, taskId, actor, "misfire_" + action, runId);
    return { runId, status };
  });
}
