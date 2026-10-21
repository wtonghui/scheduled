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
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes("VERSION()")) return [[{ version: "5.7.25-OceanBase-v4.2.1.8" }]];
      return sql.includes("FOR UPDATE") ? [[{ lock_name: "scheduled:migrations" }]] : [{ affectedRows: 1 }];
    }),
    end: vi.fn(async () => {}), destroy: vi.fn(),
  });
  mocks.connect.mockResolvedValue(lock);
  const conn = {
    connection: { config: { host: "test", user: "limited", database: "fixture", password: "not-logged" } },
    destroy: vi.fn(),
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes("GET_LOCK")) throw Object.assign(new Error("FUNCTION GET_LOCK does not exist"), { code: "ER_SP_DOES_NOT_EXIST", errno: 1305 });
      if (sql.startsWith("SHOW COLLATION")) return [[{ Collation: "utf8mb4_unicode_ci" }]];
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
  expect(lock.query.mock.calls.some(([sql]) => sql === "SET SESSION ob_trx_timeout = 86400000000")).toBe(true);
  expect(lock.query.mock.calls.some(([sql]) => sql.includes("SET GLOBAL"))).toBe(false);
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

it("does not fall back when a native named lock is busy", async () => {
  const { directory, conn } = await fixture();
  conn.query.mockResolvedValue([[{ acquired: 0 }]]);
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/could not acquire/);
  expect(mocks.connect).not.toHaveBeenCalled();
});

it("fails before SQL if a separate connection cannot be opened", async () => {
  const { directory, conn } = await fixture();
  mocks.connect.mockRejectedValue(new Error("lock connection denied"));
  await expect(applyMigrations(conn, directory)).rejects.toThrow("lock connection denied");
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("compatibility_probe"))).toBe(false);
});

it("does not run without a verifiably locked row", async () => {
  const { directory, conn, lock } = await fixture();
  const query = lock.query.getMockImplementation()!;
  lock.query.mockImplementation(async (sql: string) => sql.includes("FOR UPDATE") ? [[]] : query(sql));
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/lock row is missing/);
  expect(lock.end).toHaveBeenCalledOnce();
});

it("detects a server-side lock transaction timeout during a long migration", async () => {
  const { directory, conn, lock } = await fixture();
  vi.useFakeTimers();
  const lockQuery = lock.query.getMockImplementation()!;
  let reads = 0;
  lock.query.mockImplementation(async (sql: string) => {
    if (sql.includes("FOR UPDATE") && ++reads > 1) throw new Error("Transaction is timeout");
    return lockQuery(sql);
  });
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => {
    if (sql.includes("compatibility_probe")) await vi.advanceTimersByTimeAsync(5000);
    return query(sql);
  });
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/lock lost.*transaction is timeout/i);
  expect(conn.destroy).toHaveBeenCalledOnce();
  expect(lock.end).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the locking transaction active while a long DDL runs on the migration connection", async () => {
  const { directory, conn, lock } = await fixture();
  vi.useFakeTimers();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => {
    if (sql.includes("compatibility_probe")) await vi.advanceTimersByTimeAsync(15000);
    return query(sql);
  });
  await expect(applyMigrations(conn, directory)).resolves.toBe(1);
  expect(lock.query.mock.calls.filter(([sql]) => sql.includes("FOR UPDATE"))).toHaveLength(4);
  expect(conn.destroy).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("closes a failed cleanup connection and aborts on unexpected connection end", async () => {
  const { directory, conn, lock } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => {
    if (sql.includes("compatibility_probe")) lock.emit("end");
    return query(sql);
  });
  lock.end.mockRejectedValue(new Error("close failed"));
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/lock lost/);
  expect(conn.destroy).toHaveBeenCalledOnce();
  expect(lock.destroy).toHaveBeenCalledOnce();
});

it("keeps native MySQL advisory locks when available", async () => {
  const { directory, conn } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => sql.includes("GET_LOCK") ? [[{ ACQUIRED: 1 }]] : query(sql));
  await expect(applyMigrations(conn, directory)).resolves.toBe(1);
  expect(mocks.connect).not.toHaveBeenCalled();
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("RELEASE_LOCK"))).toBe(true);
});

it("rejects fallback when the authenticated connection cannot be cloned", async () => {
  const { directory, conn } = await fixture();
  await expect(applyMigrations({ query: conn.query }, directory)).rejects.toThrow(/configuration unavailable/);
  expect(mocks.connect).not.toHaveBeenCalled();
});

it("uses MySQL session timeout settings on a non-OceanBase fallback connection", async () => {
  const { directory, conn, lock } = await fixture();
  const query = lock.query.getMockImplementation()!;
  lock.query.mockImplementation(async (sql: string) => sql.includes("VERSION()") ? [[{ version: "8.0.44" }]] : query(sql));
  await expect(applyMigrations(conn, directory)).resolves.toBe(1);
  expect(lock.query.mock.calls.some(([sql]) => sql === "SET SESSION innodb_lock_wait_timeout = 30")).toBe(true);
});

it.each(["original", "strict", "legacy"])("adapts %s DDL to OceanBase's available collation without changing recorded SQL checksums", async (historyMode) => {
  const { directory, conn } = await fixture();
  const sql = "CREATE TABLE compatibility_probe (id INT) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;";
  await writeFile(join(directory, "001", "migration.sql"), sql);
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith("SHOW COLLATION")) return statement.includes("utf8mb4_unicode_ci") ? [[]] : [[{ Collation: "utf8mb4_general_ci" }]];
    return query(statement);
  });
  await expect(applyMigrations(conn, directory, { historyMode, foreignKeyMode: "application" })).resolves.toBe(1);
  const ddl = conn.query.mock.calls.map(([statement]) => statement).filter((statement) => statement.startsWith("CREATE TABLE"));
  expect(ddl.length).toBe(2);
  expect(ddl.every((statement) => statement.includes("COLLATE utf8mb4_general_ci"))).toBe(true);
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(sql).digest("hex");
  const historyInsert = conn.query.mock.calls.find(([statement]) => statement.startsWith("INSERT INTO `_prisma_migrations`"));
  expect(historyInsert?.[1]?.[1]).toBe(digest);
});

it("fails before history or schema writes if neither migration collation is supported", async () => {
  const { directory, conn, lock } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => sql.startsWith("SHOW COLLATION") ? [[]] : query(sql));
  await expect(applyMigrations(conn, directory)).rejects.toThrow(/no supported migration collation/);
  expect(conn.query.mock.calls.some(([sql]) => /^(CREATE|INSERT|UPDATE)/.test(sql))).toBe(false);
  expect(lock.end).toHaveBeenCalledOnce();
});

it("recognizes uppercase OceanBase collation metadata", async () => {
  const { directory, conn } = await fixture();
  const query = conn.query.getMockImplementation()!;
  conn.query.mockImplementation(async (sql: string) => sql.startsWith("SHOW COLLATION") ? [[{ COLLATION: "utf8mb4_unicode_ci" }]] : query(sql));
  await expect(applyMigrations(conn, directory)).resolves.toBe(1);
});
