/**
 * Shared checks for the connector's consent step, used by both the page
 * that shows the request (app/oauth/consent/page.tsx) and the route that
 * records the decision (app/api/oauth/decision/route.ts). Both run every
 * check; the page's result is never trusted by the route.
 *
 * How the step fits together
 * ──────────────────────────
 * Supabase Auth is the OAuth server. When Claude starts a sign-in,
 * Supabase sends the person's browser to /oauth/consent with an
 * `authorization_id`. The Hub confirms who is signed in, shows what is
 * being asked, and reports Allow or Cancel back to Supabase, which then
 * issues (or withholds) the token. The Hub never sees or stores the token.
 *
 * What the Hub refuses to approve
 * ───────────────────────────────
 * - anyone who is not an active team member linked to their Hub login;
 * - any OAuth client that is not listed in HUB_MCP_OAUTH_CLIENT_IDS;
 * - any request whose sign-in would be sent somewhere other than the
 *   allowed redirect hosts.
 * A token from Supabase's OAuth server carries the person's full Hub
 * database rights, so approving an unknown application would hand those
 * rights to it. These checks are what stop that.
 */

import { createAdminClient, createClient } from "@/lib/supabase/server"
import { getAllowedClientIds, isAllowedClientId, isAllowedRedirectUri } from "@/lib/mcp/config"

const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{8,200}$/

export function isValidAuthorizationId(value: unknown): value is string {
  return typeof value === "string" && AUTHORIZATION_ID.test(value)
}

export interface ConsentStaff {
  teamMemberId: string
  fullName: string | null
  email: string
}

export type ConsentProblem =
  | "not_configured"
  | "bad_request"
  | "signed_out"
  | "not_staff"
  | "request_not_found"
  | "client_not_allowed"
  | "redirect_not_allowed"

export type ConsentContext =
  | { ok: false; problem: ConsentProblem; staff?: ConsentStaff }
  | {
      ok: true
      staff: ConsentStaff
      authorizationId: string
      clientName: string
      redirectHost: string | null
      /** Set when the person approved this client before: Supabase needs no new answer. */
      alreadyApprovedRedirect: string | null
    }

/** The supabase-js type for these details omits redirect_uri, which the API returns. */
interface AuthorizationDetails {
  authorization_id?: string
  redirect_url?: string
  redirect_uri?: string
  client?: { id?: string; name?: string }
}

type SessionClient = Awaited<ReturnType<typeof createClient>>

export async function loadConsentContext(
  authorizationId: unknown,
): Promise<{ context: ConsentContext; supabase: SessionClient | null }> {
  if (getAllowedClientIds().length === 0) return { context: { ok: false, problem: "not_configured" }, supabase: null }
  if (!isValidAuthorizationId(authorizationId)) return { context: { ok: false, problem: "bad_request" }, supabase: null }

  const supabase = await createClient()

  // getUser() asks Supabase Auth to confirm the session rather than
  // trusting the cookie's contents. This step grants access, so it gets
  // the strict check.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser()
  if (userError || !user) return { context: { ok: false, problem: "signed_out" }, supabase }

  // Linked login only, as in lib/mcp/auth.ts: no matching by email address.
  const admin = createAdminClient()
  const { data: member } = await admin
    .from("team_members")
    .select("id, full_name, email, is_active, is_service_account")
    .eq("auth_user_id", user.id)
    .maybeSingle()
  if (!member || member.is_active !== true || member.is_service_account === true) {
    return { context: { ok: false, problem: "not_staff" }, supabase }
  }
  const staff: ConsentStaff = { teamMemberId: member.id, fullName: member.full_name ?? null, email: member.email }

  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId)
  if (error || !data) return { context: { ok: false, problem: "request_not_found", staff }, supabase }
  const details = data as unknown as AuthorizationDetails

  // Previously approved: Supabase returns only where to send the person.
  if (!details.authorization_id && details.redirect_url) {
    if (details.client?.id !== undefined && !isAllowedClientId(details.client.id)) {
      return { context: { ok: false, problem: "client_not_allowed", staff }, supabase }
    }
    if (!isAllowedRedirectUri(details.redirect_url)) {
      return { context: { ok: false, problem: "redirect_not_allowed", staff }, supabase }
    }
    return {
      context: {
        ok: true,
        staff,
        authorizationId,
        clientName: details.client?.name || "Claude",
        redirectHost: new URL(details.redirect_url).hostname,
        alreadyApprovedRedirect: details.redirect_url,
      },
      supabase,
    }
  }

  if (!isAllowedClientId(details.client?.id)) {
    return { context: { ok: false, problem: "client_not_allowed", staff }, supabase }
  }
  // Supabase only accepts a redirect address registered for the client, and
  // the client is one the firm registered itself. When the details include
  // the address, check it here as well; the decision route checks the final
  // address again before sending the browser anywhere.
  if (details.redirect_uri !== undefined && !isAllowedRedirectUri(details.redirect_uri)) {
    return { context: { ok: false, problem: "redirect_not_allowed", staff }, supabase }
  }

  return {
    context: {
      ok: true,
      staff,
      authorizationId,
      clientName: details.client?.name || "Claude",
      redirectHost: details.redirect_uri ? new URL(details.redirect_uri).hostname : null,
      alreadyApprovedRedirect: null,
    },
    supabase,
  }
}

export const CONSENT_PROBLEM_TEXT: Record<ConsentProblem, { title: string; detail: string }> = {
  not_configured: {
    title: "The Claude connector is not switched on",
    detail: "A Hub administrator needs to finish setting it up before anyone can connect.",
  },
  bad_request: {
    title: "This sign-in link is not valid",
    detail: "Start again from Claude: open the Motta Hub connector and choose Connect.",
  },
  signed_out: {
    title: "Sign in to the Hub first",
    detail: "Sign in with your Motta Hub login, then start the connection again from Claude.",
  },
  not_staff: {
    title: "This is for Motta team members",
    detail:
      "The login you are using is not linked to an active team member. If you are on the team, open the Hub home page once so your login is linked, then start again from Claude.",
  },
  request_not_found: {
    title: "This sign-in request has expired",
    detail: "Sign-in requests last a few minutes. Start again from Claude.",
  },
  client_not_allowed: {
    title: "This application is not approved",
    detail:
      "The application asking for access is not one the firm has approved for the Hub. Nothing was shared. If you did not start this yourself, tell a Hub administrator.",
  },
  redirect_not_allowed: {
    title: "This request cannot be approved",
    detail:
      "The sign-in would be sent to an address the firm has not approved. Nothing was shared. If you did not start this yourself, tell a Hub administrator.",
  },
}
