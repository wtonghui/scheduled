import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import * as taskService from "../../src/modules/task/service";
import { claimDueItems, reconcileOrphanExecutions } from "../../worker/scheduler";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * manual 是带外的普通调用：不读不写 task 租约，与定时 tick 的 skip/queue 约束脱钩。
 * 存活证据改走 worker 心跳名单（worker_lease.claimed_run_ids），对账凭名单豁免。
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
      "running",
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

  it("reconcile spares live-listed manual (lease null, started long ago)", async () => {
    const task = await idleTask("oob-listed");
    const manual = await taskService.runTaskNow(tenantId, task.id);
    await prisma.taskExecution.update({
      where: { id: manual.id },
      data: { status: "running", startedAt: new Date(Date.now() - 120_000) },
    });
    // 模拟活 worker 心跳公示
    const leaseId = `wk-oob-live-${Date.now()}`;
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
        "running",
      );
    } finally {
      await prisma.workerLease.delete({ where: { instanceId: leaseId } }).catch(() => {});
    }
  });

  it("reconcile reaps dead manual + writes failed notification", async () => {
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
    expect(row?.status).toBe("failed");
    expect(row?.emailExpected).toBe(true);
    const email = await prisma.emailLog.findUnique({ where: { runId: manual.id } });
    expect(email?.status).toBe("pending");
    expect(email?.toAddress).toContain("ops@example.com");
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
});
