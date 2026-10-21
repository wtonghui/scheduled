import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyMigrations } from "../../scripts/migrate-deploy-validated.mjs";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const ownerName = "20260824015447_add_task_owner_token";
const attachmentName = "20261019100000_add_email_attachment_filename";
const attachmentColumn = (table: string) => ({ table_name: table, column_name: "attachment_filename", data_type: "varchar", character_maximum_length: 191, is_nullable: "YES" });

async function fixture(name: string, logs: string, modern = false) {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-recovery-"));
  directories.push(directory);
  const sql = await readFile(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
  await mkdir(join(directory, name));
  await writeFile(join(directory, name, "migration.sql"), sql);
  const record = { id: "failed-record", migration_name: name,
    checksum: createHash(modern ? "sha256" : "sha512").update(sql).digest("hex").slice(0, 64),
    finished_at: modern ? null : new Date(), logs, applied_steps_count: 0 };
  const records = [record];
  const columns = name === ownerName
    ? [{ table_name: "task", column_name: "owner_token_id", data_type: "varchar", character_maximum_length: 191, is_nullable: "NO" }]
    : [attachmentColumn("email_log")];
  const indexes = [{ index_name: "task_owner_token_id_idx", column_name: "owner_token_id", seq_in_index: 1, non_unique: 1 }];
  const keys: Record<string, string>[] = [];
  let invalidOwners = 0;
  const query = vi.fn(async (statement: string, _params?: unknown[]) => {
    if (statement.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
    if (statement.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (statement.includes("SELECT migration_name")) return [records];
    if (statement.includes("information_schema.COLUMNS")) return [columns];
    if (statement.includes("information_schema.STATISTICS")) return [indexes];
    if (statement.includes("information_schema.KEY_COLUMN_USAGE")) return [keys];
    if (statement.includes("invalid_count")) return [[{ invalid_count: invalidOwners }]];
    if (statement.includes("ADD CONSTRAINT `task_owner_token_id_fkey`")) keys.push({
      table_name: "task", constraint_name: "task_owner_token_id_fkey", column_name: "owner_token_id",
      referenced_table_name: "api_token", referenced_column_name: "id", delete_rule: "RESTRICT", update_rule: "CASCADE",
    });
    if (statement.includes("ADD COLUMN `attachment_filename`")) {
      const table = statement.includes("`email_log_archive`") ? "email_log_archive" : "email_log";
      columns.push(attachmentColumn(table));
    }
    return [{ affectedRows: 1 }];
  });
  return { directory, query, record, records, columns, indexes, keys, setInvalidOwners: (count: number) => { invalidOwners = count; } };
}

it("recovers owner-token REFERENCES failure without replaying the backfill or ADD COLUMN", async () => {
  const { directory, query } = await fixture(ownerName, "REFERENCES command denied to user 'hxagent'@'%' for table 'apitoken'");
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql.includes("ADD CONSTRAINT `task_owner_token_id_fkey`"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("ADD COLUMN") || sql.startsWith("UPDATE `task`"))).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(true);
});

it("does not resolve an owner migration when the account still lacks REFERENCES", async () => {
  const { directory, query } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("ADD CONSTRAINT")) throw new Error("REFERENCES command denied");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/REFERENCES.*privilege/i);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("blocks invalid or cross-tenant owners without silently changing task ownership", async () => {
  const { directory, query, setInvalidOwners } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  setInvalidOwners(1);
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/invalid.*owner/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE") || sql.startsWith("UPDATE `task`"))).toBe(false);
});

it("blocks a missing owner column rather than replaying the unsafe full migration", async () => {
  const { directory, query, columns } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  columns.length = 0;
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/owner_token_id/);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("recovers duplicate attachment column by adding only the missing archive column", async () => {
  const { directory, query } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'", true);
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  const ddl = query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith("ALTER TABLE"));
  expect(ddl).toEqual(["ALTER TABLE `email_log_archive` ADD COLUMN `attachment_filename` VARCHAR(191) NULL"]);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(true);
});

it("resolves history without DDL if both attachment columns already match", async () => {
  const { directory, query, columns } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  columns.push(attachmentColumn("email_log_archive"));
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("rejects incompatible attachment columns before attempting other schema changes", async () => {
  const { directory, query, columns } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  columns[0].character_maximum_length = 32;
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/attachment_filename.*mismatch/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE") || sql.includes("SET rolled_back_at"))).toBe(false);
});

it("does not raise a duplicate-column error on a fresh attachment history when the live column already exists", async () => {
  const { directory, query } = await fixture(attachmentName, "unused");
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => sql.includes("SELECT migration_name") ? [[]] : original(sql));
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql === "ALTER TABLE `email_log` ADD COLUMN `attachment_filename` VARCHAR(191) NULL")).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("keeps attachment history unresolved if adding the archive column fails", async () => {
  const { directory, query } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("ALTER TABLE")) throw new Error("ALTER command denied");
    return original(sql);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/ALTER command denied/);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("rejects an incompatible owner index without rewriting it", async () => {
  const { directory, query, indexes } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  indexes[0].column_name = "tenant_id";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/index.*mismatch/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE") || sql.startsWith("CREATE INDEX"))).toBe(false);
});

it("application mode repairs owner history and indexes without requiring REFERENCES", async () => {
  const { directory, query } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql.includes("ADD CONSTRAINT"))).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(true);
});

const attachmentAlias = "202610191000000_add_email_attachment_filename";

it("recovers duplicate failed attachment attempts after checking both columns, preserving every old row", async () => {
  const { directory, query, record, records } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  records.push({ ...record, id: "failed-again" });
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  const retirements = query.mock.calls.filter(([sql]) => sql.includes("SET rolled_back_at"));
  expect(retirements.map(([, params]) => params)).toEqual([["failed-record"], ["failed-again"]]);
  expect(query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO"))).toHaveLength(1);
  expect(query.mock.calls.filter(([sql]) => sql.startsWith("ALTER TABLE"))).toHaveLength(1);
});

it("recognizes the confirmed extra-zero attachment name without renaming or deleting old records", async () => {
  const { directory, query, record } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  record.migration_name = attachmentAlias;
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  const insertion = query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO"));
  expect(insertion?.[1]?.[2]).toBe(attachmentName);
  expect(record.migration_name).toBe(attachmentAlias);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("DELETE") || sql.includes("SET migration_name"))).toBe(false);
});

it("consolidates mixed alias and canonical success/failure rows only after verifying actual structure", async () => {
  const { directory, query, record, records } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  record.migration_name = attachmentAlias;
  records.push({ ...record, id: "prior-success", migration_name: attachmentName, logs: "", applied_steps_count: 1 });
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.filter(([sql]) => sql.includes("SET rolled_back_at"))).toHaveLength(2);
  expect(query.mock.calls.some(([sql]) => sql.includes("ADD COLUMN"))).toBe(true);
});

it("verifies successful duplicate records too instead of trusting a successful timestamp", async () => {
  const { directory, query, record, records } = await fixture(attachmentName, "");
  record.applied_steps_count = 1;
  records.push({ ...record, id: "second-success" });
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql.includes("ADD COLUMN"))).toBe(true);
});

it("checks every duplicate checksum, including a row that was not selected as the recovery candidate", async () => {
  const { directory, query, record, records } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  records.push({ ...record, id: "drifted-attempt", checksum: "wrong" });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/checksum/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE") || sql.includes("SET rolled_back_at"))).toBe(false);
});

it("does not accept arbitrary misspelled migration names", async () => {
  const { directory, query, record } = await fixture(attachmentName, "");
  record.migration_name = "2026101910000000_add_email_attachment_filename";
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/missing from this release/i);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("does not retire duplicate records if attachment column definitions conflict", async () => {
  const { directory, query, record, records, columns } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  records.push({ ...record, id: "another-failure" });
  columns[0].character_maximum_length = 32;
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/definition mismatch/i);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at"))).toBe(false);
});

it("rolls back the entire history consolidation when its success record cannot be inserted", async () => {
  const { directory, query, record, records } = await fixture(attachmentName, "Duplicate column name 'attachment_filename'");
  record.migration_name = attachmentAlias;
  records.push({ ...record, id: "another-failure" });
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("INSERT INTO")) throw new Error("simulated history write failure");
    return original(sql, params);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/simulated history write failure/);
  expect(query.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
});

it("repairs a successful extra-zero alias too, keeping exactly the canonical name for the new record", async () => {
  const { directory, query, record, columns } = await fixture(attachmentName, "");
  record.migration_name = attachmentAlias;
  columns.push(attachmentColumn("email_log_archive"));
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO"))?.[1]?.[2]).toBe(attachmentName);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("ALTER TABLE"))).toBe(false);
});

it("application mode resolves every duplicate owner permission failure without reassigning tasks", async () => {
  const { directory, query, record, records } = await fixture(ownerName, "REFERENCES command denied to user hxagent");
  records.push({ ...record, id: "another-owner-failure" });
  await expect(applyMigrations({ query }, directory, { foreignKeyMode: "application" })).resolves.toBe(0);
  expect(query.mock.calls.filter(([sql]) => sql.includes("SET rolled_back_at"))).toHaveLength(2);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE `task`") || sql.includes("ADD CONSTRAINT"))).toBe(false);
});
