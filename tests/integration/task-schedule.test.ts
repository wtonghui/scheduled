import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decryptSecret } from "../../src/lib/crypto";
import { prisma } from "../../src/lib/db";
import * as taskService from "../../src/modules/task/service";
import { claimDueItems } from "../../worker/legacy-claim";
import { cleanupTenant, createTestTenant, createTestToken } from "./helpers";

/**
 * 调度扩展集成测试（T1/T2/T3）：
 * runAt 一次性、timezone 透传、retryDelayMs 落库，以及一次性任务"领一次即停用"闭环。
 */

function nyHourOf(date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hour12: false,
  }).formatToParts(date);
  return Number(parts.find((p) => p.type === "hour")?.value);
}

/**
 * 驱动领取直到一次性任务被「领一次即停用」，断言只看库态。
 * 认领是跨租户全局的：并行测试文件可能先领走本任务，故不能断言「返回的 items 里
 * 有本任务」，只断言最终库态（停用 + nextRunAt=null + run_once_done）。
 */
async function settleRunOnce(taskId: string, workerId: string) {
  for (let i = 0; i < 25; i++) {
    await claimDueItems(workerId, 30, 200);
    const row = await prisma.task.findUnique({ where: { id: taskId } });
    if (row && !row.enabled && row.nextRunAt === null) return row;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return prisma.task.findUnique({ where: { id: taskId } });
}

describe("task schedule extensions (integration)", () => {
  let tenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    const t = await createTestTenant("sched-ext");
    tenantId = t.id;
    ownerTokenId = (await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  it("creates a run-once task with nextRunAt == runAt", async () => {
    const runAt = new Date(Date.now() + 3_600_000).toISOString();
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "once",
      runAt,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.runAt).toBeInstanceOf(Date);
    expect((view.runAt as Date).getTime()).toBe(new Date(runAt).getTime());
    expect(view.nextRunAt?.getTime()).toBe(new Date(runAt).getTime());
    expect(view.cron).toBeNull();
    expect(view.timezone).toBe("Asia/Shanghai");
    expect(view.retryDelayMs).toBeNull();
  });

  it("past runAt → settled disabled (no_future_schedule), never scheduled", async () => {
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "once-past",
      runAt: new Date(Date.now() - 1_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.enabled).toBe(false);
    expect(view.disabledReason).toBe("no_future_schedule");
    expect(view.nextRunAt).toBeNull();
    expect(view.runAt).toBeInstanceOf(Date);
  });

  it("rejects cron+runAt together → 400", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "both",
        cron: "0 9 * * *",
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("stores timezone and computes nextRunAt in that zone", async () => {
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "ny-daily",
      cron: "0 9 * * *",
      timezone: "America/New_York",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.timezone).toBe("America/New_York");
    expect(view.nextRunAt).toBeInstanceOf(Date);
    // 纽约墙钟 9 点（夏令/冬令都成立，只看小时）
    expect(nyHourOf(view.nextRunAt as Date)).toBe(9);
  });

  it("rejects timezone with interval → 400", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "interval-tz",
        scheduleIntervalSeconds: 60,
        timezone: "UTC",
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("stores retryDelayMs and round-trips on update", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "retry-custom",
      cron: "* * * * *",
      retryDelayMs: 300_000,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(created.retryDelayMs).toBe(300_000);
    const updated = await taskService.update(tenantId, created.id, {
      retryDelayMs: 60_000,
      version: created.version,
    });
    expect(updated.retryDelayMs).toBe(60_000);
  });

  it("update cron→runAt clears cron (keeps triple invariant)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "switch",
      cron: "0 9 * * *",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    const runAt = new Date(Date.now() + 7_200_000).toISOString();
    const updated = await taskService.update(tenantId, created.id, {
      runAt,
      version: created.version,
    });
    expect(updated.runAt?.toISOString()).toBe(new Date(runAt).toISOString());
    expect(updated.cron).toBeNull();
    expect(updated.scheduleIntervalSeconds).toBeNull();
  });

  it("update run-once task with explicit null end rules → passes (null treated as absent)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-nulls",
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    const runAt = new Date(Date.now() + 7_200_000).toISOString();
    const updated = await taskService.update(tenantId, created.id, {
      runAt,
      endsAt: null,
      maxRuns: null,
      startsAt: null,
      version: created.version,
    });
    expect(updated.runAt?.toISOString()).toBe(new Date(runAt).toISOString());
    expect(updated.nextRunAt?.toISOString()).toBe(new Date(runAt).toISOString());
  });

  it("update run-once task with real end-rule values → still 400", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-real-rules",
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await expect(
      taskService.update(tenantId, created.id, {
        runAt: new Date(Date.now() + 7_200_000).toISOString(),
        maxRuns: 3,
        version: created.version,
      }),
      // 真值（maxRuns: 3）在 DTO 层先被拦（message 为 invalid task input），照样 400
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    // 显式 noop 值（skipHolidays:false / overlapPolicy:"skip"）视为未传，直接放行；
    // 真正的结束规则单独贴到一次任务上，仍由 service 按生效值 400
    const asNoop = await taskService.update(tenantId, created.id, {
      runAt: new Date(Date.now() + 7_200_000).toISOString(),
      skipHolidays: false,
      overlapPolicy: "skip",
      version: created.version,
    });
    expect(asNoop.runAt?.toISOString()).toBe(new Date(asNoop.nextRunAt as Date).toISOString());
    await expect(
      taskService.update(tenantId, created.id, { maxRuns: 3, version: asNoop.version }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    await expect(
      taskService.update(tenantId, created.id, {
        overlapPolicy: "queue",
        version: asNoop.version,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    await expect(
      taskService.update(tenantId, created.id, {
        endsAt: new Date(Date.now() + 9_000_000).toISOString(),
        version: asNoop.version,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("update runAt→cron (minimal and edit-form shape) converts both ways", async () => {
    const runAt = new Date(Date.now() + 3_600_000).toISOString();
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-to-cron",
      runAt,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // 类型切换清配额账本：先直连置数模拟旧 regime 残留
    await prisma.task.update({ where: { id: created.id }, data: { consumedRuns: 5 } });
    // 最小补丁：只发新类型，旧 runAt 不得残留，nextRunAt 按 cron 重算（非旧时刻）
    const toCron = await taskService.update(tenantId, created.id, {
      cron: "0 9 * * *",
      version: created.version,
    });
    expect(toCron.cron).toBe("0 9 * * *");
    expect(toCron.runAt).toBeNull();
    expect(toCron.scheduleIntervalSeconds).toBeNull();
    expect(toCron.consumedRuns).toBe(0);
    expect((toCron.nextRunAt as Date).getTime()).toBeGreaterThan(Date.now());
    expect((toCron.nextRunAt as Date).getTime()).not.toBe(new Date(runAt).getTime());
    // 编辑页全量形状（含显式 null + skipHolidays:false + overlapPolicy:skip）同样 200
    const back = await taskService.update(tenantId, toCron.id, {
      name: "once-to-cron",
      cron: "0 10 * * *",
      scheduleIntervalSeconds: null,
      runAt: null,
      timezone: "Asia/Shanghai",
      retryDelayMs: null,
      overlapPolicy: "skip",
      endsAt: null,
      maxRuns: null,
      startsAt: null,
      skipHolidays: false,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
      notifyOn: ["succeeded", "failed"],
      webhookUrl: null,
      version: toCron.version,
    });
    expect(back.cron).toBe("0 10 * * *");
    expect(back.runAt).toBeNull();
  });

  it("update runAt→interval clears runAt and recomputes nextRunAt", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-to-interval",
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    const before = Date.now();
    const updated = await taskService.update(tenantId, created.id, {
      scheduleIntervalSeconds: 3600,
      version: created.version,
    });
    expect(updated.scheduleIntervalSeconds).toBe(3600);
    expect(updated.cron).toBeNull();
    expect(updated.runAt).toBeNull();
    // 顺延语义：now+3600s，前后脚容差 60s
    expect((updated.nextRunAt as Date).getTime()).toBeGreaterThanOrEqual(before + 3_540_000);
  });

  it("update cron(with end rules)→runAt clears repeat-only fields", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "cron-to-once",
      cron: "0 9 * * *",
      overlapPolicy: "queue",
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      maxRuns: 100,
      startsAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await prisma.task.update({ where: { id: created.id }, data: { consumedRuns: 7 } });
    // 最小补丁：只发新 runAt，旧重复专属字段不得残留（转换即清理，不 400），账本归零
    const runAt = new Date(Date.now() + 7_200_000).toISOString();
    const updated = await taskService.update(tenantId, created.id, {
      runAt,
      version: created.version,
    });
    expect(updated.runAt?.toISOString()).toBe(new Date(runAt).toISOString());
    expect(updated.cron).toBeNull();
    expect(updated.scheduleIntervalSeconds).toBeNull();
    expect(updated.endsAt).toBeNull();
    expect(updated.maxRuns).toBeNull();
    expect(updated.startsAt).toBeNull();
    expect(updated.overlapPolicy).toBe("skip");
    expect(updated.consumedRuns).toBe(0);
    expect(updated.nextRunAt?.toISOString()).toBe(new Date(runAt).toISOString());
  });

  it("same-kind edit keeps the quota ledger (cron expression change)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "same-kind-quota",
      cron: "0 9 * * *",
      maxRuns: 100,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await prisma.task.update({ where: { id: created.id }, data: { consumedRuns: 7 } });
    const updated = await taskService.update(tenantId, created.id, {
      cron: "0 10 * * *",
      version: created.version,
    });
    expect(updated.cron).toBe("0 10 * * *");
    expect(updated.maxRuns).toBe(100);
    expect(updated.consumedRuns).toBe(7);
  });

  it("quota-exhausted disabled task converts to runAt and enables (post-switch ledger)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "exhausted-convert",
      cron: "0 9 * * *",
      maxRuns: 1,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await prisma.task.update({
      where: { id: created.id },
      data: { consumedRuns: 1, enabled: false },
    });
    // 转换后 maxRuns 被清空、账本归零：不得拿旧账本拦复活
    const runAt = new Date(Date.now() + 7_200_000).toISOString();
    const updated = await taskService.update(tenantId, created.id, {
      runAt,
      enabled: true,
      version: created.version,
    });
    expect(updated.enabled).toBe(true);
    expect(updated.runAt?.toISOString()).toBe(new Date(runAt).toISOString());
    expect(updated.maxRuns).toBeNull();
    expect(updated.consumedRuns).toBe(0);
  });

  it("update timezone on interval task → 400", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "interval-task",
      scheduleIntervalSeconds: 300,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await expect(
      taskService.update(tenantId, created.id, { timezone: "UTC", version: created.version }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("run-once task: claimed once then auto-disabled (no future run)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-claim",
      runAt: new Date(Date.now() + 1_200).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const row = await settleRunOnce(created.id, "sched-ext-worker");
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
    expect(row?.disabledReason).toBe("run_once_done");
  }, 15_000);

  it("past runAt task: not claimed, not executed, stored disabled (no_future_schedule)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-past-claim",
      runAt: new Date(Date.now() - 1_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // 过去时刻的一次性任务不补跑：落库即停用态，worker 无从领取
    expect(created.enabled).toBe(false);
    expect(created.disabledReason).toBe("no_future_schedule");
    expect(created.nextRunAt).toBeNull();

    const items = await claimDueItems("sched-ext-past-worker", 30, 200);
    expect(items.some((i) => i.task.id === created.id)).toBe(false);

    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
    expect(row?.disabledReason).toBe("no_future_schedule");
    expect(Number(row?.consumedRuns)).toBe(0);

    const executions = await prisma.taskExecution.findMany({ where: { taskId: created.id } });
    expect(executions).toHaveLength(0);
  }, 15_000);

  it("update to a past runAt → settled disabled (no_future_schedule), no revive", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "once-past-update",
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    const updated = await taskService.update(tenantId, created.id, {
      runAt: new Date(Date.now() - 1_000).toISOString(),
      version: created.version,
    });
    expect(updated.enabled).toBe(false);
    expect(updated.disabledReason).toBe("no_future_schedule");
    expect(updated.nextRunAt).toBeNull();

    // 同包 enabled:true 也不复活过去时刻（写时定夺，不补跑）
    const revived = await taskService.update(tenantId, created.id, {
      enabled: true,
      version: updated.version,
    });
    expect(revived.enabled).toBe(false);
    expect(revived.disabledReason).toBe("no_future_schedule");
    expect(revived.nextRunAt).toBeNull();
  }, 15_000);
});

describe("end rules + overlap policy (integration)", () => {
  let tenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    const t = await createTestTenant("sched-policy");
    tenantId = t.id;
    ownerTokenId = (await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  /** 到期但被租约挡住的任务（模拟上次仍在跑）。 */
  async function holdLease(taskId: string, policy: string) {
    await prisma.task.update({
      where: { id: taskId },
      data: {
        overlapPolicy: policy,
        claimedBy: "busy-worker",
        claimedUntil: new Date(Date.now() + 60_000),
        nextRunAt: new Date(Date.now() - 1_000),
      },
    });
  }

  it("endsAt before the first run → stored disabled with ends_at (no 400)", async () => {
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "ends-too-early",
      cron: "0 9 1 1 *",
      endsAt,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.enabled).toBe(false);
    expect(view.disabledReason).toBe("ends_at");
    expect(view.disabledBy).toBe(ownerTokenId);
    expect(view.nextRunAt).toBeNull();
    expect(view.endsAt?.toISOString()).toBe(endsAt);
  });

  it("past endsAt on create → same ends_at settle", async () => {
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "ends-past",
      cron: "0 9 * * *",
      endsAt: new Date(Date.now() - 86_400_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.enabled).toBe(false);
    expect(view.disabledReason).toBe("ends_at");
    expect(view.nextRunAt).toBeNull();
  });

  it("rejects end rules on run-once tasks → 400", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "once-with-max",
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        maxRuns: 1,
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("maxRuns exhausted → disabled without running", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "quota",
      cron: "* * * * *",
      maxRuns: 1,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // 模拟已跑满 1 次（attempt=1 的调度触发行才计数）
    await prisma.taskExecution.create({
      data: {
        taskId: created.id,
        idempotencyKey: `${created.id}:seed:a1`,
        scheduledAt: new Date(Date.now() - 60_000),
        attempt: 1,
        trigger: "scheduled",
        status: "succeeded",
      },
    });
    await prisma.task.update({
      where: { id: created.id },
      // 配额唯一依据是计数列（直接插执行行不走 service，不触发递增，此处显式置数模拟）
      data: { nextRunAt: new Date(Date.now() - 1_000), consumedRuns: 1 },
    });
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(false);
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  });

  it("endsAt at tick boundary → tick still executes (inclusive), then disables", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "expired",
      cron: "* * * * *",
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // tick 与 endsAt 同时刻（边界，含端）→ 本轮执行再停用
    const at = new Date(Date.now() - 1_000);
    await prisma.task.update({
      where: { id: created.id },
      data: { endsAt: at, nextRunAt: at },
    });
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(true);
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  });

  it("endsAt: in-window tick within grace still executes, then disables", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "last-window",
      cron: "* * * * *",
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // tick 在结束窗口和领取宽限期内；重算的下次必超窗 → 本轮执行再停用
    await prisma.task.update({
      where: { id: created.id },
      data: { endsAt: new Date(Date.now() - 5_000), nextRunAt: new Date(Date.now() - 10_000) },
    });
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(true);
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  });

  it("endsAt: tick beyond window is dropped without running", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "beyond-window",
      cron: "* * * * *",
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // tick（60 秒前）本身已超窗（endsAt 90 秒前）→ 不执行直接停用
    await prisma.task.update({
      where: { id: created.id },
      data: { endsAt: new Date(Date.now() - 90_000), nextRunAt: new Date(Date.now() - 60_000) },
    });
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(false);
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(false);
  });

  it("skip policy writes a skipped audit row and advances", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "skip-me",
      cron: "* * * * *",
      overlapPolicy: "skip",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await holdLease(created.id, "skip");
    await claimDueItems("sched-policy-worker", 30, 10);
    const skipped = await prisma.taskExecution.findFirst({
      where: { taskId: created.id, status: "skipped" },
    });
    expect(skipped).not.toBeNull();
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.enabled).toBe(true);
    expect((row?.nextRunAt as Date).getTime()).toBeGreaterThan(Date.now() - 1_000);
  });

  it("queue policy enqueues a pending row instead of running", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "queue-me",
      cron: "* * * * *",
      overlapPolicy: "queue",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await holdLease(created.id, "queue");
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(false);
    const queued = await prisma.taskExecution.findFirst({
      where: { taskId: created.id, trigger: "queued", status: "pending" },
    });
    expect(queued).not.toBeNull();
  });

  it("queue policy coalesces to keep only the newest pending (A1)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "queue-coalesce",
      cron: "* * * * *",
      overlapPolicy: "queue",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await holdLease(created.id, "queue");
    const tick1 = new Date(Date.now() - 25_000);
    await prisma.task.update({ where: { id: created.id }, data: { nextRunAt: tick1 } });
    await claimDueItems("sched-policy-worker", 30, 10);
    const first = await prisma.taskExecution.findFirst({
      where: { taskId: created.id, trigger: "queued", status: "pending" },
      orderBy: { scheduledAt: "asc" },
    });
    expect(first?.scheduledAt.getTime()).toBe(tick1.getTime());

    // 上游仍在跑（租约有效）→ 新 tick2 到点：旧排队行翻 skipped，只留最新 pending
    const tick2 = new Date(Date.now() - 20_000);
    await prisma.task.update({ where: { id: created.id }, data: { nextRunAt: tick2 } });
    await claimDueItems("sched-policy-worker", 30, 10);

    const pending = await prisma.taskExecution.findMany({
      where: { taskId: created.id, trigger: "queued", status: "pending" },
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.scheduledAt.getTime()).toBe(tick2.getTime());
    const superseded = await prisma.taskExecution.findFirst({
      where: { taskId: created.id, idempotencyKey: `${created.id}:${tick1.toISOString()}:queued` },
    });
    expect(superseded?.status).toBe("skipped");
  });

  it("run policy force-claims despite the lease", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "run-me",
      cron: "* * * * *",
      overlapPolicy: "run",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await holdLease(created.id, "run");
    const items = await claimDueItems("sched-policy-worker", 30, 10);
    expect(items.some((i) => i.task.id === created.id)).toBe(true);
  });
});

describe("startsAt + holidays (integration)", () => {
  let tenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    const t = await createTestTenant("sched-start-hol");
    tenantId = t.id;
    ownerTokenId = (await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  it("interval + future startsAt → nextRunAt == startsAt", async () => {
    const startsAt = new Date(Date.now() + 3_600_000).toISOString();
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "interval-future",
      scheduleIntervalSeconds: 60,
      startsAt,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(view.startsAt?.toISOString()).toBe(new Date(startsAt).toISOString());
    expect(view.nextRunAt?.toISOString()).toBe(new Date(startsAt).toISOString());
  });

  it("cron + future startsAt → first run at/after startsAt", async () => {
    const startsAt = new Date(Date.now() + 3_600_000).toISOString();
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "cron-future",
      cron: "* * * * *",
      startsAt,
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect((view.nextRunAt as Date).getTime()).toBeGreaterThanOrEqual(new Date(startsAt).getTime());
  });

  it("cron + startsAt 恰为命中点 → 首跑即 startsAt（包含端点，不跳过）", async () => {
    // startsAt 对齐到未来整分钟（"* * * * *" 的命中点：每分钟第 0 秒）
    const startsAt = new Date(Date.now() + 3_600_000);
    startsAt.setSeconds(0, 0);
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "starts-boundary",
      cron: "* * * * *",
      startsAt: startsAt.toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect((view.nextRunAt as Date).toISOString()).toBe(startsAt.toISOString());
  });

  it("startsAt + runAt → 400; past startsAt → accepted, next-run computed from now", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "starts-once",
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        startsAt: new Date(Date.now() + 7_200_000).toISOString(),
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    const view = await taskService.create(tenantId, ownerTokenId, {
      name: "starts-past",
      cron: "* * * * *",
      startsAt: new Date(Date.now() - 1_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    // 计算口径不变：从 max(now, startsAt) 起算，历史 startsAt 不回拨基准
    expect(view.enabled).toBe(true);
    expect((view.nextRunAt as Date).getTime()).toBeGreaterThan(Date.now() - 1_000);
  });

  it("clearing startsAt resumes immediate scheduling", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "starts-clear",
      cron: "* * * * *",
      startsAt: new Date(Date.now() + 3_600_000).toISOString(),
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    const updated = await taskService.update(tenantId, created.id, {
      startsAt: null,
      version: created.version,
    });
    expect(updated.startsAt).toBeNull();
    expect((updated.nextRunAt as Date).getTime()).toBeLessThan(Date.now() + 3_600_000);
  });

  it("skipHolidays without api configured → 400", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "hol-noapi",
        cron: "* * * * *",
        skipHolidays: true,
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("skipHolidays + runAt → 400; policy-without-skip → 400", async () => {
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "hol-once",
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        skipHolidays: true,
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    await expect(
      taskService.create(tenantId, ownerTokenId, {
        name: "hol-policy-only",
        cron: "* * * * *",
        holidayPolicy: "postpone",
        taskType: "noop",
        payload: {},
        recipients: ["ops@example.com"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
  });

  it("stores skipHolidays=false + drop by default; update toggles", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "hol-default",
      cron: "* * * * *",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    expect(created.skipHolidays).toBe(false);
    expect(created.holidayPolicy).toBe("drop");
    const updated = await taskService.update(tenantId, created.id, {
      skipHolidays: false,
      version: created.version,
    });
    expect(updated.skipHolidays).toBe(false);
  });
});

describe("sign secret exchange (integration)", () => {
  let tenantId: string;
  let otherTenantId: string;
  let ownerTokenId: string;

  beforeAll(async () => {
    const t = await createTestTenant("sched-sign");
    tenantId = t.id;
    const o = await createTestTenant("sched-sign-other");
    otherTenantId = o.id;
    ownerTokenId = (await createTestToken(tenantId, ["tasks:read", "tasks:write"], "owner")).id;
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
    await cleanupTenant(otherTenantId);
  });

  it("reads secrets for http task with webhookUrl (webhookSecret retired → null)", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "sign-read",
      cron: "* * * * *",
      taskType: "http",
      payload: { url: "https://example.com/hook" },
      recipients: ["ops@example.com"],
      webhookUrl: "https://example.com/webhook",
    });
    const secrets = await taskService.getSignSecrets(tenantId, created.id);
    expect(secrets.taskId).toBe(created.id);
    // Webhook V3：固定密钥签名，per-task webhookSecret 恒为 null
    expect(secrets.webhookSecret).toBeNull();
    expect(secrets.execSignSecret).toMatch(/^[0-9a-f]{64}$/);
    // 与库里密文解密一致
    const row = await prisma.task.findUnique({ where: { id: created.id } });
    expect(row?.webhookSecret).toBeNull();
    const dbExec = row?.execSignSecret ? decryptSecret(new Uint8Array(row.execSignSecret)) : null;
    expect(dbExec).toBe(secrets.execSignSecret);
  });

  it("returns null webhookSecret without webhookUrl; 404 cross-tenant/unknown", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "sign-naked",
      cron: "* * * * *",
      taskType: "http",
      payload: { url: "https://example.com/hook" },
      recipients: ["ops@example.com"],
    });
    const secrets = await taskService.getSignSecrets(tenantId, created.id);
    expect(secrets.webhookSecret).toBeNull();
    expect(secrets.execSignSecret).toMatch(/^[0-9a-f]{64}$/);
    await expect(taskService.getSignSecrets(otherTenantId, created.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
    await expect(taskService.getSignSecrets(tenantId, "does-not-exist")).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
  });

  it("rotates execSignSecret; webhookSecret rotation retired → 400", async () => {
    const created = await taskService.create(tenantId, ownerTokenId, {
      name: "sign-rotate",
      cron: "* * * * *",
      taskType: "http",
      payload: { url: "https://example.com/hook" },
      recipients: ["ops@example.com"],
      webhookUrl: "https://example.com/webhook",
    });
    const before = await taskService.getSignSecrets(tenantId, created.id);
    // Webhook V3：webhookSecret 轮换已退场
    await expect(
      taskService.rotateSignSecret(tenantId, created.id, "webhookSecret"),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    const rotated = await taskService.rotateSignSecret(tenantId, created.id, "execSignSecret");
    expect(rotated.key).toBe("execSignSecret");
    expect(rotated.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated.secret).not.toBe(before.execSignSecret);
    const after = await taskService.getSignSecrets(tenantId, created.id);
    expect(after.execSignSecret).toBe(rotated.secret);
    // webhook 密钥恒为 null，不受影响
    expect(after.webhookSecret).toBeNull();
  });

  it("rotate rejects meaningless targets → 400/404", async () => {
    const httpTask = await taskService.create(tenantId, ownerTokenId, {
      name: "sign-rotate-naked",
      cron: "* * * * *",
      taskType: "http",
      payload: { url: "https://example.com/hook" },
      recipients: ["ops@example.com"],
    });
    await expect(
      taskService.rotateSignSecret(tenantId, httpTask.id, "webhookSecret"),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    const noopTask = await taskService.create(tenantId, ownerTokenId, {
      name: "sign-rotate-noop",
      cron: "* * * * *",
      taskType: "noop",
      payload: {},
      recipients: ["ops@example.com"],
    });
    await expect(
      taskService.rotateSignSecret(tenantId, noopTask.id, "execSignSecret"),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 });
    await expect(
      taskService.rotateSignSecret(tenantId, "does-not-exist", "webhookSecret"),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    await expect(
      taskService.rotateSignSecret(otherTenantId, httpTask.id, "execSignSecret"),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});
