import { randomUUID } from "node:crypto";
import { decryptJson } from "@/lib/crypto";
import type { Prisma } from "@prisma/client";
import { buildEventPayload } from "./service";

export const TASK_EVENT_SELECT = {
  id: true,
  tenantId: true,
  name: true,
  enabled: true,
  disabledReason: true,
  disabledAt: true,
  nextRunAt: true,
  version: true,
  webhookUrl: true,
  systemUserId: true,
} satisfies Prisma.TaskSelect;

type TaskState = Prisma.TaskGetPayload<{ select: typeof TASK_EVENT_SELECT }>;

/** Persist only safe metadata: configuration values may contain credentials. */
export async function enqueueTaskUpdated(
  tx: Prisma.TransactionClient,
  task: TaskState,
  action: "update" | "pause" | "resume" | "auto_stop",
  changedFields: string[],
  actorId: string | null,
): Promise<void> {
  if (!task.webhookUrl?.trim() || changedFields.length === 0) return;
  const eventId = randomUUID();
  await tx.webhookDelivery.create({
    data: {
      eventId,
      taskId: task.id,
      tenantId: task.tenantId,
      webhookUrl: task.webhookUrl,
      systemUserId: task.systemUserId,
      payload: buildEventPayload({
        event: "task.updated",
        eventId,
        occurredAt: new Date().toISOString(),
        taskId: task.id,
        taskName: task.name,
        status: task.enabled ? "enabled" : "disabled",
        nextRunAt: task.nextRunAt?.toISOString() ?? null,
        disabledReason: task.disabledReason,
        error:
          action === "resume" && !task.enabled
            ? {
                code: task.disabledReason?.toUpperCase() ?? "TASK_REMAINS_DISABLED",
                message:
                  task.disabledReason === "no_future_schedule"
                    ? "执行时间已过或没有可用的未来执行时间，任务保持停用"
                    : "任务不满足启用条件，保持停用",
              }
            : null,
        result: {
          action,
          actorId,
          changedFields,
          version: task.version,
          disabledReason: task.disabledReason,
          disabledAt: task.disabledAt?.toISOString() ?? null,
          nextRunAt: task.nextRunAt?.toISOString() ?? null,
        },
      }),
    },
  });
}

/** Called only after a guarded scheduler write won, while its row lock is held. */
export async function enqueueAutoStop(
  tx: Prisma.TransactionClient,
  taskId: string,
  actorId: string,
): Promise<void> {
  const task = await tx.task.findUnique({ where: { id: taskId }, select: TASK_EVENT_SELECT });
  if (task && !task.enabled) {
    await enqueueTaskUpdated(
      tx,
      task,
      "auto_stop",
      ["enabled", "disabledReason", "nextRunAt"],
      actorId,
    );
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

/** Ignore bookkeeping changes; the event describes a meaningful task update. */
export function changedTaskFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const ignored = new Set([
    "version",
    "createdAt",
    "updatedAt",
    "claimedBy",
    "claimedUntil",
    "disabledAt",
    "disabledBy",
  ]);
  const comparable = (key: string, value: unknown) =>
    key === "payloadSecrets" && value instanceof Uint8Array ? decryptJson(value) : value;
  return [
    ...new Set(
      Object.keys(after)
        .filter(
          (key) =>
            !ignored.has(key) &&
            canonical(comparable(key, before[key])) !== canonical(comparable(key, after[key])),
        )
        .map((key) => (key === "payloadSecrets" ? "payload" : key)),
    ),
  ];
}
