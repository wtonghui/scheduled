import { expect, it } from "vitest";
import { buildEventPayload, buildWebhookPayload } from "../../src/modules/webhook/service";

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
    error: { code: "NO_FUTURE_SCHEDULE" },
    result: { action: "resume", disabledReason: "no_future_schedule" },
  });
  expect(Object.keys(update).sort()).toEqual(Object.keys(execution).sort());
  expect(update).toMatchObject({
    runId: null,
    status: "disabled",
    error: { code: "NO_FUTURE_SCHEDULE" },
    result: { action: "resume", disabledReason: "no_future_schedule" },
  });
  expect(execution).toMatchObject({
    event: "execution.completed",
    eventId: "execution:run-1",
    occurredAt: run.finishedAt,
    result: { scheduledAt: run.scheduledAt, durationMs: 1000, disabledReason: "run_once_done" },
    runId: run.runId,
    status: run.status,
  });
});

it("keeps zero, false, and error details while using a stable execution event ID", () => {
  const input = { ...run, status: "failed", durationMs: 0, error: { message: "HTTP 500" } };
  expect(buildWebhookPayload(input)).toMatchObject({
    result: { enabled: false, durationMs: 0 },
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
  ).toMatchObject({ error: null, result: null, runId: null });
});
