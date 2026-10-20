import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/db";
import { registerDefaultExecutors } from "../../src/modules/execution/register";
import { FinalizePersistError, runTaskWithScheduledAt } from "../../src/modules/execution/service";
import * as taskService from "../../src/modules/task/service";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * P0-5：成功分支的终态落库失败 ≠ 业务失败。
 * 落库抛 P2034（retryable）时：不得重调 HTTP（无双副作用）、不得改判 failed；
 * 行保持 running 交对账，调用方收到 FinalizePersistError。
 */

let server: http.Server;
let baseUrl: string;
let httpHits = 0;

function startServer(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        httpHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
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

describe("success terminal persist failure (P0-5)", () => {
  let tenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    registerDefaultExecutors();
    baseUrl = await startServer();
    const tenant = await createTestTenant("finalize-persist");
    tenantId = tenant.id;
    ownerTokenId = (await createTestToken(tenant.id, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterEach(() => {
    httpHits = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  it("P2034 on terminal write: no business retry, no failed verdict", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const task = await taskService.create(tenantId, ownerTokenId, {
      name: "persist-fail",
      cron: "*/5 * * * *",
      taskType: "http",
      payload: { url: `${baseUrl}/ok`, method: "GET" },
      recipients: ["ops@example.com"],
      maxAttempts: 3,
    });
    const def = await loadTaskDef(task.id);

    // 终态事务恒失败（模拟 DB 抖动）；读路径不受影响
    const txError = Object.assign(new Error("transaction timeout"), { code: "P2034" });
    const transaction = prisma.$transaction.bind(prisma);
    let transactionCount = 0;
    vi.spyOn(prisma, "$transaction").mockImplementation((...args: any[]) => {
      transactionCount += 1;
      // The first transaction persists the durable execution and quota. Only
      // terminal persistence fails in this scenario, after the HTTP effect.
      if (transactionCount === 1) return (transaction as any)(...args);
      return Promise.reject(txError);
    });

    await expect(runTaskWithScheduledAt(def, new Date(), "scheduled")).rejects.toBeInstanceOf(
      FinalizePersistError,
    );
    // 核心：HTTP 只打了一次（修之前：P2034→retryable→重调，最多 3 次）
    expect(httpHits).toBe(1);

    const exec = await prisma.taskExecution.findFirst({ where: { taskId: task.id } });
    // 行保持 running（没被改判 failed），交对账收敛；且无通知行
    expect(exec?.status).toBe("running");
    expect(await prisma.emailLog.count({ where: { runId: exec!.id } })).toBe(0);
  }, 30000);
});
