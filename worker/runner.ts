import { type Pool, createPool } from "../src/lib/concurrency";
import { logger } from "../src/lib/logger";
import { runTaskWithScheduledAt } from "../src/modules/attempt/service";
import type { ClaimItem } from "../src/modules/run/claim";
import { releaseTaskLease } from "./lease";

/**
 * 有界异步并发运行器（research.md §3 / FR-004）：
 * - p-limit 池限并发；`submit` 只入池不等待——调度循环不被单条长任务（含流式）拖住。
 * - 领取方按 `freeSlots` 控制每次提交量：排队任务不会超过池容量，免租约排队过期被重复领取。
 * - 两本账分开记：scheduled 家族（scheduled kind + queued trigger）进 `runningTaskIds`
 *   供 task 租约续期；所有经本 worker 认领的执行行另进 `claimedExecutionIds`，
 *   供心跳公示（manual 带外调用的存活证据，对账凭名单豁免）。
 * - `drain` 供优雅关停排空在途任务。
 */

export interface Runner {
  readonly pool: Pool;
  readonly inFlightCount: number;
  /** 池还可接纳的任务数 = concurrency - active - pending。 */
  readonly freeSlots: number;
  /** 当前执行中任务的 task.id 集合（租约续期用；引用计数，同 task 多执行时幸存者不断续）。 */
  readonly runningTaskIds: ReadonlySet<string>;
  readonly runningClaims: ReadonlyMap<string, string>;
  /** 当前执行中执行行的 id 集合（心跳名单用；提交即入列、跑完即移除）。 */
  readonly claimedExecutionIds: ReadonlySet<string>;
  /** 把一批任务提交进并发池，立即返回（不等待完成）。 */
  submit(items: ClaimItem[]): void;
  /** 等所有在途任务结束（超时打 warn）。 */
  drain(timeoutMs: number): Promise<void>;
}

export interface RunnerOptions {
  onAvailable?: () => void;
  /** 进程级中止信号：触发时所有在途执行被 abort（shutdown 超时强杀）。 */
  abortSignal?: AbortSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createRunner(maxConcurrency: number, options: RunnerOptions = {}): Runner {
  const pool = createPool(maxConcurrency);
  const inFlight = new Set<Promise<unknown>>();
  // 引用计数：同 task 并发多执行（run 策略/queued+scheduled 同轮）时，先完成的不得注销幸存者；
  // 计数到 0 才真正移出续租集合。对外仍暴露 Set 视图（调用方只读）。
  const runningTaskCounts = new Map<string, number>();
  const runningClaims = new Map<string, string>();
  const claimedExecutionIds = new Set<string>();
  const { abortSignal } = options;

  const incTask = (taskId: string): void => {
    runningTaskCounts.set(taskId, (runningTaskCounts.get(taskId) ?? 0) + 1);
  };
  const decTask = (taskId: string): void => {
    const n = runningTaskCounts.get(taskId);
    if (n == null) {
      return;
    }
    if (n <= 1) {
      runningTaskCounts.delete(taskId);
    } else {
      runningTaskCounts.set(taskId, n - 1);
    }
  };

  return {
    pool,
    get inFlightCount() {
      return inFlight.size;
    },
    get freeSlots() {
      return Math.max(0, maxConcurrency - pool.activeCount - pool.pendingCount);
    },
    get runningTaskIds() {
      return new Set(runningTaskCounts.keys());
    },
    get runningClaims() {
      return new Map(runningClaims);
    },
    get claimedExecutionIds() {
      return claimedExecutionIds;
    },
    submit(items: ClaimItem[]): void {
      const tracked: Promise<unknown>[] = [];
      for (const item of items) {
        const queuedRun = item.kind === "manual" && !!item.runId;
        const manual = item.kind === "manual" && item.trigger === "manual";
        const token = manual ? undefined : item.claimToken;
        if (item.claimToken && (queuedRun || !manual)) runningClaims.set(item.claimToken, item.task.id);
        const p = pool.run(async () => {
          const outcome = await runTaskWithScheduledAt(
            item.task, item.scheduledAt, manual ? "manual" : "scheduled",
            { executionId: item.executionId, claimToken: item.claimToken, externalSignal: abortSignal,
              enqueuedAt: item.kind === "manual" ? item.enqueuedAt : undefined },
          );
          if (token && !queuedRun) await releaseTaskLease(item.task.id, token);
          return outcome;
        });
        tracked.push(p);
        if (item.kind === "manual") {
          // 存活名单：所有经本 worker 认领的执行行（对账豁免用）
          claimedExecutionIds.add(item.executionId);
          // 续租集合：只有调度家族（queued 拿了 task 租约要续）才进；
          // manual 带外调用不碰租约，不进续租集合
          if (item.trigger !== "manual") {
            incTask(item.task.id);
          }
        } else {
          incTask(item.task.id);
        }
        inFlight.add(p);
        void p
          .catch((error) => {
            // 例外才到这里（runTaskWithScheduledAt 内部已把业务失败兜成 RunOutcome）：
            // 如终态行被删（删除守卫漏网的竞态窗）等，不静默吞，至少 warn
            logger.warn(
              { task_id: item.task.id, err: (error as Error)?.message ?? String(error) },
              "worker task failed without outcome",
            );
          })
          .finally(() => {
            inFlight.delete(p);
            if (item.claimToken) runningClaims.delete(item.claimToken);
            options.onAvailable?.();
            if (item.kind === "manual") {
              claimedExecutionIds.delete(item.executionId);
              if (item.trigger !== "manual") {
                decTask(item.task.id);
              }
            } else {
              decTask(item.task.id);
            }
          });
      }
      // 批次汇总日志：后台结算，不阻塞调度循环
      void Promise.allSettled(tracked).then((results) => {
        const ok = results.filter((r) => r.status === "fulfilled").length;
        logger.info(
          { batch: tracked.length, ok, failed: tracked.length - ok },
          "worker batch finished",
        );
      });
    },
    async drain(timeoutMs: number): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (inFlight.size > 0 && Date.now() < deadline) {
        await sleep(100);
      }
      if (inFlight.size > 0) {
        logger.warn({ remaining: inFlight.size }, "drain timed out with tasks still in flight");
      }
    },
  };
}
