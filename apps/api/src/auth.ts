import type { FastifyRequest } from 'fastify';
import type { Role, TenantDoc, UserDoc } from '@ecs/shared';
import { ROLES } from '@ecs/shared';
import type { Deps } from './deps.js';
import { ApiError } from './errors.js';
import { paths } from './paths.js';

export interface AuthUser {
  uid: string;
  email: string;
  name: string;
  tenantId: string | null;
  role: Role | null;
}

/** Tenant member with a role (claims set by the platform). */
export interface Member extends AuthUser {
  tenantId: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export async function authenticate(deps: Deps, req: FastifyRequest): Promise<AuthUser> {
  const header = req.headers.authorization ?? '';
  const m = /^Bearer (.+)$/.exec(header);
  if (!m) throw new ApiError('UNAUTHENTICATED', 'Missing bearer token');
  let decoded;
  try {
    // checkRevoked=true also rejects disabled accounts and revoked sessions immediately.
    decoded = await deps.auth.verifyIdToken(m[1]!, true);
  } catch {
    throw new ApiError('UNAUTHENTICATED', 'Invalid or expired token');
  }
  const claim = typeof decoded.role === 'string' && (ROLES as readonly string[]).includes(decoded.role) ? (decoded.role as Role) : null;
  const tenantId = typeof decoded.tenantId === 'string' ? decoded.tenantId : null;
  const role = tenantId && (claim === 'teacher' || claim === 'school_admin') ? await staffRole(deps, tenantId, decoded.uid, claim) : claim;
  return {
    uid: decoded.uid,
    email: decoded.email ?? '',
    name: (decoded.name as string | undefined) ?? decoded.email ?? decoded.uid,
    tenantId,
    role,
  };
}

/** Accounts created by an LMS launch (lti/launch.ts). */
export const isLtiUid = (uid: string) => uid.startsWith('lti-');

/**
 * Sign-in claims are shared by all games of the Firebase project, so "school_admin" in the token is not proof enough.
 * A school admin of this game is either on the list the platform owner approved, or a direct (non-LMS) account
 * that has the role in this game's own records. Listed accounts keep their claims, so other games are unaffected,
 * and removing an account from the list works at once.
 */
export async function staffRole(deps: Deps, tenantId: string, uid: string, claim: 'teacher' | 'school_admin'): Promise<Role> {
  const p = paths(deps.db);
  const listed = async () => Boolean(((await p.tenant(tenantId).get()).data() as TenantDoc | undefined)?.adminUids?.includes(uid));
  const own = async () => ((await p.user(tenantId, uid).get()).data() as UserDoc | undefined)?.role === 'school_admin';
  if (claim === 'school_admin' && !isLtiUid(uid) && (await own())) return 'school_admin';
  return (await listed()) ? 'school_admin' : 'teacher';
}

export function requireMember(user: AuthUser | undefined, roles?: Role[]): Member {
  if (!user) throw new ApiError('UNAUTHENTICATED', 'Not signed in');
  if (!user.role) throw new ApiError('NOT_PROVISIONED', 'Account is not assigned to a school yet');
  if (user.role !== 'platform_admin' && !user.tenantId) throw new ApiError('NOT_PROVISIONED', 'Account has no school');
  if (roles && !roles.includes(user.role)) throw new ApiError('FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
  return user as Member;
}

/** School members only (platform admins do not get learning data by default). */
export function requireTenantMember(user: AuthUser | undefined, roles?: Role[]): Member {
  const m = requireMember(user, roles);
  if (m.role === 'platform_admin' || !m.tenantId) throw new ApiError('FORBIDDEN', 'Requires a school account');
  return m;
}
