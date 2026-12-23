import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/db";
import { registerExecutor } from "../../src/executors/registry";
import { runTaskWithScheduledAt } from "../../src/modules/attempt/service";
import { claimDueItems } from "../../worker/legacy-claim";
import { renewTaskLeases } from "../../worker/lease";
import { createRunner } from "../../worker/runner";
import { classifyError } from "../../src/lib/retry";
import { HttpError } from "../../src/lib/errors";
import { encryptJson } from "../../src/lib/crypto";
import * as taskService from "../../src/modules/task/service";
import * as aliases from "../../src/modules/field-alias/service";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

describe("retry and edit recovery", () => {
  it("restores frozen retries after changing the retry budget from 2 to 0", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId, {
      maxAttempts: 2, payload: { url: "original" }, nextRunAt: new Date(Date.now() - 5000),
    });
    await prisma.task.update({ where: { id: task.id }, data: {
      payloadSecrets: new Uint8Array(encryptJson({ body: "private" })), retryDelayMs: 10000,
    } });
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const controller = new AbortController();
    registerExecutor("noop", async () => { throw new HttpError(503, "unavailable"); });
    const first = createRunner(1, { abortSignal: controller.signal });
    first.submit(await claimDueItems("old", 60, 1));
    try {
      await vi.waitFor(async () => {
        expect(await prisma.taskExecution.count({ where: { taskId: task.id, attempt: 2 } })).toBe(1);
      }, { timeout: 4000 });
    } finally {
      controller.abort();
      await first.drain(3000);
    }
    const past = new Date(Date.now() - 3000);
    await prisma.task.update({ where: { id: task.id }, data: {
      version: { increment: 1 }, maxAttempts: 0, timeoutMs: 1500, payload: { url: "edited" },
      payloadSecrets: null, claimedUntil: past,
    } });
    await prisma.taskExecution.updateMany({ where: { taskId: task.id, attempt: 2 },
      data: { claimExpiresAt: past, nextAttemptAt: past } });
    const retry = await claimDueItems("new", 60, 1);
    expect(retry[0]?.task).toMatchObject({
      version: task.version, maxAttempts: 2, payload: { url: "original" }, timeoutMs: task.timeoutMs,
      retryDelayMs: 10000, payloadSecrets: expect.any(Uint8Array),
    });
    const calls: unknown[] = [];
    registerExecutor("noop", async ({ task, attempt }) => {
      calls.push([attempt, task.payload.url]);
      if (task.payload.url === "edited") throw new HttpError(503, "unavailable");
      return { result: {} };
    });
    const runner = createRunner(1);
    runner.submit(retry);
    await runner.drain(3000);
    await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: past } });
    const next = await claimDueItems("new", 60, 1);
    expect(next[0]?.task.maxAttempts).toBe(0);
    runner.submit(next);
    await runner.drain(3000);
    expect(calls).toEqual([[2, "original"], [1, "edited"]]);
    const rows = await prisma.taskExecution.findMany({ where: { taskId: task.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => r.status)).toEqual(["failed", "succeeded", "dead"]);
    expect(rows.map(r => r.taskVersion)).toEqual([task.version, task.version, task.version + 1]);
    expect(rows[0]?.logicalRunId).toBeTruthy();
    expect(rows[1]?.logicalRunId).toBe(rows[0]?.logicalRunId);
    expect(rows[2]?.logicalRunId).not.toBe(rows[0]?.logicalRunId);
    expect(rows[1]?.executionSnapshot).toEqual(rows[0]?.executionSnapshot);
    expect(Buffer.from(rows[0]!.executionSnapshot!).toString()).not.toContain("original");
  }, 15000);

  it("closes a legacy retry beyond budget without calling the executor", async () => {
    const task = await createTestTask(await setup(), { maxAttempts: 0 });
    const row = await prisma.taskExecution.create({ data: {
      taskId: task.id, idempotencyKey: task.id + ":legacy", attempt: 2,
      scheduledAt: new Date(), trigger: "scheduled", nextAttemptAt: new Date(Date.now() - 3000),
    } });
    const execute = vi.fn(async () => ({ result: {} }));
    registerExecutor("noop", execute);
    const runner = createRunner(1);
    runner.submit(await claimDueItems("legacy", 60, 1));
    await runner.drain(3000);
    expect(execute).not.toHaveBeenCalled();
    expect(await prisma.taskExecution.findUnique({ where: { id: row.id } })).toMatchObject({
      status: "interrupted", error: { class: "retry_budget_changed" },
    });
    expect(await claimDueItems("legacy", 60, 1)).toHaveLength(0);
  });

  it("freezes manual requests on enqueue without touching the scheduled lease", async () => {
    const tenantId = await setup();
    const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 5000) });
    const [scheduled] = await claimDueItems("scheduled", 60, 1);
    await taskService.runTaskNow(tenantId, task.id);
    await prisma.task.update({ where: { id: task.id }, data: { name: "edited" } });
    const items = await claimDueItems("manual", 60, 1);
    expect(items[0]?.task.taskName).toBe(task.name);
    registerExecutor("noop", async () => ({ result: {} }));
    const runner = createRunner(1);
    runner.submit(items);
    await runner.drain(3000);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).leaseToken).toBe(scheduled!.claimToken);
  });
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
    await prisma.task.update({ where: { id: task.id }, data: { payloadSecrets: new Uint8Array(encryptJson({ headers: { test: "retained" }, body: "retained" })) } });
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
  it.each(["due", "run", "queue", "skip", "pause"])("rejects stale %s candidates before commit", async (policy) => {
    const task = await createTestTask(await setup(), { nextRunAt: new Date(Date.now() - 5000) });
    if (policy !== "due" && policy !== "pause") {
      await prisma.task.update({ where: { id: task.id }, data: {
        overlapPolicy: policy, claimedBy: "busy", claimedUntil: new Date(Date.now() + 60000),
      } });
    }
    // 字段别名加载位于候选读取和条件写之间，在此提交另一事务的修改。
    vi.spyOn(aliases, "loadFieldAliasesForTokens").mockImplementationOnce(async () => {
      await prisma.task.update({ where: { id: task.id }, data: policy === "pause"
        ? { enabled: false } : { version: { increment: 1 }, payload: { url: "edited" } } });
      return new Map();
    });
    expect(await claimDueItems("stale", 60, 1)).toHaveLength(0);
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      enabled: policy !== "pause", nextRunAt: task.nextRunAt, consumedRuns: 0,
    });
    if (policy === "due") {
      const [fresh] = await claimDueItems("fresh", 60, 1);
      expect(fresh?.task.payload.url).toBe("edited");
    }
  });

  it("runs consecutive 10s ticks within a 60s lease", async () => {
    const task = await createTestTask(await setup(), {
      cron: null, scheduleIntervalSeconds: 10, nextRunAt: new Date(Date.now() - 3000),
    });
    registerExecutor("noop", async () => ({ result: { ok: true } }));
    const runner = createRunner(1);
    for (let tick = 0; tick < 2; tick++) {
      if (tick) await prisma.task.update({
        where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 1000) },
      });
      const items = await claimDueItems("short", 60, 1);
      expect(items).toHaveLength(1);
      runner.submit(items);
      await runner.drain(10000);
      expect(runner.inFlightCount).toBe(0);
    }
    expect(await prisma.taskExecution.count({ where: { taskId: task.id, status: "succeeded" } })).toBe(2);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).claimedUntil).toBeNull();
  });

  it.each(["same", "other"])("late completion cannot release a new claim by %s worker", async (worker) => {
    const task = await createTestTask(await setup(), { nextRunAt: new Date(Date.now() - 5000) });
    const first = await claimDueItems("same", 60, 1);
    await prisma.task.update({ where: { id: task.id }, data: {
      overlapPolicy: "run", nextRunAt: new Date(Date.now() - 2000),
    } });
    const [next] = await claimDueItems(worker, 60, 1);
    expect(next?.claimToken).toBeTruthy();
    registerExecutor("noop", async () => ({ result: {} }));
    const runner = createRunner(1);
    runner.submit(first);
    await runner.drain(3000);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      claimedBy: worker, leaseToken: next!.claimToken, claimedUntil: expect.any(Date),
    });
  });

  it.each(["same", "other"])("protects parallel leases when %s worker finishes first", async (worker) => {
    const task = await createTestTask(await setup(), { nextRunAt: new Date(Date.now() - 5000) });
    const first = await claimDueItems("same", 60, 1);
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    registerExecutor("noop", async ({ runId }) => {
      if (runId === first[0]?.executionId) await wait;
      return { result: { ok: true } };
    });
    const slow = createRunner(1);
    slow.submit(first);
    const due = (ms: number, overlapPolicy: string) => prisma.task.update({
      where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - ms), overlapPolicy },
    });
    try {
      await due(4000, "skip");
      expect(await claimDueItems(worker, 60, 1)).toHaveLength(0);
      expect(await prisma.taskExecution.count({ where: { taskId: task.id, status: "skipped" } })).toBe(1);
      await due(3000, "run");
      const next = await claimDueItems(worker, 60, 1);
      expect(next).toHaveLength(1);
      const fast = createRunner(1);
      fast.submit(next);
      await fast.drain(3000);
      expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).claimedBy).toBe("same");
      expect(await renewTaskLeases(slow.runningClaims, "same", 90)).toBe(1);
    } finally {
      finish();
      await slow.drain(3000);
    }
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).claimedUntil).toBeNull();
  });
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
