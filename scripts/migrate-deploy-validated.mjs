import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "mysql2/promise";
import { acquireMigrationLock } from "./migration-lock.mjs";
import { migrationCollation, prepareMigrationSession } from "./migration-collation.mjs";

// Shared SQL execution helpers; validation/recovery behavior remains preserved here.
export { migrationSql, ensureAttachmentColumns };

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "prisma", "migrations");
const normalizeSqlLineEndings = (sql) => sql.replace(/\r\n?/g, "\n");
const checksum = (sql) => createHash("sha256").update(normalizeSqlLineEndings(sql)).digest("hex");
// Existing releases used the legacy sha512 digest. Validate it before allowing a transition.
// Historical records may have been computed from LF or CRLF checkouts.
const sqlLineEndingVariants = (sql) => {
  const lf = normalizeSqlLineEndings(sql);
  const crlf = lf.replace(/\n/g, "\r\n");
  return new Set([sql, lf, crlf]);
};
const acceptedChecksums = (sql) => new Set(
  [...sqlLineEndingVariants(sql)].flatMap((variant) => [
    createHash("sha256").update(variant).digest("hex"),
    createHash("sha512").update(variant).digest("hex").slice(0, 64),
  ]),
);
const acceptedLegacyChecksums = (sql) => new Set(
  [...sqlLineEndingVariants(sql)].map((variant) =>
    createHash("sha512").update(variant).digest("hex").slice(0, 64)),
);
const normalizeRow = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
const isLegacyInitFailure = (row) => row.migration_name === "20260820072048_init"
  && /REFERENCES command denied to user/i.test(row.logs ?? "");
const foreignKeyPattern = () => /ALTER TABLE `([^`]+)` ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`\(`([^`]+)`\) ON DELETE (RESTRICT|CASCADE) ON UPDATE (CASCADE);/g;

function migrationSql(sql, foreignKeyMode, collation = "utf8mb4_unicode_ci") {
  sql = sql.replace(/\bCOLLATE\s+utf8mb4_unicode_ci\b/gi, `COLLATE ${collation}`);
  if (foreignKeyMode !== "application") throw new Error("invalid foreign-key mode; only application is supported");
  const result = sql.replace(foreignKeyPattern(), "");
  const statements = result.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, "");
  if (/\b(?:FOREIGN\s+KEY|REFERENCES)\b/i.test(statements)) throw new Error("unsupported foreign key DDL in application mode; migration must separate standalone FK statements");
  return result;
}
const ownerMigration = "20260824015447_add_task_owner_token";
const attachmentMigration = "20261019100000_add_email_attachment_filename";
// Confirmed historical spelling. Do not guess dates or normalize arbitrary names.
const attachmentAlias = "202610191000000_add_email_attachment_filename";
const canonicalMigrationName = (name) => name === attachmentAlias ? attachmentMigration : name;
const migrationKind = (name) => name === "20260820072048_init" ? "init"
  : name === ownerMigration ? "owner" : name === attachmentMigration ? "attachment" : null;
const isSuccessful = (row) => !!row.finished_at && !row.logs;
const recoveryKind = (row) => {
  if (isLegacyInitFailure(row)) return "init";
  if (row.migration_name === ownerMigration && /REFERENCES command denied/i.test(row.logs ?? "")) return "owner";
  if (canonicalMigrationName(row.migration_name) === attachmentMigration && /Duplicate column name ['`]?attachment_filename/i.test(row.logs ?? "")) return "attachment";
  return null;
};

// Only the original init has all CREATE TABLE statements before its FK statements.
// Never replay its CREATE TABLE section against a database containing user data.
async function recoverLegacyInit(conn, migration, foreignKeyMode) {
  const { name, sql } = migration;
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
  await ensureForeignKeys(conn, keys, name, foreignKeyMode);
  await resolveRecoveredMigration(conn, migration);
}

async function ensureForeignKeys(conn, keys, name, foreignKeyMode) {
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
  if (foreignKeyMode === "application") {
    for (const key of keys) {
      const [rows] = await conn.query(`SELECT COUNT(*) AS invalid_count FROM \`${key.table_name}\` child
        LEFT JOIN \`${key.referenced_table_name}\` parent ON child.\`${key.column_name}\` = parent.\`${key.referenced_column_name}\`
        WHERE child.\`${key.column_name}\` IS NOT NULL AND parent.\`${key.referenced_column_name}\` IS NULL`);
      if (Number(normalizeRow(rows[0]).invalid_count) !== 0) throw new Error(`cannot recover ${name}: invalid references for ${key.constraint_name}; application mode does not delete orphan data`);
    }
    console.warn(`[migrate] ${name}: application-managed relationships; ${missing.length} missing foreign key(s) intentionally not created; data references verified`);
    return;
  }
  throw new Error("invalid foreign-key mode; only application is supported");
}

async function resolveRecoveredMigration(conn, { name, sql, previous, previousRows = [previous] }) {
  // Keep the original error record, following Prisma resolve's append-only model.
  // DDL commits independently; if this transaction fails, another run checks the FKs again.
  await conn.query("START TRANSACTION");
  try {
    for (const record of previousRows) {
      await conn.query("UPDATE `_prisma_migrations` SET rolled_back_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND rolled_back_at IS NULL", [record.id]);
    }
    await conn.query("INSERT INTO `_prisma_migrations` (id, checksum, migration_name, finished_at, applied_steps_count) VALUES (?, ?, ?, CURRENT_TIMESTAMP(3), 1)", [randomUUID(), checksum(sql), name]);
    await conn.query("COMMIT");
  } catch (error) { await conn.query("ROLLBACK"); throw error; }
  console.log(`[migrate] recovered ${name}; original failure retained in migration history`);
}

async function readColumns(conn) {
  const [rows] = await conn.query(`SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`);
  return rows.map(normalizeRow);
}

function matchesVarchar(column, nullable) {
  return column && String(column.data_type).toLowerCase() === "varchar"
    && Number(column.character_maximum_length) === 191 && column.is_nullable === nullable;
}

async function recoverOwner(conn, migration, foreignKeyMode) {
  const columns = await readColumns(conn);
  const owner = columns.find((c) => c.table_name === "task" && c.column_name === "owner_token_id");
  if (!matchesVarchar(owner, "NO")) throw new Error("cannot recover owner_token_id: missing column or definition mismatch; existing task ownership was not changed");
  // The old backfill assigned the globally earliest token. Never repeat it or
  // silently move ownership across tenants when repairing a failed FK.
  const [invalid] = await conn.query(`SELECT COUNT(*) AS invalid_count FROM task t
    LEFT JOIN api_token a ON a.id = t.owner_token_id
    WHERE a.id IS NULL OR a.tenant_id <> t.tenant_id`);
  if (Number(normalizeRow(invalid[0]).invalid_count) !== 0) {
    throw new Error("cannot recover owner migration: invalid or cross-tenant owner references; resolve task ownership explicitly before retrying");
  }
  const [rawIndexes] = await conn.query(`SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task'`);
  const index = rawIndexes.map(normalizeRow).filter((i) => i.index_name === "task_owner_token_id_idx");
  if (index.length && (index.length !== 1 || index[0].column_name !== "owner_token_id"
    || Number(index[0].seq_in_index) !== 1 || Number(index[0].non_unique) !== 1)) {
    throw new Error("cannot recover owner migration: index task_owner_token_id_idx definition mismatch");
  }
  if (!index.length) await conn.query("CREATE INDEX `task_owner_token_id_idx` ON `task`(`owner_token_id`)");
  await ensureForeignKeys(conn, [{
    statement: "ALTER TABLE `task` ADD CONSTRAINT `task_owner_token_id_fkey` FOREIGN KEY (`owner_token_id`) REFERENCES `api_token`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;",
    table_name: "task", constraint_name: "task_owner_token_id_fkey", column_name: "owner_token_id",
    referenced_table_name: "api_token", referenced_column_name: "id", delete_rule: "RESTRICT", update_rule: "CASCADE",
  }], migration.name, foreignKeyMode);
  await resolveRecoveredMigration(conn, migration);
}

async function ensureAttachmentColumns(conn) {
  const tables = ["email_log", "email_log_archive"];
  const columns = await readColumns(conn);
  const find = (rows, table) => rows.find((c) => c.table_name === table && c.column_name === "attachment_filename");
  // Validate both tables before executing DDL on either one.
  for (const table of tables) {
    const column = find(columns, table);
    if (column && !matchesVarchar(column, "YES")) throw new Error(`${table}.attachment_filename definition mismatch; expected nullable VARCHAR(191)`);
  }
  for (const table of tables) {
    if (!find(columns, table)) await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`attachment_filename\` VARCHAR(191) NULL`);
  }
  const verified = await readColumns(conn);
  if (tables.some((table) => !matchesVarchar(find(verified, table), "YES"))) throw new Error("attachment_filename verification failed; migration history unchanged");
}

export async function applyMigrations(conn, directory = migrationsDirectory, { historyMode = "strict", foreignKeyMode = "application" } = {}) {
  if (!["strict", "legacy"].includes(historyMode)) throw new Error(`invalid migration history mode: ${historyMode}; expected strict or legacy`);
  if (foreignKeyMode !== "application") throw new Error("invalid foreign-key mode; only application is supported");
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
    const [rows] = await conn.query("SELECT migration_name, id, checksum, finished_at, logs, applied_steps_count FROM `_prisma_migrations` WHERE rolled_back_at IS NULL");
    const history = new Map();
    for (const source of rows) {
      const row = normalizeRow(source);
      // Prisma baselines/resolve may have 0 steps. That counter is deprecated.
      // Keep checking logs because the old JS runner set finished_at even on failure.
      if ((!row.finished_at || row.logs) && !recoveryKind(row)
        && !(historyMode === "legacy" && row.finished_at)) {
        throw new Error(`failed or unfinished migration ${row.migration_name}; inspect and explicitly resolve before deployment`);
      }
      const name = canonicalMigrationName(row.migration_name);
      const attempts = history.get(name) ?? [];
      attempts.push(row);
      history.set(name, attempts);
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
    const migrations = [];
    for (const name of names) {
      const sql = await readFile(join(directory, name, "migration.sql"), "utf8");
      const previousRows = history.get(name) ?? [];
      // Validate every attempt, not just whichever row happens to be selected.
      for (const record of previousRows) {
        if (!acceptedChecksums(sql).has(record.checksum)) {
          throw new Error(`checksum mismatch for applied migration ${record.migration_name}, record ${record.id}`);
        }
      }
      const previous = previousRows.find((row) => !isSuccessful(row)) ?? previousRows[0];
      const needsConsolidation = previousRows.length > 1 || previousRows.some((row) => row.migration_name !== name);
      if (needsConsolidation && (!migrationKind(name) || previousRows.some((row) => !isSuccessful(row) && !recoveryKind(row)))) {
        throw new Error(`multiple active migration records for ${name}; contains unsupported history, inspect before deployment`);
      }
      // Validate unsupported DDL before any historical repair or new migration.
      migrations.push({ name, sql, previous, previousRows, needsConsolidation, executableSql: migrationSql(sql, foreignKeyMode, collation) });
    }
    for (const name of history.keys()) {
      if (!names.includes(name)) throw new Error(`applied migration ${name} is missing from this release`);
    }
    const legacySkipped = new Set();
    for (const { name, sql, previous, needsConsolidation } of migrations) {
      if (!previous || (!previous.logs && previous.finished_at)) continue;
      // Explicit compatibility with the old JS runner only. Its completed error
      // records use a distinct checksum. Never hide failures from the new runner.
      if (!needsConsolidation && historyMode === "legacy" && previous.finished_at && acceptedLegacyChecksums(sql).has(previous.checksum)) {
        legacySkipped.add(name);
      } else if (!recoveryKind(previous)) {
        throw new Error(`failed or unfinished migration ${name}; inspect and explicitly resolve before deployment`);
      }
    }
    for (const migration of migrations) {
      if (legacySkipped.has(migration.name)) {
        console.warn(`[migrate] legacy mode: skipping recorded historical failure ${migration.name}; original error record preserved, missing foreign keys are NOT repaired`);
      } else if (migration.previous) {
        const kind = recoveryKind(migration.previous) ?? (migration.needsConsolidation ? migrationKind(migration.name) : null);
        if (migration.needsConsolidation) {
          console.log(`[migrate] reconciling ${migration.previousRows.length} verified history record(s) for ${migration.name}; original names and logs will be preserved`);
        }
        if (kind === "init") await recoverLegacyInit(conn, migration, foreignKeyMode);
        if (kind === "owner") await recoverOwner(conn, migration, foreignKeyMode);
        if (kind === "attachment") {
          await ensureAttachmentColumns(conn);
          await resolveRecoveredMigration(conn, migration);
        }
      }
    }
    let applied = 0;
    for (const { name, sql, previous, executableSql } of migrations) {
      if (previous) continue;
      const id = randomUUID();
      console.log(`[migrate] applying ${name} ...`);
      await conn.query("INSERT INTO `_prisma_migrations` (id, checksum, migration_name, applied_steps_count) VALUES (?, ?, ?, 0)", [id, checksum(sql), name]);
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
  } finally {
    await lock.release();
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
    await prepareMigrationSession(conn);
    const policy = {
      historyMode: process.env.MIGRATION_HISTORY_MODE ?? "strict",
      foreignKeyMode: process.env.MIGRATION_FOREIGN_KEY_MODE ?? "application",
    };
    console.log(`[migrate] history_mode=${policy.historyMode}, foreign_key_mode=${policy.foreignKeyMode}`);
    const count = await applyMigrations(conn, migrationsDirectory, policy);
    console.log(`[migrate] applied ${count} new migration(s)`);
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[migrate] fatal:", error?.message ?? error); process.exitCode = 1; });
}
