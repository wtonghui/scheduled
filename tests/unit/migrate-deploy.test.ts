import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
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
