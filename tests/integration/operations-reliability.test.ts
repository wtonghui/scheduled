import { afterEach, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import { claimDueItems, reconcileOrphanExecutions } from "../../worker/scheduler";
import { runArchiveOnce } from "../../worker/archive";
import { runTaskNow } from "../../src/modules/task/service";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => { for (const id of tenants.splice(0)) await cleanupTenant(id); });
async function setup() {
  const tenant = await createTestTenant("ops-reliability");
  tenants.push(tenant.id);
  await createTestToken(tenant.id, ["tasks:read", "tasks:write"]);
  return { tenantId: tenant.id, task: await createTestTask(tenant.id) };
}
it("marks expired running work interrupted rather than asserting business failure", async () => {
  const { task } = await setup();
  const run = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `orphan-${task.id}`, scheduledAt: new Date(), attempt: 1,
    trigger: "manual", status: "running", startedAt: new Date(Date.now() - 120000), hardDeadlineAt: new Date(Date.now() - 1000),
  } });
  await reconcileOrphanExecutions();
  expect((await prisma.taskExecution.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("interrupted");
});
it("recovers an expired claim that never started without sending it twice", async () => {
  const { task } = await setup();
  const run = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `unstarted-${task.id}`, scheduledAt: new Date(), attempt: 1,
    trigger: "manual", status: "pending", claimToken: "dead-worker", claimExpiresAt: new Date(Date.now() - 1000),
  } });
  const first = await claimDueItems("recovery-a", 60, 1);
  const second = await claimDueItems("recovery-b", 60, 1);
  expect(first[0]?.executionId).toBe(run.id);
  expect(second).toHaveLength(0);
});
it("preserves deadline evidence when archiving a completed execution", async () => {
  const { task } = await setup();
  const old = new Date(Date.now() - 4000 * 86400000);
  const run = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `archive-${task.id}`, scheduledAt: old, attempt: 1,
    trigger: "manual", status: "succeeded", createdAt: old, hardDeadlineAt: old,
  } });
  await runArchiveOnce();
  const rows = await prisma.$queryRawUnsafe<Array<{ hardDeadlineAt: Date | null }>>("SELECT hard_deadline_at AS hardDeadlineAt FROM task_execution_archive WHERE id = ?", run.id);
  expect(rows[0]?.hardDeadlineAt).toEqual(old);
  await prisma.$executeRawUnsafe("DELETE FROM task_execution_archive WHERE id = ?", run.id);
});
it("deduplicates concurrent manual clicks within the task transaction", async () => {
  const { tenantId, task } = await setup();
  const calls = await Promise.all(Array.from({ length: 8 }, () => runTaskNow(tenantId, task.id)));
  expect(new Set(calls.map((run) => run.id)).size).toBe(1);
});
