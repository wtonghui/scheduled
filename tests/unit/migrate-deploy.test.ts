import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyMigrations } from "../../scripts/migrate-deploy.mjs";

const paths: string[] = [];
afterEach(async () => { for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture(history: unknown[]) {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-migrate-test-"));
  paths.push(directory);
  await mkdir(join(directory, "001"));
  await writeFile(join(directory, "001", "migration.sql"), "SELECT 42;");
  const query = vi.fn(async (sql: string) => {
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
it("releases the deployment lock after a SQL failure and leaves the migration unfinished", async () => {
  const { directory, query } = await fixture([]);
  query.mockImplementation(async (sql: string) => {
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
  const { directory, query } = await fixture([record]);
  await mkdir(join(directory, name));
  await writeFile(join(directory, name, "migration.sql"), sql);
  const columns = Array.from(sql.matchAll(/CREATE TABLE `([^`]+)` \(([\s\S]*?)\) DEFAULT/g))
    .flatMap(([, table, body]) => Array.from(body.matchAll(/^\s+`([^`]+)` /gm))
      .map(([, column]) => ({ table_name: table, column_name: column })));
  const foreignKeys = Array.from(sql.matchAll(/ALTER TABLE `([^`]+)` ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`\(`([^`]+)`\) ON DELETE (RESTRICT|CASCADE) ON UPDATE (CASCADE);/g))
    .map(([statement, table, name, column, parent, parentColumn, onDelete, onUpdate]) => ({
      statement, table_name: table, constraint_name: name, column_name: column,
      referenced_table_name: parent, referenced_column_name: parentColumn,
      delete_rule: onDelete, update_rule: onUpdate,
    }));
  const existing = foreignKeys.slice(0, 1); // An earlier manual repair already added one FK.
  query.mockImplementation(async (statement: string) => {
    if (statement.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (statement.includes("FROM `_prisma_migrations`")) return [[record]];
    if (statement.includes("information_schema.COLUMNS")) return [columns];
    if (statement.includes("information_schema.KEY_COLUMN_USAGE")) return [existing];
    const fk = foreignKeys.find((key) => key.statement === statement);
    if (fk) existing.push(fk);
    return [{ affectedRows: 1 }];
  });
  return { directory, query, record, columns, existing, foreignKeys };
}

it("resumes only missing init foreign keys and preserves the original failure for audit", async () => {
  const { directory, query, foreignKeys } = await legacyInit();
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1); // fixture's new 001 migration
  const statements = query.mock.calls.map(([sql]) => sql);
  expect(statements).not.toContain(foreignKeys[0].statement);
  for (const fk of foreignKeys.slice(1)) expect(statements).toContain(fk.statement);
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

it("keeps history unchanged when REFERENCES is still denied", async () => {
  const { directory, query } = await legacyInit();
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("ALTER TABLE")) throw new Error("REFERENCES command denied to user 'hxagent'@'%' for table 'tenant'");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/REFERENCES.*privilege/i);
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
  existing[0].referenced_column_name = "wrong_id";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/foreign key.*mismatch/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});
