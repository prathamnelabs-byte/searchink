/**
 * Principal-set computation (plan task 2.3).
 *
 * Done when: "the set contains your user, your groups, and your tenant - and
 * nothing else."
 *
 * This set is the ONLY thing the query-time predicate matches against. It is
 * derived from the session on every request and is never accepted from the
 * client, because a client-supplied principal set is indistinguishable from a
 * forged one.
 *
 * Deliberately NOT cached. A cache here is precisely where a revoked group
 * membership would keep working after the revocation, and at this corpus size
 * one indexed lookup per request is not worth that risk. If it ever becomes
 * hot, the cache belongs in the session with a TTL short enough that the
 * staleness window is a documented number rather than an accident.
 */
import { queryAs } from '../db.js';
import type { SessionUser } from './session.js';

/** The three principal shapes acl_entries stores. */
export type Principal = `user:${string}` | `group:${string}` | `tenant:${string}`;

export interface PrincipalSet {
  /** Every principal the caller matches, for the ACL predicate. */
  principals: Principal[];
  /** The caller's own principal, for audit rows. */
  self: Principal;
  groups: Principal[];
}

export async function principalSetFor(user: SessionUser): Promise<PrincipalSet> {
  // group_members is under row-level security (task 2.4), so this read MUST
  // set app.tenant_id or it silently returns zero rows and the caller ends up
  // with no group principals at all - a permissions bug that looks like a
  // user with no groups rather than like an error.
  const memberships = await queryAs<{ group_id: string }>(
    user.tenantId,
    'SELECT group_id FROM group_members WHERE user_id = $1',
    [user.userId],
  );

  const self: Principal = `user:${user.userId}`;
  const groups: Principal[] = memberships.rows.map((r) => `group:${r.group_id}` as Principal);
  const tenant: Principal = `tenant:${user.tenantId}`;

  return { principals: [self, ...groups, tenant], self, groups };
}

/**
 * The same set as a Postgres text[] literal, ready to pass as a parameter.
 * Kept separate so the predicate's parameter is always built in one place.
 */
export function toArrayLiteral(principals: Principal[]): string {
  return `{${principals.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(',')}}`;
}
