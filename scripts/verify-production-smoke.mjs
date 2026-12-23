import { createRequire } from "node:module";

// Run only inside the disposable verification container, never against a business DB.
const database = new URL(process.env.DATABASE_URL);
if (!/_(test|audit)$/.test(database.pathname)) throw new Error("smoke verification requires a test/audit database");
const base = "http://127.0.0.1:3000";
let token = process.env.APP_BOOTSTRAP_TOKEN;
async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method, headers: { "content-type": "application/json", "x-api-token": token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(`${method} ${path}: ${response.status} ${data.error?.message ?? "failed"}`);
  return data.data;
}

const require = createRequire("/app/package.json");
const { PrismaClient } = require("@prisma/client");
const { PrismaMariaDb } = require("@prisma/adapter-mariadb");
const db = new PrismaClient({ adapter: new PrismaMariaDb(process.env.DATABASE_URL) });
let taskId;
try {
  const ready = await api("/readyz");
  if (ready.checks.worker !== "ok") throw new Error("worker not ready");
  const minted = await api("/tokens", "POST", { name: "container-smoke", scopes: ["tasks:read", "tasks:write", "tokens:manage"] });
  token = minted.token;
  const task = await api("/tasks", "POST", {
    name: "production-container-smoke", runAt: new Date(Date.now() - 1000).toISOString(),
    taskType: "noop", payload: {}, recipients: [], notifyOn: [], maxAttempts: 1,
  });
  taskId = task.id;
  let executions = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    executions = await api(`/tasks/${taskId}/executions`);
    if (executions.some((run) => run.status === "succeeded")) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (executions.length !== 1 || executions[0].status !== "succeeded") throw new Error("one-shot did not execute exactly once");
  const current = await api(`/tasks/${taskId}`);
  if (current.consumedRuns !== 1 || current.enabled) throw new Error("quota or one-shot stop state incorrect");
  const metrics = await (await fetch("http://127.0.0.1:9464/metrics")).text();
  if (!/scheduled_task_runs_total\{status="succeeded"\} [1-9]/.test(metrics)) throw new Error("worker metrics missing real execution");
  const createSmokeExecution = (data) => db.$transaction(async (tx) => {
    const tasks = await tx.$queryRaw`SELECT id FROM task
      WHERE id=${taskId} AND owner_token_id=${minted.id} FOR UPDATE`;
    if (!tasks.length) throw new Error("smoke task missing or owned by another token");
    return tx.taskExecution.create({ data });
  });
  await createSmokeExecution({
    taskId, idempotencyKey: `${taskId}:smoke-pending`, scheduledAt: new Date(), attempt: 1, trigger: "manual", status: "pending",
    claimToken: "smoke-reservation", claimExpiresAt: new Date(Date.now() + 60000),
  });
  const cancelled = await api(`/tasks/${taskId}/cancel-pending`, "POST");
  if (cancelled.cancelled !== 1) throw new Error("pending cancel route failed");
  const unknown = await createSmokeExecution({
    taskId, idempotencyKey: `${taskId}:smoke-unknown`, scheduledAt: new Date(), attempt: 1, trigger: "manual", status: "interrupted",
  });
  const resolved = await api(`/executions/${unknown.id}/resolve`, "POST", { status: "succeeded", note: "临时容器验收：已核验下游" });
  if (resolved.status !== "succeeded") throw new Error("resolution route failed");
  console.log(JSON.stringify({ node: process.version, ready: true, oneShot: "succeeded-once", quota: 1, workerMetrics: true, cancelled: cancelled.cancelled, resolution: resolved.status }));
  await db.task.update({ where: { id: taskId }, data: { claimedBy: null, claimedUntil: null } });
  const response = await fetch(`${base}/api/v1/tasks/${taskId}`, { method: "DELETE", headers: { "x-api-token": token } });
  if (response.status !== 204) throw new Error("smoke cleanup failed");
  taskId = undefined;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM api_token WHERE id=${minted.id} FOR UPDATE`;
    if (await tx.task.count({ where: { ownerTokenId: minted.id } })) throw new Error("smoke token still in use");
    await tx.fieldAlias.deleteMany({ where: { tokenId: minted.id } });
    await tx.apiToken.delete({ where: { id: minted.id } });
  });
} finally {
  await db.$disconnect();
}
