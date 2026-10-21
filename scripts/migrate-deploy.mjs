import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "mysql2/promise";

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "prisma", "migrations");
const lockName = "scheduled:migrations";
const checksum = (sql) => createHash("sha256").update(sql).digest("hex");
// Existing releases used this digest. Validate it before allowing a transition.
const legacyChecksum = (sql) => createHash("sha512").update(sql).digest("hex").slice(0, 64);
const normalizeRow = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
const isLegacyInitFailure = (row) => row.migration_name === "20260820072048_init"
  && row.finished_at && Number(row.applied_steps_count) === 0
  && /REFERENCES command denied to user/i.test(row.logs ?? "");

// Only the original init has all CREATE TABLE statements before its FK statements.
// Never replay its CREATE TABLE section against a database containing user data.
async function recoverLegacyInit(conn, { name, sql, previous }) {
  if (previous.checksum !== legacyChecksum(sql)) throw new Error(`cannot automatically recover non-legacy migration ${name}`);
  const tables = [...sql.matchAll(/CREATE TABLE `([^`]+)` \(([\s\S]*?)\) DEFAULT/g)];
  const keys = [...sql.matchAll(/ALTER TABLE `([^`]+)` ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`\(`([^`]+)`\) ON DELETE (RESTRICT|CASCADE) ON UPDATE (CASCADE);/g)]
    .map(([statement, table, constraint, column, parent, parentColumn, onDelete, onUpdate]) => ({
      statement, table_name: table, constraint_name: constraint, column_name: column,
      referenced_table_name: parent, referenced_column_name: parentColumn,
      delete_rule: onDelete, update_rule: onUpdate,
    }));
  if (tables.length !== 7 || keys.length !== 7) throw new Error(`unexpected init SQL layout for ${name}`);
  const [rawColumns] = await conn.query(`SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`);
  const columns = new Set(rawColumns.map(normalizeRow).map((r) => `${r.table_name}.${r.column_name}`));
  for (const [, table, body] of tables) {
    for (const [, column] of body.matchAll(/^\s+`([^`]+)` /gm)) {
      if (!columns.has(`${table}.${column}`)) throw new Error(`cannot recover ${name}: missing base column ${table}.${column}`);
    }
  }
  const readKeys = async () => {
    const [rows] = await conn.query(`SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME,
      k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE
      FROM information_schema.KEY_COLUMN_USAGE k
      JOIN information_schema.REFERENTIAL_CONSTRAINTS r
        ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME
        AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.CONSTRAINT_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
    return rows.map(normalizeRow);
  };
  const matches = (expected, actual) => Object.keys(expected).filter((k) => k !== "statement")
    .every((k) => expected[k] === actual[k]);
  const existing = await readKeys();
  // Preflight all existing named constraints before adding any missing ones.
  const missing = [];
  for (const key of keys) {
    const found = existing.filter((r) => r.table_name === key.table_name && r.constraint_name === key.constraint_name);
    if (found.length && (found.length !== 1 || !matches(key, found[0]))) {
      throw new Error(`foreign key definition mismatch: ${key.table_name}.${key.constraint_name}`);
    }
    if (!found.length) missing.push(key);
  }
  console.log(`[migrate] recovering ${name}: ${missing.length} missing foreign key(s); existing tables are preserved`);
  for (const key of missing) {
    try { await conn.query(key.statement); }
    catch (error) {
      throw new Error(`cannot recover ${name}, foreign key ${key.constraint_name}: ${error?.message ?? error}; use a migration account with REFERENCES privilege on the referenced tables, then rerun. No migration history was changed.`, { cause: error });
    }
  }
  const verified = await readKeys();
  if (keys.some((key) => !verified.some((actual) => matches(key, actual)))) {
    throw new Error(`cannot recover ${name}: foreign key verification failed; migration history unchanged`);
  }
  // Keep the original error record, following Prisma resolve's append-only model.
  // DDL commits independently; if this transaction fails, another run checks the FKs again.
  await conn.query("START TRANSACTION");
  try {
    await conn.query("UPDATE `_prisma_migrations` SET rolled_back_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND rolled_back_at IS NULL", [previous.id]);
    await conn.query("INSERT INTO `_prisma_migrations` (id, checksum, migration_name, finished_at, applied_steps_count) VALUES (?, ?, ?, CURRENT_TIMESTAMP(3), 1)", [randomUUID(), checksum(sql), name]);
    await conn.query("COMMIT");
  } catch (error) { await conn.query("ROLLBACK"); throw error; }
  console.log(`[migrate] recovered ${name}; original failure retained in migration history`);
}

export async function applyMigrations(conn, directory = migrationsDirectory, { historyMode = "strict" } = {}) {
  if (!["strict", "legacy"].includes(historyMode)) throw new Error(`invalid migration history mode: ${historyMode}; expected strict or legacy`);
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
    const [rows] = await conn.query("SELECT migration_name, id, checksum, finished_at, logs, applied_steps_count FROM `_prisma_migrations` WHERE rolled_back_at IS NULL");
    const history = new Map();
    for (const source of rows) {
      const row = normalizeRow(source);
      // Prisma baselines/resolve may have 0 steps. That counter is deprecated.
      // Keep checking logs because the old JS runner set finished_at even on failure.
      if ((!row.finished_at || row.logs) && !isLegacyInitFailure(row)
        && !(historyMode === "legacy" && row.finished_at)) {
        throw new Error(`failed or unfinished migration ${row.migration_name}; inspect and explicitly resolve before deployment`);
      }
      if (history.has(row.migration_name)) throw new Error(`multiple active migration records for ${row.migration_name}`);
      history.set(row.migration_name, row);
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
    const migrations = [];
    for (const name of names) {
      const sql = await readFile(join(directory, name, "migration.sql"), "utf8");
      const previous = history.get(name);
      if (previous && ![checksum(sql), legacyChecksum(sql)].includes(previous.checksum)) {
        throw new Error(`checksum mismatch for applied migration ${name}`);
      }
      migrations.push({ name, sql, previous });
    }
    for (const name of history.keys()) {
      if (!names.includes(name)) throw new Error(`applied migration ${name} is missing from this release`);
    }
    const legacySkipped = new Set();
    for (const { name, sql, previous } of migrations) {
      if (!previous || (!previous.logs && previous.finished_at)) continue;
      // Explicit compatibility with the old JS runner only. Its completed error
      // records use a distinct checksum. Never hide failures from the new runner.
      if (historyMode === "legacy" && previous.finished_at && previous.checksum === legacyChecksum(sql)) {
        legacySkipped.add(name);
      } else if (!isLegacyInitFailure(previous)) {
        throw new Error(`failed or unfinished migration ${name}; inspect and explicitly resolve before deployment`);
      }
    }
    for (const migration of migrations) {
      if (legacySkipped.has(migration.name)) {
        console.warn(`[migrate] legacy mode: skipping recorded historical failure ${migration.name}; original error record preserved, missing foreign keys are NOT repaired`);
      } else if (migration.previous && isLegacyInitFailure(migration.previous)) {
        await recoverLegacyInit(conn, migration);
      }
    }
    let applied = 0;
    for (const { name, sql, previous } of migrations) {
      if (previous) continue;
      const id = randomUUID();
      console.log(`[migrate] applying ${name} ...`);
      await conn.query("INSERT INTO `_prisma_migrations` (id, checksum, migration_name, applied_steps_count) VALUES (?, ?, ?, 0)", [id, checksum(sql), name]);
      try {
        await conn.query(sql);
        await conn.query("UPDATE `_prisma_migrations` SET finished_at = CURRENT_TIMESTAMP(3), applied_steps_count = 1 WHERE id = ?", [id]);
        applied += 1;
      } catch (error) {
        await conn.query("UPDATE `_prisma_migrations` SET logs = ? WHERE id = ?", [String(error?.message ?? error), id]);
        throw error;
      }
    }
    return applied;
  } finally {
    await conn.query("SELECT RELEASE_LOCK(?)", [lockName]);
  }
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
    const count = await applyMigrations(conn, migrationsDirectory, {
      historyMode: process.env.MIGRATION_HISTORY_MODE ?? "strict",
    });
    console.log(`[migrate] applied ${count} new migration(s)`);
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[migrate] fatal:", error?.message ?? error); process.exitCode = 1; });
}
