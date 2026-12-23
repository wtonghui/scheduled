import { createServer, type IncomingHttpHeaders } from "node:http";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { POST } from "@/app/api/v1/executions/[id]/callback/route";
import { prisma } from "@/lib/db";
import { registerDefaultExecutors } from "@/executors/register";
import { create, remove, runTaskNow, update } from "@/modules/task/service";
import { syncDefaultSchedules } from "@/modules/schedule/repository";
import { claimReadyRuns } from "../../src/modules/run/queue";
import { createRunner } from "../../worker/runner";
import { claimDueItems } from "../../worker/legacy-claim";
import { enqueueDueRuns } from "../../scheduler/scanner";
import { reconcileOrphanExecutions, recoverWorkerState } from "../../scheduler/recovery";
import { renewTaskLeases } from "../../worker/lease";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

const requests: IncomingHttpHeaders[] = [];
const server = createServer((req,res) => {
  requests.push(req.headers);
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/missing" ? {} : { jobId: "external-1" }));
});
let url: string;
const tenants: string[] = [];
beforeAll(async () => {
  registerDefaultExecutors();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("no port");
  url = "http://127.0.0.1:" + address.port;
});
afterAll(() => { server.close(); });
afterEach(async () => {
  requests.length = 0;
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

async function setup(queued: boolean, path = "/accept", asyncMode = true) {
  const { id: tenantId } = await createTestTenant("callbacks");
  tenants.push(tenantId);
  const token = await createTestToken(tenantId, ["tasks:read", "tasks:write"]);
  await prisma.tenant.update({ where: { id: tenantId }, data: { runQueueEnabled: queued } });
  const task = await create(tenantId, token.id, {
    name: "job", scheduleIntervalSeconds: 900, taskType: "http", payload: { url: url + path },
    callbackTimeoutMs: asyncMode ? 600000 : null, recipients: ["ops@example.org"], webhookUrl: url + "/hook",
  });
  await due(task.id);
  return { tenantId, task };
}
async function due(taskId: string) {
  await prisma.task.update({ where: { id: taskId }, data: { nextRunAt: new Date(Date.now() - 2000) } });
  await syncDefaultSchedules(prisma, [taskId]);
}
async function poll(queued: boolean) {
  if (queued) await enqueueDueRuns("s", 10);
  return queued ? claimReadyRuns("w",60,1) : claimDueItems("w",60,1);
}
async function submit(queued: boolean) {
  const runner = createRunner(1);
  const items = await poll(queued);
  expect(items).toHaveLength(1);
  runner.submit(items);
  await runner.drain(12000);
  expect(runner.freeSlots).toBe(1);
  return prisma.taskExecution.findUniqueOrThrow({ where: { id: items[0]!.executionId } });
}
function callback(id: string, token: string, status = "succeeded", jobId = "external-1") {
  return POST(new Request("http://localhost/callback", {
    method: "POST", headers: { "x-callback-token": token },
    body: JSON.stringify({ jobId, status, result: { ok: true } }),
  }), { params: Promise.resolve({ id }) });
}

it.each([true,false])("async callback releases the slot, retains overlap and settles once after restart (queue=%s)", async queued => {
  const { task, tenantId } = await setup(queued);
  const row = await submit(queued);
  expect(row.status).toBe("waiting_callback");
  if (!queued) {
    await renewTaskLeases(new Map([[row.claimToken!, task.id]]), "w", 60);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).claimedUntil).toEqual(row.hardDeadlineAt);
  }
  const token = String(requests[0]?.["x-callback-token"]);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(row.callbackTokenHash).not.toBe(token);
  expect(requests[0]?.["x-execution-id"]).toBe(row.id);
  expect(await prisma.emailLog.count({ where: { runId: row.id } })).toBe(0);
  if (queued) expect((await prisma.taskRun.findUniqueOrThrow({ where: { id: row.runId! } })).status).toBe("waiting_callback");
  await recoverWorkerState();
  await due(task.id);
  expect(await poll(queued)).toHaveLength(0);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id, status: "skipped" } })).toBe(1);
  await expect(remove(tenantId, task.id)).rejects.toMatchObject({ status: 409 });
  await update(tenantId, task.id, { version: 1, recipients: [], callbackTimeoutMs: null });
  expect((await callback(row.id, "a".repeat(64))).status).toBe(401);
  expect((await callback(row.id, token, "succeeded", "wrong")).status).toBe(409);
  const responses = await Promise.all([callback(row.id,token),callback(row.id,token)]);
  expect(responses.map(r => r.status)).toEqual([200,200]);
  const data = await Promise.all(responses.map(r => r.json()));
  expect(data.filter(r => r.data.duplicate)).toHaveLength(1);
  expect((await callback(row.id,token,"failed")).status).toBe(409);
  expect(await prisma.emailLog.count({ where: { runId: row.id } })).toBe(1);
  expect(await prisma.webhookDelivery.count({ where: { runId: row.id } })).toBe(1);
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).claimedUntil).toBeNull();
  expect(requests).toHaveLength(1);
}, 45000);

it("async callback timeout rejects late results, reconciles once and never resubmits", async () => {
  const { task } = await setup(true);
  const row = await submit(true);
  const token = String(requests[0]?.["x-callback-token"]);
  await prisma.taskExecution.update({ where: { id: row.id }, data: { hardDeadlineAt: new Date(Date.now()-5000) } });
  expect((await callback(row.id,token)).status).toBe(409);
  expect(await reconcileOrphanExecutions()).toBe(1);
  expect(await reconcileOrphanExecutions()).toBe(0);
  expect(await prisma.taskExecution.findUnique({ where: { id: row.id } })).toMatchObject({
    status: "interrupted", error: { class: "callback_timeout" },
  });
  expect((await prisma.taskRun.findUniqueOrThrow({ where: { id: row.runId! } })).status).toBe("interrupted");
  expect(await prisma.webhookDelivery.count({ where: { runId: row.id } })).toBe(0);
  expect(await prisma.taskExecution.count({ where: { taskId: task.id } })).toBe(1);
}, 30000);

it("async callback failure is terminal and manual calls deduplicate while waiting", async () => {
  const { tenantId, task } = await setup(true);
  await prisma.task.update({ where: { id: task.id }, data: { nextRunAt: null } });
  await syncDefaultSchedules(prisma, [task.id]);
  const manual = await runTaskNow(tenantId, task.id);
  const row = await submit(true);
  expect((await runTaskNow(tenantId,task.id)).id).toBe(manual.id);
  expect((await callback(row.id, String(requests[0]?.["x-callback-token"]), "failed")).status).toBe(200);
  expect(await prisma.taskRun.findUnique({ where: { id: row.runId! } })).toMatchObject({ status: "failed" });
  expect(await prisma.emailLog.count({ where: { runId: row.id } })).toBe(1);
}, 30000);

it("async callback missing jobId requires verification while sync still completes on 202", async () => {
  await setup(true, "/missing");
  expect((await submit(true)).status).toBe("interrupted");
  await setup(true, "/accept", false);
  expect((await submit(true)).status).toBe("succeeded");
  expect(requests[1]?.["x-callback-token"]).toBeUndefined();
  expect(requests).toHaveLength(2);
}, 30000);
