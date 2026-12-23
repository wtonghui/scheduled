import { afterEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db";
import { AppError } from "../../src/lib/errors";
import { STANDARD_FIELD_ALIASES } from "../../src/modules/field-alias/defaults";
import { seedFieldAliases } from "../../src/modules/field-alias/seed";
import {
  createAlias,
  deleteAlias,
  listAliases,
  loadFieldAliasesForTokens,
  updateAlias,
} from "../../src/modules/field-alias/service";
import { renderTaskEmail } from "../../src/modules/notification/service";
import { claimDueItems } from "../../worker/legacy-claim";
import { cleanupTenant, createTestTask, createTestTenant, createTestToken } from "./helpers";

/**
 * 字段别名（token=平台维度）集成：
 * - CRUD + token 隔离（同租户两个 token 互相不可见，跨 token 404）
 * - 领取冻结：claim 时 field_alias 进执行行 notify_snapshot 与 RunTaskDefinition
 * - 冻结语义：claim 后改/清别名表，本 run 渲染仍用冻结值
 */

const tenants: string[] = [];
afterEach(async () => {
  for (const id of tenants.splice(0)) await cleanupTenant(id);
});

async function setup() {
  const tenant = await createTestTenant("field-alias");
  tenants.push(tenant.id);
  const tokenA = await createTestToken(tenant.id, ["tasks:read", "tasks:write"], "platform-a");
  const tokenB = await createTestToken(tenant.id, ["tasks:read", "tasks:write"], "platform-b");
  return { tenant, tokenA, tokenB };
}

describe("field-alias CRUD (token-scoped)", () => {
  it("creates, lists, updates and deletes within the owning token only", async () => {
    const { tokenA, tokenB } = await setup();

    const created = await createAlias(tokenA.id, {
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次", "2": "每天" },
    });
    expect(created).toMatchObject({
      tokenId: tokenA.id,
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次", "2": "每天" },
    });

    // 同 token 同 label 重复 → 409
    await expect(createAlias(tokenA.id, { label: "频率", field: "rate" })).rejects.toMatchObject({
      status: 409,
      code: "CONFLICT",
    });

    // 列表只看自己的
    expect(await listAliases(tokenA.id)).toHaveLength(1);
    expect(await listAliases(tokenB.id)).toHaveLength(0);

    // 跨 token 更新/删除 → 404（不暴露存在性）
    await expect(updateAlias(tokenB.id, created.id, { field: "other" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(deleteAlias(tokenB.id, created.id)).rejects.toMatchObject({ status: 404 });

    // 本 token 更新（valueMap=null 清翻译）
    const updated = await updateAlias(tokenA.id, created.id, {
      field: "rate",
      valueMap: null,
    });
    expect(updated).toMatchObject({ field: "rate", valueMap: null });

    await deleteAlias(tokenA.id, created.id);
    expect(await listAliases(tokenA.id)).toHaveLength(0);
  });

  it("rejects labels with path/brace characters (400 VALIDATION)", async () => {
    const { tokenA } = await setup();
    for (const bad of ["a.b", "a{b", "a}b"]) {
      await expect(createAlias(tokenA.id, { label: bad, field: "f" })).rejects.toBeInstanceOf(
        AppError,
      );
    }
    // 更新空 body（三字段全缺）也拒绝
    await expect(updateAlias(tokenA.id, "any", {})).rejects.toBeInstanceOf(AppError);
  });

  it("seeds standard aliases by token id without plaintext token and preserves custom labels", async () => {
    const { tokenA, tokenB } = await setup();
    await createAlias(tokenA.id, { label: "任务名称", field: "customName" });

    const first = await seedFieldAliases({ tokenId: tokenA.id });
    expect(first).toEqual({
      tokens: 1,
      created: STANDARD_FIELD_ALIASES.length - 1,
      skipped: 1,
    });
    const aliases = await listAliases(tokenA.id);
    expect(aliases).toHaveLength(STANDARD_FIELD_ALIASES.length);
    expect(aliases.find((row) => row.label === "任务名称")?.field).toBe("customName");
    expect(aliases.find((row) => row.label === "执行频率")?.valueMap).toEqual({
      "1": "一次",
      "2": "每天",
      "3": "每周",
      "4": "每月",
    });
    // 指定 tokenId 时不影响其他 token
    expect(await listAliases(tokenB.id)).toHaveLength(0);

    const second = await seedFieldAliases({ tokenId: tokenA.id });
    expect(second).toEqual({
      tokens: 1,
      created: 0,
      skipped: STANDARD_FIELD_ALIASES.length,
    });
  });

  it("batch-loads aliases for multiple tokens (normalized entries)", async () => {
    const { tokenA, tokenB } = await setup();
    await createAlias(tokenA.id, {
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次" },
    });
    await createAlias(tokenA.id, { label: "期限", field: "fileSaveDays", valueMap: null });
    await createAlias(tokenB.id, { label: "频率", field: "exec_cycle", valueMap: null });

    const map = await loadFieldAliasesForTokens([tokenA.id, tokenB.id, "no-such-token"]);
    // label 升序（unicode 码点序）："期限"(U+671F…) < "频率"(U+9891…)
    const listA = map.get(tokenA.id) ?? [];
    expect(listA.map((e) => e.label)).toEqual(["期限", "频率"]);
    expect(listA.find((e) => e.label === "频率")).toEqual({
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次" },
    });
    expect(listA.find((e) => e.label === "期限")).toEqual({
      label: "期限",
      field: "fileSaveDays",
      valueMap: null,
    });
    expect(map.get(tokenB.id)).toEqual([{ label: "频率", field: "exec_cycle", valueMap: null }]);
    expect(map.has("no-such-token")).toBe(false);
    // 空入参不查库
    expect(await loadFieldAliasesForTokens([])).toEqual(new Map());
  });
});

/** 用 DB 时钟构造"已到期但未超 misfire 宽限"的时刻（应用时钟与容器时钟可能漂移）。 */
async function dbPast(ms: number): Promise<Date> {
  const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW(3) AS now`;
  return new Date(clock.now.getTime() - ms);
}

describe("field-alias claim freezing (snapshot semantics)", () => {
  it("freezes aliases into notify_snapshot and RunTaskDefinition at claim time", async () => {
    const { tenant, tokenA } = await setup();
    await createAlias(tokenA.id, {
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次", "2": "每天" },
    });
    const task = await createTestTask(tenant.id, {
      name: "alias-freeze",
      cron: "* * * * *",
      taskType: "noop",
      ownerTokenId: tokenA.id,
      nextRunAt: await dbPast(2000),
    });

    const items = await claimDueItems("alias-worker", 60, 200);
    const item = items.find((i) => i.task.id === task.id);
    expect(item).toBeDefined();
    // 执行定义带上冻结的别名（渲染直接用这份内存值）
    expect(item?.task.fieldAliases).toEqual([
      { label: "频率", field: "executeRate", valueMap: { "1": "一次", "2": "每天" } },
    ]);
    // 执行行快照同样冻结（审计口径）
    const exec = await prisma.taskExecution.findFirst({
      where: { taskId: task.id, trigger: "scheduled" },
      select: { notifySnapshot: true },
    });
    expect((exec?.notifySnapshot as { fieldAliases?: unknown } | null)?.fieldAliases).toEqual([
      { label: "频率", field: "executeRate", valueMap: { "1": "一次", "2": "每天" } },
    ]);
  });

  it("run renders with frozen aliases even after the table is wiped (decoupled from live config)", async () => {
    const { tenant, tokenA } = await setup();
    await createAlias(tokenA.id, {
      label: "频率",
      field: "executeRate",
      valueMap: { "1": "一次" },
    });
    const task = await createTestTask(tenant.id, {
      name: "alias-e2e",
      cron: "* * * * *",
      taskType: "noop",
      ownerTokenId: tokenA.id,
      nextRunAt: await dbPast(2000),
    });

    const items = await claimDueItems("alias-worker-2", 60, 200);
    const item = items.find((i) => i.task.id === task.id);
    if (!item) {
      throw new Error(`claim did not pick up task ${task.id}; freeze-e2e cannot proceed`);
    }

    // claim 之后平台清空别名表（模拟"run 开始后改配置"）
    await prisma.fieldAlias.deleteMany({ where: { tokenId: tokenA.id } });

    // 用冻结值渲染：邮件仍是翻译后的文本
    const out = await renderTaskEmail(
      {
        executionId: item.executionId ?? "ex-e2e",
        taskId: task.id,
        taskName: task.name,
        status: "succeeded",
        scheduledAt: item.scheduledAt,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        errorMessage: null,
        result: {
          status: 200,
          redirects: 0,
          attempt: 1,
          data: { code: 200, msg: "成功", data: { executeRate: 1 } },
        },
      },
      {
        subject: "【报表】{频率}",
        body: "执行频率：{频率}",
        fieldAliases: item.task.fieldAliases ?? null,
      },
    );
    expect(out.subject).toBe("【报表】一次");
    expect(out.html).toContain("执行频率：一次");
  });

  it("tasks of an unconfigured token claim with null aliases (no-op for legacy platforms)", async () => {
    const { tenant, tokenB } = await setup();
    const task = await createTestTask(tenant.id, {
      name: "alias-none",
      cron: "* * * * *",
      taskType: "noop",
      ownerTokenId: tokenB.id,
      nextRunAt: await dbPast(2000),
    });
    const items = await claimDueItems("alias-worker-3", 60, 200);
    const item = items.find((i) => i.task.id === task.id);
    expect(item).toBeDefined();
    expect(item?.task.fieldAliases).toEqual([]);
  });
});
