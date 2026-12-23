import { afterEach, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { POST as batch } from "@/app/api/v1/tasks/batch/route";
import { NextRequest } from "next/server";
import { dashboard } from "@/modules/operations/dashboard";
import { listRunChains } from "@/modules/run/queries";
import { incidents } from "@/modules/operations/incidents";
import { redriveEmail } from "@/modules/notification/repository";
import { create, update, rollback, remove, runTaskNow, cancelPendingExecutions } from "@/modules/task/service";
import { history } from "@/modules/audit/service";
import { restoreExecution } from "@/modules/run/snapshot";
import { resolveInterruptedExecution } from "@/modules/attempt/repository";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

const tenants: string[] = [];
async function setup() {
  const { id } = await createTestTenant("operations");
  tenants.push(id);
  const token = await createTestToken(id, ["tasks:write","tasks:read"]);
  return { tenantId: id, actor: token.id, task: await createTestTask(id, { recipients: [] }) };
}
afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await cleanupTenant(tenantId);
});

it("batch pause and resume reports stale versions and tenant mismatches separately", async () => {
  const a = await setup();
  const b = await setup();
  const stale = await createTestTask(a.tenantId);
  const token = await createTestToken(a.tenantId, ["tasks:write"]);
  const submit = (enabled: boolean, version: number, key = token.token) =>
    batch(new NextRequest("http://localhost/api/v1/tasks/batch", {
      method: "POST", headers: { "x-api-token": key }, body: JSON.stringify({ enabled, tasks: [
        { id: a.task.id, version }, { id: stale.id, version: 8 }, { id: b.task.id, version: 1 },
      ] }),
    }), {});
  const reader = await createTestToken(a.tenantId, ["tasks:read"]);
  expect((await submit(false, 1, reader.token)).status).toBe(403);
  expect((await (await submit(false, 1)).json()).data).toMatchObject([
    { success: true, version: 2 }, { success: false, code: "VERSION_CONFLICT" }, { success: false, code: "NOT_FOUND" },
  ]);
  expect((await (await submit(true, 2)).json()).data[0]).toMatchObject({ success: true, version: 3 });
  expect((await prisma.task.findUniqueOrThrow({ where: { id: b.task.id } })).version).toBe(1);
}, 20000);

it("audit masks configuration and rollback creates a new version without changing admitted work", async () => {
  const { tenantId, actor } = await setup();
  const other = await setup();
  const task = await create(tenantId, actor, {
    name: "original", scheduleIntervalSeconds: 600, recipients: ["audit@example.org"],
    payload: { url: "http://127.0.0.1:9012/secret-path", method: "GET", headers: { Authorization: "private-key" } },
  });
  const opts = { actorTokenId: actor };
  await update(tenantId, task.id, { version: 1, name: "changed", enabled: false, maxAttempts: 0 }, opts);
  const pending = await runTaskNow(tenantId, task.id, undefined, actor);
  await expect(rollback(other.tenantId, task.id, 2, 1, other.actor)).rejects.toMatchObject({ status: 404 });
  const restored = await rollback(tenantId, task.id, 2, 1, actor);
  expect(restored).toMatchObject({ name: "original", version: 3, enabled: true, maxAttempts: 3,
    payload: { headers: { Authorization: "private-key" } } });
  await expect(rollback(tenantId, task.id, 2, 1, actor)).rejects.toMatchObject({ status: 409 });
  const old = await prisma.taskExecution.findUniqueOrThrow({ where: { id: pending.id } });
  expect(restoreExecution(old.executionSnapshot!, task.id, tenantId).taskName).toBe("changed");
  const log = await history(tenantId, task.id, 1);
  expect(log.items.map(r => r.action)).toEqual(["rollback","manual","pause","create"]);
  expect(log.items.every(r => r.actorId === actor)).toBe(true);
  expect(log.items[0]).toMatchObject({ version: 3, subject: "v1", restorable: true });
  expect(JSON.stringify(log)).not.toMatch(/private-key|secret-path|audit@example/);
  expect((await history(other.tenantId, task.id, 1)).items).toHaveLength(0);
  await cancelPendingExecutions(tenantId, task.id);
  await remove(tenantId, task.id, actor);
  const deleted = await history(tenantId, task.id, 1);
  expect(deleted.items[0]?.action).toBe("delete");
  expect(deleted.items.some(r => r.restorable)).toBe(false);
}, 20000);

it("dashboard counts one run across retries, isolates tenants and uses Shanghai midnight", async () => {
  const { tenantId, task } = await setup();
  const other = await setup();
  const now = new Date("2026-12-21T16:01:00Z");
  await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: new Date(+now + 300000) } });
  for (const [id, age, attempt, status] of [
    [task.id, 30, 1, "failed"], [task.id, 30, 2, "succeeded"], [task.id, 90, 1, "interrupted"],
    [task.id, 86400, 1, "failed"], [other.task.id, 5, 1, "failed"],
  ] as const) {
    const started = +now - age * 1000;
    await prisma.taskExecution.create({ data: {
      taskId: id, attempt, status, trigger: "scheduled", logicalRunId: age === 90 ? null : id + age,
      idempotencyKey: id + age + ":" + attempt, scheduledAt: new Date(started - 500),
      startedAt: new Date(started + (attempt - 1) * 1000), finishedAt: new Date(started + attempt * 1000),
    } });
  }
  const data = await dashboard(tenantId, now);
  expect(data).toMatchObject({ enabled: 1, today: 1, success: 1, p95: 500, p99: 500, review: 1 });
  expect(data.forecast[1]).toBe(1);
  expect(data.failures.map(f => f.status)).toEqual(["interrupted"]);
  expect(data.longest.map(r => r.elapsed)).toEqual([2000, 1000]);
  expect(data.series[23]).toEqual({ runs: 2, failed: 1 });
  expect(data.series.reduce((n, s) => n + s.runs, 0)).toBe(2);
  expect(() => JSON.stringify(data)).not.toThrow();
  const chains = await listRunChains(tenantId, task.id, 1);
  expect(chains.items).toHaveLength(3);
  const retried = chains.items.find(i => i.status === "succeeded")!;
  expect(retried.attempts.map(a => a.status)).toEqual(["failed", "succeeded"]);
  expect((await listRunChains(tenantId, task.id, 1, retried.attempts[0]!.id)).items).toEqual([retried]);
  expect((await listRunChains(other.tenantId, task.id, 1)).items).toHaveLength(0);
}, 20000);

it("incidents distinguish verification, original and latest replays, and notification redrive", async () => {
  const { tenantId, actor, task } = await setup();
  const outsider = await setup();
  const source = await runTaskNow(tenantId, task.id);
  await prisma.taskExecution.update({ where: { id: source.id }, data: { status: "interrupted" } });
  const replay = { executionId: source.id, mode: "original" as const };
  await expect(runTaskNow(tenantId, task.id, replay)).rejects.toMatchObject({ status: 409 });
  await expect(runTaskNow(outsider.tenantId, task.id, replay)).rejects.toMatchObject({ status: 404 });
  const decisions = await Promise.allSettled([1,2].map(() =>
    resolveInterruptedExecution(tenantId, source.id, "failed", "checked", actor)));
  expect(decisions.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await prisma.task.update({ where: { id: task.id }, data: { name: "new name" } });
  await prisma.tenant.update({ where: { id: tenantId }, data: { runQueueEnabled: true } });
  const copy = await runTaskNow(tenantId, task.id, replay);
  expect(restoreExecution(copy.executionSnapshot!, task.id, tenantId).taskName).toBe(task.name);
  expect(copy.logicalRunId).not.toBe(source.logicalRunId);
  await expect(runTaskNow(tenantId, task.id, replay)).rejects.toMatchObject({ status: 409 });
  await prisma.taskExecution.update({ where: { id: copy.id }, data: { status: "failed" } });
  await prisma.taskRun.update({ where: { id: copy.runId! }, data: { status: "retry_wait" } });
  const mail = await prisma.emailLog.create({ data: {
    tenantId, taskId: task.id, runId: source.id, status: "dead", subject: "test", toAddress: "[]",
  } });
  const hook = await prisma.webhookDelivery.create({ data: {
    tenantId, taskId: task.id, runId: source.id, status: "dead", webhookUrl: "https://example.com/hook", payload: {},
  } });
  const result = await incidents(tenantId, 1);
  expect(result.items).toHaveLength(3);
  expect(result.items.find(i => i.kind==="email")?.id).toBe(String(mail.id));
  expect(result.items.find(i => i.kind==="webhook")?.id).toBe(String(hook.id));
  expect(result.items.find(i => i.kind==="execution")).toMatchObject({ replayed: true, snapshot: true });
  expect((await incidents(outsider.tenantId, 1)).items).toHaveLength(0);
  await prisma.taskRun.update({ where: { id: copy.runId! }, data: { status: "failed" } });
  const current = await runTaskNow(tenantId, task.id, { executionId: copy.id, mode: "latest" });
  expect(restoreExecution(current.executionSnapshot!, task.id, tenantId).taskName).toBe("new name");
  expect((await prisma.emailLog.findUniqueOrThrow({ where: { id: mail.id } })).status).toBe("dead");
  const sent = await Promise.allSettled([1,2].map(() => redriveEmail(String(mail.id), tenantId, actor)));
  expect(sent.filter(r => r.status==="fulfilled")).toHaveLength(1);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(3);
}, 20000);
