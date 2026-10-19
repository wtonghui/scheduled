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

describe("reconcile never interrupts a live run (P0-3 replaced by bounds)", () => {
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

  it("reconcile mid-flight is a no-op: live HTTP run finalizes succeeded with notification", async () => {
    const task = await taskService.create(tenantId, ownerTokenId, {
      name: "race-winner",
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

    // 旧实现这里会把活任务误杀（牌子过期即判死）——新判据下该行带 hard_deadline_at（未来），
    // 对账必须放过它，真实终态（成功+通知）由执行路径自己写
    await reconcileOrphanExecutions();
    expect((await prisma.taskExecution.findUnique({ where: { id: execId! } }))?.status).toBe(
      "running",
    );

    // HTTP 成功返回，真实终态获胜
    const outcome = await runPromise;
    expect(outcome.status).toBe("succeeded");
    const row = await prisma.taskExecution.findUnique({ where: { id: execId! } });
    expect(row?.status).toBe("succeeded");

    // 真实终态路径正常发通知（成功邮件按 notifyOn）
    const emails = await prisma.emailLog.findMany({ where: { runId: execId! } });
    expect(emails.length).toBeGreaterThan(0);
  }, 15000);
});
