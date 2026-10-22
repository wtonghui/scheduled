import type { Prisma } from "@prisma/client";

/**
 * Webhook 回调负载/验签编排。
 */

export interface RunResultPayload {
  runId: string;
  taskId: string;
  taskName: string;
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
  status: string;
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
  return buildEventPayload({
    event: "execution.completed",
    eventId: executionEventId(input.runId),
    occurredAt: input.finishedAt ?? new Date().toISOString(),
    taskId: input.taskId,
    taskName: input.taskName,
    runId: input.runId,
    status: input.status,
    nextRunAt: input.nextRunAt,
    disabledReason: input.disabledReason,
    scheduledAt: input.scheduledAt,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: input.durationMs,
    error: input.error,
    result: {
      scheduledAt: input.scheduledAt,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
      nextRunAt: input.nextRunAt,
      disabledReason: input.disabledReason,
      disabledAt: input.disabledAt ?? null,
      enabled: input.enabled ?? null,
      version: input.version ?? null,
      degraded: input.degraded ?? false,
      data: input.result ?? null,
    },
  });
}
