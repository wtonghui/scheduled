import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/db";
import { getMailService } from "../../src/mail/port";
import { runEmailRelayOnce } from "../../worker/relay";
import { runWebhookRelayOnce } from "../../worker/webhook-relay";
import { cleanupTenant, createTestTenant, createTestTask, createTestToken } from "./helpers";

const tenants: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const id of tenants.splice(0)) await cleanupTenant(id); });
async function setup() {
  const tenant = await createTestTenant("relay-ownership"); tenants.push(tenant.id);
  await createTestToken(tenant.id, []);
  const task = await createTestTask(tenant.id);
  const run = await prisma.taskExecution.create({ data: { taskId: task.id, idempotencyKey: task.id, attempt: 1, scheduledAt: new Date(), trigger: "manual", status: "succeeded" } });
  return { tenant, task, run };
}
it("does not let a stale email sender overwrite the next claim", async () => {
  const { tenant, task, run } = await setup();
  const mail = await prisma.emailLog.create({ data: { tenantId: tenant.id, taskId: task.id, runId: run.id, toAddress: '["audit@example.com"]', subject: "test", html: "test" } });
  vi.spyOn(getMailService(), "send").mockImplementation(async () => {
    await prisma.emailLog.update({ where: { id: mail.id }, data: { status: "pending", nextRetryAt: null } });
    return { status: "sent", messageId: "stale" };
  });
  await runEmailRelayOnce(1);
  expect((await prisma.emailLog.findUniqueOrThrow({ where: { id: mail.id } })).status).toBe("pending");
});
it("does not let a stale webhook sender overwrite the next claim", async () => {
  const { tenant, run } = await setup();
  const hook = await prisma.webhookDelivery.create({ data: { tenantId: tenant.id, runId: run.id, webhookUrl: "http://127.0.0.1:3333/hook", payload: {} } });
  vi.stubGlobal("fetch", vi.fn(async () => {
    await prisma.webhookDelivery.update({ where: { id: hook.id }, data: { status: "pending", nextRetryAt: null } });
    return new Response("ok", { status: 200 });
  }));
  await runWebhookRelayOnce(1);
  expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: hook.id } })).status).toBe("pending");
});
