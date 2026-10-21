import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("mysql2/promise", () => ({ createConnection: mocks.connect }));
import { applyMigrations } from "../../scripts/migrate-deploy.mjs";

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-ob-lock-"));
  directories.push(directory);
  await mkdir(join(directory, "001"));
  await writeFile(join(directory, "001", "migration.sql"), "CREATE TABLE compatibility_probe (id INT);");
  const lock = Object.assign(new EventEmitter(), {
    query: vi.fn(async (sql: string) => sql.includes("FOR UPDATE") ? [[{ lock_name: "scheduled:migrations" }]] : [{ affectedRows: 1 }]),
    end: vi.fn(async () => {}), destroy: vi.fn(),
  });
  mocks.connect.mockResolvedValue(lock);
  const conn = {
    connection: { config: { host: "test", user: "limited", database: "fixture", password: "not-logged" } },
    destroy: vi.fn(),
    query: vi.fn(async (sql: string) => {
      if (sql.includes("GET_LOCK")) throw Object.assign(new Error("FUNCTION GET_LOCK does not exist"), { code: "ER_SP_DOES_NOT_EXIST", errno: 1305 });
      if (sql.includes("SELECT migration_name")) return [[]];
      return [{ affectedRows: 1 }];
    }),
  };
  return { directory, conn, lock };
}

it.each(["original", "strict", "legacy"])("runs %s migrations when OceanBase has no GET_LOCK, using a separate locking transaction", async (historyMode) => {
  const { directory, conn, lock } = await fixture();
  await expect(applyMigrations(conn, directory, { historyMode, foreignKeyMode: "application" })).resolves.toBe(1);
  expect(lock.query.mock.calls.some(([sql]) => sql.includes("FOR UPDATE"))).toBe(true);
  expect(lock.query.mock.calls.some(([sql]) => sql.includes("compatibility_probe"))).toBe(false);
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("compatibility_probe"))).toBe(true);
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("RELEASE_LOCK"))).toBe(false);
  expect(lock.query.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
  expect(lock.end).toHaveBeenCalledOnce();
});

it("does not treat a permission error as an unsupported-function error", async () => {
  const { directory, conn } = await fixture();
  conn.query.mockRejectedValue(Object.assign(new Error("execute command denied"), { errno: 1370 }));
  await expect(applyMigrations(conn, directory)).rejects.toThrow("execute command denied");
  expect(mocks.connect).not.toHaveBeenCalled();
});

it("stops before migrations when the table lock cannot be acquired and closes its connection", async () => {
  const { directory, conn, lock } = await fixture();
  lock.query.mockImplementation(async (sql: string) => {
    if (sql.includes("FOR UPDATE")) throw new Error("Lock wait timeout exceeded");
    return [{ affectedRows: 1 }];
  });
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/lock wait timeout/i);
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("compatibility_probe"))).toBe(false);
  expect(lock.end).toHaveBeenCalledOnce();
});

it("releases the fallback lock on migration failure without masking the SQL error", async () => {
  const { directory, conn, lock } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => {
    if (sql.includes("compatibility_probe")) throw new Error("DDL failed");
    return query(sql);
  });
  lock.query.mockImplementation(async (sql: string) => {
    if (sql === "ROLLBACK") throw new Error("connection already lost");
    return sql.includes("FOR UPDATE") ? [[{ lock_name: "scheduled:migrations" }]] : [{ affectedRows: 1 }];
  });
  await expect(applyMigrations(conn, directory)).rejects.toThrow("DDL failed");
  expect(lock.end).toHaveBeenCalledOnce();
});

it("aborts the migration connection if the dedicated lock connection fails", async () => {
  const { directory, conn, lock } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => {
    if (sql.includes("compatibility_probe")) {
      lock.emit("error", new Error("lock connection lost"));
      throw new Error("migration connection closed");
    }
    return query(sql);
  });
  await expect(applyMigrations(conn, directory)).rejects.toThrow();
  expect(conn.destroy).toHaveBeenCalledOnce();
});
