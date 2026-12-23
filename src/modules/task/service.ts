import { DEFAULT_TIMEZONE, computeNextRun } from "@/lib/cron";
import { decryptJson, decryptSecret, encryptJson, encryptSecret, generateWebhookSecret } from "@/lib/crypto";
import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { adjustForHolidays, isHolidayConfigured, type HolidayPolicy } from "@/lib/holiday";
import { logger } from "@/lib/logger";
import { downstreamHost, freezeExecution, restoreExecution } from "@/modules/run/snapshot";
import { syncDefaultSchedules } from "@/modules/schedule/repository";
import { recordAction, readVersion } from "@/modules/audit/service";
import { loadFieldAliasesForTokens } from "@/modules/field-alias/service";
import { buildNotifyConfigSnapshot } from "@/modules/notification/service";
import { checkUrlForSsrf } from "@/lib/ssrf";
import type { Prisma } from "@prisma/client";
import {
  CreateTaskSchema,
  type HttpPayload,
  PreviewNextRunSchema,
  UpdateTaskSchema,
  validatePayloadForType,
} from "./dto";
import {
  getTaskById,
  getTaskByTenant,
  listAllTasks,
  listTasks,
  createTask as repoCreate,
  updateTaskWithVersion,
} from "./repository";

/**
 * Task 服务：DTO 校验 → SSRF → 敏感字段加密 → 落库。
 * payload 拆分为非敏感 `payload`（url/method）+ 加密 `payloadSecrets`（headers/body）。
 */

type TaskRow = Prisma.TaskGetPayload<{
  select: {
    id: true;
    name: true;
    cron: true;
    scheduleIntervalSeconds: true;
    runAt: true;
    timezone: true;
    retryDelayMs: true;
    overlapPolicy: true;
    endsAt: true;
    maxRuns: true;
    consumedRuns: true;
    claimedBy: true;
    claimedUntil: true;
    startsAt: true;
    skipHolidays: true;
    holidayPolicy: true;
    taskType: true;
    payload: true;
    payloadSecrets: true;
    webhookUrl: true;
    emailSubjectTemplate: true;
    emailBodyTemplate: true;
    emailSubjectTemplateFailed: true;
    emailBodyTemplateFailed: true;
    emailAttachmentUrlTemplate: true;
    enabled: true;
    disabledReason: true;
    disabledAt: true;
    disabledBy: true;
    maxAttempts: true;
    retryUnknownResult: true;
    misfirePolicy: true;
    misfireGraceMs: true;
    priority: true;
    concurrencyLimit: true;
    businessGroup: true;
    timeoutMs: true;
    callbackTimeoutMs: true;
    recipients: true;
    notifyOn: true;
    version: true;
    nextRunAt: true;
    createdAt: true;
    updatedAt: true;
  };
}>;

export interface TaskView {
  id: string;
  name: string;
  cron: string | null;
  scheduleIntervalSeconds: number | null;
  /** 一次性时刻；与 cron/interval 三选一，执行后自动停用 */
  runAt: Date | null;
  /** cron 解析用 IANA 时区（非 cron 调度恒为默认时区） */
  timezone: string;
  /** 同次调度内重试等待基线（毫秒）；null=默认退避（1s 起×2/30s 封顶） */
  retryDelayMs: number | null;
  /** 重叠策略：skip 跳过 / queue 排队 / run 允许并行（默认 skip） */
  overlapPolicy: string;
  /** 重复调度截止时刻；与 maxRuns 可共存（谁先到谁停） */
  endsAt: Date | null;
  /** 重复调度总次数上限（调度触发计，run-now/重试/跳过不计） */
  maxRuns: number | null;
  /** 已消耗配额（调度触发计，与 maxRuns 配对看进度；归档不影响，永不复活） */
  consumedRuns: number;
  /** 当前领取该任务的 worker 实例 id；null=无租约（空闲） */
  claimedBy: string | null;
  /** 租约到期时间；过期可被重新领取/回收 */
  claimedUntil: Date | null;
  /** 重复调度的开始时刻；首跑从此起算，之后自然失效 */
  startsAt: Date | null;
  /** 到点遇假日是否跳过/顺延 */
  skipHolidays: boolean;
  /** drop 作废 / postpone 顺延到下一工作日同墙钟时刻 */
  holidayPolicy: string;
  taskType: "http" | "noop";
  payload: Record<string, unknown>;
  enabled: boolean;
  /** 停用原因（写时定夺）：manual 手动 / run_once_done 单次跑完 / ends_at 到截止 / max_runs 到次数 / no_future_schedule 无未来计划 / unknown 历史未知；启用中为 null */
  disabledReason: string | null;
  /** 停用时刻；启用中为 null */
  disabledAt: Date | null;
  /** 停用人：手动=操作 tokenId，自动=worker 实例 id；启用中为 null */
  disabledBy: string | null;
  maxAttempts: number;
  retryUnknownResult: boolean;
  misfirePolicy: string;
  misfireGraceMs: number | null;
  priority: number;
  concurrencyLimit: number | null;
  businessGroup: string | null;
  timeoutMs: number;
  callbackTimeoutMs: number | null;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  /** 邮件标题模板（{xxx} 占位，运行时从响应体替换）；null=沿用默认标题 */
  emailSubjectTemplate: string | null;
  /** 邮件正文模板（HTML，{xxx} 占位）；null=沿用默认 React Email 模板 */
  emailBodyTemplate: string | null;
  /** 失败专用标题模板；null=回退成功模板 */
  emailSubjectTemplateFailed: string | null;
  /** 失败专用正文模板；null=回退成功模板 */
  emailBodyTemplateFailed: string | null;
  /** 附件 URL 模板（{xxx} 占位）；null=无附件 */
  emailAttachmentUrlTemplate: string | null;
  systemUserId?: string | null;
  nextRunAt: Date | null;
  /**
   * 服务端测算的下一次运行（含节假日/起止/配额；interval 为估算）。
   * 仅单行接口（详情/创建/更新）填充，列表为 null；计算失败也为 null（前端回退 nextRunAt）。
   */
  upcoming: UpcomingInfo | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /**
   * 该任务对当前查看者是否可写（= 属于查看者租户）。
   * 跨租户只读视图下为 false；匿名查看者全部为 false。
   * 仅作 UI 显隐用，写操作仍由 requireAuth + 租户隔离后端强制。
   */
  writable: boolean;
}

/**
 * 首跑时刻：startsAt 之前不触发。
 * cron → 从 max(now, startsAt) 起算第一个命中点；
 * interval → startsAt 在未来则首跑即 startsAt，否则 now+N（顺延）。
 * 预览接口复用同一函数（导出去），保证“预览的时间”和“实际跑的时间”同一口径。
 * startsAt 起算时「包含端点」：startsAt 恰为命中点就立即执行（cron-parser/croner
 * 的 next() 均排他，由 computeNextRun 前移 1ms 实现）；now 起算的后续触发保持
 * 排他（worker 比较 <= 依赖其不重复）。
 */
export function resolveFirstRun(
  schedule: { cron?: string | null; scheduleIntervalSeconds?: number | null },
  startsAt: Date | null,
  timezone: string,
  now: Date,
): Date | null {
  const fromStartsAt = !!startsAt && startsAt.getTime() > now.getTime();
  const ref = fromStartsAt ? startsAt : now;
  if (typeof schedule.scheduleIntervalSeconds === "number") {
    if (fromStartsAt) {
      return startsAt;
    }
    return new Date(now.getTime() + schedule.scheduleIntervalSeconds * 1000);
  }
  return computeNextRun(schedule, ref, timezone, fromStartsAt ? { inclusiveFrom: true } : undefined);
}

/** 单次预览行：计划时刻 + 是否被节假日调整过（drop 跳过中间 tick 只体现在时间差上）。 */
export interface UpcomingRun {
  scheduledAt: Date;
  holidayAdjusted: boolean;
}

/** 预览终止原因：endsAt=下一次已超截止；maxRuns=配额已用尽（读 consumedRuns）；no-future-schedule=调度本身无未来时间。还有后续则为 null（runs 非空时也可同时带 stopped，表示“这几 run 完即止”）。 */
export type UpcomingStopReason = "endsAt" | "maxRuns" | "no-future-schedule";

/** 详情 enrichment：scheduledAt 为 null 时看 stoppedReason；计算失败则整体为 null（前端回退存储值）。 */
export interface UpcomingInfo {
  scheduledAt: Date | null;
  holidayAdjusted: boolean;
  stoppedReason: UpcomingStopReason | null;
}

export interface UpcomingSpec {
  cron: string | null;
  scheduleIntervalSeconds: number | null;
  timezone: string;
  startsAt: Date | null;
  endsAt: Date | null;
  maxRuns: number | null;
  consumedRuns: number;
  skipHolidays: boolean;
  holidayPolicy: string;
}

/**
 * 下次运行预览（纯函数，不碰库）：与 claim 同语义（resolveFirstRun 起算、节假日调整、
 * maxRuns/endsAt 终止），供详情 enrichment 与 preview-spec 接口共用。
 * overlap/maxAttempts/重试不考虑（执行层的事，不影响到点时刻）；interval 是估算
 * （假设在 cursor 时刻跑完，与 claim 从认领时刻起算同口径）。
 */
export async function computeUpcomingRuns(
  spec: UpcomingSpec,
  opts: {
    from?: Date;
    count?: number;
    /** 测试注入；默认走真实 isHoliday（含 24h 缓存）。 */
    isHolidayFn?: (naturalDay: string) => Promise<boolean | null>;
  } = {},
): Promise<{ runs: UpcomingRun[]; stopped: UpcomingStopReason | null }> {
  const count = Math.min(10, Math.max(1, Math.floor(opts.count ?? 1) || 1));
  const from = opts.from ?? new Date();
  const schedule = { cron: spec.cron, scheduleIntervalSeconds: spec.scheduleIntervalSeconds };
  const runs: UpcomingRun[] = [];
  let cursor = from;
  for (let i = 0; i < count; i += 1) {
    const raw = resolveFirstRun(schedule, spec.startsAt, spec.timezone, cursor);
    if (!raw) {
      return { runs, stopped: "no-future-schedule" };
    }
    const adjusted = spec.skipHolidays
      ? await adjustForHolidays({
          candidate: raw,
          policy: spec.holidayPolicy as HolidayPolicy,
          timezone: spec.timezone,
          nextAfter: (d) => computeNextRun(schedule, d, spec.timezone),
          ...(opts.isHolidayFn ? { isHolidayFn: opts.isHolidayFn } : {}),
        })
      : raw;
    if (!adjusted) {
      return { runs, stopped: "no-future-schedule" };
    }
    if (
      spec.maxRuns != null &&
      Number(spec.consumedRuns ?? 0) + runs.length >= Number(spec.maxRuns)
    ) {
      return { runs, stopped: "maxRuns" };
    }
    if (spec.endsAt && adjusted.getTime() > spec.endsAt.getTime()) {
      return { runs, stopped: "endsAt" };
    }
    runs.push({
      scheduledAt: adjusted,
      holidayAdjusted: adjusted.getTime() !== raw.getTime(),
    });
    cursor = adjusted;
  }
  return { runs, stopped: null };
}

/**
 * 未保存配置的预览（创建/编辑表单用）：cron / interval / runAt 三选一，与创建同口径；
 * skipHolidays 要求节假日 API 已配置（否则预览显示“无调整”会误导，与创建同规则）。
 * runAt 走单发分支（一条命，跑完即止恒为 stopped）；核心循环只做重复。
 */
export async function previewSpecNextRuns(
  input: unknown,
  opts: {
    /** 测试注入；默认走真实 isHoliday（含 24h 缓存）。 */
    isHolidayFn?: (naturalDay: string) => Promise<boolean | null>;
  } = {},
): Promise<{
  runs: UpcomingRun[];
  stopped: UpcomingStopReason | null;
}> {
  const parsed = PreviewNextRunSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      400,
      "VALIDATION",
      "invalid preview input",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    );
  }
  const d = parsed.data;
  // 注入假日函数时跳过“已配置”检查：注入源即数据源（单测/未来调用方），路由永不注入，生产行为不变
  if (d.skipHolidays && !opts.isHolidayFn && !isHolidayConfigured()) {
    throw new AppError(400, "VALIDATION", "holiday API not configured (HOLIDAY_API_URL/APP_KEY)");
  }
  const from = d.from ? new Date(d.from) : new Date();
  if (d.runAt) {
    const at = new Date(d.runAt);
    if (at.getTime() <= from.getTime()) {
      return { runs: [], stopped: "no-future-schedule" };
    }
    if (d.skipHolidays) {
      const adjusted = await adjustForHolidays({
        candidate: at,
        policy: d.holidayPolicy as HolidayPolicy,
        timezone: d.timezone ?? DEFAULT_TIMEZONE,
        // 一次性无“下一次”：drop 撞假日即作废（creation 侧对应 400，這里返回 stopped 告知）
        nextAfter: () => null,
        ...(opts.isHolidayFn ? { isHolidayFn: opts.isHolidayFn } : {}),
      });
      if (!adjusted) {
        return { runs: [], stopped: "no-future-schedule" };
      }
      return {
        runs: [{ scheduledAt: adjusted, holidayAdjusted: adjusted.getTime() !== at.getTime() }],
        stopped: "no-future-schedule",
      };
    }
    return { runs: [{ scheduledAt: at, holidayAdjusted: false }], stopped: "no-future-schedule" };
  }
  return computeUpcomingRuns(
    {
      cron: d.cron ?? null,
      scheduleIntervalSeconds: d.scheduleIntervalSeconds ?? null,
      timezone: d.timezone ?? DEFAULT_TIMEZONE,
      startsAt: d.startsAt ? new Date(d.startsAt) : null,
      endsAt: d.endsAt ? new Date(d.endsAt) : null,
      maxRuns: d.maxRuns ?? null,
      consumedRuns: 0,
      skipHolidays: d.skipHolidays,
      holidayPolicy: d.holidayPolicy,
    },
    { from: d.from ? new Date(d.from) : undefined, count: d.count, ...(opts.isHolidayFn ? { isHolidayFn: opts.isHolidayFn } : {}) },
  );
}

/**
 * 详情 enrichment（永不抛错）：一次性任务无节假日/结束规则，直接镜像存储值；
 * 重复任务算一次（count=1）；任何异常回 null，前端回退存储 nextRunAt 显示。
 */
async function safeUpcomingForRow(row: {
  cron: string | null;
  scheduleIntervalSeconds: number | null;
  timezone: string;
  startsAt: Date | null;
  endsAt: Date | null;
  maxRuns: number | null;
  consumedRuns: number | null;
  skipHolidays: boolean;
  holidayPolicy: string;
  nextRunAt: Date | null;
}): Promise<UpcomingInfo | null> {
  try {
    if (!row.cron && row.scheduleIntervalSeconds == null) {
      const at = row.nextRunAt;
      return {
        scheduledAt: at,
        holidayAdjusted: false,
        stoppedReason: at ? null : "no-future-schedule",
      };
    }
    const { runs, stopped } = await computeUpcomingRuns(
      {
        cron: row.cron,
        scheduleIntervalSeconds: row.scheduleIntervalSeconds,
        timezone: row.timezone,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        maxRuns: row.maxRuns,
        consumedRuns: Number(row.consumedRuns ?? 0),
        skipHolidays: row.skipHolidays,
        holidayPolicy: row.holidayPolicy,
      },
      { from: new Date(), count: 1 },
    );
    const first = runs[0] ?? null;
    return {
      scheduledAt: first?.scheduledAt ?? null,
      holidayAdjusted: first?.holidayAdjusted ?? false,
      stoppedReason: first ? null : stopped,
    };
  } catch (error) {
    logger.warn({ err: (error as Error).message }, "upcoming preview failed, falling back to stored nextRunAt");
    return null;
  }
}

/** 假日调整（skipHolidays=false 直接返回原值，零开销）。 */
async function applyHolidayPolicy(
  next: Date | null,
  opts: {
    skipHolidays: boolean;
    holidayPolicy: string;
    timezone: string;
    schedule: { cron?: string | null; scheduleIntervalSeconds?: number | null };
  },
): Promise<Date | null> {
  if (!next || !opts.skipHolidays) {
    return next;
  }
  return adjustForHolidays({
    candidate: next,
    policy: opts.holidayPolicy as HolidayPolicy,
    timezone: opts.timezone,
    nextAfter: (d) => computeNextRun(opts.schedule, d, opts.timezone),
  });
}

function splitPayload(
  taskType: "http" | "noop",
  httpPayload: HttpPayload | null,
): { publicPayload: Prisma.InputJsonValue; secretBytes: Buffer | null } {
  if (taskType === "noop") {
    return { publicPayload: {}, secretBytes: null };
  }
  // 已到 http 分支，payload 必然非空（调用前经 validatePayloadForType 保证）
  const { url, method } = httpPayload as HttpPayload;
  const secretObj: Record<string, unknown> = {};
  if (httpPayload?.params) {
    secretObj.params = httpPayload.params;
  }
  if (httpPayload?.headers) {
    secretObj.headers = httpPayload.headers;
  }
  if (httpPayload?.body !== undefined) {
    secretObj.body = httpPayload.body;
  }
  const secretBytes = Object.keys(secretObj).length > 0 ? encryptJson(secretObj) : null;
  return { publicPayload: { url, method }, secretBytes };
}

function toView(row: TaskRow, upcoming: UpcomingInfo | null = null): TaskView {
  let payload = row.payload as Record<string, unknown>;
  if (row.payloadSecrets) {
    const secrets = decryptJson(row.payloadSecrets) as Record<string, unknown>;
    payload = { ...payload, ...secrets };
  }
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    scheduleIntervalSeconds: row.scheduleIntervalSeconds,
    runAt: row.runAt,
    timezone: row.timezone,
    retryDelayMs: row.retryDelayMs,
    overlapPolicy: row.overlapPolicy,
    endsAt: row.endsAt,
    maxRuns: row.maxRuns,
    consumedRuns: Number(row.consumedRuns ?? 0),
    claimedBy: row.claimedBy ?? null,
    claimedUntil: row.claimedUntil ?? null,
    startsAt: row.startsAt,
    skipHolidays: row.skipHolidays,
    holidayPolicy: row.holidayPolicy,
    taskType: row.taskType,
    payload,
    enabled: row.enabled,
    disabledReason: row.disabledReason ?? null,
    disabledAt: row.disabledAt ?? null,
    disabledBy: row.disabledBy ?? null,
    maxAttempts: row.maxAttempts,
    retryUnknownResult: row.retryUnknownResult,
    misfirePolicy: row.misfirePolicy,
    misfireGraceMs: row.misfireGraceMs,
    priority: row.priority,
    concurrencyLimit: row.concurrencyLimit,
    businessGroup: row.businessGroup,
    timeoutMs: row.timeoutMs,
    callbackTimeoutMs: row.callbackTimeoutMs,
    recipients: row.recipients as string[],
    notifyOn: row.notifyOn as string[],
    webhookUrl: row.webhookUrl,
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailBodyTemplate: row.emailBodyTemplate,
    emailSubjectTemplateFailed: row.emailSubjectTemplateFailed,
    emailBodyTemplateFailed: row.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: row.emailAttachmentUrlTemplate,
    systemUserId: (row as any).systemUserId ?? null,
    nextRunAt: row.nextRunAt,
    upcoming,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // toView 仅用于租户隔离查询路径（list/get/create/update），均为调用方本租户 → 可写
    writable: true,
  };
}

/**
 * 跨租户只读视图：按 viewerTenantId 推导 writable。
 * viewerTenantId 为 null（匿名）→ 全部 false。
 */
function toViewAll(row: TaskRow & { tenantId: string }, viewerTenantId: string | null): TaskView {
  const view = toView(row);
  return { ...view, writable: viewerTenantId !== null && row.tenantId === viewerTenantId };
}

export interface TaskListQuery {
  businessGroup?: string;
  page?: number;
  pageSize?: number;
  enabled?: boolean;
  taskType?: string;
  q?: string;
  /** 仅显示该 owner token 创建的任务（租户内按 token 隔离视图）。 */
  ownerTokenId?: string;
  /** 按系统内用户筛选任务（外部接入系统具体用户）。 */
  systemUserId?: string;
}

export async function list(tenantId: string, query: TaskListQuery) {
  const page = Math.max(1, query.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
  const { rows, total } = await listTasks(tenantId, {
    page,
    pageSize,
    enabled: query.enabled,
    taskType: query.taskType,
    q: query.q,
    ownerTokenId: query.ownerTokenId,
    systemUserId: query.systemUserId,
    businessGroup: query.businessGroup,
  });
  return {
    data: rows.map((row) => toView(row)),
    meta: { page, pageSize, total },
  };
}

/**
 * 跨租户只读列表（受信网络全量浏览）。不带 tenant 过滤。
 * viewerTenantId 非空 → 据此为每行标注 writable（本租户=true）。
 * viewerTenantId 为 null（匿名）→ 全部 writable=false。
 */
export async function listAll(viewerTenantId: string | null, query: TaskListQuery) {
  const page = Math.max(1, query.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
  const { rows, total } = await listAllTasks({
    businessGroup: query.businessGroup,
    page,
    pageSize,
    enabled: query.enabled,
    taskType: query.taskType,
    q: query.q,
    ownerTokenId: query.ownerTokenId,
    systemUserId: query.systemUserId,
  });
  return {
    data: rows.map((row) => toViewAll(row, viewerTenantId)),
    meta: { page, pageSize, total },
  };
}

export async function get(tenantId: string, id: string): Promise<TaskView> {
  const row = await getTaskByTenant(tenantId, id);
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  return { ...toView(row), upcoming: await safeUpcomingForRow(row) };
}

/**
 * 跨租户只读单查（匿名/跨租户详情）。不带 tenant 过滤。
 * viewerTenantId 用于推导 writable。
 */
export async function getAny(id: string, viewerTenantId: string | null): Promise<TaskView> {
  const row = await getTaskById(id);
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  return { ...toViewAll(row, viewerTenantId), upcoming: await safeUpcomingForRow(row) };
}

export async function create(
  tenantId: string,
  ownerTokenId: string,
  input: unknown,
): Promise<TaskView> {
  const parsed = CreateTaskSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      400,
      "VALIDATION",
      "invalid task input",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    );
  }
  const data = parsed.data;

  const httpPayload = validatePayloadForType(data.taskType, data.payload);
  if (data.taskType === "http" && httpPayload) {
    const ssrf = await checkUrlForSsrf(httpPayload.url);
    if (!ssrf.ok) {
      throw new AppError(400, "VALIDATION", `url blocked by SSRF policy: ${ssrf.reason}`);
    }
  }
  // Webhook V3：webhookUrl 与 payload.url 同规则做 SSRF 校验
  if (data.webhookUrl) {
    const hookCheck = await checkUrlForSsrf(data.webhookUrl);
    if (!hookCheck.ok) {
      throw new AppError(400, "VALIDATION", `webhookUrl blocked by SSRF policy: ${hookCheck.reason}`);
    }
  }

  const { publicPayload, secretBytes } = splitPayload(data.taskType, httpPayload);
  const timezone = data.timezone ?? DEFAULT_TIMEZONE;
  const startsAt = data.startsAt ? new Date(data.startsAt) : null;
  const schedule = { cron: data.cron, scheduleIntervalSeconds: data.scheduleIntervalSeconds };
  // next_run_at 计算口径：runAt 原样落库；重复调度从 max(now, startsAt) 起算。
  let nextRunAt = data.runAt
    ? new Date(data.runAt)
    : resolveFirstRun(schedule, startsAt, timezone, new Date());
  if (data.skipHolidays && !isHolidayConfigured()) {
    throw new AppError(400, "VALIDATION", "holiday API not configured (HOLIDAY_API_URL/APP_KEY)");
  }
  // 过去时刻的一次性任务不补跑：runAt 是绝对时刻，配置时已过期即无未来执行点，
  // 直接落库停用态（no_future_schedule），worker 不再领取（与预览口径一致：
  // 预览同样对过去 runAt 回 stopped=no-future-schedule）。
  const pastRunAt = data.runAt ? new Date(data.runAt).getTime() <= Date.now() : false;
  if (pastRunAt) {
    nextRunAt = null;
  } else if (nextRunAt) {
    nextRunAt = await applyHolidayPolicy(nextRunAt, {
      skipHolidays: data.skipHolidays,
      holidayPolicy: data.holidayPolicy,
      timezone,
      schedule,
    });
  }
  // 时间校验放宽后的落库裁决（与 worker 自动停用同优先级：maxRuns(创建时账本恒 0) →
  // endsAt → no_future_schedule）：调度算不出未来执行点，或首跑已超 endsAt 窗口，
  // 不再 400，而是直接以停用态落库（写时定夺停用原因），避免产生僵尸启用任务。
  let settleStop: "ends_at" | "no_future_schedule" | null = null;
  if (pastRunAt) {
    settleStop = "no_future_schedule";
  } else if (nextRunAt) {
    if (data.endsAt && new Date(data.endsAt).getTime() <= nextRunAt.getTime()) {
      settleStop = "ends_at";
      nextRunAt = null;
    }
  } else {
    settleStop = data.endsAt ? "ends_at" : "no_future_schedule";
    nextRunAt = null;
  }

  if (data.callbackTimeoutMs && data.taskType !== "http") throw new AppError(400, "VALIDATION", "仅 HTTP 任务可等待回调");
  const row = await repoCreate(tenantId, ownerTokenId, {
    callbackTimeoutMs: data.callbackTimeoutMs ?? null,
    name: data.name,
    cron: data.cron ?? null,
    scheduleIntervalSeconds: data.scheduleIntervalSeconds ?? null,
    runAt: data.runAt ? new Date(data.runAt) : null,
    timezone,
    retryDelayMs: data.retryDelayMs ?? null,
    overlapPolicy: data.overlapPolicy,
    endsAt: data.endsAt ? new Date(data.endsAt) : null,
    maxRuns: data.maxRuns ?? null,
    startsAt: data.startsAt ? new Date(data.startsAt) : null,
    skipHolidays: data.skipHolidays,
    holidayPolicy: data.holidayPolicy,
    taskType: data.taskType,
    payload: publicPayload,
    payloadSecrets: secretBytes ? new Uint8Array(secretBytes) : null,
    // settle：无未来点/首跑已过窗 → 停用态落库（写时定夺停用原因，与手动停用同款写法）
    enabled: settleStop ? false : data.enabled,
    ...(settleStop
      ? {
          disabledReason: settleStop,
          disabledAt: new Date(),
          disabledBy: ownerTokenId,
        }
      : {}),
    maxAttempts: data.maxAttempts,
    retryUnknownResult: data.retryUnknownResult,
    misfirePolicy: data.misfirePolicy,
    misfireGraceMs: data.misfireGraceMs ?? null,
    priority: data.priority ?? 0,
    concurrencyLimit: data.concurrencyLimit ?? null,
    businessGroup: data.businessGroup ?? null,
    timeoutMs: data.timeoutMs,
    recipients: data.recipients as Prisma.InputJsonValue,
    notifyOn: data.notifyOn as Prisma.InputJsonValue,
    webhookUrl: data.webhookUrl ?? null,
    emailSubjectTemplate: data.emailSubjectTemplate ?? null,
    emailBodyTemplate: data.emailBodyTemplate ?? null,
    emailSubjectTemplateFailed: data.emailSubjectTemplateFailed ?? null,
    emailBodyTemplateFailed: data.emailBodyTemplateFailed ?? null,
    emailAttachmentUrlTemplate: data.emailAttachmentUrlTemplate ?? null,
    ...(data.systemUserId ? { systemUserId: data.systemUserId } : {}),
    // Webhook V3：固定密钥签名，不再按任务生成 webhookSecret（列保留置 NULL 兼容）
    webhookSecret: null,
    // 任务执行请求签名密钥：每个 http 任务自动生成（加密存）；取值恒走 env（对方单密钥验签），
    // Phase 2 对方按任务验签后启用本列
    execSignSecret:
      data.taskType === "http" ? new Uint8Array(encryptSecret(generateWebhookSecret())) : null,
    nextRunAt,
  });
  return { ...toView(row), upcoming: await safeUpcomingForRow(row) };
}

export async function update(
  tenantId: string,
  id: string,
  input: unknown,
  opts: { actorTokenId?: string; rollbackFrom?: number } = {},
): Promise<TaskView> {
  const parsed = UpdateTaskSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      400,
      "VALIDATION",
      "invalid task input",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    );
  }
  const data = parsed.data;

  const existing = await getTaskByTenant(tenantId, id);
  if (opts.rollbackFrom && !data.skipHolidays) data.holidayPolicy = "drop";
  if (!existing) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }

  // 配额账本重置（显式动作，非编辑副作用）：
  // - 仅停用态可调：启用态直接 400（防误触多发配额；想刷运行中任务的配额请先停用）。
  // - 与本次其它写入进同一条 updateMany（version 谓词），单语句原子，无中间态。
  // - 分布式安全：claim 谓词只读行状态，停用态下调度领取本来就拿不到行；manual 永不计数；
  //   读-写间隙若有在途执行 +1（它在创建时已合法占位），重置不影响其执行、不超发，
  //   最坏只是审计日志里的旧值差 1。
  const resettingQuota = data.resetConsumedRuns === true;
  if (resettingQuota && existing.enabled) {
    throw new AppError(400, "VALIDATION", "quota can only be reset on a disabled task");
  }
  const effectiveConsumed = resettingQuota ? 0 : Number(existing.consumedRuns ?? 0);
  const effectiveMaxRuns = data.maxRuns !== undefined ? data.maxRuns : existing.maxRuns;
  const effectiveEndsAt =
    data.endsAt !== undefined ? (data.endsAt ? new Date(data.endsAt) : null) : existing.endsAt;

  const effectiveType = (data.taskType ?? existing.taskType) as "http" | "noop";
  if (data.callbackTimeoutMs && effectiveType !== "http") throw new AppError(400, "VALIDATION", "仅 HTTP 任务可等待回调");

  // payload / taskType 变更 → 重新拆分加密
  let payloadUpdate: Prisma.TaskUpdateInput["payload"] | undefined;
  let secretsUpdate: Uint8Array | null | undefined;
  if ("payload" in data || (data.taskType && data.taskType !== existing.taskType)) {
    const httpPayload = validatePayloadForType(
      effectiveType,
      "payload" in data ? data.payload : (existing.payload as Record<string, unknown>),
    );
    if (effectiveType === "http" && httpPayload) {
      const ssrf = await checkUrlForSsrf(httpPayload.url);
      if (!ssrf.ok) {
        throw new AppError(400, "VALIDATION", `url blocked by SSRF policy: ${ssrf.reason}`);
      }
    }
    const split = splitPayload(effectiveType, httpPayload);
    payloadUpdate = split.publicPayload;
    secretsUpdate = split.secretBytes;
  }

  // Webhook V3：webhookUrl 与 payload.url 同规则做 SSRF 校验
  if (data.webhookUrl) {
    const hookCheck = await checkUrlForSsrf(data.webhookUrl);
    if (!hookCheck.ok) {
      throw new AppError(400, "VALIDATION", `webhookUrl blocked by SSRF policy: ${hookCheck.reason}`);
    }
  }

  // PATCH 三段式：①传参覆盖 → ②缺席继承既有 → ③与新类型不兼容的清空。
  // 调度三元组互斥：补丁里的非空调度值即一次类型切换（cron/interval/runAt 互相转换），
  // 其余两类不得继承、隐式清空——否则旧 runAt 残留会因 runAt 优先导致 nextRunAt 沿用旧时刻。
  // 补丁里没有非空调度值 → 三元组整体沿用既有（其中显式 null 视为清除该字段）。
  let nextRunAt: Date | null | undefined;
  /**
   * 时间校验放宽后的落库裁决：本轮写入后调度无可用未来触发点（首跑超 endsAt 窗口 /
   * 调度本身无未来点）时不再 400，而是以停用态落库（写时定夺停用原因，同 worker
   * 自动停用语义）；判定与 create 同口径（endsAt 优先于 no_future_schedule）。
   */
  let settleStop: "ends_at" | "no_future_schedule" | null = null;
  const scheduleTouched = "cron" in data || "scheduleIntervalSeconds" in data || "runAt" in data;
  // 既有类型（DB 三选一不变式，必居其一）
  const existingKind: "runAt" | "cron" | "interval" | null = existing.runAt
    ? "runAt"
    : existing.cron
      ? "cron"
      : existing.scheduleIntervalSeconds != null
        ? "interval"
        : null;
  // 第一段+第二段：纯计算，无副作用
  const patchHasCron = typeof data.cron === "string";
  const patchHasInterval = typeof data.scheduleIntervalSeconds === "number";
  const patchHasRunAt = typeof data.runAt === "string";
  let effCron: string | null;
  let effInterval: number | null;
  let effRunAt: Date | null;
  if (patchHasCron || patchHasInterval || patchHasRunAt) {
    // 类型切换：补丁唯一的非空值定新类型（DTO 已保证互斥），其余两类置空
    effCron = patchHasCron ? (data.cron as string) : null;
    effInterval = patchHasInterval ? (data.scheduleIntervalSeconds as number) : null;
    effRunAt = patchHasRunAt ? new Date(data.runAt as string) : null;
  } else {
    // 未切换：沿用既有，显式 null 视为清除该字段
    effCron = data.cron === null ? null : existing.cron;
    effInterval = data.scheduleIntervalSeconds === null ? null : existing.scheduleIntervalSeconds;
    effRunAt = data.runAt === null ? null : existing.runAt;
  }
  const effKind = effRunAt ? "runAt" : effCron ? "cron" : effInterval ? "interval" : null;
  // 同类型改表达式/改规则不算切换；配额账本归属旧 regime，切换时 consumedRuns 随之归零
  const kindSwitched = effKind !== null && existingKind !== null && effKind !== existingKind;
  // 三元组完整性：补丁动了调度（传参/显式清空）却凑不出恰好一个 → 400
  if (scheduleTouched && !effKind) {
    throw new AppError(
      400,
      "VALIDATION",
      "exactly one of cron, scheduleIntervalSeconds or runAt is required",
    );
  }
  // 第三段之校验：结束规则/重叠策略/开始时刻仅重复调度可配。只看补丁显式非 noop 值
  // （null/缺席=未传，全量序列化客户端会顺手带 null，不触发；overlapPolicy:"skip"
  // 是一次任务的合法取值，同样放行；skipHolidays/holidayPolicy 是一次任务允许的，
  // 永不触发）。注意不经 policyTouched——否则 maxRuns/overlapPolicy 单独出现将绕过
  // 校验直接落库（policyTouched 只含影响 nextRunAt 重算的 key）。
  const endRuleExplicit =
    (data.endsAt !== undefined && data.endsAt !== null) ||
    (data.maxRuns !== undefined && data.maxRuns !== null) ||
    (data.overlapPolicy !== undefined && data.overlapPolicy !== "skip") ||
    (data.startsAt !== undefined && data.startsAt !== null);
  if (endRuleExplicit && effKind === "runAt") {
    throw new AppError(
      400,
      "VALIDATION",
      "run-once tasks take no end rules, startsAt or overlap policy",
    );
  }
  // 生效时区：仅 cron 调度有意义；切到 interval/runAt 时归位默认，避免过期值误导
  let timezoneToStore: string | undefined;
  // nextRunAt 重算触发条件：只含影响下次时刻的 key（maxRuns/overlapPolicy 不影响时刻，
  // 单独出现不重算——否则 interval 任务改个 maxRuns 会把下次 tick 推后到 now+N）。
  const policyTouched =
    scheduleTouched ||
    "timezone" in data ||
    "startsAt" in data ||
    "skipHolidays" in data ||
    "holidayPolicy" in data ||
    "endsAt" in data;
  if (policyTouched) {
    if (
      data.timezone !== undefined &&
      data.timezone !== null &&
      effKind !== "cron" &&
      effKind !== "runAt"
    ) {
      throw new AppError(
        400,
        "VALIDATION",
        "timezone is only meaningful with cron or runAt (fixed intervals carry no wall-clock)",
      );
    }
    const effSkipHolidays =
      data.skipHolidays !== undefined ? data.skipHolidays : existing.skipHolidays;
    if (effSkipHolidays && !isHolidayConfigured()) {
      throw new AppError(400, "VALIDATION", "holiday API not configured (HOLIDAY_API_URL/APP_KEY)");
    }
    const effTimezone =
      data.timezone !== undefined ? (data.timezone ?? DEFAULT_TIMEZONE) : existing.timezone;
    timezoneToStore = effKind === "cron" || effKind === "runAt" ? effTimezone : DEFAULT_TIMEZONE;
    const effStartsAt =
      data.startsAt !== undefined
        ? data.startsAt
          ? new Date(data.startsAt)
          : null
        : existing.startsAt;
    const effSchedule = {
      cron: (effCron ?? undefined) as string | undefined,
      scheduleIntervalSeconds: (effInterval ?? undefined) as number | undefined,
    };
    const effPolicy =
      data.holidayPolicy !== undefined ? data.holidayPolicy : existing.holidayPolicy;
    // 过去时刻的一次性任务不补跑（写时定夺）：runAt 是绝对时刻，配置时已过期即
    // 无未来执行点 → 落库停用态（no_future_schedule），worker 不再领取。
    const pastRunAt = effRunAt ? effRunAt.getTime() <= Date.now() : false;
    nextRunAt = pastRunAt
      ? null
      : effRunAt
        ? effRunAt
        : await applyHolidayPolicy(
            resolveFirstRun(effSchedule, effStartsAt, effTimezone, new Date()),
            {
              skipHolidays: effSkipHolidays,
              holidayPolicy: effPolicy,
              timezone: effTimezone,
              schedule: effSchedule,
            },
          );
    const effEndsAt =
      data.endsAt !== undefined ? (data.endsAt ? new Date(data.endsAt) : null) : existing.endsAt;
    // 时间校验放宽后的落库裁决（同 create：endsAt 优先于 no_future_schedule）：
    // 首跑已超 endsAt 窗口 或 调度算不出未来执行点 → 落库停用态（写时定夺），不再 400。
    if (pastRunAt) {
      settleStop = "no_future_schedule";
      nextRunAt = null;
    } else if (effEndsAt && nextRunAt && effEndsAt.getTime() <= nextRunAt.getTime()) {
      settleStop = "ends_at";
      nextRunAt = null;
    } else if (!nextRunAt && !effRunAt) {
      settleStop = effEndsAt ? "ends_at" : "no_future_schedule";
      nextRunAt = null;
    }
  }
  // 停用原因写时定夺：手动停用打 manual 戳；重启用清空（上次怎么停的不污染下一次）
  let stopFields: Prisma.TaskUpdateInput | undefined;
  if (data.enabled === false) {
    nextRunAt = null;
    // 手动停用：写时定夺停用原因（重启用/自动停用会覆盖或清空）
    stopFields = {
      disabledReason: "manual",
      disabledAt: new Date(),
      disabledBy: opts.actorTokenId ?? null,
    };
  } else if (data.enabled === true && existing.enabled === false) {
    // 重启用：同包带了新调度时复用上面已按生效值算出的 nextRunAt，
    // 否则按生效调度（含一次性时刻与时区，同包覆盖优先）重算；
    // 已过的一次性时刻不补跑（落库停用态 no_future_schedule，不复活）。
    // 注意：直接用既有值重算会覆盖同包新 runAt，导致 nextRunAt=旧时刻、
    // worker 秒级误跑旧时刻后重新自动停用（disabledAt 看似“没清空”）。
    if (nextRunAt === undefined) {
      const effCron = data.cron !== undefined ? data.cron : existing.cron;
      const effInterval =
        data.scheduleIntervalSeconds !== undefined
          ? data.scheduleIntervalSeconds
          : existing.scheduleIntervalSeconds;
      const effRunAt =
        data.runAt !== undefined ? (data.runAt ? new Date(data.runAt) : null) : existing.runAt;
      const effTimezone =
        data.timezone !== undefined ? (data.timezone ?? DEFAULT_TIMEZONE) : existing.timezone;
      const effStartsAt =
        data.startsAt !== undefined
          ? data.startsAt
            ? new Date(data.startsAt)
            : null
          : existing.startsAt;
      const effSkipHolidays =
        data.skipHolidays !== undefined ? data.skipHolidays : existing.skipHolidays;
      const effPolicy =
        data.holidayPolicy !== undefined ? data.holidayPolicy : existing.holidayPolicy;
      const reSchedule = {
        cron: (effCron ?? undefined) as string | undefined,
        scheduleIntervalSeconds: (effInterval ?? undefined) as number | undefined,
      };
      const reFirst = effRunAt
        ? effRunAt
        : resolveFirstRun(reSchedule, effStartsAt, effTimezone, new Date());
      // 过去时刻的一次性任务不补跑：重启用也不复活（落库停用态 no_future_schedule）。
      const rePastRunAt = effRunAt ? effRunAt.getTime() <= Date.now() : false;
      nextRunAt = rePastRunAt
        ? null
        : await applyHolidayPolicy(reFirst, {
            skipHolidays: effSkipHolidays,
            holidayPolicy: effPolicy,
            timezone: effTimezone,
            schedule: reSchedule,
          });
      if (rePastRunAt) {
        settleStop = settleStop ?? "no_future_schedule";
      } else if (!nextRunAt && !effRunAt) {
        // 重复调度算不出下次（cron 年份过期等）：允许编辑，但落库为停用态（写时定夺）。
        // 该路径 policyTouched 必为 false（否则上面已算好 nextRunAt），endsAt 取既有值。
        settleStop = settleStop ?? (existing.endsAt ? "ends_at" : "no_future_schedule");
      }
    }
    // 重启用 fail-fast：有问题的复活直接 400，不进“启用又立刻死”循环。
    // 判的是转换后账本（重置/同包新规则/类型切换都已折入），与创建校验同口径：
    // 转一次任务时 maxRuns/endsAt 本次即被清空（检查无意义）；类型切换时 consumedRuns
    // 归零（新 regime 从 0 起算），不得拿旧账本拦复活。
    const postSwitchMaxRuns = effKind === "runAt" && policyTouched ? null : effectiveMaxRuns;
    const postSwitchEndsAt = effKind === "runAt" && policyTouched ? null : effectiveEndsAt;
    const postSwitchConsumed = kindSwitched ? 0 : effectiveConsumed;
    if (postSwitchMaxRuns != null && postSwitchConsumed >= postSwitchMaxRuns) {
      throw new AppError(
        400,
        "VALIDATION",
        `quota exhausted (consumed ${postSwitchConsumed}/${postSwitchMaxRuns}): raise maxRuns or reset quota first`,
      );
    }
    if (postSwitchEndsAt && nextRunAt && postSwitchEndsAt.getTime() <= nextRunAt.getTime()) {
      settleStop = settleStop ?? "ends_at";
      nextRunAt = null;
    }
    // 重启用清空停用原因三字段
    stopFields = { disabledReason: null, disabledAt: null, disabledBy: null };
  } else if (data.enabled === true) {
    // 已启用任务显式传 enabled:true：调度变更由上面的 policyTouched 分支处理，
    // 这里只保证不残留停用戳（顺手修复历史脏数据）。
    stopFields = { disabledReason: null, disabledAt: null, disabledBy: null };
  }
  // settle 覆盖：本轮判定调度无可用未来触发点 → 覆盖 enabled/nextRunAt，
  // 以停用态落库（写时定夺停用原因——用户同包传 enabled:true 也不复活，先修配置再启用；
  // 显式 enabled:false 已落 manual 戳且同样停用，保留用户意图不覆盖）。
  const enabledToStore = settleStop ? false : data.enabled;
  if (settleStop && data.enabled !== false) {
    nextRunAt = null;
    stopFields = {
      disabledReason: settleStop,
      disabledAt: new Date(),
      disabledBy: opts.actorTokenId ?? null,
    };
  }

  const row = await updateTaskWithVersion(
    tenantId,
    id,
    {
      ...(data.name !== undefined && { name: data.name }),
      // 调度字段必须随更新落库，否则只重算 next_run_at、cron 列不变（编辑 cron 不生效）；
      // 传入新调度会清掉其它调度字段（DTO 已保证三选一），防止 cron/interval/runAt 并存
      ...(data.cron !== undefined && {
        cron: data.cron,
        ...(typeof data.cron === "string" ? { scheduleIntervalSeconds: null, runAt: null } : {}),
      }),
      ...(data.scheduleIntervalSeconds !== undefined && {
        scheduleIntervalSeconds: data.scheduleIntervalSeconds,
        ...(typeof data.scheduleIntervalSeconds === "number" ? { cron: null, runAt: null } : {}),
      }),
      ...(data.runAt !== undefined && {
        runAt: data.runAt ? new Date(data.runAt) : null,
        ...(typeof data.runAt === "string" ? { cron: null, scheduleIntervalSeconds: null } : {}),
      }),
      ...(timezoneToStore !== undefined && { timezone: timezoneToStore }),
      ...(data.retryDelayMs !== undefined && { retryDelayMs: data.retryDelayMs }),
      ...(data.overlapPolicy !== undefined && { overlapPolicy: data.overlapPolicy }),
      ...(data.endsAt !== undefined && {
        endsAt: data.endsAt ? new Date(data.endsAt) : null,
      }),
      ...(data.maxRuns !== undefined && { maxRuns: data.maxRuns }),
      ...(data.startsAt !== undefined && {
        startsAt: data.startsAt ? new Date(data.startsAt) : null,
      }),
      // 转成一次任务：重复调度专属字段（endsAt/maxRuns/startsAt/overlapPolicy）不许残留
      // （补丁显式非空值已在上面 400；缺席/null 一律归位，避免“一次任务带结束规则”
      // 的非法行）。skipHolidays 系一次任务允许的，予以保留。仅调度相关补丁才写，
      // 纯改名之类的补丁不碰这些列。
      ...(effKind === "runAt" && policyTouched
        ? { endsAt: null, maxRuns: null, startsAt: null, overlapPolicy: "skip" }
        : {}),
      ...(data.skipHolidays !== undefined && { skipHolidays: data.skipHolidays }),
      ...(data.holidayPolicy !== undefined && { holidayPolicy: data.holidayPolicy }),
      ...(data.taskType !== undefined && { taskType: data.taskType }),
      ...(payloadUpdate !== undefined && { payload: payloadUpdate }),
      ...(secretsUpdate !== undefined && {
        payloadSecrets: secretsUpdate ? new Uint8Array(secretsUpdate) : null,
      }),
      ...(enabledToStore !== undefined && { enabled: enabledToStore }),
      ...(stopFields ?? {}),
      // 配额清零与其它写入同一语句（version 谓词），原子提交
      ...(resettingQuota && { consumedRuns: 0 }),
      // 类型切换：配额账本归属旧调度 regime，consumedRuns 归零（新 regime 从 0 起算；
      // 同类型编辑不断账）。与其它写入同一语句原子提交；这是转换副作用，无需停用态。
      //（kindSwitched 蕴含 policyTouched：切换必带调度 key）
      ...(kindSwitched ? { consumedRuns: 0 } : {}),
      ...(data.maxAttempts !== undefined && { maxAttempts: data.maxAttempts }),
      ...(data.retryUnknownResult !== undefined && { retryUnknownResult: data.retryUnknownResult }),
      ...(data.misfirePolicy !== undefined && { misfirePolicy: data.misfirePolicy }),
      ...(data.misfireGraceMs !== undefined && { misfireGraceMs: data.misfireGraceMs }),
      ...(data.priority !== undefined && { priority: data.priority }),
      ...(data.concurrencyLimit !== undefined && { concurrencyLimit: data.concurrencyLimit }),
      ...(data.businessGroup !== undefined && { businessGroup: data.businessGroup }),
      ...(data.timeoutMs !== undefined && { timeoutMs: data.timeoutMs }),
      ...(data.callbackTimeoutMs !== undefined || effectiveType !== "http"
        ? { callbackTimeoutMs: data.callbackTimeoutMs ?? null } : {}),
      ...(data.recipients !== undefined && {
        recipients: data.recipients as Prisma.InputJsonValue,
      }),
      ...(data.notifyOn !== undefined && { notifyOn: data.notifyOn as Prisma.InputJsonValue }),
      // Webhook V3：固定密钥签名，更新 url 时同步清掉历史 per-task 密钥快照列
      ...(data.webhookUrl !== undefined && {
        webhookUrl: data.webhookUrl,
        webhookSecret: null,
      }),
      ...(data.emailSubjectTemplate !== undefined && {
        emailSubjectTemplate: data.emailSubjectTemplate,
      }),
      ...(data.emailBodyTemplate !== undefined && {
        emailBodyTemplate: data.emailBodyTemplate,
      }),
      ...(data.emailSubjectTemplateFailed !== undefined && {
        emailSubjectTemplateFailed: data.emailSubjectTemplateFailed,
      }),
      ...(data.emailBodyTemplateFailed !== undefined && {
        emailBodyTemplateFailed: data.emailBodyTemplateFailed,
      }),
      ...(data.emailAttachmentUrlTemplate !== undefined && {
        emailAttachmentUrlTemplate: data.emailAttachmentUrlTemplate,
      }),
      ...(data.systemUserId !== undefined && {
        systemUserId: data.systemUserId || null,
      }),
      ...(nextRunAt !== undefined && { nextRunAt }),
    },
    data.version,
    {
      action: data.enabled === true && !existing.enabled
        ? "resume"
        : data.enabled === false && existing.enabled ? "pause" : "update",
      actorId: opts.actorTokenId ?? null,
      rollbackFrom: opts.rollbackFrom,
      reset: resettingQuota,
    },
  );
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  if (resettingQuota) {
    // 配额重置审计（对齐 sign secret 轮换口径）；consumed_before 是读时快照，
    // 读-写间隙的在途 +1 只影响这个数字，不影响正确性（见上）。
    logger.warn(
      {
        task_id: id,
        actor: opts.actorTokenId ?? null,
        consumed_before: Number(existing.consumedRuns ?? 0),
      },
      "quota reset",
    );
  }
  if (kindSwitched && !resettingQuota) {
    // 类型切换附带的账本归零（转换副作用，非显式重置）：记 info 供运维追溯，
    // 避免“配额怎么自己变 0 了”的疑惑；显式重置已在上面记过 warn，不重复。
    logger.info(
      {
        task_id: id,
        actor: opts.actorTokenId ?? null,
        consumed_before: Number(existing.consumedRuns ?? 0),
        schedule_to: effKind,
      },
      "quota reset on schedule-type switch",
    );
  }
  return { ...toView(row), upcoming: await safeUpcomingForRow(row) };
}

export async function rollback(tenantId: string, id: string, version: number, target: number, actorTokenId: string) {
  if (target >= version) throw new AppError(409, "CONFLICT", "只能回滚到更早的版本");
  const config = await readVersion(tenantId, id, target);
  return update(tenantId, id, { ...config, version }, { actorTokenId, rollbackFrom: target });
}

export async function remove(tenantId: string, id: string, actorId: string | null = null): Promise<void> {
  // 硬删除（v1）：同一事务内先清 outbox/执行，避免 FK（run_id→execution、task_id）冲突；
  // 归档表无 FK，顺手按 taskId 清掉（webhook 归档有 taskId 列，无需 join）。
  const result = await prisma.$transaction(async (tx) => {
    // 归属前置 + 行锁：跨租户直接 404；并发领取（task UPDATE 拿行锁）在此排队，
    // 提交通后按新状态收敛——不静默删在飞执行。
    const locked = (await tx.$queryRawUnsafe(
      `SELECT id FROM task WHERE id = ? AND tenant_id = ? FOR UPDATE`,
      id,
      tenantId,
    )) as Array<{ id: string }>;
    if (locked.length === 0) {
      throw new AppError(404, "NOT_FOUND", "task not found");
    }
    // Serialize deletion with pending -> running gates, which lock execution
    // rows. Works with or without a physical task_execution -> task FK.
    await tx.$queryRawUnsafe("SELECT id FROM task_execution WHERE task_id = ? FOR UPDATE", id);
    // 在飞守卫：有效租约（定时在跑）或 running 执行行（带外 manual 无租约）→ 409，先停后删
    const [live, flying, queued] = await Promise.all([
      tx.task.findFirst({ where: { id, tenantId }, select: { claimedUntil: true } }),
      tx.taskExecution.findFirst({ where: { taskId: id, status: { in: ["pending", "running", "waiting_callback"] } }, select: { id: true } }),
      tx.taskRun.findFirst({ where: { taskId: id, finishedAt: null }, select: { id: true } }),
    ]);
    if ((live?.claimedUntil && live.claimedUntil.getTime() > Date.now()) || flying || queued) {
      throw new AppError(409, "CONFLICT", "task has pending or running executions; cancel pending work or wait for completion");
    }
    const executions = await tx.taskExecution.findMany({
      where: { taskId: id },
      select: { id: true },
    });
    // Explicit child cleanup supports both physical FKs and application-managed relations.
    await tx.emailLog.deleteMany({ where: { runId: { in: executions.map((e) => e.id) } } });
    await tx.webhookDelivery.deleteMany({
      where: { OR: [{ taskId: id }, { runId: { in: executions.map((e) => e.id) } }] },
    });
    await tx.$executeRawUnsafe(`DELETE FROM email_log_archive WHERE task_id = ?`, id);
    await tx.$executeRawUnsafe(`DELETE FROM webhook_delivery_archive WHERE task_id = ?`, id);
    await tx.$executeRawUnsafe(`DELETE FROM task_execution_archive WHERE task_id = ?`, id);
    await tx.taskExecution.deleteMany({ where: { taskId: id } });
    await tx.taskRun.deleteMany({ where: { taskId: id, tenantId } });
    await tx.taskSchedule.deleteMany({ where: { taskId: id, tenantId } });
    await recordAction(tx, tenantId, id, actorId, "delete");
    await tx.taskAudit.updateMany({ where: { tenantId, taskId: id }, data: { snapshot: null } });
    return tx.task.deleteMany({ where: { id, tenantId } });
  });
  if (result.count === 0) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
}

/** run-now 短窗去重：N 秒内同任务已有 manual 未终态行 → 直接复用（防双击/网关重试双执行）。 */
const RUN_NOW_DEDUP_MS = 10_000;

/** Cancel queued work explicitly; pausing the schedule deliberately does not do this. */
export async function cancelPendingExecutions(tenantId: string, taskId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      "SELECT id FROM task WHERE id = ? AND tenant_id = ? FOR UPDATE", taskId, tenantId,
    );
    if (!locked.length) throw new AppError(404, "NOT_FOUND", "task not found");
    await tx.$queryRawUnsafe("SELECT id FROM task_execution WHERE task_id = ? AND status = 'pending' FOR UPDATE", taskId);
    let refund = await tx.taskExecution.count({ where: {
      taskId, status: "pending", attempt: 1, trigger: { not: "manual" },
    } });
    const waiting = { taskId, tenantId, status: { in: ["ready", "retry_wait"] } };
    refund += await tx.taskRun.count({ where: { ...waiting, trigger: { not: "manual" }, attempt: 1 } });
    const waitingRuns = await tx.taskRun.updateMany({ where: waiting, data: { status: "skipped", finishedAt: new Date() } });
    const pending = await tx.taskExecution.findMany({
      where: { taskId, status: "pending", runId: { not: null } }, select: { runId: true },
    });
    const claimed = await tx.taskRun.updateMany({
      where: { taskId, tenantId, status: "running", id: { in: pending.map((e) => e.runId!) } },
      data: { status: "skipped", finishedAt: new Date(), claimToken: null },
    });
    const changed = await tx.taskExecution.updateMany({ where: { taskId, status: "pending" }, data: {
      status: "skipped", finishedAt: new Date(), claimToken: null, claimExpiresAt: null,
      error: { class: "cancelled", message: "pending execution cancelled by operator" },
    } });
    if (refund) await tx.task.update({ where: { id: taskId }, data: { consumedRuns: { decrement: refund } } });
    if (refund) await syncDefaultSchedules(tx, [taskId]);
    return changed.count + waitingRuns.count + claimed.count - pending.length;
  });
}

/** run-now：创建一次 manual 执行（绕过调度立即入队）。 */
export async function runTaskNow(tenantId: string, taskId: string,
  replay?: { executionId: string; mode: "original" | "latest" }, actor: string | null = null) {
  return prisma.$transaction(async (tx) => {
  // Serialize read-and-create with other manual clicks and the delete guard.
  const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    "SELECT id FROM task WHERE id = ? AND tenant_id = ? FOR UPDATE", taskId, tenantId,
  );
  if (locked.length === 0) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  // 去重：已有 pending（还没开跑，重复点单毫无意义）→ 直接复用，不限龄；
  // 已在跑且是 N 秒内建的（双击/重试）→ 复用；跑了很久的在途 + 新点击 → 视为刻意并跑，建新行。
  let original: Uint8Array | null = null;
  const replayKey = replay && "replay:" + replay.executionId;
  if (replay) {
    const source = await tx.taskExecution.findFirst({
      where: { id: replay.executionId, taskId },
      select: { status: true, trigger: true, runId: true, logicalRunId: true, attempt: true, executionSnapshot: true },
    });
    if (!source) throw new AppError(404, "NOT_FOUND", "找不到原执行");
    const missed = source.status === "skipped" && source.trigger === "missed";
    if (!missed && !["failed","dead","timeout"].includes(source.status)) {
      throw new AppError(409, "CONFLICT", "仅可重跑已确认失败或漏执行的记录");
    }
    const run = source.runId && await tx.taskRun.findFirst({
      where: { id: source.runId, tenantId, taskId }, select: { status: true },
    });
    if ((source.runId && (!run || !["failed","dead","timeout"].includes(run.status))) ||
        await tx.taskExecution.findFirst({ where: {
          taskId, logicalRunId: source.logicalRunId ?? replay.executionId, attempt: { gt: source.attempt },
        }, select: { id: true } })) {
      throw new AppError(409, "CONFLICT", "仅可重跑已结束的最后一次尝试");
    }
    if (replay.mode === "original") {
      if (!source.executionSnapshot) throw new AppError(409, "CONFLICT", "原配置快照不可用");
      original = source.executionSnapshot;
    }
    if (await tx.taskExecution.findUnique({ where: { idempotencyKey: replayKey }, select: { id: true } })) {
      throw new AppError(409, "CONFLICT", "该执行已提交重跑，请查看新的执行记录");
    }
  }
  const recent = !replay && await tx.taskExecution.findFirst({
    where: {
      taskId,
      trigger: "manual",
      OR: [
        { status: "pending" },
        { status: "waiting_callback" },
        { status: "running", createdAt: { gt: new Date(Date.now() - RUN_NOW_DEDUP_MS) } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });
  if (recent) {
    logger.info(
      { task_id: taskId, execution_id: recent.id, status: recent.status },
      "run-now deduped: reusing recent manual execution",
    );
    return recent;
  }
  const [clock] = await tx.$queryRaw<{ now: Date; queued: number }[]>`
    SELECT NOW(3) AS now, run_queue_enabled AS queued FROM tenant WHERE id=${tenantId}`;
  if (!clock) throw new AppError(404, "NOT_FOUND", "tenant not found");
  const now = clock.now;
  const idempotencyKey = replayKey ?? `${taskId}:${now.toISOString()}`;
  const retry = !replay && await tx.taskRun.findFirst({
    where: { taskId, trigger: "manual", status: "retry_wait" }, select: { id: true },
  });
  if (retry) {
    const previous = await tx.taskExecution.findFirst({ where: { runId: retry.id }, orderBy: { attempt: "desc" } });
    if (previous) return { ...previous, status: "pending" as const };
  }
  const task = await tx.task.findUniqueOrThrow({ where: { id: taskId } });
  const aliases = await loadFieldAliasesForTokens([task.ownerTokenId], tx);
  const definition = original ? restoreExecution(original, taskId, tenantId) : {
    id: task.id, version: task.version, tenantId, taskName: task.name, taskType: task.taskType,
    payload: task.payload as Record<string, unknown>, payloadSecrets: task.payloadSecrets,
    timeoutMs: task.timeoutMs, maxAttempts: task.maxAttempts, retryDelayMs: task.retryDelayMs,
    callbackTimeoutMs: task.callbackTimeoutMs,
    retryUnknownResult: task.retryUnknownResult,
    recipients: task.recipients as string[], notifyOn: task.notifyOn as string[],
    webhookUrl: task.webhookUrl, webhookSecret: task.webhookSecret, execSignSecret: task.execSignSecret,
    systemUserId: task.systemUserId, fieldAliases: aliases.get(task.ownerTokenId) ?? [],
    emailSubjectTemplate: task.emailSubjectTemplate, emailBodyTemplate: task.emailBodyTemplate,
    emailSubjectTemplateFailed: task.emailSubjectTemplateFailed, emailBodyTemplateFailed: task.emailBodyTemplateFailed,
    emailAttachmentUrlTemplate: task.emailAttachmentUrlTemplate,
  };
  const executionSnapshot = freezeExecution(definition);
  const run = clock.queued ? await tx.taskRun.create({
    data: {
      tenantId, taskId, runKey: idempotencyKey + ":manual", trigger: "manual",
      scheduledAt: now, nextAttemptAt: now, executionSnapshot, downstreamHost: downstreamHost(definition),
    },
    select: { id: true },
  }) : null;
  try {
    const execution = await tx.taskExecution.create({
      data: {
        taskId,
        idempotencyKey,
        scheduledAt: now,
        attempt: 1,
        trigger: "manual",
        status: "pending",
        systemUserId: definition.systemUserId,
        executionSnapshot,
        runId: run?.id,
        logicalRunId: run?.id,
        notifySnapshot: buildNotifyConfigSnapshot(definition) as unknown as Prisma.InputJsonValue,
      },
    });
    await recordAction(tx, tenantId, taskId, actor, replay ? "replay_" + replay.mode : "manual", execution.id);
    return execution;
  } catch (error) {
    // 同一毫秒重复触发 → 幂等返回既有执行
    if (!run && (error as { code?: string }).code === "P2002") {
      const existing = await tx.taskExecution.findUnique({
        where: { idempotencyKey },
      });
      if (existing) {
        return existing;
      }
    }
    throw error;
  }
  });
}

/**
 * 密钥交接读取（供接收方验签）：仅 api-token + 租户隔离（跨租户 404，不泄露存在性）。
 * 读到明文即记审计；CRUD 永远不返回密钥的铁律不变。
 */
export async function getSignSecrets(
  tenantId: string,
  id: string,
): Promise<{ taskId: string; webhookSecret: string | null; execSignSecret: string | null }> {
  const row = await prisma.task.findFirst({
    where: { id, tenantId },
    select: { id: true, webhookSecret: true, execSignSecret: true },
  });
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  logger.info({ task_id: id }, "sign secrets viewed");
  return {
    taskId: row.id,
    // Webhook V3：固定密钥签名，per-task webhookSecret 已退场，恒返回 null
    webhookSecret: null,
    execSignSecret: row.execSignSecret ? decryptSecret(new Uint8Array(row.execSignSecret)) : null,
  };
}

/**
 * 密钥轮换：生成新密钥并明文返回一次；在途 outbox 快照行照旧（只影响之后入 outbox 的）。
 * 轮换必须跟接收方约同一分钟操作，否则窗口期内对方验签 401。
 */
export async function rotateSignSecret(
  tenantId: string,
  id: string,
  key: "webhookSecret" | "execSignSecret",
): Promise<{ taskId: string; key: string; secret: string }> {
  const existing = await prisma.task.findFirst({ where: { id, tenantId } });
  if (!existing) {
    throw new AppError(404, "NOT_FOUND", "task not found");
  }
  // Webhook V3：per-task webhookSecret 已退场（固定密钥签名），直接拒绝轮换
  if (key === "webhookSecret") {
    throw new AppError(400, "VALIDATION", "webhookSecret retired, webhook uses fixed signing secret");
  }
  if (key === "execSignSecret" && existing.taskType !== "http") {
    throw new AppError(400, "VALIDATION", "only http tasks carry an exec sign secret");
  }
  const secret = generateWebhookSecret();
  const encrypted = new Uint8Array(encryptSecret(secret));
  await updateTaskWithVersion(tenantId, id, { execSignSecret: encrypted }, existing.version);
  logger.warn({ task_id: id, key }, "sign secret rotated");
  return { taskId: id, key, secret };
}
