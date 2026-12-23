import { prisma } from "../src/lib/db";
import {
  maxConsecutiveFailures, overlapSkips, queueOldest, recentMisfires,
  verificationPending, waitingCallbacks, workerSlotRatio,
} from "../src/lib/metrics";

// 集群水位由各 Worker 采样，Prometheus 按 max 聚合，不能累加实例数。
export async function refreshQueueMetrics(capacity: number, free: number) {
  workerSlotRatio.set((capacity - free) / capacity);
  const [row] = await prisma.$queryRaw<Record<string, bigint | number | null>[]>`
    SELECT
      (SELECT TIMESTAMPDIFF(MICROSECOND,MIN(next_run_at),NOW(3)) FROM task
        WHERE enabled=1 AND next_run_at<=NOW(3)) AS scheduleAge,
      (SELECT TIMESTAMPDIFF(MICROSECOND,MIN(IF(status='retry_wait',next_attempt_at,created_at)),NOW(3))
        FROM task_run WHERE status IN ('ready','retry_wait') AND next_attempt_at<=NOW(3)) AS runAge,
      (SELECT TIMESTAMPDIFF(MICROSECOND,MIN(COALESCE(next_attempt_at,created_at)),NOW(3))
        FROM task_execution WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=NOW(3))
          AND (claim_expires_at IS NULL OR claim_expires_at<=NOW(3))) AS pendingAge,
      (SELECT COUNT(*) FROM task_execution WHERE status='skipped' AND \`trigger\`='missed'
        AND created_at>=DATE_SUB(NOW(3),INTERVAL 5 MINUTE)) AS missed,
      (SELECT COUNT(*) FROM task_run WHERE \`trigger\` IN ('fire_once','catch_up','misfire_manual')
        AND created_at>=DATE_SUB(NOW(3),INTERVAL 5 MINUTE)) AS replay,
      (SELECT COUNT(*) FROM task_execution WHERE status='skipped' AND \`trigger\`='skipped'
        AND created_at>=DATE_SUB(NOW(3),INTERVAL 5 MINUTE)) +
      (SELECT COUNT(*) FROM task_execution WHERE status='skipped' AND \`trigger\`='queued'
        AND finished_at>=DATE_SUB(NOW(3),INTERVAL 5 MINUTE) AND JSON_UNQUOTE(JSON_EXTRACT(error,'$.class'))='overlap') +
      (SELECT COUNT(*) FROM task_run WHERE status='skipped' AND \`trigger\`='coalesced'
        AND finished_at>=DATE_SUB(NOW(3),INTERVAL 5 MINUTE)) AS overlapCount,
      (SELECT COUNT(*) FROM task_execution WHERE status='waiting_callback') AS awaiting,
      (SELECT COUNT(*) FROM task_execution WHERE status='interrupted') AS interrupted,
      (SELECT COUNT(*) FROM task_run WHERE status='review') AS reviews,
      (SELECT MAX(consecutive_failures) FROM task) AS failures`;
  if (!row) return;
  for (const queue of ["schedule", "run", "pending"]) {
    queueOldest.set({ queue }, Math.max(0, Number(row[queue + "Age"] ?? 0)) / 1e6);
  }
  recentMisfires.set(Number(row.missed) + Number(row.replay));
  overlapSkips.set(Number(row.overlapCount));
  waitingCallbacks.set(Number(row.awaiting));
  verificationPending.set(Number(row.interrupted) + Number(row.reviews));
  maxConsecutiveFailures.set(Number(row.failures ?? 0));
}
