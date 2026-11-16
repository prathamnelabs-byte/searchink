/**
 * Task 0.6 - seed script.
 *
 * Done when: `npm run seed` twice leaves exactly one row of each.
 * Every insert is ON CONFLICT DO NOTHING against an existing unique constraint,
 * so a second run is a genuine no-op rather than a duplicate-key crash.
 *
 * Phase 0 seeds one tenant, one user and one group - the minimum the request
 * context (0.10) needs to resolve a session.
 */
import { config } from './config.js';
import { closePool, query, withTransaction } from './db.js';

async function main(): Promise<void> {
  const { DEV_TENANT_SLUG, DEV_USER_EMAIL, SECOND_USER_EMAIL } = config;

  const tenant = await query<{ id: string }>(
    `INSERT INTO tenants (name, slug)
     VALUES ($1, $2)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    ['NeLabs', DEV_TENANT_SLUG],
  );
  const tenantId = tenant.rows[0]!.id;
  console.log(`tenant  ${DEV_TENANT_SLUG.padEnd(12)} ${tenantId}`);

  const user = await query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, email) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [tenantId, DEV_USER_EMAIL, 'Pratham Ramnani'],
  );
  const userId = user.rows[0]!.id;
  console.log(`user    ${DEV_USER_EMAIL.padEnd(12)} ${userId}`);

  const group = await query<{ id: string }>(
    `INSERT INTO groups (tenant_id, name, source)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, name) DO UPDATE SET source = EXCLUDED.source
     RETURNING id`,
    [tenantId, 'Operations', 'seed'],
  );
  const groupId = group.rows[0]!.id;
  console.log(`group   ${'Operations'.padEnd(12)} ${groupId}`);

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO group_members (group_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [groupId, userId],
    );
  }, tenantId);

  // ---- Phase 2: a second account with DIFFERENT access (task 2.7).
  // The leak test needs two principals whose visibility genuinely differs in
  // BOTH directions, not one user and a copy of themselves.
  const colleague = await query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, email) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [tenantId, SECOND_USER_EMAIL, 'Priya Shah'],
  );
  const colleagueId = colleague.rows[0]!.id;
  console.log(`user    ${SECOND_USER_EMAIL.padEnd(12)} ${colleagueId}`);

  const engGroup = await query<{ id: string }>(
    `INSERT INTO groups (tenant_id, name, source)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, name) DO UPDATE SET source = EXCLUDED.source
     RETURNING id`,
    [tenantId, 'Engineering', 'seed'],
  );
  const engGroupId = engGroup.rows[0]!.id;
  console.log(`group   ${'Engineering'.padEnd(12)} ${engGroupId}`);

  // Deliberately NOT symmetric: the colleague is in Engineering and NOT in
  // Operations, so each account is blind to the other's documents.
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO group_members (group_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [engGroupId, colleagueId],
    );
  }, tenantId);

  // Prove idempotency rather than asserting it.
  // Scoped to the tenant: group_members is under row-level security (task
  // 2.4), so an un-scoped count would report 0 and look like a failed insert.
  const c = await withTransaction(async (client) => {
    const r = await client.query<{
      tenants: string; users: string; groups: string; members: string;
    }>(
      `SELECT (SELECT count(*) FROM tenants)::text       AS tenants,
              (SELECT count(*) FROM users)::text         AS users,
              (SELECT count(*) FROM groups)::text        AS groups,
              (SELECT count(*) FROM group_members)::text AS members`,
    );
    return r.rows[0]!;
  }, tenantId);
  console.log(
    `\nrow counts: tenants=${c.tenants} users=${c.users} groups=${c.groups} members=${c.members}`,
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
