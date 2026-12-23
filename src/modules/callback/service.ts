import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { taskAttemptsTotal, taskRunsTotal } from "@/lib/metrics";
import { restoreExecution } from "@/modules/run/snapshot";
import { finalizeExecution } from "@/modules/attempt/service";

const resultSchema = z.object({
  jobId: z.string().min(1).max(191),
  status: z.enum(["succeeded", "failed"]),
  result: z.unknown().optional(),
  message: z.string().max(2000).optional(),
});

// 每次尝试独立认证。回调不能指定租户、任务、配置或通知目标。
export async function completeCallback(id: string, token: string, body: unknown) {
  const digest = createHash("sha256").update(token).digest();
  const row = await prisma.taskExecution.findUnique({ where: { id }, select: {
    id: true, taskId: true, runId: true, claimToken: true, startedAt: true, scheduledAt: true,
    status: true, callbackTokenHash: true, callbackJobId: true,
  } });
  if (!row?.callbackTokenHash || !timingSafeEqual(digest, Buffer.from(row.callbackTokenHash, "hex"))) {
    throw new AppError(401, "UNAUTHORIZED", "invalid callback credential");
  }
  const parsed = resultSchema.safeParse(body);
  if (!parsed.success) throw new AppError(400, "VALIDATION", "invalid callback result");
  const { jobId, status, result, message } = parsed.data;
  if (row.status === "running") throw new AppError(409, "NOT_READY", "job not registered yet; retry later");
  if (row.callbackJobId !== jobId) throw new AppError(409, "CONFLICT", "jobId mismatch");
  const conflict = () => new AppError(409, "CONFLICT", "callback expired or outcome already decided");
  const response = { executionId: id, status };
  if (row.status === status) return { ...response, duplicate: true };
  if (row.status !== "waiting_callback" || !row.startedAt) throw conflict();
  const saved = await prisma.taskExecution.findUniqueOrThrow({
    where: { id }, select: { executionSnapshot: true, task: { select: { tenantId: true } } },
  });
  if (!saved.executionSnapshot) throw conflict();
  const task = restoreExecution(saved.executionSnapshot, row.taskId, saved.task.tenantId);
  const finishedAt = new Date();
  const failure = status === "failed" ? message || "下游异步任务失败" : null;
  const wrote = await finalizeExecution(row, {
    status, startedAt: row.startedAt, finishedAt, durationMs: Math.max(0, +finishedAt - +row.startedAt),
    ...(failure && { error: { class: "callback_failed", message: failure } }),
  }, task, row.scheduledAt, failure, { data: result ?? null, jobId }, "waiting_callback");
  if (!wrote) {
    const current = await prisma.taskExecution.findUnique({ where: { id }, select: { status: true, callbackTokenHash: true } });
    if (current?.status !== status || current.callbackTokenHash !== row.callbackTokenHash) throw conflict();
  } else {
    taskRunsTotal.inc({ status });
    taskAttemptsTotal.inc({ status });
  }
  return { ...response, duplicate: !wrote };
}
