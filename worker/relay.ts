import { mergeFilenameExtension, sanitizeAttachmentFilename } from "../src/lib/attachment";
import { createPool } from "../src/lib/concurrency";
import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { perTenantShare, pickStart, rotatedOrder } from "../src/lib/fairness";
import { logger } from "../src/lib/logger";
import { emailFailedTotal, emailSentTotal } from "../src/lib/metrics";
import { classifyError, jitteredDelayMs } from "../src/lib/retry";
import { MAX_REDIRECTS, checkUrlForSsrf } from "../src/lib/ssrf";
import { type MailAttachment, getMailService } from "../src/mail/port";

/** 附件下载总超时（30s）：多跳转共用一把 abort，多跳不重置、不按跳叠加。 */
const ATTACHMENT_FETCH_TIMEOUT_MS = 30_000;

// 兼容旧名（tests/其他调用方）：清洗实现已在 src/lib/attachment.ts（渲染/中继同源）
export { sanitizeAttachmentFilename };

/**
 * 附件展示名：落库的 attachment_filename（上游 fileName 优先，缺扩展名已补）> URL 最后一段（兜底）。
 * 中继侧兜底再补一次扩展名（旧存量行/渲染期 URL 变化时也保证不缺后缀）。缺名交给清洗兜底。
 */
function attachmentDisplayName(preferred: string | null | undefined, url: string): string {
  if (preferred && preferred.trim() !== "") {
    return mergeFilenameExtension(preferred, url);
  }
  return sanitizeAttachmentFilename(url);
}

/**
 * 从 URL 下载附件（SSRF 检查 + 手动跟随跳转且逐跳复核 + 分级内联）。
 * 分级（D 方案）：inlineMaxBytes 以内进内存贴附件；超限/0（纯链接模式）直接回 null
 * 走正文链接（renderTaskEmail 保证正文带 URL，见 service.tsx）。失败一律吞错回 null
 * （邮件照发），不污染中继状态机。
 * 与 webhook-relay 的 postWebhook 同跳转策略，但失败语义为吞错回 null（不进重试）。
 */
export async function downloadAttachment(
  url: string,
  inlineMaxBytes = config.ATTACHMENT_INLINE_MAX_BYTES,
  /** 落库的 attachmentFileName（上游 fileName 解出）；null=回 URL 兜底。 */
  preferredFilename: string | null = null,
): Promise<MailAttachment | null> {
  if (inlineMaxBytes <= 0) {
    return null; // 纯链接模式：不下载，正文里的 <a href> 即入口
  }
  const ssrf = await checkUrlForSsrf(url);
  if (!ssrf.ok) {
    logger.warn({ url, reason: ssrf.reason }, "attachment url blocked by SSRF policy");
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTACHMENT_FETCH_TIMEOUT_MS);
  try {
    let current = url;
    for (let hop = 0; ; hop += 1) {
      let res: Response;
      try {
        res = await fetch(current, { redirect: "manual", signal: controller.signal });
      } catch (error) {
        logger.warn({ url: current, err: (error as Error).message }, "attachment download error");
        return null;
      }
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) {
        try {
          return await toAttachment(res, url, inlineMaxBytes, preferredFilename);
        } catch (error) {
          // 流式读超限/abort 等一律吞错回 null（邮件照发走链接），不进中继失败计数
          logger.warn(
            { url, err: (error as Error).message },
            "attachment read failed, sending without it",
          );
          return null;
        }
      }
      if (hop >= MAX_REDIRECTS) {
        logger.warn({ url, hops: hop + 1 }, "attachment too many redirects, skipping");
        return null;
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, current).toString();
      } catch {
        logger.warn({ url: current, location }, "attachment bad redirect location, skipping");
        return null;
      }
      const hopCheck = await checkUrlForSsrf(nextUrl);
      if (!hopCheck.ok) {
        logger.warn(
          { url: nextUrl, reason: hopCheck.reason },
          "attachment redirect blocked by SSRF policy",
        );
        return null;
      }
      current = nextUrl;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** 非跳转响应 → 附件（超内联上限/状态不合格回 null，走正文链接）。 */
async function toAttachment(
  res: Response,
  url: string,
  inlineMaxBytes: number,
  preferredFilename: string | null = null,
): Promise<MailAttachment | null> {
  if (!res.ok) {
    logger.warn({ url, status: res.status }, "attachment download failed");
    return null;
  }
  const contentLength = Number(res.headers.get("content-length") ?? 0);
  if (contentLength > inlineMaxBytes) {
    // 长度可信时连 body 都不读，直接走链接（省带宽省槽位）
    logger.warn({ url, contentLength, inlineMaxBytes }, "attachment over inline limit, link only");
    return null;
  }
  // 流式计数：不信任 content-length（谎报时 arrayBuffer 会先吃满内存再判超）
  const reader = res.body?.getReader();
  if (!reader) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > inlineMaxBytes) {
      await reader.cancel().catch(() => {});
      logger.warn({ url, received, inlineMaxBytes }, "attachment over inline limit, link only");
      return null;
    }
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks);
  const contentType = res.headers.get("content-type") ?? undefined;
  return { filename: attachmentDisplayName(preferredFilename, url), content: buf, contentType };
}

/** HEAD 只要头、不要体：fileUrl 的 content-length 门（比信上游 fileSize 靠谱）。 */
const ATTACHMENT_HEAD_TIMEOUT_MS = 10_000;

interface HeadAttachmentMeta {
  /** 跳转终点（SSRF 复核过的最终 URL，href 透给 nodemailer 用它，少一跳）。 */
  url: string;
  /** content-length 解析值；缺失/非法为 -1（调用方回退 GET 流式）。 */
  contentLength: number;
  contentType?: string;
}

/**
 * HEAD 探长度（手动跟跳转 + 逐跳 SSRF 复核，与 GET 同策略）。
 * 非 2xx / HEAD 被拒(405/501) / 无长度 → null（调用方回退 GET 流式判）。
 */
async function headAttachmentMeta(startUrl: string): Promise<HeadAttachmentMeta | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTACHMENT_HEAD_TIMEOUT_MS);
  try {
    let current = startUrl;
    for (let hop = 0; ; hop += 1) {
      let res: Response;
      try {
        res = await fetch(current, {
          method: "HEAD",
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        return null;
      }
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop >= MAX_REDIRECTS) {
          logger.warn({ url: startUrl }, "attachment HEAD too many redirects, skipping");
          return null;
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, current).toString();
        } catch {
          return null;
        }
        const hopCheck = await checkUrlForSsrf(nextUrl);
        if (!hopCheck.ok) {
          logger.warn(
            { url: nextUrl, reason: hopCheck.reason },
            "attachment HEAD redirect blocked by SSRF policy",
          );
          return null;
        }
        current = nextUrl;
        continue;
      }
      // HEAD 被拒或非 2xx：不断言失败，交给 GET 回退（部分对象存储禁 HEAD 但放 GET）
      if (!res.ok) {
        return null;
      }
      const rawLength = res.headers.get("content-length");
      const contentLength = rawLength == null ? -1 : Number(rawLength);
      return {
        url: current,
        contentLength: Number.isFinite(contentLength) ? contentLength : -1,
        contentType: res.headers.get("content-type") ?? undefined,
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 附件解析（href 优先）：
 * HEAD content-length 门 → 有值且<=上限直接回 href（nodemailer 发送时流式拉，
 * 不经 worker 内存）；超限回 null 走正文链接；无长度/HEAD 被拒回退 GET 下载成 Buffer。
 */
export async function resolveAttachment(
  url: string,
  inlineMaxBytes = config.ATTACHMENT_INLINE_MAX_BYTES,
  /** 落库的 attachmentFileName（上游 fileName 解出）；null=回 URL 兜底。 */
  preferredFilename: string | null = null,
): Promise<MailAttachment | null> {
  if (inlineMaxBytes <= 0) {
    return null; // 纯链接模式
  }
  const meta = await headAttachmentMeta(url);
  if (meta && meta.contentLength >= 0) {
    if (meta.contentLength > inlineMaxBytes) {
      // 长度可信且超限：连 body 都不碰，直接走链接（省带宽省槽位）
      logger.warn(
        { url, contentLength: meta.contentLength, inlineMaxBytes },
        "attachment over inline limit via HEAD, link only",
      );
      return null;
    }
    const hrefCheck = await checkUrlForSsrf(meta.url);
    if (!hrefCheck.ok) {
      logger.warn({ url: meta.url, reason: hrefCheck.reason }, "attachment href blocked by SSRF");
      return null;
    }
    return {
      filename: attachmentDisplayName(preferredFilename, meta.url),
      href: meta.url,
      ...(meta.contentType ? { contentType: meta.contentType } : {}),
    };
  }
  // 无长度/HEAD 被拒：回退 GET 流式（老 downloadAttachment，同 SSRF + 计数上限）
  return downloadAttachment(url, inlineMaxBytes, preferredFilename);
}

/**
 * 邮件中继（US3 独立测试场景）：轮询 email_log(pending) → MailService.send → 状态机。
 * 幂等：run_id UNIQUE（enqueue 侧）+ in_progress 乐观认领（本侧）。
 * payload 已持久化 html/text，不依赖任务行。
 * 认领后崩溃遗留的 in_progress（updatedAt 超过阈值）会被回收重投，避免静默丢失。
 */

/** in_progress 回收阈值：默认 10 分钟（OUTBOX_STALE_MS 可配），认领后超期未终态视为认领者已死。 */
const STALE_IN_PROGRESS_MS = config.OUTBOX_STALE_MS;

/** 中继并发（邮件池，RELAY_EMAIL_CONCURRENCY 可配）：SMTP 慢不拖 webhook。 */
const RELAY_CONCURRENCY = config.RELAY_EMAIL_CONCURRENCY;

/**
 * 公平取批（P1-3，多 pod 设计）：stale in_progress 优先（safety 通道，不受公平限制）；
 * 其余按租户 groupBy → 随机起点轮询 → 每家 ceil(剩余/家数) 条，租户内按 id FIFO。
 * 各 pod 独立算顺序（无共享状态、无时钟假设；单租户恒等于 FIFO 全取）；
 * 同起点冲突由认领（updateMany 条件更新）去重。语义是“租户内 FIFO”，非全局 FIFO。
 */
async function pickEmailBatch(limit: number, staleBefore: Date, now: Date) {
  const stale = await prisma.emailLog.findMany({
    where: {
      status: "in_progress",
      OR: [
        // 显式 deadline（认领时写入 = Redis TTL 语义）：只看它
        { nextRetryAt: { lte: now } },
        // 发版前遗留行（无 deadline）：updatedAt 回退一个窗口，之后自然排空
        { nextRetryAt: null, updatedAt: { lt: staleBefore } },
      ],
    },
    orderBy: { id: "asc" },
    take: limit,
  });
  const rows = [...stale];
  if (rows.length >= limit) {
    return rows;
  }
  const groups = await prisma.emailLog.groupBy({
    by: ["tenantId"],
    where: {
      OR: [
        {
          status: { in: ["pending"] },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        // 可重试失败：status=failed 且到重试时刻
        { status: "failed", nextRetryAt: { lte: now } },
      ],
    },
    _count: { tenantId: true },
  });
  if (groups.length === 0) {
    return rows;
  }
  const order = rotatedOrder(
    groups.map((g) => g.tenantId),
    pickStart(groups.length),
  );
  const share = perTenantShare(limit - rows.length, order.length);
  for (const tenantId of order) {
    const room = limit - rows.length;
    if (room <= 0) {
      break;
    }
    const batch = await prisma.emailLog.findMany({
      where: {
        tenantId,
        OR: [
          {
            status: { in: ["pending"] },
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          },
          { status: "failed", nextRetryAt: { lte: now } },
        ],
      },
      orderBy: { id: "asc" },
      take: Math.min(share, room),
    });
    rows.push(...batch);
  }
  return rows;
}

/** nodemailer href 拉取失败（发送时文件被换/过期/证书）：code=EFETCH，去附件重发保到达。 */
function isAttachmentFetchError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EFETCH";
}

export async function runEmailRelayOnce(limit = config.RELAY_BATCH_SIZE): Promise<number> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_IN_PROGRESS_MS);
  const rows = await pickEmailBatch(limit, staleBefore, now);

  let delivered = 0;
  // 并发队列语义：20 个 pool.run 一次性入队，p-limit 保证最多 5 个同时跑，
  // 完成一个即补下一个（不是“5个全完才下一批”）；allSettled 只做 join，单行爆不影响整批。
  const pool = createPool(RELAY_CONCURRENCY);
  await Promise.allSettled(
    rows.map((row) =>
      pool.run(async () => {
        const claimDeadline = new Date(Date.now() + STALE_IN_PROGRESS_MS);
        const claimed = await prisma.emailLog.updateMany({
          where: {
            id: row.id,
            OR: [
              { status: "pending" },
              { status: "failed", nextRetryAt: { lte: new Date() } },
              {
                status: "in_progress",
                OR: [
                  { nextRetryAt: { lte: new Date() } },
                  { nextRetryAt: null, updatedAt: { lt: staleBefore } },
                ],
              },
            ],
          },
          // 显式认领 deadline（= Redis TTL 语义）：回收只看它，不看 updatedAt
          data: {
            status: "in_progress",
            nextRetryAt: claimDeadline,
          },
        });
        if (claimed.count === 0) {
          return;
        }
        if (row.status === "in_progress") {
          logger.warn({ run_id: row.runId }, "reclaimed stale in_progress email, redelivering");
        }

        // 失败时的 provider 回执（透传进 lastError 旁的 providerResponse 列，便于排障）
        let failedProviderResponse: string | undefined;
        try {
          const to = JSON.parse(row.toAddress) as string[];
          // 附件解析（有 attachment_url 才解析；失败/null 不阻塞邮件投递）
          // href 优先：HEAD 门过后 nodemailer 发送时流式拉，不经 worker 内存
          let attachments: MailAttachment[] | undefined;
          if (row.attachmentUrl) {
            // 展示名优先落库的 attachment_filename（上游 fileName 解出）；null 回 URL 段
            const att = await resolveAttachment(
              row.attachmentUrl,
              undefined,
              row.attachmentFilename,
            );
            if (att) {
              attachments = [att];
            }
          }
          const baseMail = {
            to,
            subject: row.subject,
            html: row.html ?? "",
            text: row.text ?? "",
            externalRef: row.runId,
          };
          let result = await getMailService().send({
            ...baseMail,
            ...(attachments ? { attachments } : {}),
          });
          if (result.status !== "sent" && attachments && isAttachmentFetchError(result.error)) {
            // href 发送时拉取失败（文件被换/过期/自签）：去附件重发一次，保正文链接照到
            logger.warn(
              { run_id: row.runId },
              "attachment href fetch failed, resending without it",
            );
            result = await getMailService().send({ ...baseMail });
          }
          if (result.status !== "sent") {
            // 抛原始 error（P0-1 透传）：classifyError 据 code/responseCode 判重试还是死信；
            // 无透传时回退通用错误（= permanent，进 dead，老行为）。
            failedProviderResponse = result.providerResponse;
            throw (result.error ?? new Error("mail provider reported failure")) as Error;
          }
          const completed = await prisma.emailLog.updateMany({
            where: { id: row.id, status: "in_progress", nextRetryAt: claimDeadline },
            data: {
              status: "sent",
              sentAt: new Date(),
              messageId: result.messageId,
              providerResponse: result.providerResponse,
              attempts: { increment: 1 },
            },
          });
          if (!completed.count) return;
          delivered += 1;
          emailSentTotal.inc();
        } catch (error) {
          const attempts = row.attempts + 1;
          const base = {
            attempts,
            lastError: (error as Error).message,
            ...(failedProviderResponse ? { providerResponse: failedProviderResponse } : {}),
          };
          emailFailedTotal.inc();
          if (attempts >= row.maxAttempts) {
            await prisma.emailLog.updateMany({
              where: { id: row.id, status: "in_progress", nextRetryAt: claimDeadline },
              data: { ...base, status: "dead" },
            });
            logger.error({ run_id: row.runId, attempts }, "email dead-lettered");
          } else {
            const retryable = classifyError(error) === "retryable";
            if (retryable) {
              logger.warn(
                { run_id: row.runId, attempts, err: (error as Error).message },
                "email delivery failed, will retry",
              );
            }
            await prisma.emailLog.updateMany({
              where: { id: row.id, status: "in_progress", nextRetryAt: claimDeadline },
              data: {
                ...base,
                status: retryable ? "failed" : "dead",
                nextRetryAt: retryable
                  ? new Date(Date.now() + jitteredDelayMs(2000, 2, 60000, attempts - 1))
                  : null,
              },
            });
          }
        }
      }),
    ),
  );
  return delivered;
}
