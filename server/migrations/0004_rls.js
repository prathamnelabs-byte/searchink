/**
 * Migration 0004 - row-level security (plan task 2.4).
 *
 * Done when: "deleting every `WHERE tenant_id` from a query still returns only
 * your tenant's rows."
 *
 * This is DEFENCE IN DEPTH, not the primary control. The explicit tenant filter
 * and the acl_entries predicate (task 2.5) are what normally keep rows apart.
 * RLS is the layer that catches the query someone writes next year with the
 * filter forgotten.
 *
 * FORCE ROW LEVEL SECURITY matters here. Postgres exempts a table's OWNER from
 * its own policies by default, and the application connects as the owner, so
 * without FORCE these policies would be silently inert and the Done-when above
 * would pass for the wrong reason.
 *
 * The policy reads `app.tenant_id`, set per transaction by `queryAs()` in
 * db.ts via set_config(..., is_local => true).
 *
 * MEASURED, and it corrected an earlier assumption: `current_setting(name,
 * true)` does NOT return NULL for an unset custom setting - it returns the
 * EMPTY STRING. So the obvious `current_setting('app.tenant_id', true)::uuid`
 * raises `invalid input syntax for type uuid: ""` instead of failing closed.
 * `nullif(..., '')` is what makes the unset case a NULL, and a NULL comparison
 * is never true - so a query that forgets to set the tenant returns zero rows
 * rather than every tenant's rows.
 */

export const shorthands = undefined;

/** Applied to every tenant-scoped table. */
const TENANT_TABLES = ['documents', 'chunks', 'acl_entries', 'audit_log', 'group_members'];

export async function up(pgm) {
  for (const table of TENANT_TABLES) {
    pgm.sql(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    pgm.sql(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);

    // group_members has no tenant_id column; it reaches the tenant via groups.
    if (table === 'group_members') {
      pgm.sql(`
        CREATE POLICY ${table}_tenant_isolation ON ${table}
          USING (EXISTS (
            SELECT 1 FROM groups g
             WHERE g.id = ${table}.group_id
               AND g.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
          ));
      `);
    } else {
      pgm.sql(`
        CREATE POLICY ${table}_tenant_isolation ON ${table}
          USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
      `);
    }
  }

  // users and groups carry tenant_id too, but they are read during session
  // establishment - before a tenant is known. They are covered by the explicit
  // filter in session.ts and deliberately left out of this list.
}

export async function down(pgm) {
  for (const table of TENANT_TABLES) {
    pgm.sql(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table};`);
    pgm.sql(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
    pgm.sql(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY;`);
  }
}
