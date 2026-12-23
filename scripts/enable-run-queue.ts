import "dotenv/config";
import { prisma } from "../src/lib/db";
import { syncDefaultSchedules } from "../src/modules/schedule/repository";

// The release script runs this after the old application stops writing tasks.
async function enableRunQueue() {
  const enabledTenants = await prisma.$transaction(async (tx) => {
    const tenants = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM tenant WHERE run_queue_enabled = 0 ORDER BY id FOR UPDATE`;

    for (const { id: tenantId } of tenants) {
      // An old instance can delete a task after the initial schedule backfill.
      // Preserve any schedule referenced by a Run for the relation check.
      await tx.$executeRaw`
        DELETE FROM task_schedule WHERE tenant_id = ${tenantId}
        AND NOT EXISTS (SELECT 1 FROM task WHERE task.id = task_schedule.task_id)
        AND NOT EXISTS (SELECT 1 FROM task_run WHERE task_run.schedule_id = task_schedule.id)`;

      let cursor: string | undefined;
      for (;;) {
        const tasks = await tx.task.findMany({
          where: { tenantId, ...(cursor === undefined ? {} : { id: { gt: cursor } }) },
          orderBy: { id: "asc" },
          select: { id: true },
          take: 500,
        });
        if (!tasks.length) break;
        await syncDefaultSchedules(tx, tasks.map(({ id }) => id));
        cursor = tasks.at(-1)?.id;
      }

      const mismatches = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM task t LEFT JOIN task_schedule s
          ON s.id = t.id AND s.task_id = t.id AND s.tenant_id = t.tenant_id
        WHERE t.tenant_id = ${tenantId} AND (
          s.id IS NULL OR s.version <> t.version OR s.enabled <> t.enabled
          OR NOT (s.next_run_at <=> t.next_run_at) OR s.consumed_runs <> t.consumed_runs
          OR NOT (s.max_runs <=> t.max_runs)
        ) LIMIT 1`;
      if (mismatches.length) throw new Error(`default schedule mismatch for task ${mismatches[0]!.id}`);

      await tx.tenant.update({ where: { id: tenantId }, data: { runQueueEnabled: true } });
    }

    return tenants.length;
  }, { timeout: 120_000 });
  console.log(`[run-queue] enabled ${enabledTenants} tenant(s)`);
}

enableRunQueue()
  .catch((error) => {
    console.error("[run-queue] cutover failed", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
