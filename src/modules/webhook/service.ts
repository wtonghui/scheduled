import { toBeijingIso } from "@/lib/datetime";
import type { Prisma } from "@prisma/client";

/**
 * Webhook 回调负载/验签编排。
 */

export interface RunResultPayload {
  runId: string;
  taskId: string;
  taskName: string;
  /** Internal execution outcome; emitted as result.executionStatus, never top-level status. */
  status: string;
  scheduledAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** 下次触发（北京时间 ISO；null=无后续运行，如一次性跑完或已停用） */
  nextRunAt: string | null;
  /** 停用原因（未停用=null）：manual / run_once_done / ends_at / max_runs / no_future_schedule / unknown */
  disabledReason: string | null;
  enabled?: boolean | null;
  disabledAt?: string | null;
  version?: number | null;
  degraded?: boolean;
  error?: unknown;
  result?: unknown;
}

export interface WebhookEventInput {
  event: "task.updated" | "execution.completed";
  eventId: string;
  occurredAt: string;
  taskId: string;
  taskName: string;
  runId?: string | null;
  status: "enabled" | "disabled" | null;
  error?: unknown;
  result?: unknown;
  nextRunAt?: string | null;
  disabledReason?: string | null;
  scheduledAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
}

/** Stable across rendering fallbacks and delivery retries. */
export function executionEventId(runId: string): string {
  return `execution:${runId}`;
}

export function taskStateFields(enabled: boolean, disabledReason: string | null) {
  return {
    status: enabled ? ("enabled" as const) : ("disabled" as const),
    disabledReason: enabled ? null : (disabledReason ?? "unknown"),
  };
}

/** Rebind run metadata under the task row lock immediately before enqueueing. */
export function withWebhookTaskState(
  payload: Prisma.InputJsonValue,
  state: {
    enabled: boolean;
    disabledReason: string | null;
    nextRunAt: Date | null;
    disabledAt: Date | null;
    version: number;
  },
  executionStatus: string,
): Prisma.InputJsonObject {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("execution webhook payload must be an object");
  }
  const fields = taskStateFields(state.enabled, state.disabledReason);
  const object = payload as Prisma.InputJsonObject;
  const nextRunAt = state.enabled && state.nextRunAt ? toBeijingIso(state.nextRunAt) : null;
  const result =
    object.result && typeof object.result === "object" && !Array.isArray(object.result)
      ? (object.result as Prisma.InputJsonObject)
      : {};
  return {
    ...object,
    ...fields,
    nextRunAt,
    result: {
      ...result,
      executionStatus,
      enabled: state.enabled,
      disabledReason: fields.disabledReason,
      nextRunAt,
      disabledAt: state.enabled ? null : (state.disabledAt?.toISOString() ?? null),
      version: state.version,
    },
  };
}

/** Both event kinds use exactly the same keys; absent values are explicit. */
export function buildEventPayload(input: WebhookEventInput): Prisma.InputJsonObject {
  return {
    event: input.event,
    eventId: input.eventId,
    occurredAt: input.occurredAt,
    taskId: input.taskId,
    taskName: input.taskName,
    runId: input.runId ?? null,
    status: input.status,
    nextRunAt: input.nextRunAt ?? null,
    disabledReason: input.disabledReason ?? null,
    scheduledAt: input.scheduledAt ?? null,
    startedAt: input.startedAt ?? null,
    finishedAt: input.finishedAt ?? null,
    durationMs: input.durationMs ?? null,
    error: input.error ?? null,
    result: input.result ?? null,
  } as Prisma.InputJsonObject;
}

export function buildWebhookPayload(input: RunResultPayload): Prisma.InputJsonObject {
  const fields =
    input.enabled == null
      ? { status: null, disabledReason: input.disabledReason }
      : taskStateFields(input.enabled, input.disabledReason);
  const nextRunAt = input.enabled === false ? null : input.nextRunAt;
  return buildEventPayload({
    event: "execution.completed",
    eventId: executionEventId(input.runId),
    occurredAt: input.finishedAt ?? new Date().toISOString(),
    taskId: input.taskId,
    taskName: input.taskName,
    runId: input.runId,
    ...fields,
    nextRunAt,
    scheduledAt: input.scheduledAt,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: input.durationMs,
    error: input.error,
    result: {
      executionStatus: input.status,
      scheduledAt: input.scheduledAt,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
      nextRunAt,
      disabledReason: fields.disabledReason,
      disabledAt: input.disabledAt ?? null,
      enabled: input.enabled ?? null,
      version: input.version ?? null,
      degraded: input.degraded ?? false,
      data: input.result ?? null,
    },
  });
}
