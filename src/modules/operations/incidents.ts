import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

// 同一条链只有最后一次尝试可供业务重跑。retry_wait 的失败仍由 Worker 处理。
export const lastAttempt = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM task_execution newer WHERE newer.logical_run_id=COALESCE(e.logical_run_id,e.id)
    AND newer.task_id=e.task_id AND newer.attempt>e.attempt)`;

export type Incident = {
  id: string; taskId: string | null; name: string | null; kind: "execution" | "review" | "email" | "webhook";
  status: string; at: string; snapshot: boolean; replayed: boolean;
};

export async function incidents(tenantId: string, page: number, kind?: Incident["kind"]) {
  const filter = kind ? Prisma.sql`WHERE kind=${kind}` : Prisma.empty;
  // 数字 ID 转文本时显式指定排序规则，避免连接默认值与执行 ID 列不同导致 UNION 报 1271。
  const rows = await prisma.$queryRaw<Array<Omit<Incident,"at"> & { at: Date }>>`
    SELECT * FROM (
      SELECT e.id,e.task_id AS taskId,t.name,'execution' AS kind,
        IF(e.status='skipped','missed',e.status) AS status,e.scheduled_at AS at,
        e.execution_snapshot IS NOT NULL AS snapshot,
        EXISTS(SELECT 1 FROM task_execution x WHERE x.idempotency_key=CONCAT('replay:',e.id)) AS replayed
      FROM task_execution e JOIN task t ON t.id=e.task_id
      LEFT JOIN task_run r ON r.id=e.run_id AND r.tenant_id=t.tenant_id
      WHERE t.tenant_id=${tenantId} AND ${lastAttempt}
        AND (COALESCE(r.status,e.status) IN ('failed','dead','timeout','interrupted')
          OR (e.status='skipped' AND e.\`trigger\`='missed'))
      UNION ALL
      SELECT r.id,r.task_id,t.name,'review','review',r.scheduled_at,1,0 FROM task_run r
        JOIN task t ON t.id=r.task_id AND t.tenant_id=r.tenant_id WHERE r.tenant_id=${tenantId} AND r.status='review'
      UNION ALL
      SELECT CAST(m.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci,
        m.task_id,t.name,'email','dead',m.updated_at,0,0 FROM email_log m
        LEFT JOIN task t ON t.id=m.task_id AND t.tenant_id=m.tenant_id WHERE m.tenant_id=${tenantId} AND m.status='dead'
      UNION ALL
      SELECT CAST(w.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci,
        COALESCE(w.task_id,e.task_id),t.name,'webhook','dead',w.updated_at,0,0
        FROM webhook_delivery w LEFT JOIN task_execution e ON e.id=w.run_id
        LEFT JOIN task t ON t.id=COALESCE(w.task_id,e.task_id) AND t.tenant_id=w.tenant_id
        WHERE w.tenant_id=${tenantId} AND w.status='dead'
    ) incidents ${filter} ORDER BY at DESC,kind,id LIMIT 26 OFFSET ${(page-1)*25}`;
  const items: Incident[] = rows.slice(0,25).map(r => ({ ...r, at: r.at.toISOString(),
    id: String(r.id), snapshot: Boolean(r.snapshot), replayed: Boolean(r.replayed) }));
  return { items, more: rows.length > 25 };
}
