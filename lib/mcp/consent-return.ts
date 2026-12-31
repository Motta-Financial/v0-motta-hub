/**
 * Getting a team member back to the connector's consent page after a
 * Microsoft sign-in.
 *
 * The problem
 * ───────────
 * A signed-out team member who starts connecting Claude arrives at
 * /login?redirect=<consent URL>. Password sign-in honors `redirect`.
 * Microsoft sign-in leaves the site and comes back through
 * /auth/callback?next=/, so the person would land on the Hub home page and
 * the connection attempt would be lost.
 *
 * Why a cookie, not a different `next`
 * ────────────────────────────────────
 * Supabase only redirects to addresses on the project's allow-list, and
 * the query string is part of the match. Changing `next` could turn a
 * working sign-in into a rejected one, depending on how that list is
 * written. So the address sent to Supabase stays exactly as it was, and
 * the way back travels in a short-lived cookie that only /auth/callback
 * receives.
 *
 * Why this cannot be used to send someone elsewhere
 * ─────────────────────────────────────────────────
 * The cookie's value is never used as an address. Both ends reduce it to
 * an authorization id made of letters, digits, `_` and `-`, and rebuild
 * the one path /oauth/consent?authorization_id=<id> from that. Anything
 * else is ignored.
 *
 * No server-only imports here: the login page (a client component) uses it.
 */

export const CONSENT_PATH = "/oauth/consent"
export const CONSENT_RETURN_COOKIE = "hub_consent_return"
/** Long enough for a Microsoft sign-in with a second factor. */
export const CONSENT_RETURN_MAX_AGE_SECONDS = 600
/** The cookie is only ever sent to the sign-in callback. */
export const CONSENT_RETURN_COOKIE_PATH = "/auth/callback"

const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{8,200}$/

export function isValidAuthorizationId(value: unknown): value is string {
  return typeof value === "string" && AUTHORIZATION_ID.test(value)
}

function consentPathFor(authorizationId: string): string {
  return `${CONSENT_PATH}?authorization_id=${authorizationId}`
}

/**
 * From the login page's `redirect` parameter: the consent path to return
 * to, or null when the parameter is not a consent URL on this same site.
 */
export function consentReturnFromRedirectParam(redirectParam: string | null | undefined, currentOrigin: string): string | null {
  if (!redirectParam) return null
  let url: URL
  try {
    url = new URL(redirectParam)
  } catch {
    return null
  }
  if (url.origin !== currentOrigin || url.pathname !== CONSENT_PATH) return null
  const id = url.searchParams.get("authorization_id")
  return isValidAuthorizationId(id) ? consentPathFor(id) : null
}

/** The cookie value to store for a consent path produced above. */
export function consentReturnCookieValue(consentPath: string): string | null {
  const id = new URL(consentPath, "https://hub.invalid").searchParams.get("authorization_id")
  return isValidAuthorizationId(id) ? id : null
}

/** From the cookie's value: the consent path to return to, or null. */
export function consentReturnFromCookie(cookieValue: string | null | undefined): string | null {
  return isValidAuthorizationId(cookieValue) ? consentPathFor(cookieValue) : null
}
