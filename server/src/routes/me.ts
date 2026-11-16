/**
 * GET /api/v1/me  (Appendix B)
 *
 * Done when: sign in in a browser and /me returns your email and tenant id.
 * With no cookie it must return 401, not 500 (task 0.10).
 *
 * The principal set is included now so the shape is stable, but in Phase 0 it
 * contains only the user and their tenant. Group membership and the full
 * resolution logic are Phase 2, task 2.3 - deliberately not anticipated here.
 */
import type { FastifyInstance } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';
import { oidcConfigured } from '../config.js';

export async function meRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/me', { preHandler: requireSession }, async (req) => {
    const user = req.user!;

    // Task 2.3: the principal set comes from the request context, computed
    // once per request by principalSetFor(). It used to be built here from a
    // separate unscoped query - which row-level security (2.4) then silently
    // emptied, so /me reported a user with no groups. One source of truth:
    // /me and the search predicate now cannot disagree.
    const ps = req.principals;

    return {
      user: {
        id: user.userId,
        email: user.email,
        display_name: user.displayName,
      },
      tenant: {
        id: user.tenantId,
        slug: user.tenantSlug,
      },
      auth: {
        via: user.via,
        oidc_configured: oidcConfigured,
      },
      principals: ps?.principals ?? [],
      groups: ps?.groups ?? [],
    };
  });
}
