import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { createPool } from "@/lib/concurrency";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { restoreExecution } from "@/modules/run/snapshot";
import { buildNotifyConfigSnapshot } from "@/modules/notification/service";
import type { ClaimItem } from "./claim";

// 已经发出的请求只允许对账。租约恢复只覆盖尚未通过开跑门的 pending。
const available = Prisma.sql`(
  (r.status IN ('ready','retry_wait') AND r.next_attempt_at<=NOW(3))
  OR (r.status='running' AND e.status='pending' AND (e.claim_expires_at IS NULL OR e.claim_expires_at<NOW(3)))
)`;
const unblocked = Prisma.sql`(r.\`trigger\` NOT IN ('queued','catch_up','fire_once','misfire_manual') OR r.status<>'ready' OR (
  (t.claimed_until IS NULL OR t.claimed_until<=NOW(3))
  AND NOT EXISTS (SELECT 1 FROM task_execution previous WHERE previous.task_id=r.task_id
    AND previous.run_id IS NULL AND previous.\`trigger\`<>'manual'
    AND previous.status IN ('pending','running','waiting_callback'))
  AND NOT EXISTS (SELECT 1 FROM task_run a WHERE a.task_id=r.task_id AND a.id<>r.id
    AND a.\`trigger\`<>'manual' AND (a.status IN ('running','retry_wait','waiting_callback')
      OR (a.status='ready' AND a.scheduled_at<r.scheduled_at)))
))`;
const source = Prisma.sql`FROM task_run r JOIN task t ON t.id=r.task_id AND t.tenant_id=r.tenant_id
  JOIN tenant n ON n.id=r.tenant_id
  LEFT JOIN downstream_limit d ON d.hostname=r.downstream_host
  LEFT JOIN task_execution e ON e.run_id=r.id AND e.attempt=r.attempt`;

// running 本身就是已预占的名额。接管未开跑的 Attempt 沿用原名额，退避或终态提交时释放。
const hasCapacity = Prisma.sql`(r.status='running' OR (
  (n.concurrency_limit IS NULL OR n.concurrency_limit >
    (SELECT COUNT(*) FROM task_run a WHERE a.tenant_id=r.tenant_id AND a.status='running'))
  AND (t.concurrency_limit IS NULL OR t.concurrency_limit >
    (SELECT COUNT(*) FROM task_run a WHERE a.task_id=r.task_id AND a.status='running'))
  AND (d.concurrency_limit IS NULL OR d.concurrency_limit >
    (SELECT COUNT(*) FROM task_run a WHERE a.downstream_host=r.downstream_host AND a.status='running'))
))`;

interface Candidate {
  id: string;
  taskId: string;
  tenantId: string;
  host: string | null;
}

export async function claimReadyRuns(workerId: string, leaseSeconds: number, capacity: number, preferPending = true, afterTenant = "") {
  if (capacity <= 0) return [];
  const pool = createPool(6);
  const limit = capacity * 2;
  // 先过滤已满的资源，防止它们占满整批候选。每档优先级最多提前一分钟。
  // 不使用窗口函数/CTE：生产库可能是旧版 MySQL 兼容或 OceanBase，先按租户查候选再在应用层轮转合并。
  const tenants = await prisma.$queryRaw<Array<{ tenantId: string }>>`
    SELECT eligible.tenantId AS tenantId FROM (
      SELECT DISTINCT r.tenant_id AS tenantId
      ${source} WHERE ${available} AND ${unblocked} AND ${hasCapacity}
    ) eligible
    ORDER BY IF(eligible.tenantId > ${afterTenant},0,1), eligible.tenantId
    LIMIT ${limit}`;
  if (!tenants.length) return [];
  // 轮转顺序是 rank 优先、其次租户轮转；其他租户至少各有 1 条候选，因此单租户最多取 limit - 租户数 + 1 条即可覆盖前 limit 条。
  const perTenantLimit = limit - tenants.length + 1;
  const byTenant = await Promise.all(
    tenants.map(({ tenantId }) =>
      pool.run(
        () => prisma.$queryRaw<Candidate[]>`
          SELECT r.id AS id, r.task_id AS taskId, r.tenant_id AS tenantId, r.downstream_host AS host
          ${source}
          WHERE r.tenant_id=${tenantId} AND ${available} AND ${unblocked} AND ${hasCapacity}
          ORDER BY
            TIMESTAMPDIFF(SECOND,r.next_attempt_at,NOW(3)) + t.priority * 60 +
            IF(r.\`trigger\`='manual' OR r.status<>'ready', ${preferPending ? 30 : 0}, ${preferPending ? 0 : 30}) DESC,
            r.next_attempt_at, r.id
          LIMIT ${perTenantLimit}`,
      ),
    ),
  );
  const candidates: Candidate[] = [];
  for (let rank = 0; rank < perTenantLimit && candidates.length < limit; rank++) {
    for (const rows of byTenant) {
      const row = rows[rank];
      if (row) candidates.push(row);
      if (candidates.length >= limit) break;
    }
  }
  const claim = ({ id, taskId, tenantId, host }: Candidate) => pool.run(async (): Promise<ClaimItem | null> =>
    prisma.$transaction(async (tx) => {
      // 各 Worker 按租户 → 任务 → 下游锁定限额，读已提交下重新检查占用。
      await tx.$queryRaw`SELECT id FROM tenant WHERE id=${tenantId} AND concurrency_limit IS NOT NULL FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM task WHERE id=${taskId} AND tenant_id=${tenantId} FOR UPDATE`;
      if (host) await tx.$queryRaw`SELECT hostname FROM downstream_limit WHERE hostname=${host} FOR UPDATE`;
      // task 锁已串行化同任务领取。外连接的 Attempt 尚不存在时，不对空索引区间加锁。
      const [row] = await tx.$queryRaw<Array<{ executionId: string | null }>>`
        SELECT e.id AS executionId ${source} WHERE r.id=${id} AND r.task_id=${taskId}
          AND r.tenant_id=${tenantId} AND r.downstream_host <=> ${host}
          AND ${available} AND ${unblocked} AND ${hasCapacity}`;
      if (!row) return null;
      const claimToken = randomUUID();
      const run = await tx.taskRun.update({ where: { id }, data: { status: "running", claimToken } });
      const task = restoreExecution(run.executionSnapshot, run.taskId, run.tenantId);
      const executionId = row.executionId ?? (await tx.taskExecution.create({
        data: {
          taskId, runId: id, logicalRunId: id, idempotencyKey: `${id}:a${run.attempt}`,
          trigger: run.trigger, scheduledAt: run.scheduledAt, attempt: run.attempt,
          systemUserId: task.systemUserId, executionSnapshot: run.executionSnapshot,
          notifySnapshot: buildNotifyConfigSnapshot(task) as unknown as Prisma.InputJsonValue,
        }, select: { id: true },
      })).id;
      const hit = await tx.$executeRaw`UPDATE task_execution SET claim_token=${claimToken},
        claim_worker=${workerId}, claim_expires_at=DATE_ADD(NOW(3),INTERVAL ${leaseSeconds} SECOND)
        WHERE id=${executionId} AND task_id=${taskId} AND run_id=${id} AND status='pending'`;
      if (!hit) throw new Error("run attempt mismatch");
      return {
        kind: "manual", trigger: run.trigger === "manual" ? "manual" : "scheduled",
        task, executionId, claimToken, scheduledAt: run.scheduledAt, runId: id, enqueuedAt: run.createdAt,
      };
    }, { isolationLevel: "ReadCommitted" })
  );
  const items: ClaimItem[] = [];
  let failure: unknown;
  // 竞争失败后从本轮候选继续补领，最多检查两倍容量，不额外扫描队列。
  for (let offset = 0; offset < candidates.length && items.length < capacity;) {
    const batch = candidates.slice(offset, offset + capacity - items.length);
    offset += batch.length;
    const results = await Promise.allSettled(batch.map(claim));
    for (const result of results) {
      if (result.status === "rejected") {
        failure = result.reason;
        logger.warn({ err: failure }, "run claim rolled back");
      } else if (result.value) items.push(result.value);
    }
  }
  if (!items.length && failure) throw failure;
  return items;
}
