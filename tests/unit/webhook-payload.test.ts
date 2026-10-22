import { expect, it } from "vitest";
import {
  buildEventPayload,
  buildWebhookPayload,
  taskStateFields,
  withWebhookTaskState,
} from "../../src/modules/webhook/service";

const run = {
  runId: "run-1",
  taskId: "task-1",
  taskName: "daily",
  status: "succeeded",
  scheduledAt: "2026-10-21T02:00:00.000Z",
  startedAt: "2026-10-21T02:00:00.000Z",
  finishedAt: "2026-10-21T02:00:01.000Z",
  durationMs: 1000,
  nextRunAt: null,
  disabledReason: "run_once_done",
  enabled: false,
  version: 2,
};

it("uses the same field set for execution results and task changes", () => {
  const execution = buildWebhookPayload(run);
  const update = buildEventPayload({
    event: "task.updated",
    eventId: "update-1",
    occurredAt: run.scheduledAt,
    taskId: run.taskId,
    taskName: run.taskName,
    status: "disabled",
    nextRunAt: null,
    disabledReason: "no_future_schedule",
    error: { code: "NO_FUTURE_SCHEDULE" },
    result: { action: "resume", disabledReason: "no_future_schedule" },
  });
  expect(Object.keys(update).sort()).toEqual(Object.keys(execution).sort());
  expect(update).toMatchObject({
    runId: null,
    status: "disabled",
    nextRunAt: null,
    disabledReason: "no_future_schedule",
    error: { code: "NO_FUTURE_SCHEDULE" },
    result: { action: "resume", disabledReason: "no_future_schedule" },
  });
  expect(execution).toMatchObject({
    event: "execution.completed",
    eventId: "execution:run-1",
    occurredAt: run.finishedAt,
    result: { scheduledAt: run.scheduledAt, durationMs: 1000, disabledReason: "run_once_done" },
    runId: run.runId,
    status: "disabled",
    nextRunAt: run.nextRunAt,
    disabledReason: run.disabledReason,
  });
});

it("keeps zero, false, and error details while using a stable execution event ID", () => {
  const input = { ...run, status: "failed", durationMs: 0, error: { message: "HTTP 500" } };
  expect(buildWebhookPayload(input)).toMatchObject({
    status: "disabled",
    result: { enabled: false, durationMs: 0, executionStatus: "failed" },
    error: input.error,
  });
  expect(buildWebhookPayload(input).eventId).toBe(buildWebhookPayload(input).eventId);
});

it("exposes only the common envelope at the top level", () => {
  expect(Object.keys(buildWebhookPayload(run)).sort()).toEqual(
    [
      "event",
      "eventId",
      "occurredAt",
      "taskId",
      "taskName",
      "runId",
      "status",
      "error",
      "result",
      "nextRunAt",
      "disabledReason",
      "scheduledAt",
      "startedAt",
      "finishedAt",
      "durationMs",
    ].sort(),
  );
  expect(
    buildEventPayload({
      event: "task.updated",
      eventId: "e",
      occurredAt: run.scheduledAt,
      taskId: "t",
      taskName: "n",
      status: "enabled",
    }),
  ).toMatchObject({
    error: null,
    result: null,
    runId: null,
    nextRunAt: null,
    disabledReason: null,
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
  });
});

it("keeps the legacy top-level schedule fields consistent with execution details", () => {
  const nextRunAt = "2026-10-22T02:00:00.000Z";
  const payload = buildWebhookPayload({ ...run, enabled: true, nextRunAt, disabledReason: null });
  expect(payload).toMatchObject({
    nextRunAt,
    disabledReason: null,
    result: { nextRunAt, disabledReason: null },
  });
  for (const key of ["scheduledAt", "startedAt", "finishedAt", "durationMs"] as const) {
    expect(payload[key]).toBe(run[key]);
    expect(payload.result).toHaveProperty(key, run[key]);
  }
  const zeroDuration = buildWebhookPayload({ ...run, durationMs: 0 });
  expect(zeroDuration.durationMs).toBe(0);
  expect(buildWebhookPayload({ ...run, startedAt: null, finishedAt: null }).startedAt).toBeNull();
  expect(buildWebhookPayload({ ...run, startedAt: null, finishedAt: null }).finishedAt).toBeNull();
});

it("task status and stop reason never depend on whether an execution succeeded", () => {
  for (const executionStatus of ["succeeded", "failed", "dead"]) {
    expect(
      buildWebhookPayload({
        ...run,
        status: executionStatus,
        enabled: true,
        disabledReason: "manual",
      }),
    ).toMatchObject({
      status: "enabled",
      disabledReason: null,
      result: { executionStatus, disabledReason: null },
    });
    expect(buildWebhookPayload({ ...run, status: executionStatus })).toMatchObject({
      status: "disabled",
      disabledReason: "run_once_done",
      result: { executionStatus },
    });
  }
  expect(taskStateFields(false, null)).toEqual({ status: "disabled", disabledReason: "unknown" });
});

it("refreshes both copies of task state without losing execution data", () => {
  const payload = withWebhookTaskState(
    buildWebhookPayload(run),
    {
      enabled: true,
      disabledReason: "manual",
      nextRunAt: new Date(run.scheduledAt),
      disabledAt: null,
      version: 3,
    },
    "succeeded",
  );
  expect(payload).toMatchObject({
    status: "enabled",
    disabledReason: null,
    result: { enabled: true, disabledReason: null, version: 3, executionStatus: "succeeded" },
  });
  expect(payload.result).toHaveProperty("nextRunAt", payload.nextRunAt);
  expect(payload.scheduledAt).toBe(run.scheduledAt);
});
