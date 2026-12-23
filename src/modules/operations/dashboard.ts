import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

const hour = 3600000;
type Totals = Record<"bucket" | "runs" | "today" | "done" | "ok" | "failed" | "samples", number | bigint | null>;
type Ranking = { taskId: string; name: string; id: string; status: string; started: Date; elapsed: bigint | number };

// 首次开跑决定时间窗口，重试期间以 Run 状态为准，旧路径以最后一次 Attempt 为准。
// 返回可嵌入 FROM 的子查询而不是 CTE，兼容不支持 WITH/窗口函数的旧 MySQL 协议环境。
function runs(tenantId: string, since: Date, now: Date) {
  return Prisma.sql`SELECT f.task_id AS taskId,t.name,COALESCE(e.id,f.id) AS id,COALESCE(r.status,e.status,f.status) AS status,
      f.started_at AS started,
      IF(f.\`trigger\`='manual',NULL,GREATEST(0,TIMESTAMPDIFF(MICROSECOND,f.scheduled_at,f.started_at) DIV 1000)) AS lag_ms,
      TIMESTAMPDIFF(MICROSECOND,f.started_at,IF(e.id IS NULL,f.finished_at,e.finished_at)) DIV 1000 AS elapsed
    FROM task t JOIN task_execution f ON f.task_id=t.id
    LEFT JOIN task_execution e ON e.logical_run_id=COALESCE(f.logical_run_id,f.id) AND e.task_id=f.task_id
    LEFT JOIN task_run r ON r.id=f.run_id AND r.tenant_id=t.tenant_id
    WHERE t.tenant_id=${tenantId} AND f.attempt=1 AND f.started_at>${since} AND f.started_at<=${now}
      AND NOT EXISTS (SELECT 1 FROM task_execution x WHERE x.task_id=f.task_id
        AND x.logical_run_id=COALESCE(f.logical_run_id,f.id) AND x.attempt>e.attempt)`;
}

export async function dashboard(tenantId: string, now = new Date()) {
  const since = new Date(+now - 24 * hour);
  const today = new Date(Math.floor((+now + 8 * hour) / (24 * hour)) * 24 * hour - 8 * hour);
  const recent = runs(tenantId, since, now);
  const failure = Prisma.sql`status IN ('failed','timeout','dead','interrupted')`;
  const [enabled, totals, failures, longest, upcoming, workers, counts] = await Promise.all([
    prisma.task.count({ where: { tenantId, enabled: true } }),
    prisma.$queryRaw<Totals[]>`
      SELECT TIMESTAMPDIFF(HOUR,started,${now}) AS bucket, COUNT(*) AS runs,
        SUM(started>=${today}) AS today,
        SUM(started>=${today} AND status IN ('succeeded','failed','timeout','dead')) AS done,
        SUM(started>=${today} AND status='succeeded') AS ok, SUM(${failure}) AS failed,
        SUM(lag_ms IS NOT NULL) AS samples
      FROM (${recent}) recent GROUP BY bucket`,
    prisma.$queryRaw<Ranking[]>`SELECT * FROM (${recent}) recent WHERE ${failure} ORDER BY started DESC LIMIT 10`,
    prisma.$queryRaw<Ranking[]>`SELECT * FROM (${recent}) recent WHERE elapsed IS NOT NULL
      AND status IN ('succeeded','failed','timeout','dead','interrupted') ORDER BY elapsed DESC LIMIT 10`,
    prisma.$queryRaw<{ bucket: number; n: bigint }[]>`
      SELECT TIMESTAMPDIFF(MINUTE,${now},next_run_at) DIV 5 AS bucket, COUNT(*) AS n
      FROM task WHERE tenant_id=${tenantId} AND enabled=1 AND next_run_at>=${now}
        AND next_run_at<${new Date(+now + hour)} GROUP BY bucket`,
    prisma.workerLease.findMany({ where: { status: { in: ["active","draining","stalled"] },
      lastHeartbeatAt: { gte: new Date(+now - 90000) } },
      select: { instanceId: true, claimedRunIds: true, status: true }, orderBy: { instanceId: "asc" } }),
    prisma.$queryRaw<Record<string,bigint>[]> `SELECT
      (SELECT COUNT(*) FROM task_execution e JOIN task t ON t.id=e.task_id WHERE t.tenant_id=${tenantId}
        AND e.\`trigger\`='missed' AND e.created_at>=${today} AND e.status='skipped') +
      (SELECT COUNT(*) FROM task_run WHERE tenant_id=${tenantId} AND created_at>=${today}
        AND \`trigger\` IN ('catch_up','misfire_manual','fire_once')) AS missed,
      (SELECT COUNT(*) FROM task_execution e JOIN task t ON t.id=e.task_id
        WHERE t.tenant_id=${tenantId} AND e.status='waiting_callback') AS awaiting,
      (SELECT COUNT(*) FROM task_execution e JOIN task t ON t.id=e.task_id
        WHERE t.tenant_id=${tenantId} AND e.status='interrupted') +
      (SELECT COUNT(*) FROM task_run WHERE tenant_id=${tenantId} AND status='review') AS review,
      (SELECT COUNT(*) FROM email_log WHERE tenant_id=${tenantId} AND status='dead') +
      (SELECT COUNT(*) FROM webhook_delivery WHERE tenant_id=${tenantId} AND status='dead') AS dead,
      (SELECT COUNT(*) FROM task_run WHERE tenant_id=${tenantId} AND status IN ('ready','retry_wait')
        AND next_attempt_at<=${now}) +
      (SELECT COUNT(*) FROM task_execution e JOIN task t ON t.id=e.task_id WHERE t.tenant_id=${tenantId}
        AND e.run_id IS NULL AND e.status='pending' AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=${now})
        AND (e.claim_expires_at IS NULL OR e.claim_expires_at<=${now})) AS ready,
      (SELECT COUNT(*) FROM task WHERE tenant_id=${tenantId} AND enabled=1 AND next_run_at<=${now}) AS due`,
  ]);
  const sum = (key: keyof Totals) => totals.reduce((s, r) => s + Number(r[key]), 0);
  const samples = sum("samples");
  const percentile = async (p: number): Promise<number | null> => {
    if (!samples) return null;
    const [row] = await prisma.$queryRaw<Array<{ lagMs: bigint | number | null }>>`
      SELECT lag_ms AS lagMs FROM (${recent}) recent
      WHERE lag_ms IS NOT NULL ORDER BY lag_ms LIMIT 1 OFFSET ${Math.ceil(samples * p) - 1}`;
    return row?.lagMs == null ? null : Number(row.lagMs);
  };
  const [p95, p99] = samples
    ? await Promise.all([percentile(0.95), percentile(0.99)])
    : [null, null];
  const series = Array.from({ length: 24 }, () => ({ runs: 0, failed: 0 }));
  for (const row of totals) series[23 - Number(row.bucket)] = { runs: Number(row.runs), failed: Number(row.failed) };
  const forecast = Array<number>(12).fill(0);
  for (const row of upcoming) forecast[Number(row.bucket)] = Number(row.n);
  const rows = (items: Ranking[]) => items.map(({ id, taskId, name, started, elapsed, status }) =>
    ({ id, taskId, name, started: started.toISOString(), elapsed: Number(elapsed), status }));
  const count = (key: string) => Number(counts[0]?.[key] ?? 0);
  return {
    asOf: now.toISOString(), enabled, today: sum("today"), success: sum("done") ? sum("ok") / sum("done") : null,
    waitingCallbacks: count("awaiting"),
    missed: count("missed"), review: count("review"), dead: count("dead"), ready: count("ready"), due: count("due"),
    p95, p99,
    series, forecast, failures: rows(failures), longest: rows(longest),
    workers: workers.map(w => ({ id: w.instanceId, status: w.status, busy: Array.isArray(w.claimedRunIds) ? w.claimedRunIds.length : 0 })),
  };
}
export type Dashboard = Awaited<ReturnType<typeof dashboard>>;
