import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import pg from "pg";

// Regression for #376: /api/hive/context must keep the newest entries when the
// table holds more rows than the LIMIT, whatever the contributors' names.
const databaseUrl = process.env.TASKNODE_HIVE_CONTEXT_TEST_DATABASE_URL;
if (databaseUrl && !new URL(databaseUrl).pathname.startsWith("/tasknode_hive_context_test")) {
  throw new Error("isolated_hive_context_test_database_required");
}

test("Hive Context keeps the newest entry when display-name order conflicts with recency", { skip: !databaseUrl }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.TASKNODE_DATABASE_ENABLED = "true";
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  const { getHiveContextDocument } = await import("../server/repositories/hive-context.js");
  const { closePool } = await import("../server/db/pool.js");
  try {
    for (const file of ["027_hive_context_entries.sql", "028_hive_secretary_reports.sql"]) {
      await db.query(await readFile(new URL(`../server/db/migrations/${file}`, import.meta.url), "utf8"));
    }
    await db.query("TRUNCATE hive_context_entries");
    await db.query(`
      INSERT INTO hive_context_entries (id, account_id, display_name, body, created_at) VALUES
        ('hc_a1', 'acct_alex', 'Alex', 'older Alex 1', '2026-08-01T00:00:00Z'),
        ('hc_a2', 'acct_alex', 'Alex', 'older Alex 2', '2026-08-02T00:00:00Z'),
        ('hc_b1', 'acct_bea',  'Bea',  'middle Bea',   '2026-08-10T00:00:00Z'),
        ('hc_z1', 'acct_zed',  'Zed',  'newest Zed',   '2026-08-27T00:00:00Z'),
        ('hc_d1', 'acct_del',  'Aaron','deleted',      '2026-08-28T00:00:00Z')
    `);
    await db.query("UPDATE hive_context_entries SET deleted_at = now() WHERE id = 'hc_d1'");

    const document = await getHiveContextDocument({ limit: 3 });
    const bodies = document.groups.flatMap((group) => group.entries.map((entry) => entry.body));
    assert.equal(document.entryCount, 3);
    assert.ok(bodies.includes("newest Zed"), "newest entry must survive LIMIT");
    assert.ok(!bodies.includes("older Alex 1"), "oldest entry is the one LIMIT drops");
    assert.ok(!bodies.includes("deleted"), "deleted entries stay excluded");
    // Presentation is unchanged: groups by display name, entries newest first.
    assert.deepEqual(document.groups.map((group) => group.displayName), ["Alex", "Bea", "Zed"]);
    assert.deepEqual(document.groups[0].entries.map((entry) => entry.body), ["older Alex 2"]);
  } finally {
    await db.end();
    await closePool?.();
  }
});
