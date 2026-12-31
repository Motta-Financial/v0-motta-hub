/**
 * OAuth protected-resource metadata (RFC 9728) for the Hub's Claude
 * connector. A connector client fetches this, unauthenticated, to learn
 * which authorization server signs people in for /api/mcp. It names the
 * endpoint and this project's Supabase Auth server and nothing else.
 *
 * Served at both /.well-known/oauth-protected-resource and
 * /.well-known/oauth-protected-resource/api/mcp, because clients differ
 * in which of the two they ask for.
 *
 * middleware.ts skips any path containing a dot, so these are reachable
 * without a Hub session, as they must be.
 */

import { buildProtectedResourceMetadata } from "@/lib/mcp/config"

export const dynamic = "force-dynamic"

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
}

export function GET(request: Request): Response {
  const metadata = buildProtectedResourceMetadata(request)
  if (!metadata) {
    return new Response(JSON.stringify({ error: "not_configured" }), { status: 503, headers: HEADERS })
  }
  return new Response(JSON.stringify(metadata), { status: 200, headers: HEADERS })
}

export function OPTIONS(): Response {
  return new Response(null, {
    status: 204,
    headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" },
  })
}
