import { prisma } from "../src/lib/db";
import { config } from "../src/lib/config";
import { Prisma } from "@prisma/client";
import { finishRun, handoffLease } from "../src/modules/run/lifecycle";
import { orphanReconciledTotal } from "../src/lib/metrics";
import { logger } from "../src/lib/logger";

/** 租约回收（T038）：清扫 claimed_until < now 的孤儿领取。 */
export async function reclaimExpiredLeases(now = new Date()): Promise<number> {
  const result = await prisma.task.updateMany({
    where: { claimedUntil: { lt: now } },
    data: { claimedBy: null, claimedUntil: null, leaseToken: null },
  });
  return result.count;
}

/** Starting or scaling workers must never discard another worker's overdue backlog. */
export async function recoverWorkerState(): Promise<void> {
  await reclaimExpiredLeases();
  for (let round = 0; round < 100; round += 1) {
    if ((await reconcileOrphanExecutions()) === 0) break;
  }
}

/**
 * 孤儿执行对账（deadline 法，2026-10-19 生产级重构）：
 * 判据唯一且构造性零误杀——执行行的 hard_deadline_at 由开跑门（service.ts）写定：
 * 开跑（DB NOW(3)）+ maxExecutionLifetimeMs（retry.ts，与退避封顶公式同源）+ EXEC_OVERRUN_MARGIN_MS。
 * `NOW(3) > hard_deadline_at` 即"物理上不可能还活着"：连最坏情况的重试链都注定被
 * withTimeout 杀掉、finalize 持久化重试窗也已过。不再依赖「租约失效」「心跳掉拍」
 * 这类代理存活证据（旧实现三方证据对齐失败就会误杀活任务），manual 与调度家族一套判据。
 * 语义保持：
 * - 回调等待从受理时单独计时。超期统一标为 interrupted，待人工核验，不发业务通知。
 * - **不重跑**（HTTP 可能已发出，防双副作用）；P0-3 verdict 竞态门不变（迟到 finalize 认输）
 * - 幂等：仅在原状态和领取令牌仍匹配时结算
 * - 清该 task 上已过期租约（与 reclaimExpiredLeases 收敛，不改变领取语义）
 * 时钟单一来源：判定基点与 deadline 全部是 DB 时钟（NOW(3)），应用时钟不参与比较
 * （±8h 事故教训的推广：比较双方的时间戳必须写读同源）。
 * legacy 行（hard_deadline_at 为 NULL，旧版本遗留）：回退用 task 配置推导同一上界公式，
 * 由 started_at（同为 DB 时钟写）起算，无 started_at 用 created_at。
 * 处理上限 take 200/轮，积压多轮消化；循环调用到 handled==0 为止即收敛。
 */
const ORPHAN_BATCH = 200;

export async function reconcileOrphanExecutions(): Promise<number> {
  const marginSec = Math.ceil(config.EXEC_OVERRUN_MARGIN_MS / 1000);
  const rows = (await prisma.$queryRaw(Prisma.sql`
    SELECT e.id, e.status, e.task_id AS taskId, e.run_id AS runId, e.claim_token AS claimToken,
           e.started_at AS startedAt, e.created_at AS createdAt,
           e.hard_deadline_at AS hardDeadlineAt
    FROM task_execution e
    JOIN task t ON t.id = e.task_id
    WHERE e.status IN ('running','waiting_callback')
      AND (
        (e.hard_deadline_at IS NOT NULL AND e.hard_deadline_at < NOW(3))
        OR
        (e.hard_deadline_at IS NULL AND TIME_TO_SEC(TIMEDIFF(NOW(3), COALESCE(e.started_at, e.created_at))) >
          /* max_attempts = 重试次数（初试之外）：总尝试 = max_attempts + 1，与 retry.ts 同源。
             未迁移的旧行（存量存的是旧“总次数”语义）此处回退窗口偏宽（多一次尝试时长），
             只影响无 hard_deadline_at 的陈旧 pending 行，方向安全（少误杀）。 */
          ROUND((t.max_attempts + 1) * (t.timeout_ms / 1000)
            + t.max_attempts * GREATEST(30000, IFNULL(t.retry_delay_ms, 1000)) / 1000
            + ${marginSec}))
      )
    ORDER BY e.created_at
    LIMIT ${ORPHAN_BATCH}
  `)) as Array<{
    id: string;
    taskId: string;
    runId: string | null;
    claimToken: string | null;
    startedAt: Date | string | null;
    createdAt: Date | string;
    hardDeadlineAt: Date | string | null;
    status: "running" | "waiting_callback";
  }>;
  if (rows.length === 0) {
    return 0;
  }
  let handled = 0;
  for (const row of rows) {
    const startedMs = Date.parse(
      row.startedAt != null ? String(row.startedAt) : String(row.createdAt),
    );
    // 措辞诚实：超界≠知道任务实际结果，只是物理上不可能还有人在写终态；结果未知，不撒谎
    const waiting = row.status === "waiting_callback";
    const errorMessage = waiting ? "回调超时，请核验下游任务结果" :
      `interrupted: execution exceeded hard_deadline_at; deadline=${row.hardDeadlineAt ? new Date(row.hardDeadlineAt as Date).toISOString() : "null(legacy bound)"}`;
    // 一律静默整定：结果未知（超界≠失败），无从"按结果发"就不发
    //（emailExpected/webhookExpected=false，不写 outbox）；失败信号由下一次正常
    // tick 的真实终态兜底。notify_snapshot 是开跑时刻的审计快照，此处不动。
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM task WHERE id=${row.taskId} FOR UPDATE`;
      const hit = await tx.taskExecution.updateMany({
        where: {
          id: row.id,
          claimToken: row.claimToken,
          status: row.status,
          hardDeadlineAt: row.hardDeadlineAt ? new Date(row.hardDeadlineAt) : null,
        },
        data: {
          status: "interrupted",
          finishedAt: new Date(),
          durationMs: Number.isFinite(startedMs) ? Date.now() - startedMs : null,
          error: { class: waiting ? "callback_timeout" : "orphan", message: errorMessage },
          callbackTokenHash: null,
          emailExpected: false,
          webhookExpected: false,
        },
      });
      if (hit.count) {
        await finishRun(tx, row, "interrupted", row.status);
        if (waiting && !row.runId && row.claimToken) await handoffLease(tx, row.taskId, row.claimToken);
      }
      return hit;
    });
    if (updated.count === 0) {
      continue;
    }
    handled += 1;
    orphanReconciledTotal.inc();
    const orphanAgeMs = Number.isFinite(startedMs) ? Date.now() - startedMs : null;
    logger.warn(
      { runId: row.id, taskId: row.taskId, orphanAgeMs, hardDeadlineAt: row.hardDeadlineAt },
      "execution interrupted after deadline; result unknown",
    );
    // 清过期租约（若该 task 已被活 worker 接管则这步自然无行可改；不触碰新租约）
    await prisma.task.updateMany({
      where: { id: row.taskId, claimedUntil: { lt: new Date() } },
      data: { claimedBy: null, claimedUntil: null, leaseToken: null },
    });
  }
  if (handled > 0) {
    logger.warn({ handled }, "reconciled orphaned running executions");
  }
  return handled;
}
