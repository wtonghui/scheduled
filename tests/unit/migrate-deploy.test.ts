import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyMigrations } from "../../scripts/migrate-deploy-validated.mjs";
import { checkRelations } from "../../scripts/check-relations.mjs";

const paths: string[] = [];
afterEach(async () => { for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture(history: unknown[]) {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-migrate-test-"));
  paths.push(directory);
  await mkdir(join(directory, "001"));
  await writeFile(join(directory, "001", "migration.sql"), "SELECT 42;");
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
    if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (sql.includes("SELECT migration_name")) return [history];
    return [{ affectedRows: 1 }];
  });
  return { directory, query };
}
it("blocks failed and unfinished migrations instead of skipping them", async () => {
  const { directory, query } = await fixture([{ migration_name: "001", checksum: "old", finished_at: null, logs: "DDL failed", applied_steps_count: 0 }]);
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/failed|unfinished/i);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 42;")).toBe(false);
});
it("blocks historical SQL drift", async () => {
  const { directory, query } = await fixture([{ migration_name: "001", checksum: "wrong", finished_at: new Date(), logs: null, applied_steps_count: 1 }]);
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/checksum/i);
});
it("accepts historical checksums across LF/CRLF line endings", async () => {
  const { directory, query } = await fixture([{ migration_name: "001",
    checksum: createHash("sha256").update("SELECT 42;\r\n").digest("hex"),
    finished_at: new Date(), logs: null, applied_steps_count: 1 }]);
  await writeFile(join(directory, "001", "migration.sql"), "SELECT 42;\n");
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => /INSERT INTO|UPDATE/.test(sql))).toBe(false);
});
it("records a normalized checksum for new migrations regardless of line endings", async () => {
  const { directory, query } = await fixture([]);
  await writeFile(join(directory, "001", "migration.sql"), "SELECT 42;\r\n");
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1);
  const insert = query.mock.calls.find(([sql]) => typeof sql === "string" && sql.startsWith("INSERT INTO `_prisma_migrations`"));
  expect(insert?.[1]?.[1]).toBe(createHash("sha256").update("SELECT 42;\n").digest("hex"));
});
it("releases the deployment lock after a SQL failure and leaves the migration unfinished", async () => {
  const { directory, query } = await fixture([]);
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
    if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (sql.includes("SELECT migration_name")) return [[]];
    if (sql === "SELECT 42;") throw new Error("DDL failed");
    return [{ affectedRows: 1 }];
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow("DDL failed");
  expect(query.mock.calls.some(([sql]) => sql.includes("RELEASE_LOCK"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => /SET finished_at = \?, logs/.test(sql))).toBe(false);
});

it("accepts completed baselines with zero applied steps without modifying history", async () => {
  const { directory, query } = await fixture([{ migration_name: "001",
    checksum: createHash("sha256").update("SELECT 42;").digest("hex"),
    finished_at: new Date(), logs: null, applied_steps_count: 0 }]);
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => /INSERT INTO|UPDATE/.test(sql))).toBe(false);
});

async function legacyInit() {
  const name = "20260820072048_init";
  const sql = await readFile(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
  const record = { id: "legacy-failure", migration_name: name,
    checksum: createHash("sha512").update(sql).digest("hex").slice(0, 64),
    finished_at: new Date(), logs: "REFERENCES command denied to user 'hxagent'@'%' for table 'tenant'",
    applied_steps_count: 0 };
  const records = [record];
  const { directory, query } = await fixture([record]);
  await mkdir(join(directory, name));
  await writeFile(join(directory, name, "migration.sql"), sql);
  const columns = Array.from(sql.matchAll(/CREATE TABLE `([^`]+)` \(([\s\S]*?)\) DEFAULT/g))
    .flatMap(([, table, body]) => Array.from(body!.matchAll(/^\s+`([^`]+)` /gm))
      .map(([, column]) => ({ table_name: table, column_name: column })));
  const foreignKeys = Array.from(sql.matchAll(/ALTER TABLE `([^`]+)` ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`\(`([^`]+)`\) ON DELETE (RESTRICT|CASCADE) ON UPDATE (CASCADE);/g))
    .map(([statement, table, name, column, parent, parentColumn, onDelete, onUpdate]) => ({
      statement, table_name: table, constraint_name: name, column_name: column,
      referenced_table_name: parent, referenced_column_name: parentColumn,
      delete_rule: onDelete, update_rule: onUpdate,
    }));
  const existing = foreignKeys.slice(0, 1); // An earlier manual repair already added one FK.
  query.mockImplementation(async (statement: string) => {
    if (statement.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
    if (statement.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (statement.includes("FROM `_prisma_migrations`")) return [records];
    if (statement.includes("information_schema.COLUMNS")) return [columns];
    if (statement.includes("invalid_count")) return [[{ invalid_count: 0 }]];
    if (statement.includes("information_schema.KEY_COLUMN_USAGE")) return [existing];
    const fk = foreignKeys.find((key) => key.statement === statement);
    if (fk) existing.push(fk);
    return [{ affectedRows: 1 }];
  });
  return { directory, query, record, records, columns, existing, foreignKeys };
}

it("verifies init references without adding constraints and preserves the original failure", async () => {
  const { directory, query, foreignKeys } = await legacyInit();
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1); // fixture's new 001 migration
  const statements = query.mock.calls.map(([sql]) => sql);
  expect(statements).not.toContain(foreignKeys[0]!.statement);
  for (const fk of foreignKeys.slice(1)) expect(statements).not.toContain(fk.statement);
  expect(statements.some((sql) => sql.startsWith("CREATE TABLE `tenant`"))).toBe(false);
  expect(statements.some((sql) => sql.includes("SET rolled_back_at"))).toBe(true);
  expect(statements.some((sql) => sql.includes("SET logs = NULL"))).toBe(false);
});

it("does not repair an init whose base columns are missing", async () => {
  const { directory, query, columns } = await legacyInit();
  columns.pop();
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/missing.*column/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("rejects database foreign-key mode before changing history", async () => {
  const { directory, query } = await legacyInit();
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("ALTER TABLE")) throw new Error("REFERENCES command denied to user 'hxagent'@'%' for table 'tenant'");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "database" })).rejects.toThrow(/foreign-key mode/i);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at") || sql.startsWith("INSERT INTO"))).toBe(false);
});

it("does not treat unrelated historical init errors as repairable", async () => {
  const { directory, query, record } = await legacyInit();
  record.logs = "syntax error";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/failed|unfinished/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("validates all checksums before attempting any repair", async () => {
  const { directory, query, record } = await legacyInit();
  record.checksum = "wrong";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/checksum/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("rejects an existing named foreign key pointing to the wrong column", async () => {
  const { directory, query, existing } = await legacyInit();
  existing[0]!.referenced_column_name = "wrong_id";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/foreign key.*mismatch/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("removes legacy constraints only after reference checks and supports repeated cutover", async () => {
  const keys = [{ TABLE_NAME: "task", CONSTRAINT_NAME: "legacy_fk" }];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes("TABLE_CONSTRAINTS")) return [keys.slice()];
    if (sql.includes("DROP FOREIGN KEY")) {
      expect(params).toEqual(["task", "legacy_fk"]);
      keys.pop();
    }
    return [[]];
  });
  await expect(checkRelations({ query })).rejects.toThrow(/foreign keys remain/);
  await checkRelations({ query }, true);
  await checkRelations({ query }, true);
  expect(query.mock.calls.filter(([sql]) => sql.includes("DROP FOREIGN KEY"))).toHaveLength(1);
});

it("refuses cutover when ownership validation fails", async () => {
  const query = vi.fn(async (sql: string) => sql.includes("TABLE_CONSTRAINTS")
    ? [[{ table_name: "task", constraint_name: "legacy_fk" }]] : [[{ invalid: 1 }]]);
  await expect(checkRelations({ query }, true)).rejects.toThrow(/invalid references/);
  expect(query.mock.calls.some(([sql]) => sql.includes("DROP FOREIGN KEY"))).toBe(false);
});

it("rolls back history resolution if the replacement success record cannot be inserted", async () => {
  const { directory, query } = await legacyInit();
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("INSERT INTO")) throw new Error("history insert failed");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/history insert failed/);
  const statements = query.mock.calls.map(([sql]) => sql);
  expect(statements).toContain("ROLLBACK");
  expect(statements).not.toContain("COMMIT");
  expect(statements.some((sql) => sql.includes("RELEASE_LOCK"))).toBe(true);
});

it("accepts uppercase metadata field names from database drivers", async () => {
  const { directory, query } = await legacyInit();
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    const result = await original(sql);
    if (sql.includes("information_schema.") && Array.isArray(result[0])) {
      return [result[0].map((row) => Object.fromEntries(Object.entries(row as object).map(([key, value]) => [key.toUpperCase(), value])))];
    }
    return result;
  });
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1);
});

it("legacy mode skips old JS failure records but still executes unrecorded migrations", async () => {
  const history = [{ migration_name: "001",
    checksum: createHash("sha512").update("SELECT 42;").digest("hex").slice(0, 64),
    finished_at: new Date(), logs: "REFERENCES command denied to user hxagent", applied_steps_count: 0 }];
  const { directory, query } = await fixture(history);
  await mkdir(join(directory, "002"));
  await writeFile(join(directory, "002", "migration.sql"), "SELECT 43;");
  await expect(applyMigrations({ query }, directory, { historyMode: "legacy" })).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 42;")).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 43;")).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("legacy mode also skips init recovery and leaves foreign keys and failed history unchanged", async () => {
  const { directory, query } = await legacyInit();
  await expect(applyMigrations({ query }, directory, { historyMode: "legacy" })).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("legacy mode cannot skip a failed migration written by the new runner", async () => {
  const { directory, query } = await fixture([{ migration_name: "001",
    checksum: createHash("sha256").update("SELECT 42;").digest("hex"),
    finished_at: null, logs: "DDL failed", applied_steps_count: 0 }]);
  await expect(applyMigrations({ query }, directory, { historyMode: "legacy" })).rejects.toThrow(/failed|unfinished/i);
});

it("legacy mode still blocks drift in old historical SQL", async () => {
  const { directory, query } = await fixture([{ migration_name: "001", checksum: "changed",
    finished_at: new Date(), logs: "DDL failed", applied_steps_count: 0 }]);
  await expect(applyMigrations({ query }, directory, { historyMode: "legacy" })).rejects.toThrow(/checksum/i);
});

it("legacy mode still fails when a newly executed migration fails", async () => {
  const { directory, query } = await fixture([]);
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql === "SELECT 42;") throw new Error("new DDL failed");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory, { historyMode: "legacy" })).rejects.toThrow(/new DDL failed/);
});

it("rejects unknown history modes instead of silently choosing a migration policy", async () => {
  const { directory, query } = await fixture([]);
  await expect(applyMigrations({ query }, directory, { historyMode: "legcy" })).rejects.toThrow(/history.*mode/i);
});

it("application mode resolves the known init failure after checking data without creating foreign keys", async () => {
  const { directory, query } = await legacyInit();
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("invalid_count"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(true);
});

it("application mode removes only supported standalone FK statements from fresh migrations", async () => {
  const { directory, query } = await fixture([]);
  await writeFile(join(directory, "001", "migration.sql"), "CREATE TABLE `child` (`id` INT);\nALTER TABLE `child` ADD CONSTRAINT `child_parent` FOREIGN KEY (`id`) REFERENCES `parent`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;");
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql.includes("CREATE TABLE `child`") && sql.includes("FOREIGN KEY"))).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("CREATE TABLE `child`"))).toBe(true);
});

it("rejects unknown foreign-key modes", async () => {
  const { directory, query } = await fixture([]);
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "offf" })).rejects.toThrow(/foreign.key.*mode/i);
});

it("application mode refuses orphan data rather than hiding it behind a successful recovery", async () => {
  const { directory, query } = await legacyInit();
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => sql.includes("invalid_count") ? [[{ invalid_count: 1 }]] : original(sql));
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).rejects.toThrow(/invalid references/i);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("application mode blocks unsupported inline foreign keys before executing business DDL", async () => {
  const { directory, query } = await fixture([]);
  await writeFile(join(directory, "001", "migration.sql"), "CREATE TABLE child (id INT, FOREIGN KEY (id) REFERENCES parent(id));");
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).rejects.toThrow(/unsupported foreign key DDL/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("CREATE TABLE child") || sql.startsWith("INSERT INTO"))).toBe(false);
});

it("application mode resolves all verified duplicate init attempts without recreating tables", async () => {
  const { directory, query, record, records } = await legacyInit();
  records.push({ ...record, id: "second-init-failure" });
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).resolves.toBe(1);
  expect(query.mock.calls.filter(([sql]) => sql.includes("SET rolled_back_at"))).toHaveLength(2);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});
