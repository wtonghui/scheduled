import type { FieldAliasEntry } from "../src/modules/field-alias/dto";
import type { RunTaskDefinition } from "@/modules/run/snapshot";
import { Prisma } from "@prisma/client";
import { buildNotifyConfigSnapshot } from "../src/modules/notification/service";

export interface DueRow {
  id: string;
  version: number;
  cron: string | null;
  runAt: Date | null;
  scheduleIntervalSeconds: number | null;
  timezone: string;
  overlapPolicy: string;
  misfirePolicy: "skip" | "fire_once" | "catch_up" | "manual";
  misfireGraceMs: number | bigint | null;
  endsAt: Date | null;
  maxRuns: number | bigint | null;
  consumedRuns: number | bigint;
  skipHolidays: boolean;
  holidayPolicy: string;
  taskType: string;
  timeoutMs: number | bigint;
  callbackTimeoutMs: number | bigint | null;
  maxAttempts: number | bigint;
  retryUnknownResult: boolean | number;
  retryDelayMs: number | bigint | null;
  payload: unknown;
  payloadSecrets: Uint8Array | string | null;
  nextRunAt: Date;
  tenantId: string;
  taskName: string;
  recipients: string;
  notifyOn: string;
  webhookUrl: string | null;
  webhookSecret: Uint8Array | string | null;
  emailSubjectTemplate: string | null;
  emailBodyTemplate: string | null;
  emailSubjectTemplateFailed: string | null;
  emailBodyTemplateFailed: string | null;
  emailAttachmentUrlTemplate: string | null;
  execSignSecret: Uint8Array | string | null;
  systemUserId: string | null;
  ownerTokenId: string;
  /** 非列来源：READ 阶段批量加载（field_alias 表按 token 冻结），claim 快照与执行定义共用。 */
  fieldAliases?: FieldAliasEntry[] | null;
}

function parseJsonColumn(value: unknown, fallback: unknown = {}): unknown {
  if (value == null) {
    return fallback;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return fallback;
    }
  }
  return value;
}

function toBytes(value: Uint8Array | string | null): Uint8Array | null {
  if (value == null) {
    return null;
  }
  return typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
}

export function toTaskDefinition(row: DueRow): RunTaskDefinition {
  return {
    id: row.id,
    version: Number(row.version),
    tenantId: row.tenantId,
    taskName: row.taskName,
    taskType: row.taskType === "noop" ? "noop" : "http",
    payload: (parseJsonColumn(row.payload, {}) as Record<string, unknown>) ?? {},
    payloadSecrets: toBytes(row.payloadSecrets),
    timeoutMs: Number(row.timeoutMs),
    callbackTimeoutMs: row.callbackTimeoutMs == null ? null : Number(row.callbackTimeoutMs),
    maxAttempts: Number(row.maxAttempts),
    retryUnknownResult: Boolean(row.retryUnknownResult),
    retryDelayMs: row.retryDelayMs == null ? null : Number(row.retryDelayMs),
    recipients: (parseJsonColumn(row.recipients, []) as string[]) ?? [],
    notifyOn: (parseJsonColumn(row.notifyOn, []) as string[]) ?? [],
    webhookUrl: row.webhookUrl,
    webhookSecret: toBytes(row.webhookSecret),
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailBodyTemplate: row.emailBodyTemplate,
    emailSubjectTemplateFailed: row.emailSubjectTemplateFailed,
    emailBodyTemplateFailed: row.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: row.emailAttachmentUrlTemplate,
    execSignSecret: toBytes(row.execSignSecret),
    systemUserId: row.systemUserId ?? null,
    fieldAliases: row.fieldAliases ?? null,
  };
}

export const EXECUTION_COLUMNS = Prisma.sql`
  misfire_policy AS misfirePolicy, misfire_grace_ms AS misfireGraceMs,
  task_type AS taskType, timeout_ms AS timeoutMs, max_attempts AS maxAttempts,
  callback_timeout_ms AS callbackTimeoutMs,
  retry_delay_ms AS retryDelayMs,
  retry_unknown_result AS retryUnknownResult,
  payload, payload_secrets AS payloadSecrets,
  name AS taskName, recipients, notify_on AS notifyOn,
  webhook_url AS webhookUrl, webhook_secret AS webhookSecret,
  email_subject_template AS emailSubjectTemplate,
  email_body_template AS emailBodyTemplate,
  email_subject_template_failed AS emailSubjectTemplateFailed,
  email_body_template_failed AS emailBodyTemplateFailed,
  email_attachment_url_template AS emailAttachmentUrlTemplate,
  exec_sign_secret AS execSignSecret, system_user_id AS systemUserId,
  owner_token_id AS ownerTokenId
`;

export const TASK_COLUMNS = Prisma.sql`
  id, tenant_id AS tenantId, version, cron, run_at AS runAt, schedule_interval_seconds AS scheduleIntervalSeconds,
  timezone, overlap_policy AS overlapPolicy, ends_at AS endsAt, max_runs AS maxRuns,
  consumed_runs AS consumedRuns, next_run_at AS nextRunAt,
  skip_holidays AS skipHolidays, holiday_policy AS holidayPolicy, ${EXECUTION_COLUMNS}
`;

/**
 * claim 时点冻结通知配置：执行行带 notify_snapshot 落库，作为"这个 run 开始时
 * 收件人/notifyOn/模板是什么"的审计快照。对账不再据此发通知（结果未知一律静默，
 * emailExpected/webhookExpected=false），它只用于事后解释旧 run 的通知配置口径。
 */
export function notifySnapshotForClaim(row: DueRow): Prisma.InputJsonValue {
  return buildNotifyConfigSnapshot({
    tenantId: row.tenantId,
    taskName: row.taskName,
    recipients: (parseJsonColumn(row.recipients, []) as string[]) ?? [],
    notifyOn: (parseJsonColumn(row.notifyOn, []) as string[]) ?? [],
    webhookUrl: row.webhookUrl,
    systemUserId: row.systemUserId ?? null,
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailBodyTemplate: row.emailBodyTemplate,
    emailSubjectTemplateFailed: row.emailSubjectTemplateFailed,
    emailBodyTemplateFailed: row.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: row.emailAttachmentUrlTemplate,
    fieldAliases: row.fieldAliases ?? null,
  }) as unknown as Prisma.InputJsonValue;
}
