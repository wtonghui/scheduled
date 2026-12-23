import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../../src/lib/config";
import { prisma } from "../../src/lib/db";
import { registerDefaultExecutors } from "../../src/executors/register";
import { runTaskWithScheduledAt } from "../../src/modules/attempt/service";
import { verifyWebhook } from "../../src/modules/webhook/signature";
import { createRunner } from "../../worker/runner";
import { advanceMissedRuns } from "../../scheduler/misfire";
import { claimDueItems } from "../../worker/legacy-claim";
import { reconcileOrphanExecutions } from "../../scheduler/recovery";
import { renewTaskLeases } from "../../worker/lease";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

/**
 * US2 集成测试（T024）：领取幂等(SKIP LOCKED)、重试、超时、重启不补跑、重叠允许�?
 * 本地 HTTP 测试服务器提供可控响应（需 SSRF_ALLOW_PRIVATE 测试开关）�?
 */

let server: http.Server;
let baseUrl: string;
const processed = new Set<string>();
const requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];

function startServer(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let rawBody = "";
      req.on("data", (c) => {
        rawBody += c;
      });
      req.on("end", () => {
        requests.push({ url: req.url ?? "", headers: req.headers, body: rawBody });
        if (req.url === "/lost") {
          const key = String(req.headers["x-run-id"]);
          if (!processed.has(key)) {
            processed.add(key);
            res.destroy();
            return;
          }
          res.writeHead(200);
          res.end("already processed");
          return;
        }
        if (req.url?.startsWith("/ok")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url?.startsWith("/text")) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("pong");
          return;
        }
        if (req.url?.startsWith("/retry")) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        if (req.url?.startsWith("/not-found")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "missing" }));
          return;
        }
        if (req.url?.startsWith("/slow")) {
          setTimeout(() => {
            res.writeHead(200);
            res.end("ok");
          }, 3000);
          return;
        }
        res.writeHead(418);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`);
    });
  });
}

describe("worker execution", () => {
  let tenantId: string;

  beforeAll(async () => {
    registerDefaultExecutors();
    baseUrl = await startServer();
    const tenant = await createTestTenant("worker-exec");
    tenantId = tenant.id;
    // createTestTask 兜底 owner 需要租户至少一�?token
    await createTestToken(tenant.id, ["tasks:read", "tasks:write"], "owner");
  });

  afterEach(() => {
    processed.clear();
    requests.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  function taskFor(
    id: string,
    payload: Record<string, unknown>,
    overrides: Partial<NonNullable<Parameters<typeof runTaskWithScheduledAt>[0]>> = {},
  ) {
    return {
      id,
      taskType: "http" as const,
      payload,
      payloadSecrets: null,
      timeoutMs: 1000,
      // 0 = 不重试（新语义：maxAttempts 为初试之外的重试次数�?
      maxAttempts: 0,
      tenantId,
      taskName: "test-task",
      recipients: [],
      notifyOn: [],
      webhookUrl: null,
      webhookSecret: null,
      ...overrides,
    };
  }

  it("executes an http task to success (2xx)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/ok` }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("succeeded");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("/ok");
  });

  it("plain-text 2xx succeeds (non-JSON body must not fail the task)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/text` }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("succeeded");
  });

  it("http task merges payload.params into request query (keeps existing query)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, {
        url: `${baseUrl}/ok?existing=1`,
        method: "GET",
        params: { page: "2", verbose: true, pageSize: 50 },
      }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("succeeded");
    const hit = requests.find((r) => r.url.startsWith("/ok"));
    const u = new URL(hit?.url ?? "", baseUrl);
    expect(u.searchParams.get("existing")).toBe("1"); // �?url query 保留
    expect(u.searchParams.get("page")).toBe("2"); // params 字符�?
    expect(u.searchParams.get("verbose")).toBe("true"); // boolean �?"true"
    expect(u.searchParams.get("pageSize")).toBe("50"); // number �?"50"
  });

  it("permanent 4xx �?failed without retries", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/not-found` }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("failed");
    expect(requests).toHaveLength(1);
  });

  it("retryable 5xx �?dead after retry budget exhausted (one row per attempt)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // 0 延迟
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/retry` }, { maxAttempts: 3 }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("dead");
    const rows = await prisma.taskExecution.findMany({
      where: { taskId: task.id },
      orderBy: { attempt: "asc" },
    });
    // maxAttempts = 重试次数：初�?+ 3 次重�?= 4 �?
    expect(rows.map((r) => r.attempt)).toEqual([1, 2, 3, 4]);
    expect(rows.map((r) => r.status)).toEqual(["failed", "failed", "failed", "dead"]);
  });

  it("timeout counts as retryable and dead-letters on exhaustion", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/slow` }, { timeoutMs: 150, maxAttempts: 2 }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("dead");
    const rows = await prisma.taskExecution.findMany({
      where: { taskId: task.id },
      orderBy: { attempt: "asc" },
    });
    // maxAttempts = 重试次数：初�?+ 2 次重�?= 3 �?
    expect(rows.map((r) => r.status)).toEqual(["timeout", "timeout", "dead"]);
  });

  it("claim is idempotent: a second claim does not steal the task (SKIP LOCKED)", async () => {
    const task = await createTestTask(tenantId, {
      nextRunAt: new Date(Date.now() - 5_000),
    });
    // batch 放大：共享测试库可能有其他租户遗留的到期任务，LIMIT 10 会把新鲜任务挤出候选集
    const first = await claimDueItems("worker-a", 60, 100, true);
    expect(first.some((c) => c.task.id === task.id)).toBe(true);

    const second = await claimDueItems("worker-b", 60, 100, true);
    expect(second.some((c) => c.task.id === task.id)).toBe(false);

    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.claimedBy).toBe("worker-a");
    expect(row?.claimedUntil).not.toBeNull();
    // next_run_at 已推进（晚于原始到期时间，不补跑当前�?
    expect(row?.nextRunAt?.getTime() ?? 0).toBeGreaterThan(task.nextRunAt?.getTime() ?? 0);
  });

  it("claim stays single-path: second worker never steals (unified conditional claim)", async () => {
    // 单一路经条件认领（SKIP LOCKED 双路径已删）；第 4 参数保留兼容，传 false 同样走统一路径
    const task = await createTestTask(tenantId, {
      nextRunAt: new Date(Date.now() - 5_000),
    });
    const first = await claimDueItems("worker-b", 60, 100, false);
    expect(first.some((c) => c.task.id === task.id)).toBe(true);

    const second = await claimDueItems("worker-a", 60, 100, false);
    expect(second.some((c) => c.task.id === task.id)).toBe(false);

    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.claimedBy).toBe("worker-b");
    expect(row?.claimedUntil).not.toBeNull();
    expect(row?.nextRunAt?.getTime() ?? 0).toBeGreaterThan(task.nextRunAt?.getTime() ?? 0);
  });

  it("concurrent claims from two workers win the same tick exactly once", async () => {
    const task = await createTestTask(tenantId, {
      nextRunAt: new Date(Date.now() - 5_000),
    });
    const [a, b] = await Promise.all([
      claimDueItems("worker-x", 60, 10),
      claimDueItems("worker-y", 60, 10),
    ]);
    const hits =
      a.filter((c) => c.task.id === task.id).length + b.filter((c) => c.task.id === task.id).length;
    expect(hits).toBe(1); // 同一 tick 只出一行领取，输家�?settle 跳过
    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(["worker-x", "worker-y"]).toContain(row?.claimedBy);
  });

  it("maxRuns quota disables the task instead of over-running (predicate in claim SQL)", async () => {
    const task = await createTestTask(tenantId, {
      nextRunAt: new Date(Date.now() - 5_000),
    });
    await prisma.task.update({ where: { id: task.id }, data: { maxRuns: 1 } });
    // 已消�?1 次（配额用尽；计数列是唯一依据，执行行仅作真实感）
    await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:quota:a1`,
        scheduledAt: new Date(Date.now() - 3_600_000),
        attempt: 1,
        trigger: "scheduled",
        status: "succeeded",
        finishedAt: new Date(Date.now() - 3_600_000),
      },
    });
    await prisma.task.update({ where: { id: task.id }, data: { consumedRuns: 1 } });
    const items = await claimDueItems("worker-q", 60, 10);
    expect(items.some((c) => c.task.id === task.id)).toBe(false);
    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  });

  it("restart catch-up advances missed runs without executing them", async () => {
    const task = await createTestTask(tenantId, {
      nextRunAt: new Date(Date.now() - 60_000),
      enabled: true,
      cron: "*/5 * * * *",
    });
    const before = await prisma.taskExecution.count({ where: { taskId: task.id } });
    const advanced = await advanceMissedRuns();
    expect(advanced).toBeGreaterThan(0);
    const after = await prisma.taskExecution.count({ where: { taskId: task.id } });
    expect(after).toBe(before + 1); // 不执行；推进同时留下 missed/skipped 审计
    expect(await prisma.taskExecution.count({ where: { taskId: task.id, trigger: "missed", status: "skipped" } })).toBe(1);
    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.nextRunAt ? row.nextRunAt.getTime() : 0).toBeGreaterThan(Date.now());
  });

  it("overlapping runs are allowed (same task twice concurrently)", async () => {
    const def = (id: string) => ({
      ...taskFor(id, {}),
      id,
      taskType: "noop" as const,
      payload: {},
      payloadSecrets: null,
      timeoutMs: 500,
      maxAttempts: 0,
    });
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const [a, b] = await Promise.all([
      runTaskWithScheduledAt(def(task.id), new Date(), "manual"),
      runTaskWithScheduledAt(def(task.id), new Date(), "manual"),
    ]);
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
  });

  it("stolen pending scheduled row (reclaim flip wrote started_at) �?stand down, no double-run", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const scheduledAt = new Date();
    const stolen = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:${scheduledAt.toISOString()}:a1`,
        scheduledAt,
        attempt: 1,
        trigger: "scheduled",
        status: "running",
        // 补跑通道翻转的标记（scheduler.ts 手动分支�?started_at�?
        startedAt: new Date(),
      },
    });
    const error = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/ok` }, { maxAttempts: 0 }),
      scheduledAt,
      "scheduled",
    ).then(
      (outcome) => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("claimed elsewhere");
    // 让位：不开跑（�?HTTP 副作用）、不�?hard_deadline_at（期限归抢到方）
    expect(requests.filter((r) => r.url.startsWith("/ok"))).toHaveLength(0);
    const row = await prisma.taskExecution.findUnique({ where: { id: stolen.id } });
    expect(row?.status).toBe("running");
    expect(row?.hardDeadlineAt).toBeNull();
  });

  it("runner.submit returns immediately while a long task still runs (scheduler decoupled)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const r = createRunner(2);
    const started = Date.now();
    r.submit([
      {
        kind: "scheduled",
        task: taskFor(task.id, { url: `${baseUrl}/slow` }, { timeoutMs: 5000, maxAttempts: 0 }),
        scheduledAt: new Date(),
      },
    ]);
    expect(Date.now() - started).toBeLessThan(500); // 只入池，不等完成
    expect(r.inFlightCount).toBe(1);
    await r.drain(6000);
    expect(r.inFlightCount).toBe(0);
  }, 15000);

  it("freeSlots reflects pool occupancy (claim bounded by capacity)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const r = createRunner(1);
    expect(r.freeSlots).toBe(1);
    r.submit([
      {
        kind: "scheduled",
        task: taskFor(task.id, { url: `${baseUrl}/slow` }, { timeoutMs: 5000, maxAttempts: 0 }),
        scheduledAt: new Date(),
      },
    ]);
    expect(r.freeSlots).toBe(0);
    await r.drain(6000);
    expect(r.freeSlots).toBe(1);
  }, 15000);

  it("same-task parallel executions share one renewal entry by refcount (P0-2)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const r = createRunner(2);
    const tick = new Date();
    r.submit([
      {
        kind: "scheduled",
        task: taskFor(task.id, { url: `${baseUrl}/slow` }, { timeoutMs: 5000, maxAttempts: 0 }),
        scheduledAt: tick,
      },
      {
        kind: "scheduled",
        task: taskFor(task.id, { url: `${baseUrl}/ok` }, { timeoutMs: 5000, maxAttempts: 0 }),
        scheduledAt: new Date(tick.getTime() + 1),
      },
    ]);
    // 快的�?ok 即时）先跑完，慢的（/slow 3s）还在跑：幸存者不断续
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(r.inFlightCount).toBe(1);
    expect([...r.runningTaskIds]).toContain(task.id);
    await r.drain(8000);
    expect([...r.runningTaskIds]).toHaveLength(0);
  }, 15000);

  it("renews lease for long-running tasks so another instance cannot re-claim", async () => {
    const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 5000) });
    const claimed = await claimDueItems("wk-lease", 1, 10, true);
    expect(claimed.some((c) => c.task.id === task.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // 1s 租约已过�?
    const token = claimed.find((c) => c.task.id === task.id)!.claimToken!;
    const renewed = await renewTaskLeases(new Map([[token, task.id]]), "wk-lease", 60);
    expect(renewed).toBe(1);
    const row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.claimedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());
  }, 10000);

  it("re-claims stale scheduled pending executions after restart (补跑, not double-run fresh ones)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const exec = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:restart:a1`,
        scheduledAt: new Date(Date.now() - 60_000),
        attempt: 1,
        trigger: "scheduled",
        status: "pending",
      },
    });
    // 回拨 created_at 越过补跑宽限期（模拟�?worker 遗留�?pending�?
    await prisma.$executeRaw`UPDATE task_execution SET created_at = DATE_SUB(NOW(), INTERVAL 60 SECOND) WHERE id = ${exec.id}`;
    const claimed = await claimDueItems("wk-bu", 60, 10, true);
    const hit = claimed.find((c) => c.kind === "manual" && c.executionId === exec.id);
    expect(hit).toBeDefined();
  });

  it("reconciles running executions past hard_deadline_at (no re-run, lease cleaned)", async () => {
    const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 5000) });
    const exec = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:orphan:a1`,
        scheduledAt: new Date(Date.now() - 60_000),
        attempt: 1,
        trigger: "scheduled",
        status: "running",
        hardDeadlineAt: new Date(Date.now() - 30_000),
      },
    });
    // 模拟�?worker：task 租约早已过期
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: "dead-worker", claimedUntil: new Date(Date.now() - 30_000) },
    });
    const handled = await reconcileOrphanExecutions();
    expect(handled).toBeGreaterThanOrEqual(1);
    const row = await prisma.taskExecution.findUnique({ where: { id: exec.id } });
    expect(row?.status).toBe("interrupted");
    const taskAfter = await prisma.task.findUnique({ where: { id: task.id } });
    expect(taskAfter?.claimedBy).toBeNull();
    expect(taskAfter?.claimedUntil).toBeNull();
  });

  it("spares running executions within hard_deadline_at even with expired lease (no erroneous interruption)", async () => {
    const task = await createTestTask(tenantId, { nextRunAt: new Date(Date.now() - 5000) });
    const exec = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:live:a1`,
        scheduledAt: new Date(Date.now() - 60_000),
        attempt: 1,
        trigger: "scheduled",
        status: "running",
        // 期限在未来：租约过期也不判死（旧实现此处会误杀�?
        hardDeadlineAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.task.update({
      where: { id: task.id },
      data: { claimedBy: "wk-live", claimedUntil: new Date(Date.now() - 30_000) },
    });
    await reconcileOrphanExecutions();
    const row = await prisma.taskExecution.findUnique({ where: { id: exec.id } });
    expect(row?.status).toBe("running");
  });

  it("signs task callback headers (scheduled �?trigger 1, runId matches)", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, { url: `${baseUrl}/ok`, method: "POST", body: '{"a":1}' }),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("succeeded");
    expect(requests).toHaveLength(1);
    const hit = requests[0]!;
    const headers = hit.headers;
    expect(headers["x-scheduled-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(headers["x-execution-id"]).toBe(outcome.executionId);
    expect(headers["x-trigger-type"]).toBe("1");
    // 对方口径验签：t.body 用实际收到的精确字节（含 POST body�?
    const verdict = verifyWebhook(
      hit.body,
      headers["x-scheduled-signature"] as string,
      config.TASK_CALLBACK_SIGN_SECRET as string,
    );
    expect(verdict.valid).toBe(true);
  });

  it("manual run-now signs trigger 2 and platform headers override user headers", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const exec = await prisma.taskExecution.create({
      data: {
        taskId: task.id,
        idempotencyKey: `${task.id}:manual-sign:a1`,
        scheduledAt: new Date(),
        attempt: 1,
        trigger: "manual",
        status: "pending",
      },
    });
    const outcome = await runTaskWithScheduledAt(
      taskFor(task.id, {
        url: `${baseUrl}/ok`,
        headers: { "X-Execution-Id": "fake", "X-Trigger-Type": "9" },
      }),
      new Date(),
      "manual",
      { executionId: exec.id },
    );
    expect(outcome.status).toBe("succeeded");
    const headers = requests[0]!.headers;
    expect(headers["x-trigger-type"]).toBe("2");
    expect(headers["x-execution-id"]).toBe(outcome.executionId);
    expect(headers["x-execution-id"]).not.toBe("fake");
  });

  it("deduplicates lost responses by logical run across attempts", async () => {
    const task = await createTestTask(tenantId);
    const definition = taskFor(task.id, {
      url: baseUrl + "/lost", method: "POST", headers: { "x-run-id": "fake", "x-attempt": "9" },
    }, { maxAttempts: 1, retryDelayMs: 0 });
    for (let n = 0; n < 2; n++) {
      expect((await runTaskWithScheduledAt(definition, new Date(), "scheduled")).status).toBe("succeeded");
    }
    expect(processed.size).toBe(2);
    expect(requests).toHaveLength(4);
    const headers = requests.map((r) => r.headers);
    expect(headers.map((h) => h["x-attempt"])).toEqual(["1", "2", "1", "2"]);
    expect(headers.every((h) => h["x-task-id"] === task.id)).toBe(true);
    expect(headers[0]!["x-run-id"]).toBe(headers[1]!["x-run-id"]);
    expect(headers[0]!["x-run-id"]).not.toBe(headers[2]!["x-run-id"]);
    expect(new Set(headers.map((h) => h["x-execution-id"])).size).toBe(4);
  });

  it("requires verification on lost responses when unknown retries are disabled", async () => {
    const task = await createTestTask(tenantId);
    const result = await runTaskWithScheduledAt(taskFor(task.id, { url: baseUrl + "/lost" },
      { maxAttempts: 2, retryUnknownResult: false }), new Date(), "scheduled");
    expect(result.status).toBe("interrupted");
    expect(requests).toHaveLength(1);
  });

  it("retry attempt signs trigger 3", async () => {
    const task = await createTestTask(tenantId, { taskType: "noop" });
    const outcome = await runTaskWithScheduledAt(
      taskFor(
        task.id,
        { url: `${baseUrl}/retry` },
        { maxAttempts: 1, retryDelayMs: 0, timeoutMs: 1000 },
      ),
      new Date(),
      "scheduled",
    );
    expect(outcome.status).toBe("dead");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers["x-trigger-type"]).toBe("1");
    expect(requests[1]!.headers["x-trigger-type"]).toBe("3");
  });
});
