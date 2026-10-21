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
