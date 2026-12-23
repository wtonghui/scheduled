import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "mysql2/promise";
import { acquireMigrationLock } from "./migration-lock.mjs";
import { migrationCollation, prepareMigrationSession } from "./migration-collation.mjs";
import { applyMigrations as applyValidatedMigrations, migrationSql, ensureAttachmentColumns } from "./migrate-deploy-validated.mjs";

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "prisma", "migrations");
const attachmentMigration = "20261019100000_add_email_attachment_filename";
const firstQueueReleaseMigration = "20261123000000_add_field_alias";

export async function applyMigrations(conn, directory = migrationsDirectory, { historyMode = "original", foreignKeyMode = "application", startupUpgrade = false } = {}) {
  if (!["original", "strict", "legacy"].includes(historyMode)) throw new Error(`invalid migration history mode: ${historyMode}; expected original, strict or legacy`);
  if (foreignKeyMode !== "application") throw new Error("invalid foreign-key mode; only application is supported");
  if (historyMode !== "original") return applyValidatedMigrations(conn, directory, { historyMode, foreignKeyMode });

  const lock = await acquireMigrationLock(conn);
  try {
    const collation = await migrationCollation(conn);
    await conn.query(`CREATE TABLE IF NOT EXISTS \`_prisma_migrations\` (
      id VARCHAR(36) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL,
      finished_at DATETIME(3) NULL, migration_name VARCHAR(255) NOT NULL,
      logs TEXT NULL, rolled_back_at DATETIME(3) NULL,
      started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      applied_steps_count INTEGER UNSIGNED NOT NULL DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE ${collation}`);
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
    const releaseNames = names.filter((name) => name >= firstQueueReleaseMigration);
    if (startupUpgrade && releaseNames.length) {
      const [unfinished] = await conn.query(`SELECT migration_name FROM \`_prisma_migrations\`
        WHERE migration_name IN (?) AND finished_at IS NULL AND rolled_back_at IS NULL
        ORDER BY migration_name LIMIT 1`, [releaseNames]);
      if (unfinished.length) {
        throw new Error(`unfinished migration blocks startup: ${unfinished[0].migration_name ?? unfinished[0].MIGRATION_NAME}`);
      }
    }
    // Original deployment policy: presence of an active record is enough to skip.
    // Deliberately do not validate status, checksum, duplicates or old file names.
    const [rows] = await conn.query("SELECT migration_name FROM `_prisma_migrations` WHERE rolled_back_at IS NULL");
    const recorded = new Set(rows.map((row) => row.migration_name ?? row.MIGRATION_NAME));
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
      const executableSql = migrationSql(sql, foreignKeyMode, collation);
      const id = randomUUID();
      const checksum = createHash("sha256").update(sql.replace(/\r\n?/g, "\n")).digest("hex");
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
    lock.assertHeld();
    return applied;
  } finally { await lock.release(); }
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
    await prepareMigrationSession(conn);
    const policy = {
      historyMode: process.env.MIGRATION_HISTORY_MODE ?? "original",
      foreignKeyMode: process.env.MIGRATION_FOREIGN_KEY_MODE ?? "application",
      startupUpgrade: process.env.RUN_UPGRADE_ON_STARTUP === "true",
    };
    console.log(`[migrate] history_mode=${policy.historyMode}, foreign_key_mode=${policy.foreignKeyMode}`);
    const count = await applyMigrations(conn, migrationsDirectory, policy);
    console.log(`[migrate] applied ${count} new migration(s)`);
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[migrate] fatal:", error?.message ?? error); process.exitCode = 1; });
}
