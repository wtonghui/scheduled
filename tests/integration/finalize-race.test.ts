import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import { registerDefaultExecutors } from "../../src/modules/execution/register";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";
import * as taskService from "../../src/modules/task/service";
import { reconcileOrphanExecutions } from "../../worker/scheduler";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * P0-3：终态行状态门——对账抢先终结后，迟到的 finalize 不得覆盖 verdict、不补通知。
 * 时序：HTTP 在飞 → 对账整定 failed（含失败通知）→ finalize 到达 → 认输。
 */

let server: http.Server;
let baseUrl: string;

function startServer(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === "/slow-ok") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }, 800);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`);
    });
  });
}

async function loadTaskDef(taskId: string) {
  const row = await prisma.task.findUnique({ where: { id: taskId } });
  if (!row) {
    throw new Error("task not found");
  }
  return {
    id: row.id,
    taskType: row.taskType,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    payloadSecrets: row.payloadSecrets ? new Uint8Array(row.payloadSecrets) : null,
    timeoutMs: row.timeoutMs,
    maxAttempts: row.maxAttempts,
    tenantId: row.tenantId,
    taskName: row.name,
    recipients: (row.recipients as string[]) ?? [],
    notifyOn: (row.notifyOn as string[]) ?? [],
    webhookUrl: row.webhookUrl,
    webhookSecret: row.webhookSecret ? new Uint8Array(row.webhookSecret) : null,
  };
}

describe("finalize loses to reconcile (P0-3)", () => {
  let tenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    registerDefaultExecutors();
    baseUrl = await startServer();
    const tenant = await createTestTenant("finalize-race");
    tenantId = tenant.id;
    ownerTokenId = (await createTestToken(tenant.id, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  it("reconciled failure stands: late success finalize writes nothing", async () => {
    const task = await taskService.create(tenantId, ownerTokenId, {
      name: "race-loser",
      cron: "*/5 * * * *",
      taskType: "http",
      payload: { url: `${baseUrl}/slow-ok`, method: "GET" },
      recipients: ["ops@example.com"],
      maxAttempts: 1,
    });
    const def = await loadTaskDef(task.id);
    const runPromise = runTaskWithScheduledAt(def, new Date(), "scheduled");

    // 等执行进入 running（HTTP 在飞，800ms 窗口）
    let execId: string | null = null;
    for (let i = 0; i < 100 && !execId; i += 1) {
      const row = await prisma.taskExecution.findFirst({
        where: { taskId: task.id, status: "running" },
        select: { id: true },
      });
      execId = row?.id ?? null;
      if (!execId) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(execId).toBeTruthy();

    // 对账抢先：任务无租约 → 整定 failed + 失败通知
    await reconcileOrphanExecutions();
    expect((await prisma.taskExecution.findUnique({ where: { id: execId! } }))?.status).toBe(
      "failed",
    );

    // HTTP 成功返回，终态到达但认输
    const outcome = await runPromise;
    expect(outcome.status).toBe("failed");
    expect((await prisma.taskExecution.findUnique({ where: { id: execId! } }))?.status).toBe(
      "failed",
    );

    // 只有对账写的那封失败邮件，没有成功邮件
    const emails = await prisma.emailLog.findMany({ where: { runId: execId! } });
    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject).toContain("执行失败");
  }, 15000);
});
