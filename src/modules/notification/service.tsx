import { resolveAttachmentName } from "@/lib/attachment";
import { config } from "@/lib/config";
import { toBeijingDateTime, toBeijingIso } from "@/lib/datetime";
import { logger } from "@/lib/logger";
import { lockTask } from "@/lib/relations";
import { renderTemplate, resolvePath } from "@/lib/template";
import { TaskCompleteEmail } from "@/mail/emails/TaskCompleteEmail";
import type { FieldAliasEntry } from "@/modules/field-alias/dto";
import {
  buildWebhookPayload,
  executionEventId,
  withWebhookTaskState,
} from "@/modules/webhook/service";
import type { Prisma } from "@prisma/client";
import { render } from "@react-email/render";

/**
 * 终态通知（FR-008/FR-009/FR-016）：
 * 任务执行终态与 email_log / webhook_delivery(pending) 在同一事务写入（outbox），
 * run_id 唯一 = 幂等闸；由独立中继投递。重试运行绝不重复发送。
 */

export interface NotifyContext {
  tenantId: string;
  taskId: string;
  taskName: string;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  /** 下次触发快照（终态写入前任务行的值；null=无后续运行） */
  nextRunAt?: Date | null;
  /** 停用原因快照（未停用=null） */
  disabledReason?: string | null;
  enabled?: boolean | null;
  disabledAt?: Date | null;
  version?: number | null;
  /** AES 加密后的 HMAC 密钥快照（中继解密后验签；任务被删仍可投递）。 */
  webhookSecretBytes: Uint8Array | null;
  /** 系统内用户标识（外部接入系统具体用户），用于通知归属追溯。 */
  systemUserId?: string | null;
  /** 邮件标题模板；null=默认标题 */
  emailSubjectTemplate?: string | null;
  /** 邮件正文模板（HTML）；null=默认 React Email */
  emailBodyTemplate?: string | null;
  /** 失败专用标题模板；null=回退成功模板 */
  emailSubjectTemplateFailed?: string | null;
  /** 失败专用正文模板；null=回退成功模板 */
  emailBodyTemplateFailed?: string | null;
  /** 附件 URL 模板；null=无附件 */
  emailAttachmentUrlTemplate?: string | null;
  /** 平台字段别名（token 维度，领取时冻结）；null=该 token 未配置 */
  fieldAliases?: FieldAliasEntry[] | null;
}

export interface RunSummary {
  executionId: string;
  taskId: string;
  taskName: string;
  status: "succeeded" | "failed" | "dead";
  scheduledAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  durationMs: number | null;
  errorMessage?: string | null;
  /** 执行器返回结果（HTTP 响应体等），用于邮件模板占位符替换；失败时为 null */
  result?: unknown;
}

/**
 * claim 时刻冻结的通知配置（不含结果/下次触发等动态值）。
 * 执行行领取时写入 notify_snapshot，worker 失联后的对账用它组通知，
 * 不再读任务当前行——防止"编辑任务后旧 run 按新配置补发邮件"（旧 run 开始时的
 * notifyOn 可能根本不发邮件，模板也是开始时那套）。
 */
export interface NotifyConfigSnapshot {
  tenantId: string;
  taskName: string;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  systemUserId: string | null;
  emailSubjectTemplate: string | null;
  emailBodyTemplate: string | null;
  emailSubjectTemplateFailed: string | null;
  emailBodyTemplateFailed: string | null;
  emailAttachmentUrlTemplate: string | null;
  /** 平台字段别名（token 维度，领取时冻结）；null=未配置。渲染用：模板占位符 {label} → field 值（可翻译）。 */
  fieldAliases: FieldAliasEntry[] | null;
}

interface NotifyConfigSource {
  tenantId: string;
  taskName: string;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  systemUserId?: string | null;
  emailSubjectTemplate?: string | null;
  emailBodyTemplate?: string | null;
  emailSubjectTemplateFailed?: string | null;
  emailBodyTemplateFailed?: string | null;
  emailAttachmentUrlTemplate?: string | null;
  fieldAliases?: FieldAliasEntry[] | null;
}

/** 从任意"带通知配置的来源"（终态上下文 / 领取时的任务行）组装配置快照。 */
export function buildNotifyConfigSnapshot(src: NotifyConfigSource): NotifyConfigSnapshot {
  return {
    tenantId: src.tenantId,
    taskName: src.taskName,
    recipients: src.recipients,
    notifyOn: src.notifyOn,
    webhookUrl: src.webhookUrl,
    systemUserId: src.systemUserId ?? null,
    emailSubjectTemplate: src.emailSubjectTemplate ?? null,
    emailBodyTemplate: src.emailBodyTemplate ?? null,
    emailSubjectTemplateFailed: src.emailSubjectTemplateFailed ?? null,
    emailBodyTemplateFailed: src.emailBodyTemplateFailed ?? null,
    emailAttachmentUrlTemplate: src.emailAttachmentUrlTemplate ?? null,
    fieldAliases: src.fieldAliases ?? null,
  };
}

/**
 * 终态时刻判定期望（与 prepareNotificationOutbox 门控同口径，渲染成败不影响期望）。
 * 期望列当审计（事后改配置不影响旧 run 的记录）；渲染失败走降级兜底，无自动补单。
 * 不含密钥明文（webhook V3 固定密钥，中继时读 env）。
 */
export interface NotifySnapshot {
  tenantId: string;
  taskName: string;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  systemUserId?: string | null;
  emailSubjectTemplate?: string | null;
  emailBodyTemplate?: string | null;
  emailSubjectTemplateFailed?: string | null;
  emailBodyTemplateFailed?: string | null;
  emailAttachmentUrlTemplate?: string | null;
  /** ISO 字符串；null=无后续运行 */
  nextRunAt?: string | null;
  disabledReason?: string | null;
  /** 执行器原始结果（模板渲染 + succeeded_with_results 已在终态判过，这里只为渲染） */
  result?: unknown;
}

/** 终态时刻判定期望（与 prepareNotificationOutbox 门控同口径，渲染成败不影响期望）。 */
export function notificationExpectation(
  ctx: Pick<NotifyContext, "recipients" | "notifyOn" | "webhookUrl">,
  statusKey: "succeeded" | "failed",
  result?: unknown,
): { emailExpected: boolean; webhookExpected: boolean } {
  return {
    emailExpected:
      ctx.recipients.length > 0 && shouldNotifyForStatus(ctx.notifyOn, statusKey, result),
    webhookExpected: !!ctx.webhookUrl?.trim(),
  };
}

/** 从终态上下文组装快照（含结果与下次触发，Date 转 ISO）。 */
export function buildNotifySnapshot(ctx: NotifyContext, summary: RunSummary): NotifySnapshot {
  return {
    ...buildNotifyConfigSnapshot(ctx),
    nextRunAt: ctx.nextRunAt ? ctx.nextRunAt.toISOString() : null,
    disabledReason: ctx.disabledReason ?? null,
    ...(summary.result !== undefined ? { result: summary.result } : {}),
  };
}

function emailSubject(taskName: string, status: string): string {
  const ok = status === "succeeded";
  return `${ok ? "✅" : "❌"} [${taskName}] 执行${ok ? "成功" : "失败"}`;
}

/**
 * "有结果"判定：执行器返回的内层业务数据以 rowCount 为准（0 行=无结果，不发）。
 * 包体结构 { data: { code, msg, data: { rowCount, ... } } }，只看最内层 rowCount；
 * 无 rowCount 字段的包体（普通 HTTP/流式/文本）沿用老口径：包体非空即有结果。
 * noop 的 {kind} 无 data → false。
 */
export function hasNotificationResults(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const body = (result as Record<string, unknown>).data;
  if (body == null) {
    return false;
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    const inner = (body as Record<string, unknown>).data;
    if (inner && typeof inner === "object" && !Array.isArray(inner) && "rowCount" in inner) {
      const n = Number((inner as Record<string, unknown>).rowCount);
      return Number.isFinite(n) && n !== 0;
    }
  }
  return true;
}

/**
 * 通知门控（邮件与 Webhook 同闸）：
 * failed（含 timeout/dead，上游已归一）→ 含 failed 即通知；
 * succeeded → 含 succeeded 即通知，否则含 succeeded_with_results 且有业务数据才通知。
 * succeeded 与 succeeded_with_results 共存时前者为准（超集）。
 */
export function shouldNotifyForStatus(
  notifyOn: string[],
  statusKey: "succeeded" | "failed",
  result?: unknown,
): boolean {
  if (statusKey === "failed") {
    return notifyOn.includes("failed");
  }
  if (notifyOn.includes("succeeded")) {
    return true;
  }
  return notifyOn.includes("succeeded_with_results") && hasNotificationResults(result);
}

/** 邮件预览表格最多展示行数（完整结果走文件下载与站内查看）。 */
export const MAIL_PREVIEW_MAX_ROWS = 20;

/** HTML 转义（预览表格单元格用，防上游数据里的标签被执行）。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 从文件名/URL 路径取最后一个后缀（含点号，如 report.xlsx → .xlsx）。 */
function extractFileExtension(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const baseName = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const dot = baseName.lastIndexOf(".");
  if (dot <= 0 || dot === baseName.length - 1) {
    return "";
  }
  return baseName.slice(dot);
}

/** fileType 通常是 "xlsx" 或 ".xlsx"，统一成带点后缀；无法识别的值直接忽略。 */
function extensionFromFileType(value: string | null): string {
  if (!value) {
    return "";
  }
  const trimmed = value.trim();
  if (/^\.[A-Za-z0-9]{1,16}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^[A-Za-z0-9]{1,16}$/.test(trimmed)) {
    return `.${trimmed}`;
  }
  return "";
}

/** URL 路径兜底取后缀（解析失败退化为普通字符串取值）。 */
function extensionFromUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    return "";
  }
  try {
    return extractFileExtension(new URL(value).pathname);
  } catch {
    return extractFileExtension(value);
  }
}

/** 字节数 → 人类可读（1887436 → 1.80 MB），解析失败回空串。 */
function formatFileSize(value: unknown): string {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
    return "";
  }
  if (n < 1024) {
    return `${n} B`;
  }
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v.toFixed(2)} ${units[u]}`;
}

/** 文件保存期限（retentionDays）在邮件中统一带「天」单位；已有单位或非标量时保持原值。 */
function formatRetentionDays(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) ? `${value}天` : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return value;
    }
    return trimmed.endsWith("天") ? trimmed : `${trimmed}天`;
  }
  return value;
}

/** 正文和附件使用同一个清洗后的完整展示名。 */
function applyFileDescription(ctx: Record<string, unknown>, baseName: string, attachmentUrl: string | null) {
  const upstreamFileName =
    typeof ctx.fileName === "string" && ctx.fileName.trim() ? ctx.fileName.trim() : null;
  const upstreamFileType =
    typeof ctx.fileType === "string" && ctx.fileType.trim() ? ctx.fileType.trim() : null;
  const fileSizeText =
    typeof ctx.fileSizeText === "string" && ctx.fileSizeText ? ctx.fileSizeText : "";
  const fileUrl = typeof ctx.fileUrl === "string" && ctx.fileUrl.trim() ? ctx.fileUrl : null;
  const hasFileInfo = Boolean(upstreamFileName || upstreamFileType || fileSizeText || fileUrl || attachmentUrl);
  const fileExtension =
    (upstreamFileName ? extractFileExtension(upstreamFileName) : "") ||
    extensionFromFileType(upstreamFileType) ||
    extensionFromUrl(attachmentUrl) ||
    extensionFromUrl(fileUrl);
  // 标题是普通文本，避免清洗时将日期中的斜杠和问号当成 URL 分隔符。
  const stem = baseName.trim().replace(/[\\/?]/g, "_");
  const suffix = stem.toLowerCase().endsWith(fileExtension.toLowerCase()) ? "" : fileExtension;
  const displayFileName = hasFileInfo
    ? resolveAttachmentName(stem + suffix, attachmentUrl)
    : null;
  const fileDescParts = [displayFileName, upstreamFileType, fileSizeText || null].filter(
    (part): part is string => part != null,
  );
  ctx.fileDisplayName = displayFileName;
  ctx.fileDesc = fileDescParts.length > 0 ? fileDescParts.join(" / ") : null;
  return displayFileName;
}

/**
 * JSON 字符串/数组二选一解析：
 * 上游 previewFileds/previewContent 是二次序列化的 JSON 字符串，
 * 兼容直接传数组的情况；解析失败返回 null（调用方降级）。
 */
function parseJsonArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 预览表格渲染：字段名做表头，前 N 行做表体，全程转义。
 * 任一步解析失败返回 null（调用方保留占位符原文 + warn，不炸邮件）。
 */
function buildPreviewTableHtml(
  fieldsValue: unknown,
  contentValue: unknown,
  maxRows: number,
): string | null {
  const fields = parseJsonArray(fieldsValue);
  const rows = parseJsonArray(contentValue);
  if (!fields || !rows) {
    return null;
  }
  const head = fields.map((f) => `<th>${escapeHtml(String(f))}</th>`).join("");
  const body = rows
    .slice(0, maxRows)
    .map((row) => {
      const cells = fields
        .map((f) => {
          const v =
            row && typeof row === "object" ? (row as Record<string, unknown>)[String(f)] : null;
          return `<td>${escapeHtml(v == null ? "" : String(v))}</td>`;
        })
        .join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");
  return `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:14px;"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * 平台字段别名应用（显式配置覆盖默认）：
 * - field 按点号路径对平铺后的上下文取值（label 禁点号，故键名无歧义）；
 * - 取到 undefined（上游没返回该字段）→ 不写键：占位符 {label} 走既有"保留原文+warn"语义；
 * - valueMap 存在且原始值字符串化命中 → 写翻译文本；未命中 → 写原值 + warn
 *   （上游新增枚举值未配时邮件露出原始码，可发现可排查）；null 值不翻译（占位符空串）；
 * - 原字段键不动：模板写 {frequency} 看 1、写 {频率} 看翻译——后者即排查手段。
 */
function applyFieldAliases(
  ctx: Record<string, unknown>,
  aliases: FieldAliasEntry[] | null,
  logTag: { taskId?: string; runId?: string },
): void {
  for (const alias of aliases ?? []) {
    // 允许别名读取文件派生字段，但不能反向覆盖它们。
    if (alias.label === "fileDisplayName" || alias.label === "fileDesc") continue;
    const raw = resolvePath(alias.field, ctx);
    if (raw === undefined) {
      continue;
    }
    let value: unknown = raw;
    if (raw != null && alias.valueMap) {
      const key = String(raw);
      if (Object.prototype.hasOwnProperty.call(alias.valueMap, key)) {
        value = alias.valueMap[key];
      } else {
        logger.warn(
          { ...logTag, label: alias.label, field: alias.field, raw: key },
          "field alias value not in valueMap, showing raw value",
        );
      }
    }
    ctx[alias.label] = value;
  }
}

/** buildTemplateContext 的渲染期补充输入（系统侧字段，非上游结果）。 */
interface TemplateRenderExtra {
  /** 平台字段别名（token 维度，领取时冻结）；null/缺省=无别名。 */
  fieldAliases?: FieldAliasEntry[] | null;
  /** 下次触发快照（终态写入前任务行；null=一次性跑完/已停 → 占位符空串）。 */
  nextRunAt?: Date | null;
}

/**
 * 从执行器返回值中提取模板上下文。
 * HTTP 执行器返回 { status, redirects, attempt, data }，其中 data 是响应体 {code, msg, data}。
 * 上下文 = 内层 data 字段平铺（{rowCount}、{fileUrl}）
 * + 引擎派生键（{taskName}、{statusText}、{failureReason}、{previewTableHtml}、{fileDesc}、
 *   {previewRowsMail}、{nextRunAt}…公开契约，计算/兜底/封顶在引擎内完成）
 * + 平台别名（extra.fieldAliases）：中文占位符的唯一来源——平台把 label 映射到
 *   派生键或 data 字段（可带 valueMap 枚举翻译），业务话术不进代码。
 * 失败路径执行器结果缺席时，用 summary.taskName/errorMessage 兜底，保证失败模板永远有字。
 */
function buildTemplateContext(
  summary: RunSummary,
  extra?: TemplateRenderExtra,
): Record<string, unknown> {
  const envelope = (summary.result as { data?: unknown } | null | undefined)?.data;
  const inner =
    envelope && typeof envelope === "object" && !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>).data
      : undefined;
  const data: Record<string, unknown> =
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? { ...(inner as Record<string, unknown>) }
      : {};
  const ok = summary.status === "succeeded";
  const statusText = ok ? "成功" : "失败";

  // 失败原因：失败时信封层 msg 优先（契约：业务失败原因在 {code,msg,data} 的 msg），
  // 其次执行错误，最后空串。不猜上游 data 字段——自定义来源走平台别名。
  const envelopeMsg =
    envelope && typeof envelope === "object" && !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>).msg
      : undefined;
  const failureReason =
    (!ok && typeof envelopeMsg === "string" && envelopeMsg.trim() ? envelopeMsg : null) ??
    summary.errorMessage ??
    "";

  // 预览表格：上游双 JSON 字符串在 worker 侧拼成 HTML，只取前 N 行
  const previewTableHtml = buildPreviewTableHtml(
    data.previewFileds ?? data.previewFields,
    data.previewContent,
    MAIL_PREVIEW_MAX_ROWS,
  );
  const previewTotal = typeof data.previewRowCount === "number" ? data.previewRowCount : null;
  const previewRowsMail =
    previewTotal != null ? Math.min(previewTotal, MAIL_PREVIEW_MAX_ROWS) : null;
  const rowTotal = typeof data.rowCount === "number" ? data.rowCount : null;
  const previewNote =
    rowTotal != null && previewTotal != null && previewRowsMail != null
      ? `预览共 ${previewTotal} 行，结果共 ${rowTotal} 行，本邮件展示前 ${previewRowsMail} 行，完整结果请下载文件或前往站内查看`
      : null;

  const taskName =
    typeof data.taskName === "string" && data.taskName ? data.taskName : summary.taskName;

  const fileSizeText = formatFileSize(data.fileSize);

  // 上下文＝引擎派生键（英文，公开契约，见 docs 7.2）+ 上游 data 平铺。
  // 不内置任何中文占位符——业务话术由平台（token）经 field_alias 配置
  // （label ↔ 本表键名或 data 字段），引擎只负责取值/计算/翻译。
  //   [
  //   { "label": "任务名称",   "field": "taskName" },
  //   { "label": "执行状态",   "field": "statusText" },
  //   { "label": "执行时间",   "field": "executionAt" },
  //   { "label": "结果总数量", "field": "rowCount" },
  //   { "label": "文件格式",   "field": "fileType" },
  //   { "label": "预览行数",   "field": "previewRowsMail" },
  //   { "label": "预览结果表格", "field": "previewTableHtml" },
  //   { "label": "文件说明",   "field": "fileDesc" },
  //   { "label": "文件链接",   "field": "fileUrl" },
  //   { "label": "站内链接",   "field": "viewUrl" },
  //   { "label": "失败原因",   "field": "failureReason" },
  //   { "label": "下次执行时间", "field": "nextRunAt" },
  //   { "label": "执行频率",   "field": "frequencyType", "valueMap": { "1": "一次", "2": "每天", "3": "每
  // 周", "4": "每月" } },
  //   { "label": "文件保存期限", "field": "retentionDays" }   // retentionDays 输出自动带「天」
  // ]
  const ctx: Record<string, unknown> = {
    ...data,
    taskName,
    statusText,
    executionAt: data.executionAt ?? null,
    failureReason,
    rowCount: data.rowCount ?? null,
    fileType: data.fileType ?? null,
    fileName: typeof data.fileName === "string" && data.fileName ? data.fileName : null,
    fileUrl: data.fileUrl ?? null,
    viewUrl: data.viewUrl ?? null,
    previewTableHtml,
    previewRowsMail,
    previewNote,
    fileSizeText: fileSizeText || null,
  };
  if (Object.prototype.hasOwnProperty.call(data, "retentionDays")) {
    ctx.retentionDays = formatRetentionDays(data.retentionDays);
  }
  // 系统侧下次执行时间（"YYYY-MM-DD HH:mm:ss" 北京时间，人读格式）：显式 null（一次性
  // 跑完/已停）→ 占位符空串；调用方未提供（undefined）→ 不写键，占位符保留原文
  // （与别名"字段缺席"同语义，可发现）。机器解析场景请用 webhook payload 里的
  // nextRunAt（toBeijingIso，带偏移无歧义）。
  if (extra?.nextRunAt !== undefined) {
    ctx.nextRunAt = extra.nextRunAt ? toBeijingDateTime(extra.nextRunAt) : null;
  }
  return ctx;
}

/** 简易 HTML → 纯文本：剥标签、压缩空白。给纯文本邮件客户端兜底用。 */
function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 邮件正文/标题钳制：结果数据经模板插值后体量不可控，超大正文会触发
 * P2000（列容量超限）——终态与通知同事务，通知建不出来 = 终态写不出 =
 * 执行行卡 running 交对账误判。
 *
 * 正文列已升 MEDIUMTEXT(16MB 字节)，钳制值顶到列的真实容量：4M 字符
 * （UTF-8 最坏 4 字节/字符 = 16MB）——任何列里装得下的内容都不截断，
 * 只有连列都装不下、必然 P2000 的才在此挡住，保证 finalize 永不被
 * 通知内容毒死。subject 列仍是 varchar(255)，按列宽钳制。
 */
const EMAIL_BODY_MAX_CHARS = 4_000_000;
const EMAIL_SUBJECT_MAX_CHARS = 255;

function clampEmailBody(value: string, logTag: { taskId?: string; runId?: string }): string {
  if (value.length <= EMAIL_BODY_MAX_CHARS) {
    return value;
  }
  logger.warn(
    { logTag, chars: value.length, cap: EMAIL_BODY_MAX_CHARS },
    "email body truncated by safety clamp (oversized interpolated result)",
  );
  return `${value.slice(0, EMAIL_BODY_MAX_CHARS)}\n\n[内容过长已截断]`;
}

function clampEmailSubject(value: string, logTag: { taskId?: string; runId?: string }): string {
  if (value.length <= EMAIL_SUBJECT_MAX_CHARS) {
    return value;
  }
  logger.warn(
    { logTag, chars: value.length, cap: EMAIL_SUBJECT_MAX_CHARS },
    "email subject truncated by safety clamp",
  );
  return value.slice(0, EMAIL_SUBJECT_MAX_CHARS);
}

/** href 属性转义（附件 URL 进正文兜底链接用）。 */
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** 正则特殊字符转义（linkify 按原文匹配 URL 用）。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 普通超链接内联样式（蓝色下划线）：邮件客户端全兼容（Outlook 桌面版对实心按钮渲染不稳）。 */
const LINK_ANCHOR_STYLE = "color:#2563eb;text-decoration:underline;";

/**
 * 裸 URL 链接化：把正文里以纯文本出现的 URL 换成普通超链接（文字保持 URL 原文，
 * 仅可点击；已在 href="..." 或 <a>…</a> 内的跳过，用户手写的链接不动）。
 * 不改链接文字：linkify 的本义是"让裸文本可点击"，替换文案会与模板作者自写的
 * 引导词（"下载链接："）语义重复；想用短文案请在模板里手写 <a href>。
 */
function linkifyPlainUrl(html: string, url: string): string {
  const anchor = `<a href="${escapeHtmlAttr(url)}" style="${LINK_ANCHOR_STYLE}">${escapeHtml(url)}</a>`;
  const pattern = new RegExp(escapeRegExp(url), "g");
  return html.replace(pattern, (match, offset: number, full: string) => {
    const before = full.slice(0, offset as number);
    // 前面有未闭合的 <a → 已在链接标签头或链接文本区，跳过
    if (before.lastIndexOf("<a") > before.lastIndexOf("</a>")) {
      return match;
    }
    return anchor;
  });
}

/**
 * 自定义模板后处理（只进 HTML 版，纯文本版保留裸 URL 与原始换行）：
 * 1. 正文里纯文本形式的 `{文件链接}` / `{站内链接}` URL → 可点击超链接（文字不变）；
 * 2. 模板里的换行保留为 `<br>`（HTML 邮件原本会吞掉换行，导致多字段挤成一段）。
 */
function beautifyCustomEmailHtml(html: string, ctx: Record<string, unknown>): string {
  let out = html.replace(/\r\n/g, "\n");
  const fileUrl = typeof ctx.fileUrl === "string" ? ctx.fileUrl : "";
  const viewUrl = typeof ctx.viewUrl === "string" ? ctx.viewUrl : "";
  if (fileUrl) {
    out = linkifyPlainUrl(out, fileUrl);
  }
  if (viewUrl && viewUrl !== fileUrl) {
    out = linkifyPlainUrl(out, viewUrl);
  }
  return out.replace(/\n/g, "<br>");
}

export interface RenderedEmail {
  html: string;
  text: string;
  subject: string;
  attachmentUrl: string | null;
  /** 与文件说明共用的展示名，渲染时落库。无附件为 null。 */
  attachmentFilename: string | null;
}

export async function renderTaskEmail(
  summary: RunSummary,
  templates?: TemplateRenderExtra & {
    subject?: string | null;
    body?: string | null;
    /** 失败专用标题；null=回退 subject */
    subjectFailed?: string | null;
    /** 失败专用正文；null=回退 body */
    bodyFailed?: string | null;
    attachmentUrl?: string | null;
  },
): Promise<RenderedEmail> {
  const ctx = buildTemplateContext(summary, templates);
  const logTag = { taskId: summary.taskId, runId: summary.executionId };
  const failed = summary.status !== "succeeded";

  // 标题/正文：失败优先用失败专用模板（null=回退成功模板，无模板用默认）
  const subjectTemplate = failed
    ? (templates?.subjectFailed ?? templates?.subject)
    : templates?.subject;
  const taskName = String(ctx.taskName);
  const aliases = templates?.fieldAliases ?? [];
  const fileAliases = aliases.filter(a => a.field === "fileDesc" || a.field === "fileDisplayName");
  // 标题或下载地址本身引用文件说明时，用任务名打破循环依赖。
  const inputs = `${subjectTemplate ?? ""} ${templates?.attachmentUrl ?? ""}`;
  const fileKeys = new Set(["fileDesc", "fileDisplayName", ...fileAliases.map(a => a.label)]);
  if (Array.from(inputs.matchAll(/\{([^}]+)\}/g)).some(m => fileKeys.has(m[1]!.trim()))) {
    applyFileDescription(ctx, taskName, null);
  }
  applyFieldAliases(ctx, aliases, logTag);
  const subject = clampEmailSubject(
    subjectTemplate ? renderTemplate(subjectTemplate, ctx, logTag) : emailSubject(summary.taskName, summary.status),
    logTag,
  );
  const renderedUrl = templates?.attachmentUrl ? renderTemplate(templates.attachmentUrl, ctx, logTag) : null;
  const attachmentUrl = renderedUrl || (typeof ctx.fileUrl === "string" && ctx.fileUrl ? ctx.fileUrl : null);
  const baseName = subjectTemplate && subject.trim() ? subject : taskName;
  const displayName = applyFileDescription(ctx, baseName, attachmentUrl);
  applyFieldAliases(ctx, fileAliases, logTag);

  const bodyTemplate = failed ? (templates?.bodyFailed ?? templates?.body) : templates?.body;
  let html: string;
  let text: string;
  if (bodyTemplate) {
    html = renderTemplate(bodyTemplate, ctx, logTag);
    text = stripHtml(html); // 纯文本版：原始换行 + 裸 URL，信息完整可拷贝
    html = beautifyCustomEmailHtml(html, ctx);
  } else {
    const props = {
      taskName: summary.taskName,
      status: summary.status === "succeeded" ? ("succeeded" as const) : ("failed" as const),
      taskId: summary.taskId,
      runId: summary.executionId,
      scheduledAt: toBeijingIso(summary.scheduledAt),
      durationMs: summary.durationMs,
      errorMessage: summary.errorMessage ?? null,
      appBaseUrl: config.APP_BASE_URL,
    };
    const email = <TaskCompleteEmail {...props} />;
    html = await render(email);
    text = await render(email, { plainText: true });
  }

  // 钳制在两条渲染路径汇合后统一做（自定义模板 / 默认 React 邮件），见上方说明
  html = clampEmailBody(html, logTag);
  text = clampEmailBody(text, logTag);
  return { html, text, subject, attachmentUrl, attachmentFilename: attachmentUrl ? displayName : null };
}

/** 事务外预渲染结果：CPU 活（React Email render），不在 DB 事务内持有连接。 */
export interface PreparedOutbox {
  email?: {
    toAddress: string;
    subject: string;
    html: string;
    text: string;
    attachmentUrl: string | null;
    attachmentFilename?: string | null;
  };
  webhook?: { url: string; payload: Prisma.InputJsonValue };
}

/** 门控+渲染（事务外调用）。渲染抛错由调用方按永久错处理（记日志不阻塞终态）。 */
export async function prepareNotificationOutbox(
  ctx: NotifyContext,
  summary: RunSummary,
): Promise<PreparedOutbox | null> {
  const statusKey = summary.status === "succeeded" ? "succeeded" : "failed";
  const shouldEmail =
    ctx.recipients.length > 0 && shouldNotifyForStatus(ctx.notifyOn, statusKey, summary.result);
  // Webhook V3：只看 webhookUrl 有无（有即终态必发），与邮件/notifyOn 解耦
  const shouldWebhook = !!ctx.webhookUrl?.trim();
  if (!shouldEmail && !shouldWebhook) {
    return null;
  }
  const out: PreparedOutbox = {};
  if (shouldEmail) {
    // 自定义模板坏了降级不断联：回退默认模板，保证至少能收到一封基础邮件
    try {
      const { html, text, subject, attachmentUrl, attachmentFilename } = await renderTaskEmail(
        summary,
        {
          subject: ctx.emailSubjectTemplate,
          body: ctx.emailBodyTemplate,
          subjectFailed: ctx.emailSubjectTemplateFailed,
          bodyFailed: ctx.emailBodyTemplateFailed,
          attachmentUrl: ctx.emailAttachmentUrlTemplate,
          fieldAliases: ctx.fieldAliases,
          nextRunAt: ctx.nextRunAt,
        },
      );
      out.email = {
        toAddress: JSON.stringify(ctx.recipients),
        subject,
        html,
        text,
        attachmentUrl,
        attachmentFilename,
      };
    } catch (error) {
      logger.error(
        { err: (error as Error).message, runId: summary.executionId },
        "custom email template failed, falling back to default",
      );
      const { html, text, subject, attachmentUrl, attachmentFilename } = await renderTaskEmail(
        summary,
        {},
      );
      out.email = {
        toAddress: JSON.stringify(ctx.recipients),
        subject,
        html,
        text,
        attachmentUrl,
        attachmentFilename,
      };
    }
  }
  if (shouldWebhook && ctx.webhookUrl) {
    out.webhook = {
      url: ctx.webhookUrl,
      payload: buildWebhookPayload({
        runId: summary.executionId,
        taskId: ctx.taskId,
        taskName: ctx.taskName,
        status: summary.status,
        scheduledAt: toBeijingIso(summary.scheduledAt),
        startedAt: summary.startedAt ? toBeijingIso(summary.startedAt) : null,
        finishedAt: summary.finishedAt ? toBeijingIso(summary.finishedAt) : null,
        durationMs: summary.durationMs,
        nextRunAt: ctx.nextRunAt ? toBeijingIso(ctx.nextRunAt) : null,
        disabledReason: ctx.disabledReason ?? null,
        enabled: ctx.enabled ?? null,
        disabledAt: ctx.disabledAt?.toISOString() ?? null,
        version: ctx.version ?? null,
        ...(summary.errorMessage ? { error: { message: summary.errorMessage } } : {}),
      }) as Prisma.InputJsonValue,
    };
  }
  return out;
}

/** 预渲染结果入 outbox（事务内调用，只做 DB 写，无 CPU 渲染）。 */
export async function writePreparedOutbox(
  ctx: NotifyContext,
  summary: RunSummary,
  prepared: PreparedOutbox | null,
  client: Prisma.TransactionClient,
): Promise<void> {
  if (!prepared) {
    return;
  }
  await lockTask(client, ctx.taskId, ctx.tenantId);
  const executions = await client.$queryRaw<{ id: string }[]>`
    SELECT id FROM task_execution WHERE id=${summary.executionId} AND task_id=${ctx.taskId} FOR UPDATE`;
  if (!executions.length || summary.taskId !== ctx.taskId)
    throw new Error("notification execution mismatch");
  if (prepared.email) {
    await client.emailLog.create({
      data: {
        runId: summary.executionId,
        taskId: ctx.taskId,
        tenantId: ctx.tenantId,
        toAddress: prepared.email.toAddress,
        subject: prepared.email.subject,
        html: prepared.email.html,
        text: prepared.email.text,
        attachmentUrl: prepared.email.attachmentUrl,
        attachmentFilename: prepared.email.attachmentFilename ?? null,
        status: "pending",
        maxAttempts: 5,
        ...(ctx.systemUserId ? { systemUserId: ctx.systemUserId } : {}),
      },
    });
  }
  if (prepared.webhook) {
    const state = await client.task.findUnique({
      where: { id: ctx.taskId },
      select: {
        enabled: true,
        disabledReason: true,
        nextRunAt: true,
        disabledAt: true,
        version: true,
      },
    });
    if (!state) throw new Error(`task ${ctx.taskId} not found; webhook state cannot be determined`);
    await client.webhookDelivery.create({
      data: {
        runId: summary.executionId,
        eventId: executionEventId(summary.executionId),
        taskId: ctx.taskId,
        tenantId: ctx.tenantId,
        webhookUrl: prepared.webhook.url,
        payload: withWebhookTaskState(prepared.webhook.payload, state, summary.status),
        webhookSecret: ctx.webhookSecretBytes ? new Uint8Array(ctx.webhookSecretBytes) : null,
        status: "pending",
        maxAttempts: 5,
        ...(ctx.systemUserId ? { systemUserId: ctx.systemUserId } : {}),
      },
    });
  }
}
