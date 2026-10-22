import http from "node:http";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { config } from "../../src/lib/config";
import { prisma } from "../../src/lib/db";
import { registerDefaultExecutors } from "../../src/modules/execution/register";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";
import { listWebhookDeliveries } from "../../src/modules/notification/repository";
import * as tasks from "../../src/modules/task/service";
import { buildTaskSignature } from "../../src/modules/webhook/signature";
import * as taskEvents from "../../src/modules/webhook/task-events";
import { runArchiveOnce } from "../../worker/archive";
import { claimDueItems } from "../../worker/scheduler";
import { runWebhookRelayOnce } from "../../worker/webhook-relay";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

let tenantId: string;
let tokenId: string;
let url: string;
let server: http.Server;
let failNext = false;
const hits: Array<{ body: string; headers: http.IncomingHttpHeaders }> = [];
afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", () => {
      hits.push({ body, headers: req.headers });
      res.statusCode = failNext ? 500 : 200;
      failNext = false;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  url = `http://127.0.0.1:${address.port}/hook`;
  tenantId = (await createTestTenant("task-update-webhook")).id;
  tokenId = (await createTestToken(tenantId, ["tasks:read", "tasks:write"])).id;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupTenant(tenantId);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function create(name: string, webhookUrl: string | null = url) {
  return tasks.create(tenantId, tokenId, {
    name,
    runAt: new Date(Date.now() + 3600000).toISOString(),
    taskType: "noop",
    payload: {},
    recipients: [],
    webhookUrl: webhookUrl ?? undefined,
  });
}

it("notifies pause and expired resume with the persisted state, without executing", async () => {
  const task = await create("expired-resume");
  const paused = await tasks.update(tenantId, task.id, { enabled: false, version: task.version });
  await prisma.task.update({
    where: { id: task.id },
    data: { runAt: new Date(Date.now() - 60000) },
  });
  const resumed = await tasks.update(tenantId, task.id, { enabled: true, version: paused.version });
  expect(resumed).toMatchObject({
    enabled: false,
    disabledReason: "no_future_schedule",
    nextRunAt: null,
  });
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
  const deliveries = await prisma.webhookDelivery.findMany({
    where: { taskId: task.id },
    orderBy: { id: "asc" },
  });
  expect(deliveries).toHaveLength(2);
  expect(deliveries[0].payload).toMatchObject({
    event: "task.updated",
    status: "disabled",
    error: null,
    result: { action: "pause", disabledReason: "manual" },
  });
  expect(deliveries[1].payload).toMatchObject({
    event: "task.updated",
    status: "disabled",
    error: { code: "NO_FUTURE_SCHEDULE", message: expect.any(String) },
    nextRunAt: null,
    disabledReason: "no_future_schedule",
    result: {
      action: "resume",
      disabledReason: "no_future_schedule",
      nextRunAt: null,
      version: resumed.version,
    },
  });
  expect(deliveries.every((row) => row.runId === null && row.eventId)).toBe(true);
  expect((await listWebhookDeliveries(tenantId, task.id, 1, 20)).total).toBe(2);
  expect((await listWebhookDeliveries("another-tenant", task.id, 1, 20)).total).toBe(0);
  const resumeDelivery = deliveries[1];
  failNext = true;
  // Isolate this delivery so the first request deterministically fails.
  await prisma.webhookDelivery.update({
    where: { id: deliveries[0].id },
    data: { nextRetryAt: new Date(Date.now() + 3600000) },
  });
  await runWebhookRelayOnce(100);
  expect(
    (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: resumeDelivery.id } })).status,
  ).toBe("failed");
  await prisma.webhookDelivery.update({
    where: { id: resumeDelivery.id },
    data: { nextRetryAt: new Date(Date.now() - 1000) },
  });
  await runWebhookRelayOnce(100);
  expect(
    (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: resumeDelivery.id } })).status,
  ).toBe("sent");
  const hit = hits.findLast((entry) => entry.headers["x-event-id"] === resumeDelivery.eventId);
  if (!hit) throw new Error("task event was not delivered");
  expect(hit.headers["x-execution-id"]).toBe(resumeDelivery.eventId);
  const signature = hit.headers["x-scheduled-signature"] as string;
  const timestamp = Number(signature.match(/t=(\d+)/)?.[1]);
  expect(signature).toBe(buildTaskSignature(config.TASK_CALLBACK_SIGN_SECRET, timestamp, hit.body));
});

it("notifies configuration changes safely, suppresses no-op writes and version conflicts", async () => {
  const task = await create("config-change");
  const updated = await tasks.update(tenantId, task.id, { name: "renamed", version: task.version });
  const noop = await tasks.update(tenantId, task.id, { name: "renamed", version: updated.version });
  expect(await prisma.webhookDelivery.count({ where: { taskId: task.id } })).toBe(1);
  await expect(
    tasks.update(tenantId, task.id, { name: "conflict", version: task.version }),
  ).rejects.toMatchObject({ status: 409 });
  const changed = await tasks.update(tenantId, task.id, {
    taskType: "http",
    payload: { url: `${url}/execute`, headers: { Authorization: "secret-value" } },
    version: noop.version,
  });
  const rows = await prisma.webhookDelivery.findMany({ where: { taskId: task.id } });
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows.map((row) => row.payload))).not.toContain("secret-value");
  expect(rows[1].payload).toMatchObject({
    result: { changedFields: expect.arrayContaining(["payload"]) },
  });
  const unchanged = await tasks.update(tenantId, task.id, {
    payload: { url: `${url}/execute`, headers: { Authorization: "secret-value" } },
    version: changed.version,
  });
  expect(await prisma.webhookDelivery.count({ where: { taskId: task.id } })).toBe(2);
  await tasks.update(tenantId, task.id, { webhookUrl: null, version: unchanged.version });
  expect(await prisma.webhookDelivery.count({ where: { taskId: task.id } })).toBe(2);
  const withoutUrl = await create("without-webhook", null);
  await tasks.update(tenantId, withoutUrl.id, {
    name: "without-url-updated",
    version: withoutUrl.version,
  });
  expect(await prisma.webhookDelivery.count({ where: { taskId: withoutUrl.id } })).toBe(0);
});

it("rolls back the task update when outbox persistence fails", async () => {
  const task = await create("atomic-update");
  const spy = vi
    .spyOn(taskEvents, "enqueueTaskUpdated")
    .mockRejectedValueOnce(new Error("outbox unavailable"));
  await expect(
    tasks.update(tenantId, task.id, { enabled: false, version: task.version }),
  ).rejects.toThrow("outbox unavailable");
  spy.mockRestore();
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({
    enabled: true,
    version: task.version,
  });
});

it("emits one auto-stop event when a single-run tick is missed", async () => {
  const task = await create("missed-once");
  await prisma.task.update({
    where: { id: task.id },
    data: { nextRunAt: new Date(Date.now() - 120000) },
  });
  await claimDueItems("task-event-worker", 60, 200);
  await claimDueItems("task-event-worker", 60, 200);
  const rows = await prisma.webhookDelivery.findMany({ where: { taskId: task.id } });
  expect(rows).toHaveLength(1);
  expect(rows[0].payload).toMatchObject({
    status: "disabled",
    error: null,
    result: { action: "auto_stop", disabledReason: "missed" },
  });
});

it("notifies a successful resume and only the winning concurrent update", async () => {
  const task = await create("future-resume");
  const paused = await tasks.update(tenantId, task.id, { enabled: false, version: task.version });
  const results = await Promise.allSettled([
    tasks.update(tenantId, task.id, { enabled: true, version: paused.version }),
    tasks.update(tenantId, task.id, { enabled: true, version: paused.version }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const rows = await prisma.webhookDelivery.findMany({
    where: { taskId: task.id },
    orderBy: { id: "asc" },
  });
  expect(rows).toHaveLength(2);
  expect(rows[1].payload).toMatchObject({
    status: "enabled",
    error: null,
    nextRunAt: expect.any(String),
    disabledReason: null,
    result: { action: "resume", disabledReason: null },
  });
});

it("notifies automatic single-run completion, quota exhaustion and end-window expiry once", async () => {
  for (const reason of ["run_once_done", "max_runs", "ends_at"] as const) {
    const task = await create(`auto-${reason}`);
    const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW(3) AS now`;
    const tick = new Date(clock.now.getTime() - 1000);
    await prisma.task.update({
      where: { id: task.id },
      data: {
        nextRunAt: tick,
        ...(reason === "max_runs" ? { maxRuns: 1, consumedRuns: 1 } : {}),
        ...(reason === "ends_at" ? { endsAt: new Date(tick.getTime() - 1000) } : {}),
      },
    });
    await Promise.all([claimDueItems("auto-a", 60, 200), claimDueItems("auto-b", 60, 200)]);
    const rows = await prisma.webhookDelivery.findMany({ where: { taskId: task.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({
      status: "disabled",
      error: null,
      result: { action: "auto_stop", disabledReason: reason },
    });
    // The claim reserves the single run; do not leave a lease blocking cleanup.
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: null, claimedUntil: null },
    });
  }
});

it("archives independent task events and deletes their history with the task", async () => {
  const task = await create("archive-events");
  const updated = await tasks.update(tenantId, task.id, {
    name: "archive-renamed",
    version: task.version,
  });
  await prisma.webhookDelivery.updateMany({
    where: { tenantId, taskId: { not: task.id }, status: { in: ["pending", "failed"] } },
    data: { nextRetryAt: new Date(Date.now() + 3600000) },
  });
  await runWebhookRelayOnce(100);
  const delivery = await prisma.webhookDelivery.findFirstOrThrow({ where: { taskId: task.id } });
  await prisma.webhookDelivery.update({
    where: { id: delivery.id },
    data: { createdAt: new Date("2000-01-01T00:00:00Z") },
  });
  await runArchiveOnce();
  const archived = await prisma.$queryRawUnsafe<Array<{ event_id: string; task_id: string }>>(
    "SELECT event_id, task_id FROM webhook_delivery_archive WHERE id = ?",
    delivery.id,
  );
  expect(archived[0]).toMatchObject({ event_id: delivery.eventId, task_id: task.id });
  expect(await prisma.webhookDelivery.findUnique({ where: { id: delivery.id } })).toBeNull();
  await tasks.update(tenantId, task.id, { enabled: false, version: updated.version });
  await tasks.remove(tenantId, task.id);
  expect(await prisma.webhookDelivery.count({ where: { taskId: task.id } })).toBe(0);
  expect(
    await prisma.$queryRawUnsafe(
      "SELECT id FROM webhook_delivery_archive WHERE task_id = ?",
      task.id,
    ),
  ).toEqual([]);
});

it("delivers task updates and execution results with the same shape and event header", async () => {
  registerDefaultExecutors();
  const task = await create("unified-format");
  const updated = await tasks.update(tenantId, task.id, {
    name: "unified-renamed",
    version: task.version,
  });
  const execution = await runTaskWithScheduledAt(
    {
      id: task.id,
      taskName: updated.name,
      tenantId,
      taskType: "noop",
      payload: {},
      payloadSecrets: null,
      timeoutMs: 1000,
      maxAttempts: 0,
      recipients: [],
      notifyOn: [],
      webhookUrl: url,
      webhookSecret: null,
    },
    new Date(),
    "manual",
  );
  const rows = await prisma.webhookDelivery.findMany({
    where: { taskId: task.id },
    orderBy: { id: "asc" },
  });
  expect(rows).toHaveLength(2);
  const [update, completed] = rows;
  expect(Object.keys(update.payload ?? {}).sort()).toEqual(
    Object.keys(completed.payload ?? {}).sort(),
  );
  expect(completed.payload).toMatchObject({
    event: "execution.completed",
    eventId: completed.eventId,
    runId: execution.executionId,
    status: "succeeded",
    error: null,
    result: { enabled: true, version: updated.version, durationMs: expect.any(Number) },
  });
  expect(update.payload).toMatchObject({
    event: "task.updated",
    runId: null,
    status: "enabled",
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    result: { action: "update" },
  });
  await prisma.webhookDelivery.updateMany({
    where: { tenantId, taskId: { not: task.id }, status: { in: ["pending", "failed"] } },
    data: { nextRetryAt: new Date(Date.now() + 3600000) },
  });
  await runWebhookRelayOnce(100);
  for (const row of rows) {
    const hit = hits.findLast((entry) => entry.headers["x-event-id"] === row.eventId);
    if (!hit) throw new Error("unified event was not delivered");
    expect(JSON.parse(hit.body).eventId).toBe(row.eventId);
    expect(hit.headers["x-execution-id"]).toBe(row.runId ?? row.eventId);
  }
});
