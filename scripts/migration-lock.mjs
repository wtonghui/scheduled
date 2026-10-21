import { createConnection } from "mysql2/promise";

const lockName = "scheduled:migrations";
const lockedRow = "SELECT lock_name FROM `_scheduled_migration_lock` WHERE lock_name = ? FOR UPDATE";

function connectionOptions(conn) {
  const config = conn.connection?.config;
  if (!config) throw new Error("cannot open a dedicated migration lock connection: mysql2 connection configuration unavailable");
  // Reuse the authenticated endpoint, including TLS; never log credentials or
  // pass mysql2's internal configuration fields back as public options.
  const keys = ["host", "port", "user", "password", "password2", "password3", "passwordSha1",
    "database", "socketPath", "ssl", "authPlugins", "authSwitchHandler", "charsetNumber", "timezone"];
  return { ...Object.fromEntries(keys.filter((key) => config[key] !== undefined).map((key) => [key, config[key]])),
    connectTimeout: 30000, enableKeepAlive: true, multipleStatements: false };
}

export async function acquireMigrationLock(conn) {
  try {
    const [rows] = await conn.query("SELECT GET_LOCK(?, 30) AS acquired", [lockName]);
    if (Number(rows[0]?.acquired ?? rows[0]?.ACQUIRED) !== 1) throw new Error("could not acquire migration deployment lock");
    return {
      assertHeld() {},
      async release() { await conn.query("SELECT RELEASE_LOCK(?)", [lockName]); },
    };
  } catch (error) {
    // Only an absent GET_LOCK function enables the fallback. Permission,
    // connectivity and contention failures must still stop deployment.
    if (!(error?.errno === 1305 || error?.code === "ER_SP_DOES_NOT_EXIST")
      || !/GET_LOCK/i.test(error?.message ?? "")) throw error;
  }

  const lock = await createConnection(connectionOptions(conn));
  let released = false;
  let lost;
  let heartbeat;
  let checking = false;
  const fail = (error) => {
    if (released || lost) return;
    lost = new Error(`migration deployment lock lost: ${error?.message ?? error}`, { cause: error });
    // A lost lock must abort the migration connection, including in-flight DDL.
    // Never reconnect the lock session or continue writing without ownership.
    conn.destroy();
  };
  const onEnd = () => fail(new Error("lock connection closed"));
  lock.on("error", fail);
  lock.on("end", onEnd);
  const release = async () => {
    released = true;
    clearInterval(heartbeat);
    try { await lock.query("ROLLBACK"); }
    catch (error) { console.warn(`[migrate] lock cleanup: ${error?.message ?? error}`); }
    finally {
      try { await lock.end(); } catch { lock.destroy(); }
      lock.removeListener("error", fail);
      lock.removeListener("end", onEnd);
    }
  };
  try {
    const [versions] = await lock.query("SELECT VERSION() AS version");
    if (/OceanBase/i.test(versions[0]?.version ?? versions[0]?.VERSION ?? "")) {
      // Session settings need no global administrative grants. Keep the lock
      // transaction alive across long DDL on the OTHER connection (24h bound).
      await lock.query("SET SESSION ob_trx_timeout = 86400000000");
      await lock.query("SET SESSION ob_trx_idle_timeout = 86400000000");
      await lock.query("SET SESSION ob_query_timeout = 30000000");
      await lock.query("SET SESSION ob_trx_lock_timeout = 30000000");
    } else {
      await lock.query("SET SESSION innodb_lock_wait_timeout = 30");
    }
    await lock.query(`CREATE TABLE IF NOT EXISTS \`_scheduled_migration_lock\` (
      lock_name VARCHAR(64) NOT NULL PRIMARY KEY
    ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await lock.query("INSERT IGNORE INTO `_scheduled_migration_lock` (lock_name) VALUES (?)", [lockName]);
    await lock.query("START TRANSACTION");
    const [rows] = await lock.query(lockedRow, [lockName]);
    if (rows.length !== 1) throw new Error("migration deployment lock row is missing");
    if (lost) throw lost;
    // Re-check within the SAME transaction, so a server-side transaction
    // timeout is detected too. No expired lease can be stolen during DDL.
    heartbeat = setInterval(async () => {
      if (released || checking || lost) return;
      checking = true;
      try { await lock.query(lockedRow, [lockName]); }
      catch (error) { fail(error); }
      finally { checking = false; }
    }, 5000);
    heartbeat.unref();
    console.log("[migrate] GET_LOCK unavailable; using dedicated transaction row lock");
    return { assertHeld() { if (lost) throw lost; }, release };
  } catch (error) {
    await release();
    throw error;
  }
}
