import { afterEach, expect, it, vi } from "vitest";
import { createConnection } from "mysql2/promise";
import { checkRelations } from "../../scripts/check-relations.mjs";
import { prisma } from "../../src/lib/db";
import { createAlias } from "../../src/modules/field-alias/service";
import * as taskService from "../../src/modules/task/service";
import { registerExecutor } from "../../src/executors/registry";
import { runTaskWithScheduledAt } from "../../src/modules/attempt/service";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => { for (const tenant of tenants.splice(0)) await cleanupTenant(tenant); });
async function setup() {
  const tenant = await createTestTenant("application-relations");
  tenants.push(tenant.id);
  const token = await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  const task = await createTestTask(tenant.id);
  return { tenant, task, tokenId: token.id };
}

it("startup tolerates only terminal orphans and still rejects ownership conflicts", async () => {
  const { tenant, task } = await setup();
  const execution = await taskService.runTaskNow(tenant.id, task.id);
  const refs = { runId: execution.id, taskId: task.id, tenantId: tenant.id };
  await prisma.emailLog.create({ data: { ...refs, status: "sent", toAddress: "[]", subject: "test" } });
  await prisma.webhookDelivery.create({ data: { ...refs, status: "dead", webhookUrl: "https://example.com", payload: {} } });
  const conn = await createConnection(process.env.DATABASE_URL!);
  const startup = () => checkRelations(conn, false, { allowTerminalOrphans: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await conn.beginTransaction();
    await conn.query("UPDATE email_log SET tenant_id='wrong' WHERE run_id=?", [execution.id]);
    await expect(startup()).rejects.toThrow(/invalid references in email_log/);
    await conn.query("UPDATE email_log SET tenant_id=? WHERE run_id=?", [tenant.id, execution.id]);
    await conn.query("DELETE FROM task WHERE id=?", [task.id]);
    await expect(startup()).rejects.toThrow(/invalid references in task_execution/);
    await conn.query("UPDATE task_execution SET status='failed' WHERE id=?", [execution.id]);
    await expect(checkRelations(conn)).rejects.toThrow(/invalid references in task_execution/);
    await startup();
    for (const table of ["task_execution", "email_log", "webhook_delivery"]) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`terminal orphans in ${table}: 1`));
    }
    await conn.query("UPDATE webhook_delivery SET status='failed', next_retry_at=NOW() WHERE run_id=?", [execution.id]);
    await expect(startup()).rejects.toThrow(/invalid references in webhook_delivery/);
  } finally {
    warn.mockRestore();
    await conn.rollback();
    await conn.end();
  }
}, 20000);

it("deletes cancelled execution and both outboxes with its task, including databases without cascading FKs", async () => {
  const { tenant, task } = await setup();
  const execution = await taskService.runTaskNow(tenant.id, task.id);
  await prisma.emailLog.create({ data: { runId: execution.id, taskId: task.id, tenantId: tenant.id,
    toAddress: "test@example.com", subject: "test" } });
  await prisma.webhookDelivery.create({ data: { runId: execution.id, tenantId: tenant.id,
    webhookUrl: "https://example.com/test", payload: {} } });
  await expect(taskService.remove(tenant.id, task.id)).rejects.toMatchObject({ status: 409 });
  await taskService.cancelPendingExecutions(tenant.id, task.id);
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

it("has zero foreign keys and rejects missing and cross-tenant references", async () => {
  const keys = await prisma.$queryRaw`SELECT TABLE_NAME FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='FOREIGN KEY'`;
  expect(keys).toEqual([]);
  const a = await setup();
  const b = await setup();
  const input = { name: "ownership", taskType: "noop", payload: {}, cron: "*/5 * * * *", recipients: [] };
  await expect(taskService.create(a.tenant.id, b.tokenId, input)).rejects.toMatchObject({ status: 404 });
  await expect(taskService.create(a.tenant.id, a.tokenId, input)).resolves.toMatchObject({ name: input.name });
  await expect(createTestToken("missing", [])).rejects.toMatchObject({ status: 404 });
  await expect(createAlias("missing", { label: "频率", field: "rate" })).rejects.toMatchObject({ status: 404 });
  await expect(taskService.runTaskNow(a.tenant.id, "missing")).rejects.toMatchObject({ status: 404 });
}, 15000);

it("serializes task deletion with manual enqueue without orphaning executions", async () => {
  const { tenant: { id: tenantId } } = await setup();
  const task = await createTestTask(tenantId);
  const [enqueue, deletion] = await Promise.allSettled([taskService.runTaskNow(tenantId, task.id), taskService.remove(tenantId, task.id)]);
  const remaining = await prisma.task.count({ where: { id: task.id } });
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(remaining);
  if (remaining) {
    expect(enqueue.status).toBe("fulfilled");
    expect(deletion).toMatchObject({ status: "rejected", reason: { status: 409 } });
  } else {
    expect(deletion.status).toBe("fulfilled");
    expect(enqueue).toMatchObject({ status: "rejected", reason: { status: 404 } });
  }
}, 15000);
