import { afterEach, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import { claimDueItems } from "../../worker/legacy-claim";
import { reconcileOrphanExecutions, recoverWorkerState } from "../../scheduler/recovery";
import { advanceMissedRuns } from "../../scheduler/misfire";
import { runArchiveOnce, purgeArchivedRows } from "../../worker/archive";
import { isWorkerReady } from "../../src/lib/worker-readiness";
import { resolveInterruptedExecution } from "../../src/modules/attempt/repository";
import { runTaskNow, cancelPendingExecutions } from "../../src/modules/task/service";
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
    trigger: "manual", status: "succeeded", createdAt: old, hardDeadlineAt: old, callbackJobId: "archived-1",
  } });
  await runArchiveOnce();
  const rows = await prisma.$queryRaw<Array<{ hardDeadlineAt: Date | null; jobId: string | null }>>`
    SELECT hard_deadline_at AS hardDeadlineAt, callback_job_id AS jobId FROM task_execution_archive WHERE id=${run.id}`;
  expect(rows[0]?.jobId).toBe("archived-1");
  expect(rows[0]?.hardDeadlineAt).toEqual(old);
  await prisma.$executeRawUnsafe("DELETE FROM task_execution_archive WHERE id = ?", run.id);
});
it("deduplicates concurrent manual clicks within the task transaction", async () => {
  const { tenantId, task } = await setup();
  const calls = await Promise.all(Array.from({ length: 8 }, () => runTaskNow(tenantId, task.id)));
  expect(new Set(calls.map((run) => run.id)).size).toBe(1);
});

it("worker startup recovery preserves overdue work instead of dropping live backlog", async () => {
  const { task } = await setup();
  const tick = new Date(Date.now() - 120000);
  await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: tick } });
  await recoverWorkerState();
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).nextRunAt).toEqual(tick);
});
it("explicit missed-run discard leaves an audit and marks a missed one-shot honestly", async () => {
  const { task } = await setup();
  const tick = new Date(Date.now() - 120000);
  await prisma.task.update({ where: { id: task.id }, data: { cron: null, runAt: tick, nextRunAt: tick } });
  await advanceMissedRuns();
  const current = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
  expect(current.disabledReason).toBe("missed");
  const audit = await prisma.taskExecution.findFirst({ where: { taskId: task.id, trigger: "missed" } });
  expect(audit?.status).toBe("skipped");
});
it("explicit pending cancellation does not touch running executions", async () => {
  const { tenantId, task } = await setup();
  const pending = await runTaskNow(tenantId, task.id);
  const running = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `running-${task.id}`, scheduledAt: new Date(), attempt: 1,
    trigger: "manual", status: "running", startedAt: new Date(),
  } });
  expect(await cancelPendingExecutions(tenantId, task.id)).toBe(1);
  expect((await prisma.taskExecution.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("skipped");
  expect((await prisma.taskExecution.findUniqueOrThrow({ where: { id: running.id } })).status).toBe("running");
});

it("only reports ready when a recent active worker exists", async () => {
  const now = new Date(Date.now() + 3600000);
  const instanceId = `readiness-${Date.now()}`;
  await prisma.workerLease.create({ data: { instanceId, status: "active", lastHeartbeatAt: new Date(now.getTime() - 3600000) } });
  try {
    expect(await isWorkerReady(now)).toBe(false);
    await prisma.workerLease.update({ where: { instanceId }, data: { lastHeartbeatAt: now } });
    expect(await isWorkerReady(now)).toBe(true);
    await prisma.workerLease.update({ where: { instanceId }, data: { status: "stalled" } });
    expect(await isWorkerReady(now)).toBe(false);
  } finally { await prisma.workerLease.delete({ where: { instanceId } }); }
});
it("purges archive history beyond its explicit final retention window", async () => {
  const { task } = await setup();
  const old = new Date(Date.now() - 4000 * 86400000);
  const run = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `purge-${task.id}`, scheduledAt: old, attempt: 1,
    trigger: "manual", status: "succeeded", createdAt: old,
  } });
  await runArchiveOnce();
  await purgeArchivedRows();
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>("SELECT COUNT(*) AS n FROM task_execution_archive WHERE id = ?", run.id);
  expect(Number(rows[0]?.n)).toBe(0);
});

it("records an operator's verified result without resending the external request", async () => {
  const { tenantId, task } = await setup();
  const run = await prisma.taskExecution.create({ data: {
    taskId: task.id, idempotencyKey: `resolve-${task.id}`, scheduledAt: new Date(), attempt: 1,
    trigger: "manual", status: "interrupted", error: { class: "orphan", message: "unknown" },
  } });
  await resolveInterruptedExecution(tenantId, run.id, "succeeded", "已核验下游流水", "operator-token");
  const resolved = await prisma.taskExecution.findUniqueOrThrow({ where: { id: run.id } });
  expect(resolved.status).toBe("succeeded");
  expect(resolved.error).toMatchObject({ resolution: { note: "已核验下游流水", actor: "operator-token" } });
  expect(await prisma.emailLog.count({ where: { runId: run.id } })).toBe(0);
  await expect(resolveInterruptedExecution(tenantId, run.id, "failed", "重复确认", "operator-token")).rejects.toMatchObject({ status: 409 });
});
