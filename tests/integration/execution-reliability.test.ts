import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/db";
import { registerExecutor } from "../../src/modules/execution/registry";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";
import { claimDueItems } from "../../worker/scheduler";
import { classifyError } from "../../src/lib/retry";
import { HttpError } from "../../src/lib/errors";
import { encryptJson } from "../../src/lib/crypto";
import * as taskService from "../../src/modules/task/service";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

describe("retry and edit recovery", () => {
  it("records shutdown during an external request as interrupted without a business retry", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId);
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    registerExecutor("noop", async ({ signal }) => new Promise((_resolve, reject) => {
      started(); signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    const run = runTaskWithScheduledAt({ id: task.id, taskType: "noop", payload: {}, payloadSecrets: null,
      timeoutMs: 5000, maxAttempts: 3, tenantId, taskName: task.name, recipients: [], notifyOn: [], webhookUrl: null, webhookSecret: null,
    }, new Date(), "scheduled", { externalSignal: controller.signal });
    await ready; controller.abort();
    expect((await run).status).toBe("interrupted");
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(1);
  });
  it("retains a durable next attempt when shutdown interrupts backoff", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId);
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    registerExecutor("noop", async () => { throw new HttpError(503, "temporarily unavailable"); });
    const controller = new AbortController();
    const run = runTaskWithScheduledAt({
      id: task.id, taskType: "noop", payload: {}, payloadSecrets: null,
      timeoutMs: 1000, maxAttempts: 2, retryDelayMs: 1000,
      tenantId, taskName: task.name, recipients: [], notifyOn: [], webhookUrl: null, webhookSecret: null,
    }, new Date(), "scheduled", { externalSignal: controller.signal }).catch((e) => e);
    let failed = false;
    for (let n = 0; n < 100; n += 1) {
      failed = (await prisma.taskExecution.count({ where: { taskId: task.id, status: "failed" } })) > 0;
      if (failed) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    controller.abort();
    await run;
    const pending = await prisma.taskExecution.findFirst({ where: { taskId: task.id, attempt: 2 } });
    expect(failed).toBe(true);
    expect(pending?.status).toBe("pending");
    expect(pending?.nextAttemptAt).toBeInstanceOf(Date);
  });

  it("classifies fetch TypeError with a nested network cause as retryable", () => {
    expect(classifyError(new TypeError("fetch failed", { cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }) }))).toBe("retryable");
  });

  it("preserves the existing request secrets when PATCH repeats the task type", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId, { taskType: "http", payload: { url: "http://127.0.0.1:3333", method: "POST" } });
    await prisma.task.update({ where: { id: task.id }, data: { payloadSecrets: encryptJson({ headers: { test: "retained" }, body: "retained" }) } });
    const updated = await taskService.update(tenantId, task.id, { version: task.version, taskType: "http", name: "renamed" });
    expect(updated.payload).toMatchObject({ headers: { test: "retained" }, body: "retained" });
  });
});
async function setup() {
  const tenant = await createTestTenant("reliability");
  tenants.push(tenant.id);
  await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  return tenant.id;
}

describe("durable execution claims", () => {
  it("persists concurrent distinct ticks of one task without deadlocking quota writes", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId);
    registerExecutor("noop", async () => ({ result: { ok: true } }));
    const definition = { id: task.id, taskType: "noop" as const, payload: {}, payloadSecrets: null,
      timeoutMs: 1000, maxAttempts: 0, tenantId, taskName: task.name,
      recipients: [], notifyOn: [], webhookUrl: null, webhookSecret: null };
    const now = Date.now();
    const results = await Promise.allSettled(Array.from({ length: 4 }, (_, n) =>
      runTaskWithScheduledAt(definition, new Date(now + n), "scheduled")));
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(4);
  });
  it("persists the tick and consumes quota before returning the claim", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 3000) });
    const items = await claimDueItems("reliable-a", 60, 1);
    expect(items).toHaveLength(1);
    const executions = await prisma.taskExecution.findMany({ where: { taskId: task.id } });
    expect(executions).toHaveLength(1);
    expect(executions[0]?.scheduledAt).toEqual(task.nextRunAt);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(1);
  });

  it("shares one capacity budget across scheduled and manual work", async () => {
    const tenantId = await setup();
    await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 3000) });
    const manualTask = await createTestTask(tenantId);
    await prisma.taskExecution.create({ data: {
      taskId: manualTask.id, idempotencyKey: `manual-${manualTask.id}`,
      scheduledAt: new Date(), attempt: 1, trigger: "manual", status: "pending",
    } });
    const items = await claimDueItems("reliable-a", 60, 1);
    expect(items).toHaveLength(1);
  });

  it("only invokes the executor once for concurrent callers of the same tick", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId);
    let calls = 0;
    registerExecutor("noop", async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 200));
      return { result: { ok: true } };
    });
    const definition = {
      id: task.id, taskType: "noop" as const, payload: {}, payloadSecrets: null,
      timeoutMs: 1000, maxAttempts: 0, tenantId, taskName: task.name,
      recipients: [], notifyOn: [], webhookUrl: null, webhookSecret: null,
    };
    const tick = new Date();
    await Promise.allSettled([
      runTaskWithScheduledAt(definition, tick, "scheduled"),
      runTaskWithScheduledAt(definition, tick, "scheduled"),
    ]);
    expect(calls).toBe(1);
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(1);
  });
});
