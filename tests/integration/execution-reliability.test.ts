import { afterEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import { registerExecutor } from "../../src/modules/execution/registry";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";
import { claimDueItems } from "../../worker/scheduler";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => {
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});
async function setup() {
  const tenant = await createTestTenant("reliability");
  tenants.push(tenant.id);
  await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  return tenant.id;
}

describe("durable execution claims", () => {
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
      timeoutMs: 1000, maxAttempts: 1, tenantId, taskName: task.name,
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
