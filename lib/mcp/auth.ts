/**
 * Sign-in check for the Hub's Claude connector (/api/mcp).
 *
 * Who is allowed through
 * ──────────────────────
 * A request must carry `Authorization: Bearer <token>` where the token
 *   1. is a Supabase Auth access token for THIS project, with a valid
 *      signature and not expired;
 *   2. was issued through Supabase's OAuth server to an OAuth client the
 *      firm has approved (the `client_id` claim is in
 *      HUB_MCP_OAUTH_CLIENT_IDS). An ordinary browser session token has no
 *      `client_id` claim and is refused, so a copied session cookie cannot
 *      be replayed against this endpoint;
 *   3. belongs to an ACTIVE team member that is not a service account.
 *      Portal clients are real Supabase users too; they have no
 *      team_members row and are refused. The match is on
 *      team_members.auth_user_id ONLY. There is deliberately no fallback
 *      to matching by email address: the email in a token is whatever the
 *      account was created with, and a fallback would let an account
 *      opened under a colleague's address stand in for them. The Hub
 *      links auth_user_id the first time a team member signs in.
 *
 * The connector never trusts anything in the request body for identity.
 *
 * The dependencies are injected so the rules can be checked offline
 * (scripts/440-hub-mcp-check.ts) without a database or network.
 */

import { getAllowedClientIds, getAuthorizationServer, isAllowedClientId } from "@/lib/mcp/config"

export interface McpIdentity {
  authUserId: string
  teamMemberId: string
  fullName: string | null
  email: string
  role: string | null
  title: string | null
  karbonUserKey: string | null
  /** The approved OAuth client the token was issued to. */
  clientId: string
}

export type McpAuthFailureCode =
  | "not_configured"
  | "missing_token"
  | "invalid_token"
  | "client_not_allowed"
  | "not_staff"

export type McpAuthResult =
  | { ok: true; identity: McpIdentity }
  | { ok: false; status: 401 | 403 | 503; code: McpAuthFailureCode; message: string }

/** The claims this module reads from a verified token. */
export interface VerifiedClaims {
  sub?: unknown
  role?: unknown
  iss?: unknown
  client_id?: unknown
  [key: string]: unknown
}

export interface TeamMemberRow {
  id: string
  full_name: string | null
  email: string
  role: string | null
  title: string | null
  karbon_user_key: string | null
  is_active: boolean | null
  is_service_account: boolean | null
}

export interface McpAuthDeps {
  /** Verify signature and expiry. Return the claims, or null when invalid. */
  verifyToken: (token: string) => Promise<VerifiedClaims | null>
  /** Find the team member linked to a verified auth user id, or null. */
  loadTeamMember: (authUserId: string) => Promise<TeamMemberRow | null>
}

/** Read the bearer token from a request, or null. */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header)
  return match ? match[1] : null
}

export async function authenticateMcpRequest(request: Request, deps: McpAuthDeps): Promise<McpAuthResult> {
  if (getAllowedClientIds().length === 0) {
    return {
      ok: false,
      status: 503,
      code: "not_configured",
      message: "The Hub connector is not switched on. An administrator must set HUB_MCP_OAUTH_CLIENT_IDS.",
    }
  }

  const token = extractBearerToken(request)
  if (!token) {
    return { ok: false, status: 401, code: "missing_token", message: "Sign in to the Motta Hub to use this connector." }
  }

  let claims: VerifiedClaims | null = null
  try {
    claims = await deps.verifyToken(token)
  } catch {
    claims = null
  }
  if (!claims) {
    return { ok: false, status: 401, code: "invalid_token", message: "The sign-in has expired or is not valid. Sign in again." }
  }

  const sub = typeof claims.sub === "string" ? claims.sub : ""
  const role = typeof claims.role === "string" ? claims.role : ""
  const expectedIssuer = getAuthorizationServer()
  const issuer = typeof claims.iss === "string" ? claims.iss.replace(/\/+$/, "") : ""
  if (!sub || role !== "authenticated" || !expectedIssuer || issuer !== expectedIssuer) {
    return { ok: false, status: 401, code: "invalid_token", message: "The sign-in has expired or is not valid. Sign in again." }
  }

  if (!isAllowedClientId(claims.client_id)) {
    return {
      ok: false,
      status: 403,
      code: "client_not_allowed",
      message: "This sign-in was not issued to an application approved for the Hub connector.",
    }
  }

  let member: TeamMemberRow | null = null
  try {
    member = await deps.loadTeamMember(sub)
  } catch {
    member = null
  }
  if (!member || member.is_active !== true || member.is_service_account === true) {
    return {
      ok: false,
      status: 403,
      code: "not_staff",
      message: "The Hub connector is for active Motta team members only.",
    }
  }

  return {
    ok: true,
    identity: {
      authUserId: sub,
      teamMemberId: member.id,
      fullName: member.full_name ?? null,
      email: member.email,
      role: member.role ?? null,
      title: member.title ?? null,
      karbonUserKey: member.karbon_user_key ?? null,
      clientId: claims.client_id,
    },
  }
}
