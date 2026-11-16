/**
 * Drive permission -> principal mapping (plan task 4.3).
 *
 * Done when: "a file shared with one person produces a `user:` row only."
 *
 * PURE on purpose: this takes Drive's permission objects plus a resolver and
 * returns principals. Nothing here touches the network, which is what makes the
 * mapping RULES verifiable without Google - and the rules are the part that
 * leaks data when they are wrong.
 *
 * FAIL CLOSED, consistently with task 2.2: a permission that cannot be resolved
 * to a principal we understand yields NO grant and is reported in `unmapped`,
 * so ingest logs it. Guessing is the expensive direction to be wrong in.
 *
 * The one genuinely debatable rule is below, marked POLICY.
 */

export interface DrivePermission {
  /** Drive's permission id. */
  id?: string;
  /** 'user' | 'group' | 'domain' | 'anyone' | 'file' (shared-drive reference). */
  type?: string;
  /** Drive role: 'owner' | 'organizer' | 'fileOrganizer' | 'writer' | 'commenter' | 'reader'. */
  role?: string;
  emailAddress?: string;
  displayName?: string;
  /** For type=domain: whether the file is findable in search. */
  allowFileDiscovery?: boolean;
  deleted?: boolean;
  pendingOwner?: boolean;
}

/** Look up a principal by the identity a provider gives us. */
export interface PrincipalResolver {
  /** Our user id for an email, or null when nobody with that email exists here. */
  userByEmail(email: string): Promise<string | null>;
  /** Our group id for an email, or null when no such group exists here. */
  groupByEmail(email: string): Promise<string | null>;
  /** The tenant id, for domain/anyone grants. */
  tenantId: string;
}

export interface Unmapped {
  permission: DrivePermission;
  reason: string;
}

export interface AclResult {
  principals: string[];
  /** Everything that could not be mapped - logged, never silently dropped. */
  unmapped: Unmapped[];
  /** True when NOTHING mapped, so the document must be written restricted. */
  restricted: boolean;
}

/**
 * Map Drive permissions to acl_entries principals.
 *
 * POLICY - `domain` and `anyone` both become `tenant:` rather than being
 * dropped. Reasoning: both mean "not restricted to these named people", and in
 * an internal corpus the conservative reading of "shared with anyone" is
 * "visible inside this tenant", never "visible outside it". A link-shared file
 * therefore stays internal instead of silently becoming private (which would
 * hide legitimate documents) or public (which would leak them).
 *
 * If NeLabs would rather link-shared files be treated as restricted, this is a
 * one-line change and the decision belongs to whoever owns the sharing policy.
 */
export async function mapDrivePermissions(
  permissions: DrivePermission[],
  resolve: PrincipalResolver,
): Promise<AclResult> {
  const principals = new Set<string>();
  const unmapped: Unmapped[] = [];

  for (const p of permissions) {
    if (p.deleted) continue; // revoked permission grants nothing
    const type = (p.type ?? '').toLowerCase();

    if (type === 'user') {
      const email = (p.emailAddress ?? '').trim().toLowerCase();
      if (!email) {
        unmapped.push({ permission: p, reason: 'user permission with no emailAddress' });
        continue;
      }
      const id = await resolve.userByEmail(email);
      if (id) principals.add(`user:${id}`);
      else
        unmapped.push({
          permission: p,
          reason: `no local user for ${email} - Drive grants it, this directory does not know them`,
        });
      continue;
    }

    if (type === 'group') {
      const email = (p.emailAddress ?? '').trim().toLowerCase();
      if (!email) {
        unmapped.push({ permission: p, reason: 'group permission with no emailAddress' });
        continue;
      }
      const id = await resolve.groupByEmail(email);
      if (id) principals.add(`group:${id}`);
      else
        unmapped.push({
          permission: p,
          reason: `no local group for ${email}`,
        });
      continue;
    }

    if (type === 'domain') {
      // Anybody in the organisation - that is exactly what tenant: means here.
      principals.add(`tenant:${resolve.tenantId}`);
      continue;
    }

    if (type === 'anyone') {
      // Link-shared. See POLICY above: internal, not public, not dropped.
      principals.add(`tenant:${resolve.tenantId}`);
      continue;
    }

    if (type === 'file') {
      // Shared-drive reference: Drive points at the DRIVE's permissions rather
      // than inlining its members. Resolving it needs the drive's member list,
      // which the adapter must supply separately.
      unmapped.push({
        permission: p,
        reason:
          'shared-drive reference (type=file): needs the drive member list, not resolvable from this row alone',
      });
      continue;
    }

    unmapped.push({ permission: p, reason: `unknown permission type '${type}'` });
  }

  return {
    principals: [...principals],
    unmapped,
    // Fail closed: nothing mapped means no ACL row at all.
    restricted: principals.size === 0,
  };
}

/** Which Drive roles imply read access in this product (it only ever reads). */
export function roleImpliesRead(role?: string): boolean {
  return ['owner', 'organizer', 'fileOrganizer', 'writer', 'commenter', 'reader'].includes(
    (role ?? '').toLowerCase(),
  );
}
