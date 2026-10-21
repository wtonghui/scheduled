// Opt-in integration test: creates and removes ONLY randomly named test databases
// and one restricted test account. Never reads .env or the application's DB URL.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "mysql2/promise";
import { applyMigrations } from "./migrate-deploy.mjs";
import { acquireMigrationLock } from "./migration-lock.mjs";

if (!process.env.MIGRATION_COMPAT_ADMIN_URL) throw new Error("set MIGRATION_COMPAT_ADMIN_URL to a disposable test server; do not use a production server");
const url = new URL(process.env.MIGRATION_COMPAT_ADMIN_URL);
const options = { host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password), multipleStatements: true, timezone: "Z", connectTimeout: 30000 };
const admin = await createConnection(options);
const suffix = randomBytes(6).toString("hex");
const user = `compat_${suffix}`;
const tenantSuffix = options.user.includes("@") ? options.user.slice(options.user.indexOf("@")) : "";
const password = randomBytes(20).toString("hex");
const databases = [];
const connections = new Set();
const directories = [];
let createdUser = false;
let simulateMissingFunction = false;

async function connection(database) {
  const conn = await createConnection({ ...options, database, user: user + tenantSuffix, password });
  connections.add(conn);
  // Exercise the real transaction-row-lock fallback on MySQL too. On older
  // OceanBase the function is genuinely absent; no other SQL is simulated.
  const query = conn.query.bind(conn);
  conn.query = (sql, params) => {
    if (simulateMissingFunction && sql.includes("GET_LOCK")) return Promise.reject(Object.assign(new Error("FUNCTION GET_LOCK does not exist"), { errno: 1305 }));
    return query(sql, params);
  };
  return conn;
}

async function database(label) {
  const name = `compat_${suffix}_${label}`;
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
  databases.push(name);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, CREATE VIEW, SHOW VIEW ON \`${name}\`.* TO '${user}'@'%'`);
  return name;
}

try {
  const [version] = await admin.query("SELECT VERSION() AS version");
  console.log("[compat-test] server:", version[0].version);
  try {
    await admin.query("SELECT GET_LOCK('scheduled:compat:probe', 0)");
    await admin.query("SELECT RELEASE_LOCK('scheduled:compat:probe')");
    simulateMissingFunction = true;
  } catch (error) {
    if (error.errno !== 1305 || !/GET_LOCK/i.test(error.message)) throw error;
    console.log("[compat-test] actual server reports GET_LOCK missing (no simulation)");
  }
  await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
  createdUser = true;
  for (const historyMode of ["original", "strict", "legacy"]) {
    const conn = await connection(await database(historyMode));
    const policy = { historyMode, foreignKeyMode: "application" };
    const applied = await applyMigrations(conn, undefined, policy);
    assert.ok(applied > 0);
    assert.equal(await applyMigrations(conn, undefined, policy), 0);
    const [[{ count }]] = await conn.query("SELECT COUNT(*) AS count FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()");
    assert.equal(Number(count), 0);
    console.log(`[compat-test] ${historyMode}: fresh install (${applied}), repeat (0), no REFERENCES grant: PASS`);
  }

  const name = await database("parallel");
  const a = await connection(name);
  const b = await connection(name);
  const directory = await mkdtemp(join(tmpdir(), "scheduled-lock-integration-"));
  directories.push(directory);
  await mkdir(join(directory, "001"));
  await writeFile(join(directory, "001", "migration.sql"), "CREATE TABLE ddl_probe (id INT PRIMARY KEY); SELECT SLEEP(2); INSERT INTO ddl_probe VALUES (1);");
  let entered;
  const gate = new Promise((resolve) => { entered = resolve; });
  const queryA = a.query.bind(a);
  a.query = (sql, params) => { if (sql.includes("CREATE TABLE ddl_probe")) entered(); return queryA(sql, params); };
  const first = applyMigrations(a, directory, { historyMode: "strict", foreignKeyMode: "application" });
  // Keep a rejection handler installed while waiting for the DDL entry signal.
  await Promise.race([gate, first.then(() => { throw new Error("DDL entry was not observed"); })]);
  const results = await Promise.all([first, applyMigrations(b, directory, { historyMode: "strict", foreignKeyMode: "application" })]);
  assert.deepEqual(results, [1, 0]);
  const [[{ count }]] = await b.query("SELECT COUNT(*) AS count FROM ddl_probe");
  assert.equal(Number(count), 1);
  console.log("[compat-test] parallel startup, DDL implicit commit, one execution: PASS");

  // A process/connection failure must release the server-held transaction lock.
  let lockConnection;
  const queryB = b.query.bind(b);
  b.query = (sql, params) => queryB(sql, params);
  const held = await acquireMigrationLock(b);
  const [[{ mainId }]] = await b.query("SELECT CONNECTION_ID() AS mainId");
  const [sessions] = await admin.query("SHOW PROCESSLIST");
  lockConnection = sessions.find((row) => (row.db ?? row.DB) === name
    && String(row.User ?? row.USER).split("@")[0] === user && Number(row.Id ?? row.ID) !== Number(mainId)
    && Number(row.Id ?? row.ID) !== Number(a.threadId));
  assert.ok(lockConnection, "dedicated lock connection not found");
  await admin.query(`KILL ${Number(lockConnection.Id ?? lockConnection.ID)}`);
  await held.release();
  const c = await connection(name);
  const next = await acquireMigrationLock(c);
  await next.release();
  console.log("[compat-test] killed lock session, subsequent lock acquisition: PASS");
} finally {
  for (const conn of connections) { try { await conn.end(); } catch { conn.destroy(); } }
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  for (const name of databases) await admin.query(`DROP DATABASE \`${name}\``);
  if (createdUser) await admin.query(`DROP USER '${user}'@'%'`);
  await admin.end();
}
