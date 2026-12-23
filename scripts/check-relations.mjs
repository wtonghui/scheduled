import { createConnection } from "mysql2/promise";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireMigrationLock } from "./migration-lock.mjs";

// Only scheduler-owned tables are eligible for the post-deployment cutover.
const tables = ["tenant", "api_token", "task", "task_schedule", "task_execution", "task_run", "field_alias", "task_audit", "downstream_limit",
  "email_log", "webhook_delivery", "worker_lease", "email_log_archive",
  "webhook_delivery_archive", "task_execution_archive"];

const checks = {
  task_audit: "task_audit a LEFT JOIN tenant t ON t.id=a.tenant_id WHERE t.id IS NULL",
  api_token: "api_token a LEFT JOIN tenant t ON t.id=a.tenant_id WHERE t.id IS NULL",
  field_alias: "field_alias f LEFT JOIN api_token a ON a.id=f.token_id WHERE a.id IS NULL",
  task: "task t LEFT JOIN api_token a ON t.owner_token_id=a.id AND t.tenant_id=a.tenant_id WHERE a.id IS NULL",
  task_execution: "task_execution e LEFT JOIN task t ON e.task_id=t.id WHERE t.id IS NULL",
  task_run: "task_run r LEFT JOIN task t ON r.task_id=t.id AND r.tenant_id=t.tenant_id WHERE t.id IS NULL",
  task_schedule: "task_schedule s LEFT JOIN task t ON s.task_id=t.id AND t.tenant_id=s.tenant_id WHERE t.id IS NULL",
  scheduled_runs: "task_run r LEFT JOIN task_schedule s ON r.schedule_id=s.id AND s.task_id=r.task_id WHERE r.schedule_id IS NOT NULL AND s.id IS NULL",
  attempts: "task_execution e LEFT JOIN task_run r ON e.run_id=r.id AND r.task_id=e.task_id WHERE e.run_id IS NOT NULL AND r.id IS NULL",
  email_log: `email_log m LEFT JOIN task_execution e ON e.id=m.run_id
    LEFT JOIN task t ON t.id=m.task_id
    WHERE e.id IS NULL OR t.id IS NULL OR e.task_id<>m.task_id OR t.tenant_id<>m.tenant_id`,
  webhook_delivery: `webhook_delivery w LEFT JOIN task_execution e ON e.id=w.run_id
    LEFT JOIN task t ON t.id=COALESCE(w.task_id,e.task_id)
    WHERE t.id IS NULL OR t.tenant_id<>w.tenant_id
      OR (w.run_id IS NOT NULL AND (e.id IS NULL OR e.task_id<>t.id))`,
};

// 只容忍终态记录缺少父行。已有父行的任务或租户不匹配仍须阻断，通知 failed 仍可重试。
const terminalOrphans = {
  task_execution: "e.status IN ('succeeded','failed','timeout','dead','skipped','interrupted')",
  email_log: `m.status IN ('sent','dead')
    AND (e.id IS NULL OR e.task_id=m.task_id) AND (t.id IS NULL OR t.tenant_id=m.tenant_id)`,
  webhook_delivery: `w.status IN ('sent','dead') AND (w.task_id IS NOT NULL OR w.run_id IS NOT NULL)
    AND (e.id IS NULL OR w.task_id IS NULL OR e.task_id=w.task_id)
    AND (t.id IS NULL OR t.tenant_id=w.tenant_id)`,
};

async function foreignKeys(conn) {
  const [rows] = await conn.query(`SELECT TABLE_NAME, CONSTRAINT_NAME
    FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
      AND CONSTRAINT_TYPE='FOREIGN KEY' AND TABLE_NAME IN (?)`, [tables]);
  return rows.map((row) => [row.TABLE_NAME ?? row.table_name, row.CONSTRAINT_NAME ?? row.constraint_name]);
}

export async function checkRelations(conn, drop = false, { allowTerminalOrphans = false } = {}) {
  const keys = await foreignKeys(conn);
  console.log("[relations] existing foreign keys", keys);
  let warnings = 0;
  for (const [table, from] of Object.entries(checks)) {
    const terminal = allowTerminalOrphans && terminalOrphans[table];
    if (terminal) {
      const [[row]] = await conn.query(`SELECT COUNT(*) AS total,
        COUNT(CASE WHEN ${terminal} THEN 1 END) AS tolerated FROM ${from}`);
      const total = Number(row.total ?? row.TOTAL);
      const tolerated = Number(row.tolerated ?? row.TOLERATED);
      if (total !== tolerated) throw new Error(`invalid references in ${table}; blocking=${total - tolerated}; no data was removed`);
      if (tolerated) {
        warnings += tolerated;
        console.warn(`[relations] WARN terminal orphans in ${table}: ${tolerated}; no data was removed`);
      }
      continue;
    }
    const [rows] = await conn.query(`SELECT 1 FROM ${from} LIMIT 1`);
    if (rows.length) throw new Error(`invalid references in ${table}; no data was removed`);
  }
  if (drop) {
    for (const [table, key] of keys) {
      await conn.query("ALTER TABLE ?? DROP FOREIGN KEY ??", [table, key]);
    }
  }
  const remaining = await foreignKeys(conn);
  if (remaining.length) throw new Error(`${remaining.length} foreign keys remain; deploy application guards before --drop`);
  console.log(warnings ? `[relations] terminal orphans=${warnings}, foreign keys=0` : "[relations] references valid, foreign keys=0");
}

async function main() {
  const url = new URL(process.env.DATABASE_URL);
  const conn = await createConnection({
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)),
  });
  try {
    const lock = await acquireMigrationLock(conn);
    try {
      await checkRelations(conn, process.argv.includes("--drop"), {
        allowTerminalOrphans: process.argv.includes("--allow-terminal-orphans"),
      });
      lock.assertHeld();
    } finally { await lock.release(); }
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[relations]", error.message); process.exitCode = 1; });
}
