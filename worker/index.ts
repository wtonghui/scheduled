import "dotenv/config";
import os from "node:os";
import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { workerHeartbeats } from "../src/lib/metrics";
import { registerDefaultExecutors } from "../src/executors/register";
import { runArchiveOnce, purgeArchivedRows } from "./archive";
import { runNotifierRound } from "../notifier/round";
import { createRunner } from "./runner";
import { startMetricsServer } from "../src/lib/metrics-server";
import { createDispatcher, createPollSignal } from "./dispatcher";
import { createWorkerClaim } from "./claim";
import { refreshQueueMetrics } from "./queue-metrics";
import type { Server } from "node:http";
import { reconcileOrphanExecutions, recoverWorkerState } from "../scheduler/recovery";
import { renewTaskLeases, releaseUnstartedClaims } from "./lease";

/**
 * worker 进程入口（research.md §6 / FR-011）：
 * - 轮询领取到期任务+待领执行 → 有界并发执行；**执行与领取解耦**（单条长任务/流式不拖住调度）。
 * - 邮件/Webhook 中继走独立后台通道，不进领取关键路径。
 * - 执行期按心跳续租（长任务不丢租约）；孤儿对账按 hard_deadline_at 超界判死
 *   （上游：service.ts 开跑门写定期限，构造性零误杀）。
 * - SIGTERM/SIGINT 优雅排空在途任务，超过宽限期强杀（abort 在途执行）。
 * - uncaughtException / unhandledRejection → 记录后非零退出（交进程管理器重启）。
 */

const workerId = `wk-${os.hostname()}-${process.pid}`;
const INTERVAL_MS = config.WORKER_POLL_INTERVAL_MS;
const LEASE_SECONDS = config.WORKER_LEASE_SECONDS;
const BATCH_SIZE = config.WORKER_BATCH_SIZE;

registerDefaultExecutors();

/** 进程级中止信号：shutdown 超过宽限后 abort，所有在途执行被取消。 */
const shutdownController = new AbortController();
const poll = createPollSignal();
const runner = createRunner(config.WORKER_MAX_CONCURRENCY, {
  abortSignal: shutdownController.signal,
  onAvailable: poll.wake,
});
const dispatcher = createDispatcher(
  createWorkerClaim(workerId, LEASE_SECONDS, BATCH_SIZE),
  (items) => runner.submit(items), releaseUnstartedClaims,
);
let shuttingDown = false;
let lastPollAt = Date.now();
let metricsServer: Server | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let renewTimer: ReturnType<typeof setInterval> | null = null;
let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
let sampling = false;
/** 续租节拍：租约 1/4，上下各钳（2s~10s）。独立于心跳——对账/归档再慢也不耽误续命。 */
const RENEW_INTERVAL_MS = Math.max(2000, Math.min(10000, LEASE_SECONDS * 250));
/** 心跳节拍（名单公示/对账用）。 */
const HEARTBEAT_INTERVAL_MS = Math.max(5000, INTERVAL_MS * 2);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 执行期续租（独立短 timer）：长任务不丢租约（只续自己认领的行，不影响主循环）。 */
async function renewLeasesOnce(): Promise<void> {
  try {
    const claims = runner.runningClaims;
    const renewed = await renewTaskLeases(claims, workerId, LEASE_SECONDS);
    if (renewed < claims.size) {
      logger.warn(
        { expected: claims.size, renewed },
        "lease renewal missed some running tasks (reclaimed by another instance?)",
      );
    }
  } catch (error) {
    logger.warn({ err: (error as Error).message }, "lease renewal failed");
  }
}

async function heartbeat(): Promise<void> {
  try {
    await prisma.workerLease.upsert({
      where: { instanceId: workerId },
      create: {
        instanceId: workerId,
        lastHeartbeatAt: new Date(),
        status: shuttingDown ? "draining" : Date.now() - lastPollAt > Math.max(30000, INTERVAL_MS * 6) ? "stalled" : "active",
        claimedRunIds: [],
      },
      // 名单即本 worker 在途执行行（看板/排查用途）。对账判死不再依赖它——
      // 判据收敛到执行行自带的 hard_deadline_at（service.ts 开跑门写定），
      // 心跳掉拍、公示竞态、manual/scheduled 双轨宽限这类代理证据链已全体退役。
      update: {
        lastHeartbeatAt: new Date(),
        status: shuttingDown ? "draining" : Date.now() - lastPollAt > Math.max(30000, INTERVAL_MS * 6) ? "stalled" : "active",
        claimedRunIds: [...runner.claimedExecutionIds],
      },
    });
    workerHeartbeats.inc({ worker_id: workerId });
    if (!sampling) {
      sampling = true;
      void refreshQueueMetrics(config.WORKER_MAX_CONCURRENCY, runner.freeSlots)
        .catch((error) => logger.warn({ err: error }, "queue metrics sampling failed"))
        .finally(() => { sampling = false; });
    }
  } catch (error) {
    logger.warn({ err: (error as Error).message }, "heartbeat failed");
  }
}

/** 归档节流：慢通道 24h 一次。 */
const ARCHIVE_INTERVAL_MS = 24 * 3600 * 1000;
let lastArchiveAt = 0;

/**
 * 维护通道（与领取/心跳解耦的独立轮询）：孤儿对账 + retention 归档。
 * 旧实现把对账/归档塞在 heartbeat() 里串行跑——归档慢或 DB 卡顿时心跳掉拍，
 * 名单过期即被旁路实例误判；现在心跳只做轻量 upsert，慢工作在这里慢慢还账。
 */
let maintenanceInFlight: Promise<void> | null = null;
async function maintenanceTick(): Promise<void> {
  if (maintenanceInFlight) {
    return;
  }
  maintenanceInFlight = (async () => {
    try {
      await reconcileOrphanExecutions();
      if (Date.now() - lastArchiveAt > ARCHIVE_INTERVAL_MS) {
        lastArchiveAt = Date.now();
        try {
          const summary = await runArchiveOnce();
          await purgeArchivedRows();
          const total = summary.reduce((acc, s) => acc + s.moved, 0);
          if (total > 0) {
            logger.info({ summary }, "archived terminal rows");
          }
        } catch (error) {
          logger.warn({ err: (error as Error).message }, "archive run failed");
        }
      }
    } catch (error) {
      logger.warn({ err: (error as Error).message }, "maintenance tick failed (will retry)");
    }
  })();
  await maintenanceInFlight;
  maintenanceInFlight = null;
}

/**
 * 调度主循环：每轮只领取并发池还能接纳的量（freeSlots），提交后立即返回。
 * 不等待整批完成 → 单条长任务/流式只占自己的槽位，其他任务照常被领取执行。
 */
async function runLoop(): Promise<void> {
  while (!shuttingDown) {
    const started = Date.now();
    try {
      const free = runner.freeSlots;
      if (free > 0) {
        const claimed = await dispatcher.run(free);
        if (claimed >= Math.min(BATCH_SIZE, free) && runner.freeSlots > 0) poll.wake();
      }
      lastPollAt = Date.now();
    } catch (error) {
      logger.error({ err: (error as Error).message }, "poll cycle failed (will retry)");
    }
    if (!shuttingDown) {
      await poll.wait(Math.max(100, INTERVAL_MS - (Date.now() - started)));
    }
  }
}

/** 中继后台通道：邮件 + Webhook 并行处理（与领取/执行解耦），独立节拍。 */
let currentRelayRound: Promise<void> | null = null;
async function relayLoop(): Promise<void> {
  while (!shuttingDown) {
    const started = Date.now();
    currentRelayRound = runNotifierRound();
    await currentRelayRound;
    currentRelayRound = null;
    if (!shuttingDown) {
      await sleep(Math.max(100, INTERVAL_MS - (Date.now() - started)));
    }
  }
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  poll.wake();
  const shutdownDeadline = Date.now() + config.SHUTDOWN_GRACE_MS;
  const dispatchStopped = dispatcher.stop().catch((error) => logger.warn({ err: error }, "claim drain failed"));
  const forceAbort = setTimeout(() => {
    logger.warn("drain grace exceeded; aborting in-flight tasks");
    shutdownController.abort();
  }, config.SHUTDOWN_GRACE_MS);
  metricsServer?.close();
  logger.info({ signal }, "worker draining");
  // 排空期间保持心跳/续租/维护循环：在途任务存活证据（租约+执行行期限）不因关机掐断，
  // 其他实例的对账不会把"正在优雅排空的活任务"误判成孤儿（若超宽限则走 abort → 真实终态）
  await Promise.race([prisma.workerLease
    .update({
      where: { instanceId: workerId },
      data: { status: "draining" },
    })
    .catch(() => {}), sleep(1000)]);
  // 超过宽限仍未排空 → 强杀在途执行（abort 后执行器抛错、快速终态）
  await Promise.race([dispatchStopped, sleep(Math.max(0, shutdownDeadline - Date.now()))]);
  await runner.drain(Math.max(0, shutdownDeadline - Date.now()) + 2000);
  clearTimeout(forceAbort);
  // 排空完成才停循环、断连——先掐证据再排水是旧实现的误杀根因，顺序已锁死
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
  }
  if (renewTimer) {
    clearInterval(renewTimer);
  }
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
  }
  void maintenanceInFlight?.catch(() => {});
  // 排空中继在途轮次：已认领的 outbox 行落终态后再断连，否则变 in_progress 孤儿等 10 分钟回收
  const pendingRelay = currentRelayRound;
  if (pendingRelay) {
    let relayDone = false;
    await Promise.race([
      pendingRelay.then(() => {
        relayDone = true;
      }),
      sleep(Math.min(5000, config.SHUTDOWN_GRACE_MS)),
    ]);
    if (!relayDone) {
      logger.warn("relay drain timed out with round still in flight");
    }
  }
  await prisma.$disconnect().catch(() => {});
  logger.info("worker exited cleanly");
  process.exit(0);
}

for (const signal of ["SIGTERM", "SIGINT"] as NodeJS.Signals[]) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

process.on("uncaughtException", (error) => {
  logger.fatal({ err: error }, "uncaughtException — exiting 1");
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: reason }, "unhandledRejection — exiting 1");
  process.exit(1);
});

async function main(): Promise<void> {
  metricsServer = await startMetricsServer(config.WORKER_METRICS_PORT, config.WORKER_METRICS_HOST);
  logger.info(
    { workerId, pollMs: INTERVAL_MS, concurrency: config.WORKER_MAX_CONCURRENCY },
    "worker starting",
  );

  // Preserve overdue work on restart/scale-out. Normal claims coalesce repeated
  // missed ticks into one execution, then advance to the next future tick.
  await recoverWorkerState();

  void (heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS));
  void (renewTimer = setInterval(() => void renewLeasesOnce(), RENEW_INTERVAL_MS));
  // 维护通道独立轮询（对账/归档），不进心跳关键路径
  void (maintenanceTimer = setInterval(
    () => void maintenanceTick(),
    config.ORPHAN_RECONCILE_INTERVAL_MS,
  ));
  // 配置自检：余量小于 finalize 持久化重试窗 → 对账会比必要更快宣告死亡（理论上仍有
  // 3×退避窗口兜底），只告警不改行为
  if (config.EXEC_OVERRUN_MARGIN_MS < 15000) {
    logger.warn(
      { marginMs: config.EXEC_OVERRUN_MARGIN_MS },
      "EXEC_OVERRUN_MARGIN_MS is small; reconcile may declare death before finalize retry window closes",
    );
  }
  await heartbeat();

  if (config.NOTIFIER_MODE === "worker") void relayLoop();
  await runLoop();
}

main().catch((error) => {
  logger.fatal({ err: error }, "worker main failed");
  process.exit(1);
});
