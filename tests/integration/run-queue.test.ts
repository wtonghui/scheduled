import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/db";
import { HttpError } from "../../src/lib/errors";
import { register } from "../../src/lib/metrics";
import { registerExecutor } from "../../src/executors/registry";
import { cancelPendingExecutions, list, runTaskNow, update } from "../../src/modules/task/service";
import { syncDefaultSchedules } from "../../src/modules/schedule/repository";
import { decideMisfire } from "../../src/modules/schedule/misfires";
import { createPollSignal } from "../../worker/dispatcher";
import { refreshQueueMetrics } from "../../worker/queue-metrics";
import { claimReadyRuns } from "../../src/modules/run/queue";
import { createWorkerClaim } from "../../worker/claim";
import { createRunner } from "../../worker/runner";
import { claimDueItems } from "../../worker/legacy-claim";
import { enqueueDueRuns } from "../../scheduler/scanner";
import { releaseUnstartedClaims } from "../../worker/lease";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

async function setup(queued = true) {
  const { id } = await createTestTenant("queue");
  tenants.push(id);
  const token = await createTestToken(id, ["tasks:write"]);
  await prisma.tenant.update({ where: { id }, data: { runQueueEnabled: queued } });
  registerExecutor("noop", async () => ({ result: { ok: true } }));
  return { tenantId: id, ownerTokenId: token.id };
}

it.each(["skip", "fire_once", "catch_up", "manual"])("applies %s to missed intervals exactly once", async (policy) => {
  const { tenantId, ownerTokenId } = await setup();
  const tick = new Date(Date.now() - 245000);
  const task = await createTestTask(tenantId, { cron: null, scheduleIntervalSeconds: 60, nextRunAt: tick, recipients: [] });
  await prisma.task.update({ where: { id: task.id }, data: {
    misfirePolicy: policy, misfireGraceMs: 1000, maxRuns: 3,
  } });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s1", 5);
  expect(await enqueueDueRuns("s2", 5)).toBe(0);
  const runs = await prisma.taskRun.findMany({ where: { tenantId }, orderBy: { scheduledAt: "asc" } });
  const quota = policy === "catch_up" ? 3 : policy === "fire_once" ? 1 : 0;
  const schedule = await prisma.taskSchedule.findUniqueOrThrow({ where: { id: task.id } });
  expect(schedule.consumedRuns).toBe(quota);
  expect(schedule.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
    nextRunAt: schedule.nextRunAt, consumedRuns: quota,
  });
  expect(runs).toHaveLength(policy === "manual" ? 1 : quota);
  if (policy === "skip") {
    expect(await prisma.taskExecution.findFirst({ where: { taskId: task.id } })).toMatchObject({
      status: "skipped", trigger: "missed", error: { class: "misfire", graceMs: 1000 },
    });
    return;
  }
  if (policy === "manual") {
    expect(await claimReadyRuns("w", 60, 1)).toHaveLength(0);
    const runId = runs[0]!.id;
    await expect(decideMisfire("wrong", task.id, runId, "run", ownerTokenId)).rejects.toMatchObject({ status: 404 });
    await decideMisfire(tenantId, task.id, runId, "run", ownerTokenId);
    await expect(decideMisfire(tenantId, task.id, runId, "run", ownerTokenId)).rejects.toMatchObject({ status: 409 });
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(1);
  }
  const runner = createRunner(2);
  for (const [n, run] of runs.entries()) {
    const items = await claimReadyRuns("w", 60, 2);
    expect(items).toHaveLength(1);
    expect(items[0]?.scheduledAt.getTime()).toBe(tick.getTime() + n * 60000);
    runner.submit(items);
    await runner.drain(10000);
    expect(await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "succeeded", reviewedBy: policy === "manual" ? ownerTokenId : null,
    });
  }
}, 25000);

it("bounds catch_up to ten ticks within a day with the original interval alignment", async () => {
  const { tenantId } = await setup(false);
  const tick = new Date(Date.now() - 3 * 86400000 - 12345);
  const task = await createTestTask(tenantId, { cron: null, scheduleIntervalSeconds: 60, nextRunAt: tick });
  await prisma.task.update({ where: { id: task.id }, data: { misfirePolicy: "catch_up" } });
  expect(await claimDueItems("legacy", 60, 1)).toHaveLength(0);
  const runs = await prisma.taskRun.findMany({ where: { tenantId } });
  expect(runs).toHaveLength(10);
  expect(runs.every((r) => r.scheduledAt.getTime() >= Date.now() - 86400000 &&
    (r.scheduledAt.getTime() - tick.getTime()) % 60000 === 0)).toBe(true);
});

it("reports saturation, separate misfire and overlap counts, queue age and terminal streaks", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, {
    nextRunAt: new Date(Date.now() - 5000), recipients: [], maxAttempts: 0,
  });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s", 10);
  const old = new Date(Date.now() - 60000);
  await prisma.taskRun.updateMany({ where: { tenantId }, data: { createdAt: old } });
  for (const trigger of ["missed", "skipped", "manual"]) {
    await prisma.taskExecution.create({ data: {
      taskId: task.id, idempotencyKey: task.id + trigger, scheduledAt: old, attempt: 1, trigger,
      status: trigger === "manual" ? "interrupted" : "skipped",
    } });
  }
  await refreshQueueMetrics(8, 0);
  const samples = async () => (await register.metrics()).split("\n").filter((l) =>
    /^scheduled_(worker_slot|overlap_skips|misfires|verification|oldest_ready|max_consecutive|start_lag_seconds_count)/.test(l)
  ).join("\n");
  const metrics = await samples();
  expect(metrics).toContain("scheduled_worker_slot_ratio 1");
  expect(metrics).toContain("scheduled_overlap_skips_5m 1");
  expect(metrics).toContain("scheduled_misfires_5m 1");
  expect(metrics).toContain("scheduled_verification_pending 1");
  expect(metrics).toMatch(/scheduled_oldest_ready_seconds\{queue="run"\} [6-9]\d/);
  const runner = createRunner(1);
  registerExecutor("noop", async () => { throw new HttpError(422, "permanent"); });
  runner.submit(await claimReadyRuns("w", 60, 1));
  await runner.drain(10000);
  await refreshQueueMetrics(1, runner.freeSlots);
  const finished = await samples();
  expect(finished).toContain("scheduled_worker_slot_ratio 0");
  expect(finished).toContain("scheduled_max_consecutive_failures 1");
  expect(finished).toContain('scheduled_start_lag_seconds_count{phase="schedule_start"}');
  expect(finished).toContain('scheduled_start_lag_seconds_count{phase="enqueue_start"}');
  expect(finished).toContain('scheduled_start_lag_seconds_count{phase="schedule_enqueue"}');
}, 20000);

it("two schedulers enqueue one tick; unstarted recovery reuses the attempt", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 2000) });
  await syncDefaultSchedules(prisma, [task.id]);
  await Promise.all([enqueueDueRuns("s1", 5), enqueueDueRuns("s2", 5)]);
  expect(await prisma.taskRun.count({ where: { taskId: task.id } })).toBe(1);
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(1);
  expect((await prisma.taskSchedule.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(1);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
  const first = (await Promise.all([claimReadyRuns("a", 60, 1), claimReadyRuns("b", 60, 1)])).flat();
  expect(first).toHaveLength(1);
  await releaseUnstartedClaims(first);
  const second = await claimReadyRuns("c", 60, 1);
  expect(second[0]?.executionId).toBe(first[0]?.executionId);
  expect(second[0]?.claimToken).not.toBe(first[0]?.claimToken);
  const runner = createRunner(1);
  runner.submit(second);
  await runner.drain(10000);
  expect(runner.inFlightCount).toBe(0);
  expect(await prisma.taskRun.findFirst({ where: { tenantId } })).toMatchObject({ status: "succeeded" });
}, 15000);

it("retry_wait frees capacity, retains overlap and resumes the same run after manual work", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 5000), maxAttempts: 1 });
  await prisma.task.update({ where: { id: task.id }, data: { retryDelayMs: 60000 } });
  await syncDefaultSchedules(prisma, [task.id]);
  vi.spyOn(Math, "random").mockReturnValue(0.95);
  registerExecutor("noop", async ({ triggerType }) => {
    if (triggerType === 1) throw new HttpError(503, "retry");
    return {};
  });
  await enqueueDueRuns("s1", 10);
  const runner = createRunner(1);
  runner.submit(await claimReadyRuns("w1", 60, 1));
  await runner.drain(3000);
  expect(runner.freeSlots).toBe(1);
  const run = await prisma.taskRun.findFirstOrThrow({ where: { tenantId } });
  expect(run).toMatchObject({ status: "retry_wait", attempt: 2 });
  await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 1000), maxAttempts: 0 } });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s2", 10);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id, status: "skipped" } })).toBe(1);
  const manual = await runTaskNow(tenantId, task.id);
  expect(await claimDueItems("old", 60, 1)).toHaveLength(0);
  const items = await claimReadyRuns("w1", 60, 1);
  expect(items[0]?.executionId).toBe(manual.id);
  runner.submit(items);
  await runner.drain(3000);
  await prisma.taskRun.update({ where: { id: run.id }, data: { nextAttemptAt: new Date(Date.now()-1000) } });
  runner.submit(await claimReadyRuns("w2", 60, 1));
  await runner.drain(3000);
  expect(await prisma.taskRun.count({ where: { tenantId, status: "succeeded" } })).toBe(2);
  expect(await prisma.taskExecution.count({ where: { runId: run.id, logicalRunId: run.id } })).toBe(2);
}, 15000);

it("serves manual work alongside a slow execution and queues the next tick", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 4000), recipients: [] });
  await prisma.task.update({ where: { id: task.id }, data: { overlapPolicy: "queue" } });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s", 10);
  let finish!: () => void;
  const slow = new Promise<void>((resolve) => { finish = resolve; });
  registerExecutor("noop", async ({ triggerType }) => {
    if (triggerType === 1) await slow;
    return {};
  });
  const poll = createPollSignal();
  const runner = createRunner(2, { onAvailable: poll.wake });
  const claim = createWorkerClaim("w", 60, 8);
  runner.submit(await claim(1));
  try {
    await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 1000) } });
    await syncDefaultSchedules(prisma, [task.id]);
    await enqueueDueRuns("s", 10);
    const manual = await runTaskNow(tenantId, task.id);
    const items = await claim(runner.freeSlots);
    expect(items[0]?.executionId).toBe(manual.id);
    runner.submit(items);
    await poll.wait(5000);
    expect(runner.freeSlots).toBe(1);
    expect(await claim(1)).toHaveLength(0);
  } finally {
    finish();
    await runner.drain(10000);
  }
  const next = await claim(1);
  expect(next).toHaveLength(1);
  runner.submit(next);
  await runner.drain(10000);
  expect(await prisma.taskRun.count({ where: { tenantId, status: "succeeded" } })).toBe(3);
}, 25000);

it("cancels ready and manual runs and refunds scheduled quota only", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 2000) });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s", 10);
  await runTaskNow(tenantId, task.id);
  expect(await cancelPendingExecutions(tenantId, task.id)).toBe(2);
  expect(await prisma.taskRun.count({ where: { tenantId, status: "skipped" } })).toBe(2);
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(0);
  expect(await claimReadyRuns("w", 60, 1)).toHaveLength(0);
});

it("limits a busy tenant across workers and keeps another tenant eligible", async () => {
  const a = await setup();
  const b = await setup();
  await prisma.tenant.update({ where: { id: a.tenantId }, data: { concurrencyLimit: 1 } });
  for (const { tenantId } of [a, a, a, a, a, b]) {
    const task = await createTestTask(tenantId, { recipients: [] });
    await runTaskNow(tenantId, task.id);
  }
  const items = (await Promise.all(["w1", "w2"].map((w) => claimReadyRuns(w, 60, 3)))).flat();
  expect(items.map((i) => i.task.tenantId).sort()).toEqual([a.tenantId, b.tenantId].sort());
  expect(await claimReadyRuns("w3", 60, 1)).toHaveLength(0);
  const runner = createRunner(2);
  runner.submit(items);
  await runner.drain(10000);
  expect((await claimReadyRuns("w3", 60, 1))[0]?.task.tenantId).toBe(a.tenantId);
}, 30000);

it("shares the frozen downstream host limit across tenants and reclaims its existing reservation", async () => {
  const hostname = "queue-" + Date.now() + ".example.org";
  await prisma.downstreamLimit.create({ data: { hostname, concurrencyLimit: 1 } });
  try {
    for (const suffix of ["", ".:8443"]) {
      const { tenantId } = await setup();
      const task = await createTestTask(tenantId, {
        taskType: "http", payload: { url: "https://" + hostname.toUpperCase() + suffix + "/work" },
      });
      await runTaskNow(tenantId, task.id);
      await prisma.task.update({ where: { id: task.id }, data: { payload: { url: "https://changed.example.org/" } } });
    }
    const items = (await Promise.all(["a", "b"].map((w) => claimReadyRuns(w, 60, 2)))).flat();
    expect(items).toHaveLength(1);
    expect(await claimReadyRuns("c", 60, 1)).toHaveLength(0);
    await releaseUnstartedClaims(items);
    const recovery = await claimReadyRuns("d", 60, 2);
    expect(recovery.map((r) => r.executionId)).toEqual([items[0]!.executionId]);
    const { id, tenantId } = recovery[0]!.task;
    await cancelPendingExecutions(tenantId, id);
    const next = await claimReadyRuns("e", 60, 1);
    expect(next).toHaveLength(1);
    expect(next[0]!.task.id).not.toBe(id);
  } finally {
    await prisma.downstreamLimit.delete({ where: { hostname } });
  }
}, 30000);

it("rotates tenants with one slot and balances task priority with waiting time", async () => {
  const tenants = [await setup(), await setup()].sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  const preferred = [];
  for (const [i, { tenantId }] of tenants.entries()) {
    const low = await createTestTask(tenantId);
    const high = await createTestTask(tenantId);
    const view = await update(tenantId, high.id, {
      version: high.version, priority: 2, concurrencyLimit: 1, businessGroup: "reports",
    });
    expect(view).toMatchObject({ priority: 2, concurrencyLimit: 1, businessGroup: "reports" });
    expect((await list(tenantId, { businessGroup: "reports" })).data.map((t) => t.id)).toEqual([high.id]);
    await runTaskNow(tenantId, low.id);
    await runTaskNow(tenantId, high.id);
    if (i) await prisma.taskRun.updateMany({ where: { taskId: low.id }, data: {
      nextAttemptAt: new Date(Date.now() - 180000),
    } });
    preferred.push(i ? low.id : high.id);
  }
  const claim = createWorkerClaim("single", 60, 1);
  expect((await claim(1))[0]?.task.id).toBe(preferred[0]);
  expect((await claim(1))[0]?.task.id).toBe(preferred[1]);
}, 30000);

it("enforces one task limit across scheduled and manual claims", async () => {
  const { tenantId } = await setup();
  const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 1000) });
  await prisma.task.update({ where: { id: task.id }, data: { concurrencyLimit: 1, overlapPolicy: "run" } });
  await syncDefaultSchedules(prisma, [task.id]);
  await enqueueDueRuns("s", 5);
  await runTaskNow(tenantId, task.id);
  expect(await prisma.taskRun.count({ where: { taskId: task.id } })).toBe(2);
  const items = (await Promise.all(["w1", "w2"].map((w) => claimReadyRuns(w, 60, 2)))).flat();
  expect(items).toHaveLength(1);
}, 20000);

// 显式开启的隔离库对比，避免日常回归等待真实轮询间隔。
it.runIf(process.env.QUEUE_BURST === "1")("measures competing consumers on one batch", async () => {
  const { tenantId, ownerTokenId } = await setup();
  const tick = new Date(Date.now() - 1000);
  await prisma.task.createMany({ data: Array.from({ length: 16 }, (_, i) => ({
    tenantId, ownerTokenId, name: "race-" + i, taskType: "noop" as const, payload: {},
    recipients: [], notifyOn: [], runAt: tick, nextRunAt: tick,
  })) });
  const tasks = await prisma.task.findMany({ where: { tenantId }, select: { id: true } });
  await syncDefaultSchedules(prisma, tasks.map((t) => t.id));
  const start = Date.now();
  const scans = await Promise.all([enqueueDueRuns("a", 16), enqueueDueRuns("b", 16)]);
  const enqueueMs = Date.now() - start;
  const claims = await Promise.all([claimReadyRuns("a", 60, 8), claimReadyRuns("b", 60, 8)]);
  const claimed = claims.flat();
  const claimMs = Date.now() - start - enqueueMs;
  console.log({ scans, enqueueMs, claimMs, won: claims.map((c) => c.length) });
  expect(claims.map((items) => items.length)).toEqual([8, 8]);
  expect(new Set(claimed.map((i) => i.executionId)).size).toBe(16);
  expect(await prisma.taskRun.count({ where: { tenantId } })).toBe(16);
  expect(await prisma.task.count({ where: { tenantId, consumedRuns: 1 } })).toBe(16);
}, 30000);

it.runIf(process.env.QUEUE_BURST === "1")("compares 100 simultaneous short tasks", async () => {
  for (const queued of [false, true]) {
    const { tenantId, ownerTokenId } = await setup(queued);
    const tick = new Date(Date.now() - 100);
    await prisma.task.createMany({ data: Array.from({ length: 100 }, (_, n) => ({
      tenantId, ownerTokenId, name: "burst-" + n, taskType: "noop" as const, payload: {},
      recipients: [], notifyOn: [], runAt: tick, nextRunAt: tick,
    })) });
    const poll = createPollSignal();
    const tasks = await prisma.task.findMany({ where: { tenantId }, select: { id: true } });
    await syncDefaultSchedules(prisma, tasks.map((t) => t.id));
    const runner = createRunner(8, { onAvailable: queued ? poll.wake : undefined });
    const schedule = async () => { while (await enqueueDueRuns("s", 50) === 50) {} };
    const producer = queued ? schedule() : Promise.resolve();
    const claim = createWorkerClaim("w", 60, 50);
    let claimed = 0;
    while (Date.now() - tick.getTime() < 90000) {
      const start = Date.now();
      const free = runner.freeSlots;
      if (free) {
        const items = queued ? await claim(free) : await claimDueItems("w", 60, free);
        claimed += items.length;
        runner.submit(items);
      }
      if (claimed === 100 || (!runner.inFlightCount &&
        await prisma.taskExecution.count({ where: { task: { tenantId } } }) === 100)) break;
      await poll.wait(Math.max(100, 5000 - (Date.now() - start)));
    }
    await producer;
    await runner.drain(10000);
    const rows = await prisma.taskExecution.findMany({ where: { task: { tenantId } }, select: { startedAt: true, status: true } });
    const lag = rows.flatMap((r) => r.startedAt ? [r.startedAt.getTime() - tick.getTime()] : []).sort((a,b) => a-b);
    const percentile = (p: number) => lag[Math.ceil(lag.length * p) - 1];
    console.log({ queued, enqueued: await prisma.taskRun.count({ where: { tenantId } }),
      claimed, started: lag.length, skipped: rows.filter((r) => r.status === "skipped").length,
      p95Ms: percentile(0.95), p99Ms: percentile(0.99) });
    expect(rows).toHaveLength(100);
    if (queued) expect(rows.filter((r) => r.status === "succeeded")).toHaveLength(100);
  }
}, 200000);
