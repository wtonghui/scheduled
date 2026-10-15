import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import * as taskService from "../../src/modules/task/service";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * P0-6 run-now 短窗去重 + P0-7 删除在飞守卫。
 */

describe("run-now dedup + delete guard", () => {
  let tenantId: string;

  beforeAll(async () => {
    const t = await createTestTenant("runnow-guard");
    tenantId = t.id;
    await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner");
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  async function bareTask(name: string) {
    const owner = await prisma.apiToken.findFirst({ where: { tenantId } });
    return prisma.task.create({
      data: {
        name,
        cron: "*/5 * * * *",
        taskType: "noop",
        payload: {},
        recipients: [],
        nextRunAt: new Date(Date.now() + 600_000),
        tenantId,
        ownerTokenId: owner!.id,
      },
    });
  }

  it("P0-6: double run-now returns the same execution (one row)", async () => {
    const task = await bareTask("dedup-double");
    const first = await taskService.runTaskNow(tenantId, task.id);
    const second = await taskService.runTaskNow(tenantId, task.id);
    expect(second.id).toBe(first.id);
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(1);
  });

  it("P0-6: long-running manual + new click is treated as deliberate parallel", async () => {
    const task = await bareTask("dedup-old-running");
    const first = await taskService.runTaskNow(tenantId, task.id);
    await prisma.taskExecution.update({
      where: { id: first.id },
      data: { status: "running" },
    });
    // 回拨创建时间越过 10s 去重窗（模拟跑了很久的在途执行）
    await prisma.$executeRaw`UPDATE task_execution SET created_at = DATE_SUB(NOW(), INTERVAL 60 SECOND) WHERE id = ${first.id}`;
    const second = await taskService.runTaskNow(tenantId, task.id);
    expect(second.id).not.toBe(first.id);
    expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(2);
  });

  it("P0-7: delete with active lease → 409", async () => {
    const task = await bareTask("delete-leased");
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: "wk-other", claimedUntil: new Date(Date.now() + 60_000) },
    });
    await expect(taskService.remove(tenantId, task.id)).rejects.toMatchObject({ status: 409 });
    expect(await prisma.task.findUnique({ where: { id: task.id } })).not.toBeNull();
  });

  it("P0-7: delete with running execution but no lease (out-of-band manual) → 409", async () => {
    const task = await bareTask("delete-flying");
    await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:flying:a1`,
        scheduledAt: new Date(),
        attempt: 1,
        trigger: "manual",
        status: "running",
      },
    });
    await expect(taskService.remove(tenantId, task.id)).rejects.toMatchObject({ status: 409 });
  });

  it("P0-7: expired lease + no running rows → delete works", async () => {
    const task = await bareTask("delete-idle");
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: "wk-old", claimedUntil: new Date(Date.now() - 60_000) },
    });
    await taskService.remove(tenantId, task.id);
    expect(await prisma.task.findUnique({ where: { id: task.id } })).toBeNull();
  });
});
