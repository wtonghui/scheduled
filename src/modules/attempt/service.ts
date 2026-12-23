import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { withTimeout } from "@/lib/concurrency";
import { config } from "@/lib/config";
import { toBeijingIso } from "@/lib/datetime";
import { prisma } from "@/lib/db";
import { HttpError, TimeoutError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { lockTask } from "@/lib/relations";
import { syncDefaultSchedules } from "@/modules/schedule/repository";
import {
  deadLetterTotal,
  attemptsStarted,
  taskStartLag,
  taskAttemptsTotal,
  taskDurationMs,
  taskInFlight,
  taskRunsTotal,
} from "@/lib/metrics";
import { classifyError, computeRetryDelayMs, maxExecutionLifetimeMs } from "@/lib/retry";
import {
  type NotifyContext,
  type PreparedOutbox,
  type RunSummary,
  buildNotifySnapshot,
  notificationExpectation,
  prepareNotificationOutbox,
  writePreparedOutbox,
} from "@/modules/notification/service";
import {
  buildEventPayload,
  buildWebhookPayload,
  executionEventId,
} from "@/modules/webhook/service";
import { Prisma } from "@prisma/client";
import { type TaskExecutorInput, getExecutor } from "@/executors/registry";
import { type RunTaskDefinition, freezeExecution, restoreExecution } from "@/modules/run/snapshot";
import { finishRun, handoffLease, type RunClaim } from "@/modules/run/lifecycle";

/**
 * 执行生命周期（data-model.md 状态转移、FR-006/FR-007）。
 * 每次重试 = 新执行行（attempt 递增）；幂等键含 attempt 防重复领取。
 * 成功 → succeeded；可重试耗尽 → dead；永久错误 → failed。
 * 终态在**同一事务**写入 email_log / webhook_delivery outbox（FR-008/FR-016）。
 */

export interface RunOutcome {
  executionId: string;
  status: "succeeded" | "failed" | "timeout" | "dead" | "interrupted" | "retry_wait" | "waiting_callback";
}

/**
 * 终态持久化失败：副作用（HTTP）已发生、终态意图明确，但落库失败。
 * 外层 catch 识别后只告警、不进业务重试/改判；行保持 running，交对账收敛。
 */
export class FinalizePersistError extends Error {
  readonly executionId: string;
  readonly causeCode?: string;
  constructor(executionId: string, cause: unknown) {
    super(
      `finalize persistence failed for execution ${executionId}: ${(cause as Error)?.message ?? String(cause)}`,
    );
    this.name = "FinalizePersistError";
    this.executionId = executionId;
    this.causeCode = (cause as { code?: string })?.code;
  }
}

async function createExecution(
  task: RunTaskDefinition,
  idempotencyKey: string,
  scheduledAt: Date,
  attempt: number,
  trigger: "scheduled" | "manual",
) {
  const { id: taskId, systemUserId } = task;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockTask(tx, taskId, task.tenantId);
      const created = await tx.taskExecution.create({
        data: {
          taskId,
          idempotencyKey,
          scheduledAt,
          attempt,
          trigger,
          status: "pending",
          executionSnapshot: freezeExecution(task),
          ...(systemUserId ? { systemUserId } : {}),
        },
      });
      // 配额计数（retention 设计）：attempt=1 的 scheduled 创建即占配额（manual 永不占；
      // queued 走 claim 排队分支另计）。只在真实创建时 +1，P2002 复用不加。
      // 单语句原子增，多 pod 不丢数；归档搬运动它（计数含已归档，配额永不复活）。
      if (attempt === 1 && trigger === "scheduled") {
        await tx.task.update({
          where: { id: taskId },
          data: { consumedRuns: { increment: 1 } },
        });
        await syncDefaultSchedules(tx, [taskId]);
      }
      return created;
    });
  } catch (error) {
    // 并发重复领取 → 幂等复用既有行
    if ((error as { code?: string }).code === "P2002") {
      const existing = await prisma.taskExecution.findUnique({ where: { idempotencyKey } });
      if (existing) {
        return existing;
      }
    }
    throw error;
  }
}

/**
 * 业务成败判定（自动两段式，无需任务配置）：
 * HTTP 非 2xx 由执行器按原逻辑判失败；HTTP 2xx 且包体含 `code` 时，
 * 仅数字 200 算成功，其余（0、字符串 "200" 等）全算失败，`msg` 作失败原因。
 * 包体无 `code`（如 {ok:true}、纯文本）→ 成功，老行为不变。
 * 命中失败返回可展示的原因串，调用方按永久错（HttpError 422，不重试）处理。
 */
export function businessFailureMessage(executorResult: unknown): string | null {
  // 执行器返回值形如 { status, redirects, attempt, data }，data 即包体
  const body = (executorResult as { data?: unknown } | null | undefined)?.data;
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (!("code" in record)) {
    return null;
  }
  if (record.code === 200) {
    return null;
  }
  const msg = record.msg;
  if (typeof msg === "string" && msg.trim()) {
    return msg;
  }
  return `business code ${String(record.code)}`;
}

function serializeError(error: unknown): Prisma.InputJsonValue {
  const err = error as { message?: string; status?: number; code?: string } | null;
  return {
    class:
      error instanceof TimeoutError ? "timeout" : error instanceof HttpError ? "http" : "error",
    message: err?.message ?? String(error),
    ...(typeof err?.status === "number" ? { status: err.status } : {}),
    ...(typeof err?.code === "string" ? { code: err.code } : {}),
  };
}

interface FinalizeFields {
  status: "succeeded" | "failed" | "timeout" | "dead";
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  error?: Prisma.InputJsonValue;
}

/** 纯字符串 HTML 转义（降级通知用，不依赖任何渲染引擎）。 */
function escapeDegradedHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** webhook 兜底载荷（渲染/降级共用；时间格式化极端失败时裸字符串保 JSON 化）。 */
function degradedWebhook(
  notifyCtx: NotifyContext,
  summary: RunSummary,
  fields: FinalizeFields,
  errorMessage: string | null,
): PreparedOutbox["webhook"] {
  if (!notifyCtx.webhookUrl) {
    return undefined;
  }
  let payload: Prisma.InputJsonValue;
  try {
    payload = buildWebhookPayload({
      runId: summary.executionId,
      taskId: summary.taskId,
      taskName: summary.taskName,
      status: summary.status,
      scheduledAt: toBeijingIso(summary.scheduledAt),
      startedAt: summary.startedAt ? toBeijingIso(summary.startedAt) : null,
      finishedAt: toBeijingIso(fields.finishedAt),
      durationMs: fields.durationMs,
      nextRunAt: notifyCtx.nextRunAt ? toBeijingIso(notifyCtx.nextRunAt) : null,
      disabledReason: notifyCtx.disabledReason ?? null,
      enabled: notifyCtx.enabled ?? null,
      disabledAt: notifyCtx.disabledAt?.toISOString() ?? null,
      version: notifyCtx.version ?? null,
      degraded: true,
      ...(errorMessage ? { error: { message: errorMessage } } : {}),
    }) as Prisma.InputJsonValue;
  } catch {
    // 时间格式化极端失败时的最后底线：裸字符串载荷，总能 JSON 化
    payload = buildEventPayload({
      event: "execution.completed",
      eventId: executionEventId(String(summary.executionId)),
      occurredAt: new Date().toISOString(),
      runId: String(summary.executionId),
      taskId: String(summary.taskId),
      taskName: String(summary.taskName),
      status: null,
      nextRunAt: null,
      disabledReason: notifyCtx.disabledReason ?? null,
      result: {
        executionStatus: String(summary.status),
        scheduledAt: null,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        nextRunAt: null,
        disabledAt: null,
        data: null,
        enabled: notifyCtx.enabled ?? null,
        version: notifyCtx.version ?? null,
        disabledReason: notifyCtx.disabledReason ?? null,
        degraded: true,
      },
      ...(errorMessage ? { error: { message: String(errorMessage) } } : {}),
    });
  }
  return { url: notifyCtx.webhookUrl, payload };
}

/**
 * 降级通知（永不抛）：正常渲染链（React Email / 模板引擎）抛到外层时用它兜底，
 * 只做纯字符串拼接，保证“该发就有行”——“终态无 outbox”在代码上不可能发生。
 * 附件固定 null（只保到达，中继不下载）。
 */
export function buildDegradedOutbox(
  notifyCtx: NotifyContext,
  summary: RunSummary,
  fields: FinalizeFields,
  errorMessage: string | null,
  emailExpected: boolean,
  webhookExpected: boolean,
): PreparedOutbox {
  const out: PreparedOutbox = {};
  if (emailExpected) {
    out.email = degradedEmail(notifyCtx, summary, fields, errorMessage, {
      subjectSuffix: "失败（降级通知）",
      icon: "❌",
      footer: "说明：完整模板渲染失败，此为降级通知，详情请查执行记录。",
    });
  }
  if (webhookExpected) {
    out.webhook = degradedWebhook(notifyCtx, summary, fields, errorMessage);
  }
  return out;
}

interface DegradedWording {
  /** 邮件主题的后缀段（状态行沿用 fields.status 原文） */
  subjectSuffix: string;
  icon: string;
  footer: string;
}

/** 纯文本拼接的邮件体（降级通知用）。 */
function degradedEmail(
  notifyCtx: NotifyContext,
  summary: RunSummary,
  fields: FinalizeFields,
  errorMessage: string | null,
  wording: DegradedWording,
): PreparedOutbox["email"] {
  const ok = fields.status === "succeeded";
  const subject = `${wording.icon} [${String(summary.taskName)}] 执行${ok ? "成功" : "失败"}（${wording.subjectSuffix}）`;
  const lines = [
    `Task: ${String(summary.taskId)} (${String(notifyCtx.taskName)})`,
    `Run: ${String(summary.executionId)}`,
    `Status: ${String(fields.status)}`,
    `Scheduled: ${summary.scheduledAt.toISOString()}`,
    `Finished: ${fields.finishedAt.toISOString()}`,
    `Duration: ${String(fields.durationMs)}ms`,
    ...(errorMessage ? [`Error: ${errorMessage}`] : []),
    wording.footer,
  ];
  const text = lines.join("\n");
  const html = `<div>${lines.map((l) => escapeDegradedHtml(l)).join("<br>")}</div>`;
  return {
    toAddress: JSON.stringify(notifyCtx.recipients),
    subject,
    html,
    text,
    attachmentUrl: null,
  };
}

/** 终态更新 + 通知 outbox 同一事务（run_id 唯一幂等）。渲染在事务外，DB 瞬时冲突退避重试。
 * 行状态门：只有还在跑才落终态；被人抢先终结（对账/并发）则尊重对方 verdict，
 * 不写 outbox、不覆盖。@returns true=终态落库，false=竞输 */
export async function finalizeExecution(
  execution: RunClaim,
  fields: FinalizeFields,
  task: RunTaskDefinition,
  scheduledAt: Date,
  errorMessage: string | null,
  executorResult?: unknown,
  expected: "running" | "waiting_callback" = "running",
): Promise<boolean> {
  const executionId = execution.id;
  // 防御：缺省通知上下文（测试/手工构造定义时）→ 不通知、不报错
  const notifyCtx: NotifyContext = {
    tenantId: task.tenantId ?? "",
    taskId: task.id,
    taskName: task.taskName ?? task.id,
    recipients: task.recipients ?? [],
    notifyOn: task.notifyOn ?? [],
    webhookUrl: task.webhookUrl ?? null,
    webhookSecretBytes: task.webhookSecret ?? null,
    systemUserId: task.systemUserId ?? null,
    emailSubjectTemplate: task.emailSubjectTemplate ?? null,
    emailBodyTemplate: task.emailBodyTemplate ?? null,
    emailSubjectTemplateFailed: task.emailSubjectTemplateFailed ?? null,
    emailBodyTemplateFailed: task.emailBodyTemplateFailed ?? null,
    emailAttachmentUrlTemplate: task.emailAttachmentUrlTemplate ?? null,
    fieldAliases: task.fieldAliases ?? null,
  };
  const summary: RunSummary = {
    executionId,
    taskId: task.id,
    taskName: task.taskName,
    status: fields.status === "timeout" ? "failed" : fields.status,
    scheduledAt,
    startedAt: fields.startedAt,
    finishedAt: fields.finishedAt,
    durationMs: fields.durationMs,
    errorMessage: errorMessage ?? null,
    result: executorResult,
  };
  // 终态快照：领取时 next_run_at 已推进、停用原因已写入，读行即得下次触发与停用状态；
  // 读失败降级 null（只影响 webhook 的任务状态快照，绝不阻塞终态落库）
  const taskState = await prisma.task
    .findUnique({
      where: { id: task.id },
      select: {
        nextRunAt: true,
        disabledReason: true,
        enabled: true,
        disabledAt: true,
        version: true,
      },
    })
    .catch(() => null);
  notifyCtx.nextRunAt = taskState?.nextRunAt ?? null;
  notifyCtx.disabledReason = taskState?.disabledReason ?? null;
  notifyCtx.enabled = taskState?.enabled ?? null;
  notifyCtx.disabledAt = taskState?.disabledAt ?? null;
  notifyCtx.version = taskState?.version ?? null;
  // 终态意图冻结：按当时的 ctx + 结果判定这次该不该发（与 prepare 门控同口径），
  // 与任务事后改配置解耦，期望列同时当审计。
  const statusKey = fields.status === "succeeded" ? "succeeded" : "failed";
  const { emailExpected, webhookExpected } = notificationExpectation(
    notifyCtx,
    statusKey,
    executorResult,
  );
  const notifySnapshot = buildNotifySnapshot(
    notifyCtx,
    summary,
  ) as unknown as Prisma.InputJsonValue;
  // 事务外预渲染：CPU 活不持 DB 锁；正常渲染抛到外层时用纯字符串降级兜底
  // （永不抛），保证 emailExpected/webhookExpected=true 就一定有行——
  // “终态无 outbox”在代码上不可能发生（渲染失败走上面降级，DB 失败则事务回滚终态也不落）。
  let prepared: PreparedOutbox | null = null;
  try {
    prepared = await prepareNotificationOutbox(notifyCtx, summary);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, execution_id: executionId },
      "notification render failed, using degraded fallback",
    );
    prepared = buildDegradedOutbox(
      notifyCtx,
      summary,
      fields,
      errorMessage,
      emailExpected,
      webhookExpected,
    );
  }
  // 瞬时 DB 冲突（P2034/P2028）退避重试 3 次，防抖动丢终态
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const preparedSnapshot = prepared;
      const wrote = await prisma.$transaction(async (tx) => {
        await lockTask(tx, task.id, task.tenantId);
        if (expected === "waiting_callback") {
          const open = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM task_execution
            WHERE id=${executionId} AND status='waiting_callback' AND hard_deadline_at>NOW(3) FOR UPDATE`;
          if (!open.length) return false;
        }
        // 行状态门：还在跑才落终态；0 行=被人抢先终结，尊重对方 verdict，直接返回不写 outbox
        const hit = await tx.taskExecution.updateMany({
          where: { id: executionId, status: expected, claimToken: execution.claimToken },
          data: {
            status: fields.status,
            startedAt: fields.startedAt,
            finishedAt: fields.finishedAt,
            durationMs: fields.durationMs,
            ...(fields.error !== undefined ? { error: fields.error } : {}),
            emailExpected,
            webhookExpected,
            notifySnapshot,
          },
        });
        if (hit.count === 0) {
          return false;
        }
        await finishRun(tx, execution, fields.status, expected);
        if (expected === "waiting_callback" && !execution.runId && execution.claimToken) {
          await handoffLease(tx, task.id, execution.claimToken);
        }
        await tx.$executeRaw`UPDATE task SET consecutive_failures=
          IF(${fields.status}='succeeded',0,consecutive_failures+1) WHERE id=${task.id}`;
        try {
          await writePreparedOutbox(notifyCtx, summary, preparedSnapshot, tx);
        } catch (error) {
          if ((error as { code?: string }).code === "P2002") {
            return true;
          }
          throw error;
        }
        return true;
      });
      if (!wrote) {
        logger.warn(
          { execution_id: executionId },
          "finalize lost race: execution already closed, keeping existing verdict",
        );
      }
      return wrote;
    } catch (error) {
      const code = (error as { code?: string }).code;
      lastError = error;
      if ((code === "P2034" || code === "P2028") && attempt < 3) {
        await new Promise((r) => setTimeout(r, computeRetryDelayMs(200, attempt - 1)));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

/** 终态竞输兜底：读回真正的 verdict（行被删则按本意返回并告警）。 */
async function readCurrentOutcome(
  executionId: string,
  intended: RunOutcome["status"],
): Promise<RunOutcome> {
  const current = await prisma.taskExecution
    .findUnique({ where: { id: executionId } })
    .catch(() => null);
  const status = current?.status;
  if (
    status === "succeeded" ||
    status === "failed" ||
    status === "dead" ||
    status === "timeout" ||
    status === "interrupted"
  ) {
    return { executionId, status };
  }
  logger.warn(
    { execution_id: executionId },
    "execution row vanished after finalize race; reporting intended outcome",
  );
  return { executionId, status: intended };
}

export async function runTaskWithScheduledAt(
  definition: RunTaskDefinition,
  scheduledAt: Date,
  trigger: "scheduled" | "manual",
  opts: { executionId?: string; claimToken?: string; externalSignal?: AbortSignal; enqueuedAt?: Date } = {},
): Promise<RunOutcome> {
  const resumed = opts.executionId
    ? await prisma.taskExecution.findUniqueOrThrow({ where: { id: opts.executionId } })
    : null;
  if (resumed && resumed.taskId !== definition.id) throw new Error("execution task mismatch");
  const task = resumed?.executionSnapshot
    ? restoreExecution(resumed.executionSnapshot, definition.id, definition.tenantId)
    : definition;
  if (resumed && resumed.attempt > task.maxAttempts + 1) {
    const closed = await prisma.taskExecution.updateMany({
      where: { id: resumed.id, status: "pending", claimToken: opts.claimToken ?? null },
      data: {
        status: "interrupted", finishedAt: new Date(),
        error: { class: "retry_budget_changed", message: "retry exceeds available budget; verify prior result" },
      },
    });
    if (!closed.count) return readCurrentOutcome(resumed.id, "interrupted");
    return { executionId: resumed.id, status: "interrupted" };
  }
  const executor = getExecutor(task.taskType);
  const input: TaskExecutorInput = {
    task: {
      id: task.id,
      taskType: task.taskType,
      payload: task.payload,
      payloadSecrets: task.payloadSecrets,
      timeoutMs: task.timeoutMs,
      execSignSecret: task.execSignSecret ?? null,
      signingKeyFrozen: task.signingKeyFrozen,
    },
    attempt: 1,
    signal: new AbortController().signal,
  };

  let executionId = opts.executionId;
  let claimToken = opts.claimToken;
  // maxAttempts = 失败后的重试次数（初试之外，0=不重试）；总尝试 = maxAttempts + 1。
  for (let attempt = resumed?.attempt ?? 1; attempt <= task.maxAttempts + 1; attempt += 1) {
    const key = `${task.id}:${scheduledAt.toISOString()}:a${attempt}`;

    const execution = executionId
      ? await prisma.taskExecution.findUnique({ where: { id: executionId } })
      : await createExecution(task, key, scheduledAt, attempt, trigger);

    if (!execution) {
      throw new Error(`manual execution ${opts.executionId} not found`);
    }
    if (
      execution.status === "succeeded" ||
      execution.status === "failed" ||
      execution.status === "dead" ||
      execution.status === "timeout" ||
      execution.status === "interrupted" || execution.status === "waiting_callback"
    ) {
      // 幂等命中：复用既有终态（并发重复领取场景）
      return { executionId: execution.id, status: execution.status } as RunOutcome;
    }

    const startedAt = new Date();
    // 开跑门：pending/running 才开跑；被人抢先终结（对账）则尊重 verdict，不复活执行。
    // 同语句写 hard_deadline_at（DB 时钟 NOW(3)）：本 run 的生存期物理上界 + 余量。
    // 这是执行行自带的"不可能还活着"期限——对账只认超界判死（构造性零误杀），
    // 不再依赖租约失效/心跳掉拍这类代理证据。配置中途改动不影响在途判定（期限冻结于开跑时点）。
    const deadlineSec = Math.ceil(
      (maxExecutionLifetimeMs(task) + config.EXEC_OVERRUN_MARGIN_MS) / 1000,
    );
    // Only a pending row owned by this claim can start. Starting records the
    // timestamp in the same statement; a duplicate caller can never reopen it.
    const gateStatusPred = claimToken
      ? Prisma.sql`claim_token = ${claimToken} AND claim_expires_at > NOW(3)`
      : Prisma.sql`claim_token IS NULL`;
    const callbackToken = task.taskType === "http" && task.callbackTimeoutMs
      ? randomBytes(32).toString("hex") : undefined;
    const began = await prisma.$executeRaw(
      Prisma.sql`UPDATE task_execution SET status = 'running', started_at = NOW(3),
          callback_token_hash=${callbackToken ? createHash("sha256").update(callbackToken).digest("hex") : null},
          task_version = ${task.version ?? null},
          hard_deadline_at = DATE_ADD(NOW(3), INTERVAL ${deadlineSec} SECOND)
        WHERE id = ${execution.id} AND status = 'pending' AND ${gateStatusPred}`,
    );
    if (began === 0) {
      const current = await prisma.taskExecution.findUnique({ where: { id: execution.id } });
      const st = current?.status;
      if (
        st === "succeeded" ||
        st === "failed" ||
        st === "dead" ||
        st === "timeout" ||
        st === "interrupted" || st === "waiting_callback"
      ) {
        logger.warn(
          { execution_id: execution.id, status: st },
          "execution closed before start; respecting existing verdict",
        );
        return { executionId: execution.id, status: st };
      }
      if (st === "running") {
        if (current?.hardDeadlineAt) {
          const waitUntil =
            Date.now() + maxExecutionLifetimeMs(task) + config.EXEC_OVERRUN_MARGIN_MS;
          while (Date.now() < waitUntil && !opts.externalSignal?.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            const joined = await prisma.taskExecution.findUnique({ where: { id: execution.id } });
            if (
              joined &&
              ["succeeded", "failed", "dead", "timeout", "interrupted", "waiting_callback"].includes(joined.status)
            ) {
              return { executionId: joined.id, status: joined.status } as RunOutcome;
            }
          }
        }
        // 被别实例抢先翻 running（极端：本进程冻结越过补跑宽限）：让位不执行，
        // 终态由抢到方写。抛错走 runner 的 "failed without outcome" 告警通道，不伪造结果。
        logger.warn(
          { execution_id: execution.id },
          "execution claimed elsewhere before start; standing down without running",
        );
        throw new Error(
          `execution ${execution.id} claimed elsewhere before start; standing down (not double-running)`,
        );
      }
      throw new Error(`execution ${execution.id} vanished before start`);
    }

    attemptsStarted.inc({ kind: attempt > 1 ? "retry" : "first" });
    if (attempt === 1 && trigger === "scheduled") {
      const enqueued = (opts.enqueuedAt ?? execution.createdAt).getTime();
      const start = Date.now();
      taskStartLag.observe({ phase: "schedule_enqueue" }, Math.max(0, enqueued - scheduledAt.getTime()) / 1000);
      taskStartLag.observe({ phase: "enqueue_start" }, Math.max(0, start - enqueued) / 1000);
      taskStartLag.observe({ phase: "schedule_start" }, Math.max(0, start - scheduledAt.getTime()) / 1000);
    }
    taskInFlight.inc();
    try {
      // externalSignal 为进程级中止（如 shutdown 超时强杀）
      // 回调触发类型（sqleditor 约定）：重试 attempt（失败后重新执行）→ 3，
      // 否则 manual → 2，scheduled → 1
      const triggerType = attempt > 1 ? 3 : trigger === "manual" ? 2 : 1;
      const execResult = await withTimeout(
        (signal) => executor({
          ...input, attempt, signal, runId: execution.id, callbackToken,
          logicalRunId: execution.logicalRunId ?? execution.id, triggerType,
        }),
        task.timeoutMs,
        opts.externalSignal,
      );
      // 包体业务失败 → 按永久错处理（422 不重试，直接 failed + 失败通知；
      // message 即上游 msg 原文，进 errorMessage 做失败原因展示）
      const body = (execResult?.result as { data?: { jobId?: unknown } } | undefined)?.data;
      const jobId = body?.jobId;
      const accepted = callbackToken && typeof jobId === "string" && jobId.trim() && jobId.length <= 191;
      const businessFailure = businessFailureMessage(execResult?.result);
      if (businessFailure) {
        // 结果挂在 error 上带进 catch：失败邮件仍需内层 data（站内链接/执行时间）
        const err = new HttpError(422, businessFailure);
        (err as { executorResult?: unknown }).executorResult = execResult?.result;
        throw err;
      }
      // 终态落库失败 ≠ 业务失败：HTTP 已成功发出，绝不重调、绝不改判。
      if (callbackToken && task.callbackTimeoutMs) {
        if (!accepted) throw new MissingJobId("异步响应缺少有效 jobId，请核验下游结果");
        const micros = task.callbackTimeoutMs * 1000;
        try {
          await prisma.$transaction(async tx => {
            await lockTask(tx, task.id, task.tenantId);
            const hit = await tx.$executeRaw`UPDATE task_execution SET status='waiting_callback',
              callback_job_id=${jobId}, hard_deadline_at=DATE_ADD(NOW(3),INTERVAL ${micros} MICROSECOND),
              claim_expires_at=DATE_ADD(NOW(3),INTERVAL ${micros} MICROSECOND)
              WHERE id=${execution.id} AND status='running' AND claim_token <=> ${execution.claimToken}`;
            if (!hit) throw new Error("async claim changed");
            if (execution.runId) {
              const moved = await tx.$executeRaw`UPDATE task_run SET status='waiting_callback'
                WHERE id=${execution.runId} AND status='running' AND claim_token=${execution.claimToken}`;
              if (!moved) throw new Error("async run claim changed");
            } else if (execution.claimToken && trigger !== "manual") {
              await handoffLease(tx, task.id, execution.claimToken);
            }
          });
        } catch (error) {
          // 下游已接受，落库异常只允许对账，不得再次提交同一业务。
          throw new FinalizePersistError(execution.id, error);
        }
        return { executionId: execution.id, status: "waiting_callback" };
      }
      taskAttemptsTotal.inc({ status: "succeeded" });
      taskRunsTotal.inc({ status: "succeeded" });
      // finalize 内部已有 3 次退避；此处再给 3 轮长退避（DB 抖动窗口，P0-3 行状态门保证重调幂等）；
      // 仍失败 → FinalizePersistError，外层识别后只告警（行保持 running 交对账），不进业务重试。
      let wrote = false;
      let persistError: unknown = null;
      for (let extra = 0; extra < 3; extra += 1) {
        try {
          wrote = await finalizeExecution(
            execution,
            {
              status: "succeeded",
              startedAt,
              finishedAt: new Date(),
              durationMs: Date.now() - startedAt.getTime(),
            },
            task,
            scheduledAt,
            null,
            execResult?.result,
          );
          persistError = null;
          break;
        } catch (error) {
          persistError = error;
          logger.warn(
            { task_id: task.id, execution_id: execution.id, err: (error as Error).message },
            "terminal persist failed, extended retry",
          );
          await new Promise((r) => setTimeout(r, computeRetryDelayMs(1000, extra)));
        }
      }
      if (persistError) {
        throw new FinalizePersistError(execution.id, persistError);
      }
      logger.info(
        {
          task_id: task.id,
          execution_id: execution.id,
          attempt,
          status: "succeeded",
          duration_ms: Date.now() - startedAt.getTime(),
        },
        "task run finished",
      );
      if (!wrote) {
        // 终态竞输（对账抢先）：HTTP 明明成功，但 verdict 已归对账，认它
        return readCurrentOutcome(execution.id, "succeeded");
      }
      return { executionId: execution.id, status: "succeeded" };
    } catch (error) {
      // 终态持久化失败：副作用已发生，不得重调、不得改判；只告警，行保持 running 交对账收敛
      if (error instanceof FinalizePersistError) {
        logger.error(
          { task_id: task.id, execution_id: error.executionId, code: error.causeCode },
          "succeeded execution could not persist terminal state; NOT retrying business",
        );
        throw error;
      }
      const shutdown = opts.externalSignal?.aborted;
      const uncertain = task.retryUnknownResult === false && task.taskType === "http" &&
        !(error instanceof HttpError) && (classifyError(error) === "retryable" || error instanceof TypeError);
      if (shutdown || uncertain || error instanceof MissingJobId) {
        await prisma.$transaction(async (tx) => {
          await lockTask(tx, task.id, task.tenantId);
          const hit = await tx.taskExecution.updateMany({
            where: { id: execution.id, status: "running", claimToken: execution.claimToken },
            data: {
              status: "interrupted",
              finishedAt: new Date(),
              durationMs: Date.now() - startedAt.getTime(),
              callbackTokenHash: null,
              error: error instanceof MissingJobId ? { class: "missing_job_id", message: error.message } : {
                class: shutdown ? "shutdown" : "unknown_result",
                message: "request result unknown; verify downstream before retrying",
              },
              emailExpected: false,
              webhookExpected: false,
            },
          });
          if (hit.count) await finishRun(tx, execution, "interrupted");
        });
        taskRunsTotal.inc({ status: "interrupted" });
        logger.warn(
          { task_id: task.id, execution_id: execution.id },
          "execution interrupted; downstream result unknown",
        );
        return { executionId: execution.id, status: "interrupted" };
      }
      const finishedAt = new Date();
      const terminal = terminalStatusOf(error);
      const errorJson = serializeError(error);

      const verdict = classifyError(error);
      if (verdict === "permanent") {
        taskAttemptsTotal.inc({ status: "failed" });
        taskRunsTotal.inc({ status: "failed" });
        const wrotePerm = await finalizeExecution(
          execution,
          {
            status: terminal,
            startedAt,
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
            error: errorJson,
          },
          task,
          scheduledAt,
          (error as Error).message,
          (error as { executorResult?: unknown }).executorResult,
        );
        logger.warn(
          { task_id: task.id, attempt, err: (error as Error).message },
          "task failed permanently",
        );
        if (!wrotePerm) {
          return readCurrentOutcome(execution.id, "failed");
        }
        return { executionId: execution.id, status: "failed" };
      }

      if (attempt <= task.maxAttempts) {
        // 已用重试 = attempt - 1（初试不计）；还能重试 ⇔ 已用 < maxAttempts。
        // 封顶跟随基线：默认 base=1000 时 cap 仍 30000（老行为不变）；
        // 自定义基线（如 300000）不再被 30s 钳住。抖动（uniform 随机）保留。
        const retryBaseMs = task.retryDelayMs ?? 1000;
        const delayMs = computeRetryDelayMs(retryBaseMs, attempt - 1);
        logger.info({ task_id: task.id, attempt, delayMs }, "task attempt failed, will retry");
        taskAttemptsTotal.inc({ status: terminal });
        const nextToken = claimToken ?? randomUUID();
        const next = await prisma.$transaction(async (tx) => {
          await lockTask(tx, task.id, task.tenantId);
          const ended = await tx.taskExecution.updateMany({
            where: { id: execution.id, status: "running", claimToken: execution.claimToken },
            data: {
              status: terminal,
              startedAt,
              finishedAt,
              durationMs: finishedAt.getTime() - startedAt.getTime(),
              error: errorJson,
            },
          });
          if (ended.count === 0) throw new Error("execution closed before scheduling retry");
          if (execution.runId) {
            const moved = await tx.$executeRaw`UPDATE task_run SET status='retry_wait',
              next_attempt_at=DATE_ADD(NOW(3), INTERVAL ${Math.ceil(delayMs) * 1000} MICROSECOND),
              attempt=attempt+1, claim_token=NULL
              WHERE id=${execution.runId} AND status='running' AND attempt=${attempt}
                AND claim_token=${execution.claimToken}`;
            if (!moved) throw new Error("run claim changed before retry");
            return null;
          }
          const next = await tx.taskExecution.create({
            data: {
              taskId: task.id,
              logicalRunId: execution.logicalRunId ?? execution.id,
              idempotencyKey: `${execution.logicalRunId ?? execution.id}:a${attempt + 1}`,
              scheduledAt,
              attempt: attempt + 1,
              trigger: execution.trigger,
              status: "pending",
              systemUserId: task.systemUserId,
              claimToken: nextToken,
              claimWorker: execution.claimWorker,
              executionSnapshot: execution.executionSnapshot ?? freezeExecution(task),
              notifySnapshot: execution.notifySnapshot ?? Prisma.JsonNull,
            },
          });
          const waitMs = Math.ceil(delayMs);
          const reservationMs = waitMs + config.WORKER_LEASE_SECONDS * 1000;
          await tx.$executeRaw`UPDATE task_execution
            SET next_attempt_at = DATE_ADD(NOW(3), INTERVAL ${waitMs * 1000} MICROSECOND),
                claim_expires_at = DATE_ADD(NOW(3), INTERVAL ${reservationMs * 1000} MICROSECOND)
            WHERE id = ${next.id}`;
          return next;
        });
        if (!next) return { executionId: execution.id, status: "retry_wait" };
        executionId = next.id;
        claimToken = nextToken;
        await delay(delayMs, undefined, { signal: opts.externalSignal });
        continue;
      }

      // 重试耗尽 → 死信（终态事务写 outbox）
      taskAttemptsTotal.inc({ status: terminal });
      taskRunsTotal.inc({ status: "dead" });
      deadLetterTotal.inc({ task_id: task.id });
      const wroteDead = await finalizeExecution(
        execution,
        {
          status: "dead",
          startedAt,
          finishedAt,
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          error: errorJson,
        },
        task,
        scheduledAt,
        (error as Error).message,
      );
      logger.error(
        {
          task_id: task.id,
          attempt,
          retry_budget: task.maxAttempts,
          total_attempts: task.maxAttempts + 1,
          err: (error as Error).message,
        },
        "task dead-lettered after retry budget exhausted",
      );
      if (!wroteDead) {
        return readCurrentOutcome(execution.id, "dead");
      }
      return { executionId: execution.id, status: "dead" };
    } finally {
      taskInFlight.dec();
      taskDurationMs.observe(Date.now() - startedAt.getTime());
    }
  }

  throw new Error("unreachable: runTaskWithScheduledAt loop");
}

class MissingJobId extends Error {}

function terminalStatusOf(error: unknown): "failed" | "timeout" {
  if (error instanceof TimeoutError) {
    return "timeout";
  }
  return "failed";
}
