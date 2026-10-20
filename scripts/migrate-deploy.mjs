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

export async function applyMigrations(conn, directory = migrationsDirectory) {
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
    const [rows] = await conn.query("SELECT migration_name, checksum, finished_at, logs, applied_steps_count FROM `_prisma_migrations` WHERE rolled_back_at IS NULL");
    const history = new Map();
    for (const source of rows) {
      const row = Object.fromEntries(Object.entries(source).map(([k, v]) => [k.toLowerCase(), v]));
      if (!row.finished_at || row.logs || Number(row.applied_steps_count) < 1) {
        throw new Error(`failed or unfinished migration ${row.migration_name}; inspect and explicitly resolve before deployment`);
      }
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
    const count = await applyMigrations(conn);
    console.log(`[migrate] applied ${count} new migration(s)`);
  } finally { await conn.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[migrate] fatal:", error?.message ?? error); process.exitCode = 1; });
}
