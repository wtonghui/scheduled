import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyMigrations } from "../../scripts/migrate-deploy.mjs";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function fixture(history: Array<Record<string, unknown>>) {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-original-"));
  directories.push(directory);
  for (const [name, sql] of [["001", "SELECT 41;"], ["002", "SELECT 42;"]]) {
    await mkdir(join(directory, name));
    await writeFile(join(directory, name, "migration.sql"), sql);
  }
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
    if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (sql.includes("SELECT migration_name")) return [history];
    if (sql.startsWith("INSERT INTO")) history.push({ migration_name: params?.[2] });
    return [{ affectedRows: 1 }];
  });
  return { directory, query, history };
}

it("defaults to the original name-only history check, skipping failed duplicates and ignoring old missing files", async () => {
  const { directory, query } = await fixture([
    { migration_name: "001", checksum: "wrong", finished_at: null, logs: "DDL failed" },
    { migration_name: "001", checksum: "different", finished_at: null, logs: "another failure" },
    { migration_name: "old-name-not-in-this-release", logs: "historical error" },
  ]);
  await expect(applyMigrations({ query }, directory)).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 41;")).toBe(false);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 42;")).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET rolled_back_at") || sql.includes("information_schema"))).toBe(false);
});

it("accepts original explicitly even when all recorded attempts are incomplete", async () => {
  const { directory, query } = await fixture([{ migration_name: "001" }, { migration_name: "002" }]);
  await expect(applyMigrations({ query }, directory, { historyMode: "original" })).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO"))).toBe(false);
});

it("still aborts a newly executed SQL failure and preserves its original error", async () => {
  const { directory, query } = await fixture([{ migration_name: "001" }]);
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql === "SELECT 42;") throw new Error("new SQL failed");
    return original(sql, params);
  });
  await expect(applyMigrations({ query }, directory)).rejects.toThrow(/new SQL failed/);
  expect(query.mock.calls.some(([sql]) => sql.includes("SET logs"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("RELEASE_LOCK"))).toBe(true);
  query.mockClear();
  // This is intentionally the old behavior: an existing failed attempt is skipped on restart.
  await expect(applyMigrations({ query }, directory)).resolves.toBe(0);
  expect(query.mock.calls.some(([sql]) => sql === "SELECT 42;")).toBe(false);
});

it("keeps the strict version available when explicitly selected", async () => {
  const { directory, query } = await fixture([{ migration_name: "001", logs: "DDL failed", finished_at: null }]);
  await expect(applyMigrations({ query }, directory, { historyMode: "strict" })).rejects.toThrow(/failed|unfinished/i);
});

it("blocks startup after an unfinished Run queue migration", async () => {
  const name = "20261221000400_run_queue";
  const { directory, query } = await fixture([{ migration_name: name }]);
  await mkdir(join(directory, name));
  await expect(applyMigrations({ query }, directory, { startupUpgrade: true })).rejects.toThrow(name);
  expect(query.mock.calls.some(([sql]) => sql.includes("RELEASE_LOCK"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO"))).toBe(false);
});

it("retains fixed-permission handling for new SQL in original mode", async () => {
  const { directory, query } = await fixture([{ migration_name: "001" }]);
  await writeFile(join(directory, "002", "migration.sql"), "CREATE TABLE `child` (`id` INT);\nALTER TABLE `child` ADD CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parent`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;");
  await expect(applyMigrations({ query }, directory, { historyMode: "original", foreignKeyMode: "application" })).resolves.toBe(1);
  expect(query.mock.calls.some(([sql]) => sql.includes("CREATE TABLE `child`") && !sql.includes("FOREIGN KEY"))).toBe(true);
});
