import { NextResponse } from "next/server";

/**
 * 模拟业务接口（联调/演示用，无鉴权）：
 * 返回 ExecuteCallbackResponse 契约形态的信封 {code, msg, data}——data 内层
 * 平铺后进邮件模板上下文，field_alias 按此结构映射（frequencyType/retentionDays
 * 等字段名与真实上游 SQL 编辑器 DTO 一致）。
 * GET/POST 同响应；测试任务的 payload.url 指向本端点。
 */

export const runtime = "nodejs";

const PREVIEW_FIELDS = JSON.stringify(["订单号", "客户", "金额", "状态"]);
const PREVIEW_ROWS = JSON.stringify([
  { 订单号: "SO-20261124-001", 客户: "华东百货", 金额: "12800.00", 状态: "已发货" },
  { 订单号: "SO-20261124-002", 客户: "华南物流", 金额: "5600.00", 状态: "已签收" },
  { 订单号: "SO-20261124-003", 客户: "西南商贸", 金额: "9900.00", 状态: "待审核" },
  { 订单号: "SO-20261124-004", 客户: "东北重工", 金额: "43200.00", 状态: "已发货" },
  { 订单号: "SO-20261124-005", 客户: "西北能源", 金额: "18700.00", 状态: "部分发货" },
]);

function buildBody() {
  return {
    code: 200,
    msg: "成功",
    data: {
      executionId: 188901234567,
      taskName: "SQL定时查询-销售日报",
      executionAt: "2026-11-24 10:30:00",
      viewUrl: "http://localhost:3000/web/executions/demo",
      rowCount: 1286,
      fileUrl: "https://minio.example.com/scheduled-task/demo/result.xlsx",
      fileName: "销售日报-2026-11-24.xlsx",
      fileSize: 1887436,
      fileType: "xlsx",
      previewRowCount: 5,
      previewFileds: PREVIEW_FIELDS,
      previewContent: PREVIEW_ROWS,
      frequencyType: 2,
      retentionDays: 90,
    },
  };
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(buildBody());
}

export async function POST(): Promise<NextResponse> {
  return NextResponse.json(buildBody());
}
