import { describe, expect, it } from "vitest";
import type { FieldAliasEntry } from "../../src/modules/field-alias/dto";
import { renderTaskEmail } from "../../src/modules/notification/service";

/**
 * 平台字段别名（token 维度）渲染行为 + 系统侧 nextRunAt 透传。
 * 场景与 notification-template.test.ts 同构：响应体 {code, msg, data}，
 * 别名对平铺后的内层 data 取值（可点号路径），valueMap 做枚举翻译。
 */
const summary = {
  executionId: "ex-alias-001",
  taskId: "tk-alias-001",
  taskName: "每日对账",
  status: "succeeded" as const,
  scheduledAt: new Date("2026-11-23T01:00:00.000Z"),
  startedAt: new Date("2026-11-23T01:00:01.000Z"),
  finishedAt: new Date("2026-11-23T01:00:02.000Z"),
  durationMs: 1000,
  errorMessage: null,
  result: {
    status: 200,
    redirects: [],
    attempt: 1,
    data: {
      code: 200,
      msg: "成功",
      data: {
        executeRate: 1,
        fileSaveDays: 90,
        retentionDays: 7,
        detail: { rate: 2 },
        rowCount: 1286,
      },
    },
  },
};

describe("renderTaskEmail with field aliases (token-scoped)", () => {
  it("maps label to raw field value (pure alias, no valueMap)", async () => {
    const aliases: FieldAliasEntry[] = [
      { label: "频率", field: "executeRate", valueMap: null },
      { label: "保存天数", field: "fileSaveDays", valueMap: null },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{频率}",
      body: "频率：{频率}，保存：{保存天数} 天",
      fieldAliases: aliases,
    });
    expect(out.subject).toBe("1");
    expect(out.html).toContain("频率：1，保存：90 天");
  });

  it("translates enum value via valueMap (numeric key stringified)", async () => {
    const aliases: FieldAliasEntry[] = [
      {
        label: "频率",
        field: "executeRate",
        valueMap: { "1": "一次", "2": "每天" },
      },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{频率}",
      body: "执行频率：{频率}",
      fieldAliases: aliases,
    });
    // 上游返回数字 1，JSON 键 "1"——String(raw) 匹配
    expect(out.subject).toBe("一次");
    expect(out.html).toContain("执行频率：一次");
  });

  it("keeps raw value when valueMap misses (new enum not configured)", async () => {
    const aliases: FieldAliasEntry[] = [
      { label: "频率", field: "fileSaveDays", valueMap: { "1": "一次" } },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{频率}",
      body: "频率：{频率}",
      fieldAliases: aliases,
    });
    // 90 不在翻译表 → 显示原值（可发现，而非空白）
    expect(out.subject).toBe("90");
  });

  it("does not pollute the original field key (raw value still referenceable)", async () => {
    const aliases: FieldAliasEntry[] = [
      { label: "频率", field: "executeRate", valueMap: { "1": "一次" } },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{频率} / {executeRate}",
      body: "翻译：{频率}，原始：{executeRate}",
      fieldAliases: aliases,
    });
    expect(out.subject).toBe("一次 / 1");
    expect(out.html).toContain("翻译：一次，原始：1");
  });

  it("appends 天 unit to retentionDays in standard 文件保存期限 placeholder", async () => {
    const aliases: FieldAliasEntry[] = [
      { label: "文件保存期限", field: "retentionDays", valueMap: null },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "保存期限：{文件保存期限}",
      body: "文件保存期限：{文件保存期限}",
      fieldAliases: aliases,
    });
    expect(out.subject).toBe("保存期限：7天");
    expect(out.html).toContain("文件保存期限：7天");
  });

  it("keeps placeholder as-is when aliased field is absent from result", async () => {
    const aliases: FieldAliasEntry[] = [{ label: "频率", field: "notExist", valueMap: null }];
    const out = await renderTaskEmail(summary, {
      subject: "{频率}",
      body: "频率：{频率}",
      fieldAliases: aliases,
    });
    expect(out.subject).toBe("{频率}");
  });

  it("resolves nested field via dot path", async () => {
    const aliases: FieldAliasEntry[] = [
      { label: "嵌套频率", field: "detail.rate", valueMap: { "2": "每周" } },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{嵌套频率}",
      body: "值：{嵌套频率}",
      fieldAliases: aliases,
    });
    expect(out.subject).toBe("每周");
  });

  it("alias can map a label to a derived engine key (taskName fallback chain)", async () => {
    // 派生键是公开契约：taskName 带"上游值优先、任务行名称兜底"，别名单独映射拿不到这层
    const aliases: FieldAliasEntry[] = [
      { label: "任务名称", field: "taskName", valueMap: null },
      { label: "执行状态", field: "statusText", valueMap: null },
    ];
    const out = await renderTaskEmail(summary, {
      subject: "{任务名称} {执行状态}",
      body: "名称：{任务名称}，状态：{执行状态}",
      fieldAliases: aliases,
    });
    // 上游 data.taskName 缺席 → 兜底 summary.taskName（每日对账）；状态为引擎判定
    expect(out.subject).toBe("每日对账 成功");
  });

  it("built-in Chinese aliases are gone: unconfigured labels stay raw (decoupled engine)", async () => {
    // 内置中文占位符已删除（业务话术下放配置）——未配别名的中文占位符原样露出
    const out = await renderTaskEmail(summary, {
      subject: "{任务名称}{执行状态}",
      body: "{任务名称} {执行状态} {结果总数量}",
      fieldAliases: [],
    });
    expect(out.subject).toBe("{任务名称}{执行状态}");
    expect(out.html).toContain("{任务名称} {执行状态} {结果总数量}");
  });

  it("empty alias list behaves as no aliases", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "{频率}",
      body: "{频率}",
      fieldAliases: [],
    });
    expect(out.subject).toBe("{频率}");
  });
});

describe("renderTaskEmail with nextRunAt passthrough (system-side field)", () => {
  it("exposes nextRunAt as Beijing wall-clock text", async () => {
    const nextRunAt = new Date("2026-11-24T01:00:00.000Z");
    const out = await renderTaskEmail(summary, {
      subject: "{nextRunAt}",
      body: "下次：{nextRunAt}",
      nextRunAt,
    });
    // 人读格式 YYYY-MM-DD HH:mm:ss（北京时间墙钟，无 T/毫秒/偏移）
    expect(out.subject).toBe("2026-11-24 09:00:00");
    expect(out.html).toContain("下次：2026-11-24 09:00:00");
  });

  it("null nextRunAt renders as empty string (one-shot done)", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "A{nextRunAt}B",
      body: "A{nextRunAt}B",
      nextRunAt: null,
    });
    // null → 模板引擎替换为空串
    expect(out.subject).toBe("AB");
  });

  it("absent nextRunAt keeps placeholder visible (explicit opt-in contract)", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "{nextRunAt}",
      body: "{nextRunAt}",
    });
    expect(out.subject).toBe("{nextRunAt}");
  });
});
