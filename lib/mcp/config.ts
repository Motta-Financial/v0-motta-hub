/**
 * Configuration for the Hub's Claude connector (the MCP endpoint at
 * /api/mcp).
 *
 * The connector is OFF until HUB_MCP_OAUTH_CLIENT_IDS is set. Every reader
 * below fails closed: with no approved client configured, the endpoint
 * answers 503 and the consent page refuses to approve anything.
 *
 * Environment variables
 * ─────────────────────
 * HUB_MCP_OAUTH_CLIENT_IDS       Comma-separated OAuth client ids (from
 *                                Supabase → Authentication → OAuth Apps)
 *                                that may use the connector. Required.
 * HUB_MCP_ALLOWED_REDIRECT_HOSTS Comma-separated hosts an approved client
 *                                may send the sign-in back to. Optional;
 *                                defaults to Claude's own hosts.
 * HUB_MCP_PUBLIC_URL             Public origin of the Hub, e.g.
 *                                https://hub.motta.cpa. Optional; defaults
 *                                to the origin of the incoming request.
 */

const DEFAULT_REDIRECT_HOSTS = ["claude.ai", "claude.com"]

/** Path of the connector endpoint. Also the OAuth "resource" identifier. */
export const MCP_ENDPOINT_PATH = "/api/mcp"

/** Where the protected-resource metadata for the endpoint is served. */
export const MCP_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`

function parseList(raw: string | undefined): string[] {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/** OAuth client ids allowed to use the connector. Empty = connector off. */
export function getAllowedClientIds(): string[] {
  return parseList(process.env.HUB_MCP_OAUTH_CLIENT_IDS)
}

export function isAllowedClientId(clientId: unknown): clientId is string {
  if (typeof clientId !== "string" || !clientId) return false
  return getAllowedClientIds().includes(clientId)
}

/** Hosts an approved client may redirect the sign-in back to. */
export function getAllowedRedirectHosts(): string[] {
  const configured = parseList(process.env.HUB_MCP_ALLOWED_REDIRECT_HOSTS).map((h) => h.toLowerCase())
  return configured.length > 0 ? configured : DEFAULT_REDIRECT_HOSTS
}

/**
 * True when `redirectUri` is an https URL on one of the allowed hosts.
 * Exact host match only: `claude.ai.evil.example` and `evilclaude.ai`
 * are both refused.
 */
export function isAllowedRedirectUri(redirectUri: unknown): boolean {
  if (typeof redirectUri !== "string" || !redirectUri) return false
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    return false
  }
  if (url.protocol !== "https:") return false
  if (url.username || url.password) return false
  return getAllowedRedirectHosts().includes(url.hostname.toLowerCase())
}

/** Public origin of the Hub, without a trailing slash. */
export function getPublicOrigin(request: Request): string {
  const configured = (process.env.HUB_MCP_PUBLIC_URL || "").trim().replace(/\/+$/, "")
  if (configured) return configured
  return new URL(request.url).origin
}

/** Issuer of the tokens the connector accepts: this project's Supabase Auth. */
export function getAuthorizationServer(): string | null {
  const base = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/\/+$/, "")
  return base ? `${base}/auth/v1` : null
}

/**
 * RFC 9728 protected-resource metadata. A connector client reads this to
 * learn which authorization server signs people in for the endpoint.
 *
 * No `scopes_supported`: Supabase's OAuth scopes only shape OpenID
 * profile data, not what the token can reach, so there is nothing useful
 * to request. With none advertised the client omits `scope` and Supabase
 * applies its default.
 */
export function buildProtectedResourceMetadata(request: Request): Record<string, unknown> | null {
  const authorizationServer = getAuthorizationServer()
  if (!authorizationServer) return null
  return {
    resource: `${getPublicOrigin(request)}${MCP_ENDPOINT_PATH}`,
    authorization_servers: [authorizationServer],
    bearer_methods_supported: ["header"],
    resource_name: "Motta Hub",
  }
}
