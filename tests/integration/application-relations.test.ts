import { afterEach, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import * as taskService from "../../src/modules/task/service";
import { registerExecutor } from "../../src/modules/execution/registry";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => { for (const tenant of tenants.splice(0)) await cleanupTenant(tenant); });
async function setup() {
  const tenant = await createTestTenant("application-relations");
  tenants.push(tenant.id);
  await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  const task = await createTestTask(tenant.id);
  return { tenant, task };
}

it("deletes pending execution and both outboxes with its task, including databases without cascading FKs", async () => {
  const { tenant, task } = await setup();
  const execution = await taskService.runTaskNow(tenant.id, task.id);
  await prisma.emailLog.create({ data: { runId: execution.id, taskId: task.id, tenantId: tenant.id,
    toAddress: "test@example.com", subject: "test" } });
  await prisma.webhookDelivery.create({ data: { runId: execution.id, tenantId: tenant.id,
    webhookUrl: "https://example.com/test", payload: {} } });
  await taskService.remove(tenant.id, task.id);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
  expect(await prisma.emailLog.count({ where: { runId: execution.id } })).toBe(0);
  expect(await prisma.webhookDelivery.count({ where: { runId: execution.id } })).toBe(0);
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toBeNull();
});

it("does not delete running work and does not create executions after the task has been deleted", async () => {
  const { tenant, task } = await setup();
  const execution = await taskService.runTaskNow(tenant.id, task.id);
  await prisma.taskExecution.update({ where: { id: execution.id }, data: { status: "running" } });
  await expect(taskService.remove(tenant.id, task.id)).rejects.toMatchObject({ status: 409 });
  expect(await prisma.taskExecution.findUnique({ where: { id: execution.id } })).not.toBeNull();
  await prisma.taskExecution.update({ where: { id: execution.id }, data: { status: "succeeded" } });
  await taskService.remove(tenant.id, task.id);
  let invoked = false;
  registerExecutor("noop", async () => { invoked = true; return {}; });
  await expect(runTaskWithScheduledAt({ id: task.id, tenantId: tenant.id, taskType: "noop", payload: {},
    payloadSecrets: null, timeoutMs: 1000, maxAttempts: 0, taskName: task.name, recipients: [],
    notifyOn: [], webhookUrl: null, webhookSecret: null }, new Date(), "manual")).rejects.toThrow(/task.*not found/i);
  expect(invoked).toBe(false);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(0);
});
