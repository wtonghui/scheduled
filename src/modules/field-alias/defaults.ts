export interface FieldAliasSeedEntry {
  label: string;
  field: string;
  valueMap?: Record<string, string> | null;
}

/** 标准别名集（对接常规回调响应体；与 docs 7.2 一致）。 */
export const STANDARD_FIELD_ALIASES: readonly FieldAliasSeedEntry[] = [
  { label: "任务名称", field: "taskName" },
  { label: "执行状态", field: "statusText" },
  { label: "执行时间", field: "executionAt" },
  { label: "结果总数量", field: "rowCount" },
  { label: "文件格式", field: "fileType" },
  { label: "预览行数", field: "previewRowsMail" },
  { label: "预览结果表格", field: "previewTableHtml" },
  { label: "文件说明", field: "fileDesc" },
  { label: "文件链接", field: "fileUrl" },
  { label: "站内链接", field: "viewUrl" },
  { label: "失败原因", field: "failureReason" },
  { label: "下次执行时间", field: "nextRunAt" },
  {
    label: "执行频率",
    field: "frequencyType",
    valueMap: { "1": "一次", "2": "每天", "3": "每周", "4": "每月" },
  },
  // 邮件上下文中 retentionDays 会自动格式化为「N天」
  { label: "文件保存期限", field: "retentionDays" },
];
