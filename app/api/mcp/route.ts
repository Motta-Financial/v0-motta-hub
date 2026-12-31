/**
 * /api/mcp — the Hub's Claude connector endpoint.
 *
 * Claude (or any Model Context Protocol client the firm approves) talks to
 * the Hub here. Version 1 is read-only: it answers questions from the
 * Hub's copy of Karbon and cannot change anything. See
 * docs/claude-connector.md for how it is switched on and added in Claude.
 *
 * Request path
 * ────────────
 * 1. middleware.ts lets every request to this path through untouched: a
 *    connector call carries a bearer token, not a Hub session cookie, and
 *    an unauthenticated caller must receive THIS handler's 401 (which
 *    tells the client where to sign in) rather than middleware's generic
 *    one.
 * 2. This handler checks the Origin header, then the sign-in
 *    (lib/mcp/auth.ts): a valid Supabase token, issued to an approved
 *    OAuth client, for an active team member. Nothing is read from the
 *    database before that passes.
 * 3. lib/mcp/server.ts handles the protocol message; lib/mcp/tools.ts
 *    runs the lookup against an explicit list of columns.
 */

import { logger } from "@/lib/logger"
import { authenticateMcpRequest, type McpAuthResult } from "@/lib/mcp/auth"
import { MCP_RESOURCE_METADATA_PATH, getAllowedRedirectHosts, getPublicOrigin } from "@/lib/mcp/config"
import { DEFAULT_PROTOCOL_VERSION, handleMcpMessage, isSupportedProtocolVersion } from "@/lib/mcp/server"
import { supabaseMcpAuthDeps } from "@/lib/mcp/supabase-deps"
import { createAdminClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 60

const MAX_BODY_BYTES = 256 * 1024

const BASE_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extra } })
}

function rpcError(status: number, code: number, message: string, extra: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: "2.0", error: { code, message } }, extra)
}

/**
 * The specification requires servers to refuse a request whose Origin
 * header is present and not expected. Claude's servers send none. A
 * browser page on another site would send its own origin and is refused.
 */
function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin")
  if (!origin) return true
  let host: string
  try {
    const url = new URL(origin)
    if (url.protocol !== "https:") return false
    host = url.host.toLowerCase()
  } catch {
    return false
  }
  if (host === new URL(getPublicOrigin(request)).host.toLowerCase()) return true
  return getAllowedRedirectHosts().includes(host)
}

function authFailureResponse(request: Request, failure: Extract<McpAuthResult, { ok: false }>): Response {
  if (failure.status === 401) {
    const metadataUrl = `${getPublicOrigin(request)}${MCP_RESOURCE_METADATA_PATH}`
    const challenge =
      failure.code === "invalid_token"
        ? `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`
        : `Bearer resource_metadata="${metadataUrl}"`
    return rpcError(401, -32001, failure.message, { "WWW-Authenticate": challenge })
  }
  return rpcError(failure.status, -32001, failure.message)
}

async function authenticate(request: Request): Promise<McpAuthResult> {
  const result = await authenticateMcpRequest(request, supabaseMcpAuthDeps)
  if (!result.ok && result.code !== "missing_token") {
    // Refusals are worth seeing in the log; the token itself never is.
    logger.warn("mcp", "Connector sign-in refused", { code: result.code })
  }
  return result
}

export async function POST(request: Request): Promise<Response> {
  if (!originAllowed(request)) return rpcError(403, -32600, "Requests from this origin are not accepted.")

  const auth = await authenticate(request)
  if (!auth.ok) return authFailureResponse(request, auth)

  const contentType = (request.headers.get("content-type") || "").toLowerCase()
  if (!contentType.startsWith("application/json")) {
    return rpcError(415, -32600, "Send the message as application/json.")
  }

  const versionHeader = request.headers.get("mcp-protocol-version")
  if (versionHeader !== null && !isSupportedProtocolVersion(versionHeader.trim() || DEFAULT_PROTOCOL_VERSION)) {
    return rpcError(400, -32600, "Unsupported MCP-Protocol-Version.")
  }

  const declaredLength = Number(request.headers.get("content-length") || "0")
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return rpcError(413, -32600, "The request is too large.")
  }
  const raw = await request.text()
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return rpcError(413, -32600, "The request is too large.")

  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return rpcError(400, -32700, "The request body is not valid JSON.")
  }

  try {
    const reply = await handleMcpMessage(message, { identity: auth.identity, db: createAdminClient(), now: new Date() })
    if (reply.body === undefined) return new Response(null, { status: reply.status, headers: { "Cache-Control": "no-store" } })
    return json(reply.status, reply.body)
  } catch (err) {
    logger.error("mcp", "Connector request failed", { error: err instanceof Error ? err.message : String(err) })
    return rpcError(500, -32603, "The Hub could not process the request.")
  }
}

/**
 * This server offers no server-sent stream. The specification's answer to
 * a GET is then 405. A caller that is not signed in gets the same 401 as
 * on POST, so a client probing with GET still learns where to sign in.
 */
async function noStream(request: Request): Promise<Response> {
  if (!originAllowed(request)) return rpcError(403, -32600, "Requests from this origin are not accepted.")
  const auth = await authenticate(request)
  if (!auth.ok) return authFailureResponse(request, auth)
  return rpcError(405, -32600, "This endpoint accepts POST only.", { Allow: "POST" })
}

export const GET = noStream
export const DELETE = noStream
