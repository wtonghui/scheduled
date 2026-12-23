// OceanBase 在 DDL 已生效但后续语句未完成时也可能超时。仅放宽迁移连接的超时。
export async function prepareMigrationSession(conn) {
  const [rows] = await conn.query("SELECT VERSION() AS engine");
  if (/oceanbase/i.test(rows[0]?.engine ?? rows[0]?.ENGINE ?? "")) {
    await conn.query("SET SESSION ob_query_timeout = 120000000");
  }
}

// Probe before any migration SQL; leave historical file bytes immutable.
export async function migrationCollation(conn) {
  for (const name of ["utf8mb4_unicode_ci", "utf8mb4_general_ci"]) {
    const [rows] = await conn.query(`SHOW COLLATION LIKE '${name}'`);
    if (Array.isArray(rows) && rows.some((row) => (row.Collation ?? row.COLLATION ?? row.collation) === name)) {
      if (name !== "utf8mb4_unicode_ci") console.warn(`[migrate] utf8mb4_unicode_ci unavailable; using ${name} for new tables`);
      return name;
    }
  }
  throw new Error("no supported migration collation: expected utf8mb4_unicode_ci or utf8mb4_general_ci");
}
