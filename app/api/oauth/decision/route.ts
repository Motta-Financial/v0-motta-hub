/**
 * POST /api/oauth/decision — records a team member's Allow or Cancel for a
 * Claude connector sign-in and sends the browser back to Claude.
 *
 * Reached only by the form on /oauth/consent. middleware.ts already
 * requires a signed-in team member for every /api route that is not
 * explicitly exempt, and this one is not. On top of that this handler
 *   - refuses a post that did not come from a page on this site;
 *   - re-runs every check in lib/mcp/consent.ts (never trusting what the
 *     page showed);
 *   - only ever redirects to an address on the allowed redirect hosts.
 *
 * Supabase Auth, not the Hub, issues the token once the decision is
 * recorded. The Hub never sees it.
 */

import { NextResponse } from "next/server"
import { logger } from "@/lib/logger"
import { isAllowedRedirectUri } from "@/lib/mcp/config"
import { loadConsentContext } from "@/lib/mcp/consent"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** True when the form was posted by a page on this same site. */
function isSameSitePost(request: Request): boolean {
  const origin = request.headers.get("origin")
  if (!origin) return false
  const host = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "").toLowerCase()
  try {
    return new URL(origin).host.toLowerCase() === host && host !== ""
  } catch {
    return false
  }
}

function backToConsent(request: Request, query: string): NextResponse {
  const url = new URL(request.url)
  url.pathname = "/oauth/consent"
  url.search = query
  return NextResponse.redirect(url, 303)
}

export async function POST(request: Request): Promise<NextResponse> {
  if (!isSameSitePost(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 })
  }
  const decision = form.get("decision")
  const authorizationId = form.get("authorization_id")
  if (decision !== "approve" && decision !== "deny") {
    return NextResponse.json({ error: "Bad request" }, { status: 400 })
  }

  const { context, supabase } = await loadConsentContext(authorizationId)

  if (!context.ok || !supabase) {
    // Show the same explanation the page would. The page re-runs the
    // checks from the authorization id; a malformed id is dropped.
    const id = typeof authorizationId === "string" ? authorizationId : ""
    logger.warn("mcp", "Connector consent refused", { problem: context.ok ? "no_session" : context.problem })
    return backToConsent(request, `?authorization_id=${encodeURIComponent(id)}`)
  }

  if (context.alreadyApprovedRedirect) {
    return NextResponse.redirect(context.alreadyApprovedRedirect, 303)
  }

  const { data, error } =
    decision === "approve"
      ? await supabase.auth.oauth.approveAuthorization(context.authorizationId, { skipBrowserRedirect: true })
      : await supabase.auth.oauth.denyAuthorization(context.authorizationId, { skipBrowserRedirect: true })

  if (error || !data?.redirect_url) {
    logger.error("mcp", "Connector consent could not be recorded", { decision, error: error?.message })
    return backToConsent(request, `?authorization_id=${encodeURIComponent(context.authorizationId)}`)
  }

  logger.info("mcp", "Connector consent recorded", { decision, teamMemberId: context.staff.teamMemberId })

  if (!isAllowedRedirectUri(data.redirect_url)) {
    // Should be unreachable: the client is one the firm registered. If it
    // ever happens, do not send the browser (and an authorization code) to
    // an address that has not been approved.
    logger.error("mcp", "Connector consent: return address not on the allowed hosts", { decision })
    return backToConsent(request, decision === "deny" ? "?cancelled" : "")
  }
  return NextResponse.redirect(data.redirect_url, 303)
}
