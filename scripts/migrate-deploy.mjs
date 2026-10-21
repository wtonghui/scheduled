import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "mysql2/promise";
import { applyMigrations as applyValidatedMigrations, migrationSql, ensureAttachmentColumns } from "./migrate-deploy-validated.mjs";

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "prisma", "migrations");
const lockName = "scheduled:migrations";
const attachmentMigration = "20261019100000_add_email_attachment_filename";

export async function applyMigrations(conn, directory = migrationsDirectory, { historyMode = "original", foreignKeyMode = "database" } = {}) {
  if (!["original", "strict", "legacy"].includes(historyMode)) throw new Error(`invalid migration history mode: ${historyMode}; expected original, strict or legacy`);
  if (!["database", "application"].includes(foreignKeyMode)) throw new Error(`invalid foreign-key mode: ${foreignKeyMode}; expected database or application`);
  if (historyMode !== "original") return applyValidatedMigrations(conn, directory, { historyMode, foreignKeyMode });

  const [lock] = await conn.query("SELECT GET_LOCK(?, 30) AS acquired", [lockName]);
  if (Number(lock[0]?.acquired ?? lock[0]?.ACQUIRED) !== 1) throw new Error("could not acquire migration deployment lock");
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS \`_prisma_migrations\` (
      id VARCHAR(36) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL,
      finished_at DATETIME(3) NULL, migration_name VARCHAR(255) NOT NULL,
      logs TEXT NULL, rolled_back_at DATETIME(3) NULL,
      started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      applied_steps_count INTEGER UNSIGNED NOT NULL DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    // Original deployment policy: presence of an active record is enough to skip.
    // Deliberately do not validate status, checksum, duplicates or old file names.
    const [rows] = await conn.query("SELECT migration_name FROM `_prisma_migrations` WHERE rolled_back_at IS NULL");
    const recorded = new Set(rows.map((row) => row.migration_name ?? row.MIGRATION_NAME));
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
    let applied = 0;
    for (const name of names) {
      if (recorded.has(name)) continue;
      let sql;
      try { sql = await readFile(join(directory, name, "migration.sql"), "utf8"); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        console.warn(`[migrate] ${name}: no migration.sql, skipping`);
        continue;
      }
      const executableSql = migrationSql(sql, foreignKeyMode);
      const id = randomUUID();
      const checksum = createHash("sha256").update(sql).digest("hex");
      console.log(`[migrate] applying ${name} ...`);
      await conn.query("INSERT INTO `_prisma_migrations` (id, checksum, migration_name, applied_steps_count) VALUES (?, ?, ?, 0)", [id, checksum, name]);
      try {
        if (name === attachmentMigration) await ensureAttachmentColumns(conn);
        else if (executableSql.trim()) await conn.query(executableSql);
        await conn.query("UPDATE `_prisma_migrations` SET finished_at = CURRENT_TIMESTAMP(3), applied_steps_count = 1 WHERE id = ?", [id]);
        applied += 1;
      } catch (error) {
        await conn.query("UPDATE `_prisma_migrations` SET logs = ? WHERE id = ?", [String(error?.message ?? error), id]);
        throw error;
      }
    }
    return applied;
  } finally { await conn.query("SELECT RELEASE_LOCK(?)", [lockName]); }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const url = new URL(process.env.DATABASE_URL);
  const conn = await createConnection({
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)),
    timezone: url.searchParams.get("timezone") ?? "Z", multipleStatements: true, connectTimeout: 30000,
  });
  try {
    const policy = {
      historyMode: process.env.MIGRATION_HISTORY_MODE ?? "original",
      foreignKeyMode: process.env.MIGRATION_FOREIGN_KEY_MODE ?? "database",
    };
    console.log(`[migrate] history_mode=${policy.historyMode}, foreign_key_mode=${policy.foreignKeyMode}`);
    const count = await applyMigrations(conn, migrationsDirectory, policy);
    console.log(`[migrate] applied ${count} new migration(s)`);
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[migrate] fatal:", error?.message ?? error); process.exitCode = 1; });
}
