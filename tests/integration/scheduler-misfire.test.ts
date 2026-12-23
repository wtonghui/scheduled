import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/lib/config";
import { computeNextRun } from "../../src/lib/cron";
import { prisma } from "../../src/lib/db";
import { claimDueItems } from "../../worker/legacy-claim";
import { recoverWorkerState } from "../../scheduler/recovery";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => {
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

async function setup() {
  const tenant = await createTestTenant("scheduler-misfire");
  tenants.push(tenant.id);
  await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  return createTestTask(tenant.id, { cron: "* * * * *" });
}

async function databaseNow() {
  const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW(3) AS now`;
  return clock!.now.getTime();
}

async function staleTick() {
  return new Date(await databaseNow() - config.WORKER_MISFIRE_GRACE_MS - 600_000);
}

describe("unclaimed schedule misfires", () => {
  it("skips a stale cron tick after restart and advances to the next future minute once", async () => {
    const task = await setup();
    const tick = await staleTick();
    await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: tick, maxRuns: 1 } });
    await recoverWorkerState();
    const before = new Date();
    const items = await claimDueItems("misfire-recovered", 60, 200);
    const after = new Date();
    expect(items.some((item) => item.task.id === task.id)).toBe(false);
    const current = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    const candidates = [before, after].map((now) =>
      computeNextRun({ cron: task.cron }, now, task.timezone)?.getTime(),
    );
    expect(candidates).toContain(current.nextRunAt?.getTime());
    expect(current).toMatchObject({ enabled: true, consumedRuns: 0, disabledReason: null });
    await claimDueItems("misfire-again", 60, 200);
    const runs = await prisma.taskExecution.findMany({ where: { taskId: task.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      trigger: "missed",
      status: "skipped",
      scheduledAt: tick,
      error: { class: "misfire" },
    });
  });

  it("advances fixed intervals from now without consuming quota", async () => {
    const task = await setup();
    await prisma.task.update({
      where: { id: task.id },
      data: {
        cron: null,
        scheduleIntervalSeconds: 60,
        nextRunAt: await staleTick(),
      },
    });
    const before = await databaseNow();
    await claimDueItems("misfire-interval", 60, 200);
    const current = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(current.nextRunAt?.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(current.nextRunAt?.getTime()).toBeLessThanOrEqual(await databaseNow() + 60_000);
    expect(current.consumedRuns).toBe(0);
  });

  it("multiple workers advance a stale tick only once and write one audit", async () => {
    const task = await setup();
    await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: await staleTick() } });
    const results = await Promise.all([
      claimDueItems("misfire-race-a", 60, 200),
      claimDueItems("misfire-race-b", 60, 200),
    ]);
    expect(results.flat().some((item) => item.task.id === task.id)).toBe(false);
    expect(
      await prisma.taskExecution.count({ where: { taskId: task.id, trigger: "missed" } }),
    ).toBe(1);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).consumedRuns).toBe(0);
  });

  it("keeps quota exhaustion as the stop reason even when the tick is stale", async () => {
    const task = await setup();
    await prisma.task.update({
      where: { id: task.id },
      data: {
        nextRunAt: await staleTick(),
        maxRuns: 1,
        consumedRuns: 1,
      },
    });
    await claimDueItems("misfire-exhausted", 60, 200);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      enabled: false,
      nextRunAt: null,
      disabledReason: "max_runs",
      consumedRuns: 1,
    });
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
  });

  it("stops a missed one-time schedule with missed rather than run_once_done", async () => {
    const task = await setup();
    const tick = await staleTick();
    await prisma.task.update({
      where: { id: task.id },
      data: { cron: null, runAt: tick, nextRunAt: tick },
    });
    const items = await claimDueItems("misfire-once", 60, 200);
    expect(items.some((item) => item.task.id === task.id)).toBe(false);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      enabled: false,
      nextRunAt: null,
      disabledReason: "missed",
      disabledBy: "misfire-once",
      consumedRuns: 0,
    });
    expect(await prisma.taskExecution.findMany({ where: { taskId: task.id } })).toMatchObject([
      { trigger: "missed", status: "skipped" },
    ]);
  });

  it("stops with ends_at when the next future tick exceeds the end window", async () => {
    const task = await setup();
    const tick = await staleTick();
    await prisma.task.update({
      where: { id: task.id },
      data: {
        nextRunAt: tick,
        endsAt: new Date(tick.getTime() + 1000),
      },
    });
    await claimDueItems("misfire-end", 60, 200);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      enabled: false,
      nextRunAt: null,
      disabledReason: "ends_at",
      consumedRuns: 0,
    });
  });

  it.each(["skip", "queue", "run"])(
    "skips stale plans even with a live lease and overlapPolicy=%s",
    async (overlapPolicy) => {
      const task = await setup();
      await prisma.task.update({
        where: { id: task.id },
        data: {
          nextRunAt: await staleTick(),
          overlapPolicy,
          claimedBy: "active-worker",
          claimedUntil: new Date(Date.now() + 60_000),
        },
      });
      const items = await claimDueItems("misfire-blocked", 60, 200);
      expect(items.some((item) => item.task.id === task.id)).toBe(false);
      expect(await prisma.taskExecution.findMany({ where: { taskId: task.id } })).toMatchObject([
        { trigger: "missed", status: "skipped" },
      ]);
      expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
        enabled: true,
        consumedRuns: 0,
        claimedBy: "active-worker",
      });
    },
  );

  it("allows ordinary polling delay within grace", async () => {
    const task = await setup();
    await prisma.task.update({
      where: { id: task.id },
      data: { nextRunAt: new Date(Date.now() - 1000) },
    });
    const items = await claimDueItems("misfire-within-grace", 60, 200);
    expect(items.some((item) => item.task.id === task.id)).toBe(true);
    expect(await prisma.taskExecution.findMany({ where: { taskId: task.id } })).toMatchObject([
      { trigger: "scheduled", status: "pending" },
    ]);
  });

  it.each(["scheduled", "queued", "manual"])(
    "still recovers an existing stale pending %s execution on a disabled task",
    async (trigger) => {
      const task = await setup();
      const tick = await staleTick();
      await prisma.task.update({
        where: { id: task.id },
        data: { enabled: false, nextRunAt: null },
      });
      const run = await prisma.taskExecution.create({
        data: {
          taskId: task.id,
          idempotencyKey: `pending-${task.id}`,
          scheduledAt: tick,
          createdAt: tick,
          attempt: 1,
          trigger,
          status: "pending",
          claimToken: "old-worker",
          claimExpiresAt: tick,
        },
      });
      const items = await claimDueItems("misfire-pending", 60, 200);
      expect(items.some((item) => item.executionId === run.id)).toBe(true);
      expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(1);
    },
  );
});
