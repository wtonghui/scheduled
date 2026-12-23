import type { Prisma } from "@prisma/client";
import { decryptJson, encryptJson } from "@/lib/crypto";
import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import type { TaskProjection } from "@/modules/task/repository";

const fields = [
  "name", "cron", "scheduleIntervalSeconds", "runAt", "timezone", "retryDelayMs", "overlapPolicy",
  "startsAt", "endsAt", "maxRuns", "skipHolidays", "holidayPolicy", "taskType", "enabled", "priority",
  "businessGroup", "concurrencyLimit", "retryUnknownResult", "maxAttempts", "misfirePolicy", "misfireGraceMs",
  "timeoutMs", "callbackTimeoutMs", "recipients", "notifyOn", "webhookUrl", "systemUserId", "emailSubjectTemplate",
  "emailBodyTemplate", "emailAttachmentUrlTemplate", "emailSubjectTemplateFailed", "emailBodyTemplateFailed",
] as const;
const visible = new Set(["cron","scheduleIntervalSeconds","runAt","timezone","retryDelayMs","overlapPolicy",
  "startsAt","endsAt","maxRuns","skipHolidays","holidayPolicy","taskType","enabled","priority",
  "concurrencyLimit","retryUnknownResult","maxAttempts","misfirePolicy","misfireGraceMs","timeoutMs","callbackTimeoutMs","notifyOn"]);

function configuration(task: TaskProjection): Record<string, unknown> {
  const secrets = task.payloadSecrets ? decryptJson(task.payloadSecrets) as object : {};
  return { ...Object.fromEntries(fields.map(k => [k,task[k]])), payload: { ...(task.payload as object), ...secrets } };
}

export async function recordVersion(tx: Prisma.TransactionClient, tenantId: string, actorId: string | null,
  action: string, task: TaskProjection, before?: TaskProjection, subject?: string) {
  const previous = before ? configuration(before) : undefined;
  const config = configuration(task);
  const changes = Object.keys(config).filter(k => !previous ||
    JSON.stringify(previous[k]) !== JSON.stringify(config[k])).map(field => visible.has(field)
      ? { field, from: previous?.[field] ?? null, to: config[field] }
      : { field, masked: true });
  const identity = { tenantId, taskId: task.id, version: task.version };
  await tx.taskAudit.create({ data: {
    ...identity, actorId, action, subject,
    changes: JSON.parse(JSON.stringify(changes)),
    snapshot: new Uint8Array(encryptJson({ ...identity, config })),
  }, select: { id: true } });
}

// 操作事件跟随调用方的任务锁和事务，不额外复制配置。
export async function recordAction(tx: Prisma.TransactionClient, tenantId: string, taskId: string,
  actorId: string | null, action: string, subject?: string) {
  const { version } = await tx.task.findUniqueOrThrow({ where: { id: taskId, tenantId }, select: { version: true } });
  await tx.taskAudit.create({ data: { tenantId, taskId, actorId, version, action, subject, changes: [] } });
}

export async function history(tenantId: string, taskId: string, page: number) {
  const rows = await prisma.$queryRaw<Array<{
    id: bigint; actorId: string | null; action: string; subject: string | null; version: number;
    createdAt: Date; changes: unknown; restorable: number;
  }>>`SELECT id, actor_id AS actorId, action, subject, version, created_at AS createdAt,
    changes, snapshot IS NOT NULL AS restorable FROM task_audit
    WHERE tenant_id=${tenantId} AND task_id=${taskId} ORDER BY id DESC LIMIT 21 OFFSET ${(page-1)*20}`;
  return { more: rows.length > 20, items: rows.slice(0,20).map(r => ({
    ...r, id: String(r.id), restorable: Boolean(r.restorable),
    changes: typeof r.changes === "string" ? JSON.parse(r.changes) : r.changes,
  })) };
}

export async function readVersion(tenantId: string, taskId: string, version: number) {
  const row = await prisma.taskAudit.findFirst({
    where: { tenantId, taskId, version, snapshot: { not: null } }, select: { snapshot: true },
  });
  if (!row?.snapshot) throw new AppError(404, "NOT_FOUND", "找不到该配置版本");
  const saved = decryptJson(row.snapshot) as {
    tenantId: string; taskId: string; version: number; config: Record<string,unknown>;
  };
  if (saved.tenantId !== tenantId || saved.taskId !== taskId || saved.version !== version) {
    throw new AppError(409, "CONFLICT", "配置快照不匹配");
  }
  if (saved.config.scheduleIntervalSeconds != null) saved.config.timezone = null;
  if (!saved.config.skipHolidays) delete saved.config.holidayPolicy;
  return saved.config;
}
