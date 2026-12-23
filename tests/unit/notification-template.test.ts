import { describe, expect, it } from "vitest";
import type { FieldAliasEntry } from "../../src/modules/field-alias/dto";
import { renderTaskEmail } from "../../src/modules/notification/service";

/**
 * 标准别名集（映射到引擎派生键/平铺键）：内置中文占位符已删除，中文话术由
 * 平台（token）配置——本文件模拟"平台已配置标准集"后的完整功能验收。
 */
const STANDARD_ALIASES: FieldAliasEntry[] = [
  { label: "任务名称", field: "taskName", valueMap: null },
  { label: "执行状态", field: "statusText", valueMap: null },
  { label: "执行时间", field: "executionAt", valueMap: null },
  { label: "结果总数量", field: "rowCount", valueMap: null },
  { label: "文件格式", field: "fileType", valueMap: null },
  { label: "预览行数", field: "previewRowsMail", valueMap: null },
  { label: "预览结果表格", field: "previewTableHtml", valueMap: null },
  { label: "文件说明", field: "fileDesc", valueMap: null },
  { label: "文件链接", field: "fileUrl", valueMap: null },
  { label: "站内链接", field: "viewUrl", valueMap: null },
  { label: "失败原因", field: "failureReason", valueMap: null },
];

/** 用户实际场景：响应体 {code, msg, data}，模板只用内层 data 字段。 */
const summary = {
  executionId: "ex-test-001",
  taskId: "tk-test-001",
  taskName: "每日对账",
  status: "succeeded" as const,
  scheduledAt: new Date("2026-09-10T01:00:00.000Z"),
  startedAt: new Date("2026-09-10T01:00:01.000Z"),
  finishedAt: new Date("2026-09-10T01:00:02.000Z"),
  durationMs: 1000,
  errorMessage: null,
  result: {
    status: 200,
    redirects: [],
    attempt: 1,
    data: {
      code: 200,
      msg: "回调已接收，验签通过",
      data: {
        executionId: 1889012345678901234,
        rowCount: 1286,
        fileUrl: "https://minio.example.com/scheduled-task/xxx/result.xlsx",
        fileSize: 1887436,
        fileType: "xlsx",
      },
    },
  },
};

describe("renderTaskEmail with user templates (flattened data context)", () => {
  it("matches {rowCount} and {fileUrl} from inner data", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "任务完成 — {rowCount} 行",
      body: '共 {rowCount} 行<br><a href="{fileUrl}">下载文件</a>',
      attachmentUrl: "{fileUrl}",
    });
    expect(out.subject).toBe("任务完成 — 1286 行");
    expect(out.html).toContain("共 1286 行");
    expect(out.html).toContain('href="https://minio.example.com/scheduled-task/xxx/result.xlsx"');
    expect(out.text).toContain("共 1286 行");
    expect(out.attachmentUrl).toBe("https://minio.example.com/scheduled-task/xxx/result.xlsx");
  });

  it("keeps unmatched placeholders as-is", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "{notExist} 完成",
      body: "行数 {rowCount}，缺失 {nope.deep}",
    });
    expect(out.subject).toBe("{notExist} 完成");
    expect(out.html).toContain("行数 1286");
    expect(out.html).toContain("{nope.deep}");
  });

  it("falls back to default template when no templates given", async () => {
    const out = await renderTaskEmail(summary, {});
    expect(out.subject).toContain("每日对账");
    expect(out.html).toContain("ex-test-001");
    // 无附件模板时结果有 fileUrl 即默认附件（有 URL 就判贴，不依赖任务参数）
    expect(out.attachmentUrl).toBe("https://minio.example.com/scheduled-task/xxx/result.xlsx");
  });

  it("defaults attachment to result fileUrl without any template", async () => {
    const out = await renderTaskEmail(summary);
    expect(out.attachmentUrl).toBe("https://minio.example.com/scheduled-task/xxx/result.xlsx");
    expect(out.attachmentFilename).toBe("每日对账.xlsx");
  });

  it("keeps attachment null when result has no fileUrl and no template", async () => {
    const out = await renderTaskEmail({ ...summary, result: undefined });
    expect(out.attachmentUrl).toBeNull();
  });

  it("explicit attachment template still wins over result fileUrl", async () => {
    const out = await renderTaskEmail(summary, {
      body: "见附件",
      attachmentUrl: "https://static.example.com/pinned.xlsx",
    });
    expect(out.attachmentUrl).toBe("https://static.example.com/pinned.xlsx");
  });

  it("body stays exactly as the template wrote it (no auto-appended download link)", async () => {
    const out = await renderTaskEmail(summary, {
      subject: " done",
      body: "共 {rowCount} 行",
      attachmentUrl: "{fileUrl}",
    });
    // 正文缺少 URL 也不再自动补「附件下载」块：模板原文即最终正文
    expect(out.html).toBe("共 1286 行");
    expect(out.text).toBe("共 1286 行");
    expect((out.html.match(/附件下载/g) ?? []).length).toBe(0);
  });

  it("renders SQL preview table (first 20 rows), status and Chinese aliases", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `n${i + 1}` }));
    const out = await renderTaskEmail(
      {
        ...summary,
        taskName: "任务名",
        result: {
          status: 200,
          redirects: 0,
          attempt: 1,
          data: {
            code: 200,
            msg: "成功",
            data: {
              taskName: "任务名",
              executionAt: "2026-09-18 11:11:00",
              rowCount: 1286,
              fileUrl: "https://minio.example.com/scheduled-task/xxx/result.xlsx",
              fileSize: 1887436,
              fileType: "xlsx",
              fileName: "文件名",
              previewRowCount: 500,
              previewFileds: JSON.stringify(["id", "name"]),
              previewContent: JSON.stringify(rows),
              viewUrl: "http://www.xxx.com/yyy/zzz",
            },
          },
        },
      },
      {
        subject: "【SQL定时查询】{任务名称} · {执行状态}",
        body: "任务名称：{任务名称} 执行时间：{执行时间} 总数：{结果总数量} 行 格式：{文件格式} 预览：{预览行数} {预览结果表格} 说明：{文件说明} 下载：{文件链接} 查看：{站内链接}",
        attachmentUrl: "{文件链接}",
        fieldAliases: STANDARD_ALIASES,
      },
    );
    expect(out.subject).toBe("【SQL定时查询】任务名 · 成功");
    expect(out.html).toContain("任务名称：任务名");
    expect(out.html).toContain("总数：1286 行");
    expect(out.html).toContain("<table");
    // 只取前 20 行：第 20 行在，第 21 行不在
    expect(out.html).toContain("<td>20</td>");
    expect(out.html).not.toContain("<td>21</td>");
    expect(out.html).toContain("说明：【SQL定时查询】任务名 · 成功.xlsx / xlsx / 1.80 MB");
    expect(out.html).toContain("http://www.xxx.com/yyy/zzz");
  });

  it("uses rendered subject + original file extension as the display name in fileDesc", async () => {
    const out = await renderTaskEmail(
      {
        ...summary,
        taskName: "每日对账",
        result: {
          status: 200,
          redirects: 0,
          attempt: 1,
          data: {
            code: 200,
            msg: "成功",
            data: {
              rowCount: 1286,
              fileName: "季度报表.xlsx",
              fileType: "xlsx",
              fileSize: 1887436,
              fileUrl: "https://minio.example.com/scheduled-task/xxx/result.xlsx",
            },
          },
        },
      },
      {
        subject: "完成",
        body: "说明：{文件说明}",
        fieldAliases: STANDARD_ALIASES,
      },
    );

    expect(out.html).toContain("说明：完成.xlsx / xlsx / 1.80 MB");
    expect(out.html).not.toContain("季度报表");
    expect(out.attachmentFilename).toBe("完成.xlsx");
  });

  it("keeps the rendered filename when aliases collide with derived file fields", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "报表_{任务名称}_{结果总数量}",
      body: "{文件说明} | {fileDisplayName} | {任务名称}",
      fieldAliases: [
        { label: "fileDisplayName", field: "taskName", valueMap: null },
        { label: "fileDesc", field: "taskName", valueMap: null },
        ...STANDARD_ALIASES,
      ],
    });
    const name = "报表_每日对账_1286.xlsx";
    expect(out.attachmentFilename).toBe(name);
    expect(out.text).toBe(`${name} / xlsx / 1.80 MB | ${name} | 每日对账`);
  });

  it("shares the full long title and original extension with the body", async () => {
    const title = "报".repeat(122) + "📊季度汇总表".repeat(19);
    const out = await renderTaskEmail(summary, {
      subject: title,
      body: "{文件说明}",
      fieldAliases: STANDARD_ALIASES,
    });
    const name = `${title}.xlsx`;
    expect(out.subject).toBe(title);
    expect(out.attachmentFilename).toBe(name);
    expect(out.html).toBe(`${name} / xlsx / 1.80 MB`);
    expect(out.text).toBe(out.html);
  });

  it("uses the title when only the attachment template supplies a URL", async () => {
    const out = await renderTaskEmail({ ...summary, result: undefined }, {
      subject: "日报/明细",
      body: "{fileDesc}",
      attachmentUrl: "https://example.com/download/data.csv?token=1",
    });
    expect(out.attachmentFilename).toBe("日报_明细.csv");
    expect(out.text).toBe(out.attachmentFilename);
  });

  it("still uses rendered title when some placeholders cannot be resolved", async () => {
    const out = await renderTaskEmail(summary, {
      subject: "任务名称:{任务名称}_执行频率:{执行频率}_结果总数量:{结果总数量}",
      body: "说明：{文件说明}",
      attachmentUrl: "{文件链接}",
      fieldAliases: STANDARD_ALIASES,
    });
    const title = "任务名称:每日对账_执行频率:{执行频率}_结果总数量:1286";

    expect(out.subject).toBe(title);
    expect(out.attachmentFilename).toBe(`${title}.xlsx`);
    expect(out.html).toContain(`说明：${title}.xlsx / xlsx / 1.80 MB`);
  });

  it("resolves failure reason from outer msg when result is absent", async () => {
    const out = await renderTaskEmail(
      {
        ...summary,
        status: "failed" as const,
        errorMessage: "SQL 执行超时",
        result: undefined,
      },
      {
        subject: "【SQL定时查询】{任务名称} · {执行状态}",
        body: "任务名称：{任务名称} 失败原因：{失败原因} 查看：{站内链接}",
        fieldAliases: STANDARD_ALIASES,
      },
    );
    expect(out.subject).toBe("【SQL定时查询】每日对账 · 失败");
    expect(out.html).toContain("失败原因：SQL 执行超时");
  });

  it("picks failed templates on failure and falls back when absent", async () => {
    const failed = {
      ...summary,
      status: "failed" as const,
      errorMessage: "SQL 执行超时",
      result: {
        status: 200,
        redirects: 0,
        attempt: 1,
        data: {
          code: 0,
          msg: "SQL 执行超时",
          data: { taskName: "任务名", executionAt: "2026-09-18 11:11:00" },
        },
      },
    };
    const out = await renderTaskEmail(failed, {
      subject: "成功标题",
      body: "成功正文",
      subjectFailed: "【SQL定时查询】{任务名称} · {执行状态}",
      bodyFailed: "失败原因：{失败原因}",
      fieldAliases: STANDARD_ALIASES,
    });
    expect(out.subject).toBe("【SQL定时查询】任务名 · 失败");
    expect(out.html).toContain("失败原因：SQL 执行超时");

    // 失败专用缺席 → 回退成功模板
    const fallback = await renderTaskEmail(failed, {
      subject: "标题 {执行状态}",
      body: "正文 {执行状态}",
      fieldAliases: STANDARD_ALIASES,
    });
    expect(fallback.subject).toBe("标题 失败");
    expect(fallback.html).toContain("正文 失败");
  });

  it("beautifies the recommended template: line breaks kept, bare links become plain anchors", async () => {
    const out = await renderTaskEmail(
      {
        ...summary,
        result: {
          status: 200,
          redirects: [],
          attempt: 1,
          data: {
            code: 200,
            msg: "成功",
            data: {
              taskName: "每日对账",
              executionAt: "2026-09-18 11:11:00",
              rowCount: 1286,
              fileType: "xlsx",
              fileUrl: "https://minio.example.com/scheduled-task/xxx/result.xlsx",
              viewUrl: "http://www.xxx.com/yyy/zzz",
            },
          },
        },
      },
      {
        subject: "【SQL定时查询】{任务名称}",
        body: "任务名称：{任务名称}\n执行时间：{执行时间}\n结果总数量：{结果总数量}行\n文件格式：{文件格式}\n下载链接：{文件链接}\n点击查看本次执行详情：{站内链接}",
        fieldAliases: STANDARD_ALIASES,
      },
    );
    // 换行保留为 <br>
    expect(out.html).toContain("任务名称：每日对账<br>执行时间：");
    // 文件/站内链接 → 普通超链接（蓝色下划线，文字保持 URL 原文，非按钮样式）
    const fileAnchor = `<a href="https://minio.example.com/scheduled-task/xxx/result.xlsx" style="color:#2563eb;text-decoration:underline;">https://minio.example.com/scheduled-task/xxx/result.xlsx</a>`;
    const viewAnchor = `<a href="http://www.xxx.com/yyy/zzz" style="color:#2563eb;text-decoration:underline;">http://www.xxx.com/yyy/zzz</a>`;
    expect(out.html).toContain(fileAnchor);
    expect(out.html).toContain(viewAnchor);
    // 不再是实心按钮（背景色/padding/按钮文案均不出现）
    expect(out.html).not.toContain("background-color");
    expect(out.html).not.toContain(">下载附件</a>");
    expect(out.html).not.toContain(">查看详情</a>");
    // 纯文本版保留裸 URL 与原始换行
    expect(out.text).toContain("任务名称：每日对账\n执行时间：2026-09-18 11:11:00");
    expect(out.text).toContain(
      "下载链接：https://minio.example.com/scheduled-task/xxx/result.xlsx",
    );
    expect(out.text).toContain("点击查看本次执行详情：http://www.xxx.com/yyy/zzz");
  });

  it("keeps oversized interpolated body intact up to MEDIUMTEXT capacity (P2000 regression)", async () => {
    // 复现 2026-10-19 生产事故体量（1.1M 字符，曾撑爆 TEXT 64KB）：列升 MEDIUMTEXT
    // 后此类内容必须全量保留、不截断，终态正常落库。
    const hugeResult = {
      ...summary,
      result: {
        status: 200,
        redirects: [],
        attempt: 1,
        data: {
          code: 200,
          msg: "ok",
          data: { rows: "x".repeat(1_100_000) },
        },
      },
    };
    const out = await renderTaskEmail(hugeResult, {
      subject: "结果 — {rows}",
      body: "查询结果：{rows}",
    });
    expect(out.html).toContain("x".repeat(1_100_000));
    expect(out.html).not.toContain("[内容过长已截断]");
    expect(out.subject.length).toBeLessThanOrEqual(255);
  });

  it("clamps beyond-MEDIUMTEXT body so finalize can never be poisoned", async () => {
    // 超过列真实容量（4M 字符 = 16MB UTF-8 最坏情况）的内容连列都装不下，
    // 必然 P2000——钳制在此挡住，截断留痕。
    const overCap = {
      ...summary,
      result: {
        status: 200,
        redirects: [],
        attempt: 1,
        data: {
          code: 200,
          msg: "ok",
          data: { rows: "x".repeat(4_500_000) },
        },
      },
    };
    const out = await renderTaskEmail(overCap, {
      subject: "结果 — {rows}",
      body: "查询结果：{rows}",
    });
    // 美化器会在正文后追加按钮页脚，故用 toContain 而非 endsWith；长度留页脚余量
    expect(out.html.length).toBeLessThanOrEqual(4_000_000 + 8192);
    expect(out.html).toContain("[内容过长已截断]");
    expect(out.text.endsWith("[内容过长已截断]")).toBe(true);
    expect(out.subject.length).toBeLessThanOrEqual(255);
  });
});
