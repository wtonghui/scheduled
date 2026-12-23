import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import * as taskService from "../../src/modules/task/service";
import { claimDueItems } from "../../worker/legacy-claim";
import { reconcileOrphanExecutions } from "../../scheduler/recovery";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * manual 是带外的普通调用：不读不写 task 租约，与定时 tick 的 skip/queue 约束脱钩。
 * 对账判活 = 执行行自带的 hard_deadline_at（开跑门写定），manual 与调度家族同一套判据。
 */

describe("manual out-of-band execution", () => {
  let tenantId: string;

  beforeAll(async () => {
    const t = await createTestTenant("manual-oob");
    tenantId = t.id;
    await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner");
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  async function idleTask(name: string) {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    return prisma.task.create({
      data: {
        name,
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: [],
        // 下次闹钟放未来：排除 scheduled 路径干扰，只走 manual 领取分支
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
  }

  it("busy task + run-now → manual claimed anyway, lease holder untouched", async () => {
    const task = await idleTask("oob-busy");
    const manual = await taskService.runTaskNow(tenantId, task.id);
    // 别人正拿着租约在跑（skip 长任务）
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: "wk-other", claimedUntil: new Date(Date.now() + 60_000) },
    });
    const items = await claimDueItems("wk-oob", 30, 10);
    expect(items.some((i) => i.kind === "manual" && i.executionId === manual.id)).toBe(true);
    // 牌子没被碰：还是别人的
    expect((await prisma.task.findUnique({ where: { id: task.id } }))?.claimedBy).toBe("wk-other");
    expect((await prisma.taskExecution.findUnique({ where: { id: manual.id } }))?.status).toBe(
      "pending",
    );
  });

  it("idle task + run-now → claimed, task lease stays null", async () => {
    const task = await idleTask("oob-idle");
    const manual = await taskService.runTaskNow(tenantId, task.id);
    const items = await claimDueItems("wk-oob", 30, 10);
    expect(items.some((i) => i.kind === "manual" && i.executionId === manual.id)).toBe(true);
    expect((await prisma.task.findUnique({ where: { id: task.id } }))?.claimedBy).toBeNull();
    expect((await prisma.task.findUnique({ where: { id: task.id } }))?.claimedUntil).toBeNull();
  });

  it("reconcile spares running manual within hard_deadline_at (no proxy evidence needed)", async () => {
    const task = await idleTask("oob-listed");
    const manual = await taskService.runTaskNow(tenantId, task.id);
    await prisma.taskExecution.update({
      where: { id: manual.id },
      data: {
        status: "running",
        startedAt: new Date(Date.now() - 120_000),
        // 期限在未来：即便起跑已久、租约空、心跳名单空，都不判死（构造性零误杀）
        hardDeadlineAt: new Date(Date.now() + 60_000),
      },
    });
    await reconcileOrphanExecutions();
    expect((await prisma.taskExecution.findUnique({ where: { id: manual.id } }))?.status).toBe(
      "running",
    );
  });

  it("reconcile reaps manual past hard_deadline_at even if heartbeat listed it (judgement is deadline-only)", async () => {
    const task = await idleTask("oob-listed-dead");
    const manual = await taskService.runTaskNow(tenantId, task.id);
    await prisma.taskExecution.update({
      where: { id: manual.id },
      data: {
        status: "running",
        startedAt: new Date(Date.now() - 120_000),
        hardDeadlineAt: new Date(Date.now() - 30_000),
      },
    });
    // 名单公示过（旧实现的豁免证据）——新判据下不起作用，期限已过照判
    const leaseId = `wk-oob-listed-dead-${Date.now()}`;
    await prisma.workerLease.create({
      data: {
        instanceId: leaseId,
        lastHeartbeatAt: new Date(),
        status: "active",
        claimedRunIds: [manual.id],
      },
    });
    try {
      await reconcileOrphanExecutions();
      expect((await prisma.taskExecution.findUnique({ where: { id: manual.id } }))?.status).toBe(
        "interrupted",
      );
    } finally {
      await prisma.workerLease.delete({ where: { instanceId: leaseId } }).catch(() => {});
    }
  });

  it("reconcile reaps dead manual silently (结果未知不发通知)", async () => {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    const task = await prisma.task.create({
      data: {
        name: "oob-dead",
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
        notifyOn: ["failed"],
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
    const manual = await taskService.runTaskNow(tenantId, task.id);
    // 模拟死 worker：running 很久、无牌、无活名单
    await prisma.taskExecution.update({
      where: { id: manual.id },
      data: { status: "running", startedAt: new Date(Date.now() - 300_000) },
    });
    await reconcileOrphanExecutions();
    const row = await prisma.taskExecution.findUnique({ where: { id: manual.id } });
    expect(row?.status).toBe("interrupted");
    // 结果未知 → 一律静默（发了就是发了，没发就是没发，不知道就不发）
    expect(row?.emailExpected).toBe(false);
    expect(row?.webhookExpected).toBe(false);
    expect(await prisma.emailLog.findUnique({ where: { runId: manual.id } })).toBeNull();
    expect((row?.error as { message?: string } | null)?.message).toContain("interrupted");
  });

  it("queued trigger still takes the task lease (调度家族不变）", async () => {
    const task = await idleTask("oob-queued");
    const queued = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:oob-queued:a1`,
        scheduledAt: new Date(),
        attempt: 1,
        trigger: "queued",
        status: "pending",
      },
    });
    const items = await claimDueItems("wk-oob", 30, 10);
    expect(items.some((i) => i.kind === "manual" && i.executionId === queued.id)).toBe(true);
    expect((await prisma.task.findUnique({ where: { id: task.id } }))?.claimedBy).toBe("wk-oob");
  });

  it("claim writes notify_snapshot at claim time (领取时刻冻结)", async () => {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    const task = await prisma.task.create({
      data: {
        name: "oob-snap-claim",
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: ["claim@example.com"],
        notifyOn: ["failed"],
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
    const manual = await taskService.runTaskNow(tenantId, task.id);
    await claimDueItems("wk-oob-snap", 30, 10);
    const exec = await prisma.taskExecution.findUnique({ where: { id: manual.id } });
    expect(exec?.status).toBe("pending");
    expect(exec?.claimToken).toBeTruthy();
    expect(exec?.notifySnapshot).toBeTruthy();
    const snap = exec?.notifySnapshot as Record<string, unknown>;
    expect(snap.tenantId).toBe(tenantId);
    expect(snap.recipients).toEqual(["claim@example.com"]);
    expect(snap.notifyOn).toEqual(["failed"]);
  });

  it("reconcile stays silent even with claim snapshot (快照留作审计，不据此补发)", async () => {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    const task = await prisma.task.create({
      data: {
        name: "oob-snap-reconcile",
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: ["snap@example.com"],
        notifyOn: ["failed"],
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
    const manual = await taskService.runTaskNow(tenantId, task.id);
    // claim（写快照）后改任务配置为“无收件人”，再模拟 dead worker
    await claimDueItems("wk-oob-snap2", 30, 10);
    await prisma.task.update({
      where: { id: task.id },
      data: { recipients: [] },
    });
    await prisma.taskExecution.update({
      where: { id: manual.id },
      data: { status: "running", startedAt: new Date(Date.now() - 300_000) },
    });
    await reconcileOrphanExecutions();
    const row = await prisma.taskExecution.findUnique({ where: { id: manual.id } });
    expect(row?.status).toBe("interrupted");
    // 静默整定：不发
    expect(row?.emailExpected).toBe(false);
    expect(await prisma.emailLog.findUnique({ where: { runId: manual.id } })).toBeNull();
    // 快照仍是 claim 时点那份（审计口径，事后可解释旧 run 的通知配置）
    const snap = row?.notifySnapshot as Record<string, unknown> | null;
    expect(snap?.tenantId).toBe(tenantId);
    expect(snap?.recipients).toEqual(["snap@example.com"]);
  });

  it("reconcile without snapshot stays silent too (legacy 行同样不发)", async () => {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    const task = await prisma.task.create({
      data: {
        name: "oob-legacy-fallback",
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: ["legacy@example.com"],
        notifyOn: ["failed"],
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
    const manual = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:legacy:a1`,
        scheduledAt: new Date(),
        attempt: 1,
        trigger: "manual",
        status: "running",
        startedAt: new Date(Date.now() - 300_000),
      },
    });
    await reconcileOrphanExecutions();
    const row = await prisma.taskExecution.findUnique({ where: { id: manual.id } });
    expect(row?.status).toBe("interrupted");
    expect(row?.emailExpected).toBe(false);
    expect(await prisma.emailLog.findUnique({ where: { runId: manual.id } })).toBeNull();
  });
});
