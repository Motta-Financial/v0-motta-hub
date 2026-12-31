/**
 * The live (Supabase-backed) dependencies of the connector's sign-in
 * check. Kept apart from lib/mcp/auth.ts so the rules there can be checked
 * offline with stand-ins.
 */

import { createHash } from "node:crypto"
import { createAdminClient } from "@/lib/supabase/server"
import type { McpAuthDeps, TeamMemberRow, VerifiedClaims } from "@/lib/mcp/auth"

/**
 * Short-lived memo of tokens already verified by this server instance, so
 * a burst of tool calls verifies the signature once. Keyed by a hash of
 * the token, never the token itself. An entry never outlives the token's
 * own expiry, and the team-member check below is NOT cached: deactivating
 * someone takes effect on their very next call.
 */
const VERIFIED_TTL_MS = 60_000
const VERIFIED_MAX_ENTRIES = 500
const verified = new Map<string, { claims: VerifiedClaims; until: number }>()

function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

async function verifyToken(token: string): Promise<VerifiedClaims | null> {
  const key = tokenKey(token)
  const now = Date.now()
  const hit = verified.get(key)
  if (hit && hit.until > now) return hit.claims
  if (hit) verified.delete(key)

  // getClaims checks expiry and the signature. This project signs with an
  // asymmetric key, so the check runs locally against the published key
  // set; on a symmetric-key project the library falls back to asking
  // Supabase Auth. Either way a forged or expired token returns an error.
  const admin = createAdminClient()
  const { data, error } = await admin.auth.getClaims(token)
  if (error || !data?.claims) return null

  const claims = data.claims as VerifiedClaims
  const expMs = typeof claims.exp === "number" ? claims.exp * 1000 : now
  const until = Math.min(now + VERIFIED_TTL_MS, expMs)
  if (until > now) {
    if (verified.size >= VERIFIED_MAX_ENTRIES) {
      const oldest = verified.keys().next().value
      if (oldest !== undefined) verified.delete(oldest)
    }
    verified.set(key, { claims, until })
  }
  return claims
}

async function loadTeamMember(authUserId: string): Promise<TeamMemberRow | null> {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from("team_members")
    .select("id, full_name, email, role, title, karbon_user_key, is_active, is_service_account")
    .eq("auth_user_id", authUserId)
    .maybeSingle()
  if (error || !data) return null
  return data as TeamMemberRow
}

export const supabaseMcpAuthDeps: McpAuthDeps = { verifyToken, loadTeamMember }
