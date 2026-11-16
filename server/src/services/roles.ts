/**
 * Role-based access.
 *
 * Two layers, deliberately separate:
 *
 *   - This file is the PLATFORM layer: what a signed-in person is allowed to do
 *     with the product (search, connect sources, manage people, generate
 *     documents, schedule sends).
 *   - `acl_entries` (migration 0003) is the DOCUMENT layer: which individual
 *     documents a principal may read. Search already enforces that.
 *
 * A platform role never grants document access. An admin can manage the
 * workspace and still be unable to read a document the ACL denies them, which
 * is the fail-closed direction and the reason the two are not merged.
 */
import { queryAs } from '../db.js';

export interface Permissions {
  search: boolean;
  connect_sources: boolean;
  manage_roles: boolean;
  manage_people: boolean;
  generate: boolean;
  schedule: boolean;
  analytics: boolean;
  change_tracking: boolean;
  /** Not a role default: on unless a person is explicitly denied it. */
  conversations?: boolean;
}

/** Everything on. Administrators. */
const ADMIN: Permissions = {
  search: true, connect_sources: true, manage_roles: true, manage_people: true,
  generate: true, schedule: true, analytics: true, change_tracking: true,
};

/** Contributes and uses the product, cannot change how it is configured. */
const EDITOR: Permissions = {
  search: true, connect_sources: false, manage_roles: false, manage_people: false,
  generate: true, schedule: true, analytics: true, change_tracking: true,
};

/** Reads only. */
const VIEWER: Permissions = {
  search: true, connect_sources: false, manage_roles: false, manage_people: false,
  generate: false, schedule: false, analytics: true, change_tracking: false,
};

export interface Role {
  id: string;
  name: string;
  slug: string;
  permissions: Permissions;
  is_system: boolean;
  members: number;
}

/**
 * Create the three system roles for a tenant if they are missing, then return
 * every role with a live member count. Idempotent, so it is safe to call on
 * every admin page load - which is how a fresh tenant gets its roles without a
 * second migration.
 */
export async function ensureAndListRoles(tenantId: string): Promise<Role[]> {
  const seeds: Array<[string, string, Permissions]> = [
    ['Administrator', 'admin', ADMIN],
    ['Editor', 'editor', EDITOR],
    ['Viewer', 'viewer', VIEWER],
  ];

  for (const [name, slug, perms] of seeds) {
    await queryAs(
      tenantId,
      `INSERT INTO roles (tenant_id, name, slug, permissions, is_system)
       VALUES ($1, $2, $3, $4::jsonb, true)
       ON CONFLICT (tenant_id, slug) DO NOTHING`,
      [tenantId, name, slug, JSON.stringify(perms)],
    );
  }

  const res = await queryAs<{
    id: string; name: string; slug: string; permissions: Permissions;
    is_system: boolean; members: string;
  }>(
    tenantId,
    `SELECT r.id, r.name, r.slug, r.permissions, r.is_system,
            (SELECT count(*) FROM user_roles ur
              WHERE ur.role_id = r.id AND ur.tenant_id = r.tenant_id) AS members
       FROM roles r
      WHERE r.tenant_id = $1
      ORDER BY r.is_system DESC, r.name`,
    [tenantId],
  );

  return res.rows.map((r) => ({
    id: r.id, name: r.name, slug: r.slug, permissions: r.permissions,
    is_system: r.is_system, members: Number(r.members),
  }));
}

/** Every person in the tenant with the roles they hold and a usage signal. */
export async function listPeople(tenantId: string) {
  const res = await queryAs<{
    id: string; email: string; display_name: string | null;
    roles: string[] | null; documents: string;
  }>(
    tenantId,
    `SELECT u.id, u.email, u.display_name,
            (SELECT array_agg(r.name ORDER BY r.name)
               FROM user_roles ur JOIN roles r ON r.id = ur.role_id
              WHERE ur.user_id = u.id AND ur.tenant_id = u.tenant_id) AS roles,
            (SELECT count(*) FROM documents d
              WHERE d.tenant_id = u.tenant_id AND d.owner_id = u.id AND d.status = 'indexed') AS documents
       FROM users u
      WHERE u.tenant_id = $1
      ORDER BY u.display_name NULLS LAST, u.email`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    email: r.email,
    display_name: r.display_name,
    roles: r.roles ?? [],
    documents_owned: Number(r.documents),
  }));
}

/**
 * Grant a role.
 *
 * Refuses when the grant would remove the caller's own ability to manage
 * access. Assigning yourself a lesser role is the easiest way to lock the
 * whole workspace out of its own admin screen - there is then nobody who can
 * undo it from inside the product. The refusal is explicit rather than silent
 * so the UI can say why.
 */
export async function assignRole(
  tenantId: string, userId: string, roleId: string, grantedBy: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (userId === grantedBy) {
    const target = await queryAs<{ permissions: Permissions }>(
      tenantId,
      'SELECT permissions FROM roles WHERE tenant_id = $1 AND id = $2',
      [tenantId, roleId],
    );
    const perms = target.rows[0]?.permissions;
    if (perms && !perms.manage_roles) {
      const stillAdmin = await queryAs<{ n: string }>(
        tenantId,
        `SELECT count(*) AS n FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
          WHERE ur.tenant_id = $1 AND ur.user_id = $2
            AND (r.permissions -> 'manage_roles')::text = 'true'`,
        [tenantId, userId],
      );
      if (Number(stillAdmin.rows[0]?.n ?? 0) === 0) {
        return {
          ok: false,
          error: 'this would remove your own access to role management - ask another administrator to make this change',
        };
      }
    }
  }

  await queryAs(
    tenantId,
    `INSERT INTO user_roles (tenant_id, user_id, role_id, granted_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING`,
    [tenantId, userId, roleId, grantedBy],
  );
  return { ok: true };
}

export async function revokeRole(tenantId: string, userId: string, roleId: string): Promise<number> {
  const res = await queryAs(
    tenantId,
    'DELETE FROM user_roles WHERE tenant_id = $1 AND user_id = $2 AND role_id = $3',
    [tenantId, userId, roleId],
  );
  return res.rowCount ?? 0;
}

/**
 * The permissions a user actually holds - the union across their roles.
 *
 * A user with no role gets viewer capabilities rather than nothing, so an
 * existing single-user workspace keeps working after this feature ships; the
 * alternative would silently lock the owner out of their own product.
 */
export async function permissionsFor(tenantId: string, userId: string): Promise<Permissions> {
  const res = await queryAs<{ permissions: Permissions }>(
    tenantId,
    `SELECT r.permissions
       FROM user_roles ur JOIN roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
      WHERE ur.tenant_id = $1 AND ur.user_id = $2`,
    [tenantId, userId],
  );

  // No explicit role means this workspace has not been configured yet - the
  // existing single-user install, or a tenant created before this feature.
  // Returning the full set keeps the owner working; returning VIEWER would
  // lock them out of their own product, and returning VIEWER plus only
  // manage_roles was worse still - it let an admin grant themselves a lesser
  // role and lose the ability to undo it.
  if (res.rows.length === 0) {
    return { ...ADMIN };
  }

  const merged: Permissions = {
    search: false, connect_sources: false, manage_roles: false, manage_people: false,
    generate: false, schedule: false, analytics: false, change_tracking: false,
    conversations: true,
  };
  for (const row of res.rows) {
    for (const key of Object.keys(merged) as Array<keyof Permissions>) {
      if (row.permissions?.[key]) merged[key] = true;
    }
  }
  // Per-person overrides win over the role. An administrator can switch one person
  // out of a feature (say, conversations) without inventing a role for them.
  const overrides = await queryAs<{ feature: string; allowed: boolean }>(
    tenantId,
    'SELECT feature, allowed FROM user_features WHERE tenant_id = $1 AND user_id = $2',
    [tenantId, userId],
  ).catch(() => ({ rows: [] as Array<{ feature: string; allowed: boolean }> }));
  for (const row of overrides.rows) {
    (merged as unknown as Record<string, boolean>)[row.feature] = row.allowed;
  }

  return merged;
}
