/**
 * Hub Claude connector — offline self-check (no network, no database).
 *
 * Exercises the connector's rules with stand-ins for Supabase:
 *
 *   1. configuration: which OAuth clients and return addresses are allowed;
 *   2. sign-in: every way a request is refused, and the one way it passes;
 *   3. query helpers: what typed text is reduced to before it reaches the
 *      database;
 *   4. columns: no restricted column is in any select list, and text
 *      shaped like a Social Security number is blanked;
 *   5. protocol: the MCP messages the endpoint answers;
 *   6. tools: each tool run against a recording fake database, asserting
 *      what it asked for and what it returned;
 *   7. source scan: the tool file contains no write call.
 *
 * It also covers the helper that returns a team member to the consent
 * page after a Microsoft sign-in (lib/mcp/consent-return.ts).
 *
 * All names and records below are fictional. Exits 1 when any check fails.
 *
 *   npx tsx scripts/440-hub-mcp-check.ts
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://exampleproject.supabase.co"
process.env.HUB_MCP_OAUTH_CLIENT_IDS = "client-approved-1, client-approved-2"
delete process.env.HUB_MCP_ALLOWED_REDIRECT_HOSTS
delete process.env.HUB_MCP_PUBLIC_URL
delete process.env.SUPABASE_URL

import {
  buildProtectedResourceMetadata,
  getAllowedClientIds,
  isAllowedClientId,
  isAllowedRedirectUri,
} from "../lib/mcp/config"
import { authenticateMcpRequest, extractBearerToken, type McpAuthDeps, type McpIdentity } from "../lib/mcp/auth"
import { ALL_COLUMN_LISTS, FORBIDDEN_COLUMNS, maskSensitiveText, scrub } from "../lib/mcp/columns"
import {
  consentReturnCookieValue,
  consentReturnFromCookie,
  consentReturnFromRedirectParam,
  isValidAuthorizationId,
} from "../lib/mcp/consent-return"
import {
  canonicalPrimaryStatus,
  clientWorkFilter,
  escapeLike,
  groupWorkItems,
  isIsoDate,
  matchesAllTokens,
  narrowingOrFilter,
  narrowingWord,
  prefixTsQuery,
  sanitizeFilterWord,
  statusSpellings,
  todayInFirmZone,
} from "../lib/mcp/query-helpers"
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  handleMcpMessage,
  listToolsResult,
  resetRateLimitForTests,
} from "../lib/mcp/server"
import { TOOLS, type ToolContext } from "../lib/mcp/tools"

// The connector writes an access-log line per tool call. Keep those out of
// the check's output; failures are written straight to stderr.
console.info = () => {}
console.warn = () => {}
console.error = () => {}

let passes = 0
let failures = 0
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) passes++
  else {
    failures++
    process.stderr.write(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}\n`)
  }
}
function checkTrue(name: string, condition: boolean) {
  check(name, condition, true)
}

// ── 1. Configuration ──────────────────────────────────────────────────
check("config: client ids parsed", getAllowedClientIds(), ["client-approved-1", "client-approved-2"])
check("config: approved client", isAllowedClientId("client-approved-2"), true)
check("config: unknown client", isAllowedClientId("client-other"), false)
check("config: missing client id", isAllowedClientId(undefined), false)
check("config: empty client id", isAllowedClientId(""), false)
check("redirect: claude.ai callback", isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), true)
check("redirect: claude.com callback", isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback"), true)
check("redirect: http refused", isAllowedRedirectUri("http://claude.ai/api/mcp/auth_callback"), false)
check("redirect: look-alike suffix refused", isAllowedRedirectUri("https://claude.ai.example.test/cb"), false)
check("redirect: look-alike prefix refused", isAllowedRedirectUri("https://notclaude.ai/cb"), false)
check("redirect: subdomain refused", isAllowedRedirectUri("https://x.claude.ai/cb"), false)
check("redirect: userinfo trick refused", isAllowedRedirectUri("https://claude.ai@example.test/cb"), false)
check("redirect: credentials refused", isAllowedRedirectUri("https://user:pw@claude.ai/cb"), false)
check("redirect: not a URL", isAllowedRedirectUri("claude.ai"), false)
check("redirect: missing", isAllowedRedirectUri(undefined), false)
check("metadata", buildProtectedResourceMetadata(new Request("https://hub.example.test/api/mcp")), {
  resource: "https://hub.example.test/api/mcp",
  authorization_servers: ["https://exampleproject.supabase.co/auth/v1"],
  bearer_methods_supported: ["header"],
  resource_name: "Motta Hub",
})

// ── 2. Sign-in ────────────────────────────────────────────────────────
const GOOD_CLAIMS = {
  sub: "auth-user-1",
  role: "authenticated",
  iss: "https://exampleproject.supabase.co/auth/v1",
  client_id: "client-approved-1",
}
const ACTIVE_MEMBER = {
  id: "tm-1",
  full_name: "Jordan Avery",
  email: "jordan.avery@example.test",
  role: "staff",
  title: "Senior Accountant",
  karbon_user_key: "EXUSER000001",
  is_active: true,
  is_service_account: false,
}
function deps(claims: unknown, member: unknown): McpAuthDeps {
  return {
    verifyToken: async () => claims as never,
    loadTeamMember: async () => member as never,
  }
}
function req(authorization?: string): Request {
  return new Request("https://hub.example.test/api/mcp", {
    method: "POST",
    headers: authorization ? { authorization } : {},
  })
}
async function outcome(request: Request, d: McpAuthDeps): Promise<string> {
  const r = await authenticateMcpRequest(request, d)
  return r.ok ? `ok:${r.identity.teamMemberId}:${r.identity.clientId}` : `${r.status}:${r.code}`
}

check("bearer: parsed", extractBearerToken(req("Bearer abc.def.ghi")), "abc.def.ghi")
check("bearer: case-insensitive scheme", extractBearerToken(req("bearer abc")), "abc")
check("bearer: basic refused", extractBearerToken(req("Basic abc")), null)
check("bearer: empty refused", extractBearerToken(req("Bearer ")), null)
check("bearer: two tokens refused", extractBearerToken(req("Bearer a b")), null)

async function signInChecks() {
  check("auth: no token", await outcome(req(), deps(GOOD_CLAIMS, ACTIVE_MEMBER)), "401:missing_token")
  check("auth: bad signature or expired", await outcome(req("Bearer x"), deps(null, ACTIVE_MEMBER)), "401:invalid_token")
  check(
    "auth: verifier throws",
    await outcome(req("Bearer x"), {
      verifyToken: async () => {
        throw new Error("network")
      },
      loadTeamMember: async () => ACTIVE_MEMBER,
    }),
    "401:invalid_token",
  )
  check(
    "auth: ordinary session token (no client_id)",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, client_id: undefined }, ACTIVE_MEMBER)),
    "403:client_not_allowed",
  )
  check(
    "auth: token for another application",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, client_id: "client-other" }, ACTIVE_MEMBER)),
    "403:client_not_allowed",
  )
  check(
    "auth: another project's issuer",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, iss: "https://other.supabase.co/auth/v1" }, ACTIVE_MEMBER)),
    "401:invalid_token",
  )
  check(
    "auth: anon role",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, role: "anon" }, ACTIVE_MEMBER)),
    "401:invalid_token",
  )
  check(
    "auth: service_role token",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, role: "service_role" }, ACTIVE_MEMBER)),
    "401:invalid_token",
  )
  check("auth: no subject", await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, sub: "" }, ACTIVE_MEMBER)), "401:invalid_token")
  check("auth: portal client (no team row)", await outcome(req("Bearer x"), deps(GOOD_CLAIMS, null)), "403:not_staff")
  check(
    "auth: deactivated team member",
    await outcome(req("Bearer x"), deps(GOOD_CLAIMS, { ...ACTIVE_MEMBER, is_active: false })),
    "403:not_staff",
  )
  check(
    "auth: active flag missing",
    await outcome(req("Bearer x"), deps(GOOD_CLAIMS, { ...ACTIVE_MEMBER, is_active: null })),
    "403:not_staff",
  )
  check(
    "auth: service account",
    await outcome(req("Bearer x"), deps(GOOD_CLAIMS, { ...ACTIVE_MEMBER, is_service_account: true })),
    "403:not_staff",
  )
  check("auth: active team member", await outcome(req("Bearer x"), deps(GOOD_CLAIMS, ACTIVE_MEMBER)), "ok:tm-1:client-approved-1")
  check(
    "auth: issuer trailing slash tolerated",
    await outcome(req("Bearer x"), deps({ ...GOOD_CLAIMS, iss: GOOD_CLAIMS.iss + "/" }, ACTIVE_MEMBER)),
    "ok:tm-1:client-approved-1",
  )

  // The team member is looked up by the verified subject only.
  let lookedUp = ""
  await authenticateMcpRequest(req("Bearer x"), {
    verifyToken: async () => ({ ...GOOD_CLAIMS, email: "someone.else@example.test" }),
    loadTeamMember: async (authUserId) => {
      lookedUp = authUserId
      return ACTIVE_MEMBER
    },
  })
  check("auth: lookup uses the token subject", lookedUp, "auth-user-1")

  const saved = process.env.HUB_MCP_OAUTH_CLIENT_IDS
  process.env.HUB_MCP_OAUTH_CLIENT_IDS = ""
  check("auth: connector off when no client configured", await outcome(req("Bearer x"), deps(GOOD_CLAIMS, ACTIVE_MEMBER)), "503:not_configured")
  process.env.HUB_MCP_OAUTH_CLIENT_IDS = saved
}

// ── 3. Query helpers ──────────────────────────────────────────────────
check("status: both spellings", statusSpellings(["In Progress"]), ["In Progress", "InProgress"])
check("status: single word", statusSpellings(["Waiting"]), ["Waiting"])
check("status: canonical", canonicalPrimaryStatus("ReadyToStart"), "Ready To Start")
check("sanitize: keeps name punctuation", sanitizeFilterWord("o'brien-smith"), "o'brien-smith")
check("sanitize: keeps email", sanitizeFilterWord("j.avery+tax@example.test"), "j.avery+tax@example.test")
check("sanitize: drops filter syntax", sanitizeFilterWord('a,b(c)"d\\e%f*g:h'), "abcdefgh")
check("narrow: longest word", narrowingWord("jo harborview llc"), "harborview")
check("narrow: punctuation only", narrowingWord("()  ,, %%"), null)
check(
  "or filter: quoted values",
  narrowingOrFilter(["name", "primary_email"], "a.b@x.test"),
  'name.ilike."%a.b@x.test%",primary_email.ilike."%a.b@x.test%"',
)
check(
  "or filter: injection reduced to plain text",
  narrowingOrFilter(["name"], 'x",id.gt.0,name.ilike."'),
  'name.ilike."%xid.gt.0name.ilike.%"',
)
check("or filter: nothing searchable", narrowingOrFilter(["name"], "''--"), null)
check("or filter: no word", narrowingOrFilter(["name"], null), null)
check("tokens: all words must appear", matchesAllTokens(["Jordan Avery", "j@example.test"], "avery jord"), true)
check("tokens: one word missing", matchesAllTokens(["Jordan Avery"], "avery smith"), false)
check("tokens: words do not span fields", matchesAllTokens(["Doe", "Doeville"], "doedoe"), false)
check("tokens: empty query matches nothing", matchesAllTokens(["Jordan"], "   "), false)
check("tsquery: prefix words", prefixTsQuery("Harbor 1040"), "harbor:* & 1040:*")
check("tsquery: operators stripped", prefixTsQuery("a | !b & (c) :* <->"), "a:* & b:* & c:*")
check("tsquery: apostrophe splits", prefixTsQuery("O'Brien"), "o:* & brien:*")
check("tsquery: nothing searchable", prefixTsQuery("!!! ---"), null)
check("like: wildcards escaped", escapeLike("a_b%c*d\\e"), "a\\_b\\%cd\\\\e")
check("date: valid", isIsoDate("2027-04-15"), true)
check("date: impossible day", isIsoDate("2027-02-30"), false)
check("date: wrong shape", isIsoDate("04/15/2027"), false)
check("date: not a string", isIsoDate(20270415), false)
check("today: Eastern, late evening UTC", todayInFirmZone(new Date("2027-01-01T03:30:00Z")), "2026-12-31")
check(
  "group: stage spellings fold together, overdue counted",
  groupWorkItems(
    [
      { primary_status: "InProgress", due_date: "2026-12-01" },
      { primary_status: "In Progress", due_date: "2027-03-01" },
      { primary_status: "Completed", due_date: "2026-01-01" },
      { primary_status: null, due_date: null },
    ],
    "primary_status",
    "2026-12-31",
  ),
  [
    { value: "In Progress", count: 2, overdue: 1 },
    { value: "(none)", count: 1, overdue: 0 },
    { value: "Completed", count: 1, overdue: 0 },
  ],
)

check(
  "client work: Karbon key first, Hub link only where Karbon gave no key",
  clientWorkFilter("contact_id", "11111111-1111-4111-8111-111111111111", "EXCON0000001"),
  "karbon_client_key.eq.EXCON0000001,and(karbon_client_key.is.null,contact_id.eq.11111111-1111-4111-8111-111111111111)",
)
check("client work: no Karbon key falls back to the Hub link", clientWorkFilter("contact_id", "11111111-1111-4111-8111-111111111111", null), null)
check("client work: odd key is not placed in a filter", clientWorkFilter("organization_id", "11111111-1111-4111-8111-111111111111", "A,B)"), null)
check("client work: odd id is not placed in a filter", clientWorkFilter("organization_id", "1,2", "EXORG0000001"), null)

// Returning to the consent page after a Microsoft sign-in.
const HUB = "https://hub.example.test"
check("auth id: valid", isValidAuthorizationId("abcDEF_123-xyz"), true)
check("auth id: too short", isValidAuthorizationId("abc"), false)
check("auth id: path characters", isValidAuthorizationId("abcdefgh/../x"), false)
check("auth id: not a string", isValidAuthorizationId(["abcdefgh1234"]), false)
check(
  "return: same-site consent URL",
  consentReturnFromRedirectParam(`${HUB}/oauth/consent?authorization_id=abcdefgh1234&x=1`, HUB),
  "/oauth/consent?authorization_id=abcdefgh1234",
)
check("return: another site's consent URL", consentReturnFromRedirectParam("https://evil.example.test/oauth/consent?authorization_id=abcdefgh1234", HUB), null)
check("return: same site, another page", consentReturnFromRedirectParam(`${HUB}/work-items`, HUB), null)
check("return: look-alike path", consentReturnFromRedirectParam(`${HUB}/oauth/consent/../../admin?authorization_id=abcdefgh1234`, HUB), null)
check("return: bad id", consentReturnFromRedirectParam(`${HUB}/oauth/consent?authorization_id=a%2F..%2Fb`, HUB), null)
check("return: not a URL", consentReturnFromRedirectParam("/oauth/consent?authorization_id=abcdefgh1234", HUB), null)
check("return: nothing", consentReturnFromRedirectParam(null, HUB), null)
check("return: cookie holds the id only", consentReturnCookieValue("/oauth/consent?authorization_id=abcdefgh1234"), "abcdefgh1234")
check("return: cookie to path", consentReturnFromCookie("abcdefgh1234"), "/oauth/consent?authorization_id=abcdefgh1234")
check("return: cookie holding an address is ignored", consentReturnFromCookie("https://evil.example.test/"), null)
check("return: cookie holding a path is ignored", consentReturnFromCookie("//evil.example.test"), null)
check("return: missing cookie", consentReturnFromCookie(undefined), null)

// ── 4. Columns ────────────────────────────────────────────────────────
for (const [listName, columns] of Object.entries(ALL_COLUMN_LISTS)) {
  const leaked = columns.filter((c) => (FORBIDDEN_COLUMNS as readonly string[]).includes(c))
  check(`columns: ${listName} has no restricted column`, leaked, [])
  check(`columns: ${listName} has no wildcard`, columns.some((c) => c.includes("*")), false)
}
check("mask: dashed number", maskSensitiveText("SSN 123-45-6789 on file"), "SSN [removed] on file")
check("mask: spaced number", maskSensitiveText("123 45 6789"), "[removed]")
check("mask: phone left alone", maskSensitiveText("617-555-0142"), "617-555-0142")
check("mask: business tax id shape left alone", maskSensitiveText("12-3456789"), "12-3456789")
check("mask: longer digit run left alone", maskSensitiveText("1123-45-67890"), "1123-45-67890")
check("mask: mixed separators left alone", maskSensitiveText("123-45 6789"), "123-45 6789")
check(
  "scrub: nested values",
  scrub({ a: "x 123-45-6789", b: [{ c: "987-65-4321" }], n: 5, z: null }),
  { a: "x [removed]", b: [{ c: "[removed]" }], n: 5, z: null },
)

// ── 5 and 6 need a database stand-in ──────────────────────────────────
interface Recorded {
  table: string
  calls: Array<[string, ...unknown[]]>
}
class FakeDb {
  recorded: Recorded[] = []
  constructor(private rowsFor: (table: string, calls: Recorded["calls"]) => unknown[]) {}
  from(table: string) {
    const rec: Recorded = { table, calls: [] }
    this.recorded.push(rec)
    const rowsFor = this.rowsFor
    const builder: Record<string, unknown> = {}
    const chain =
      (method: string) =>
      (...args: unknown[]) => {
        rec.calls.push([method, ...args])
        return proxy
      }
    const proxy: unknown = new Proxy(builder, {
      get(_target, prop: string) {
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => {
            let rows = rowsFor(table, rec.calls)
            const range = rec.calls.find((c) => c[0] === "range")
            const total = rows.length
            if (range) rows = rows.slice(range[1] as number, (range[2] as number) + 1)
            const limit = rec.calls.find((c) => c[0] === "limit")
            if (limit) rows = rows.slice(0, limit[1] as number)
            resolve({ data: rows, error: null, count: total })
          }
        }
        return chain(prop)
      },
    })
    return proxy
  }
  selects(table: string): string[] {
    return this.recorded.filter((r) => r.table === table).flatMap((r) => r.calls.filter((c) => c[0] === "select").map((c) => String(c[1])))
  }
  callsOn(table: string): Recorded["calls"] {
    return this.recorded.filter((r) => r.table === table).flatMap((r) => r.calls)
  }
}

const IDENTITY: McpIdentity = {
  authUserId: "auth-user-1",
  teamMemberId: "tm-1",
  fullName: "Jordan Avery",
  email: "jordan.avery@example.test",
  role: "staff",
  title: "Senior Accountant",
  karbonUserKey: "EXUSER000001",
  clientId: "client-approved-1",
}
const NOW = new Date("2026-12-31T17:00:00Z")
function ctxWith(db: FakeDb): ToolContext {
  return { identity: IDENTITY, db: db as never, now: NOW }
}
const EMPTY = new FakeDb(() => [])

async function rpc(db: FakeDb, method: string, params?: unknown, id: unknown = 1) {
  return handleMcpMessage({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, ctxWith(db))
}
async function callTool(db: FakeDb, name: string, args?: unknown): Promise<{ isError: boolean; value: any; text: string }> {
  const reply = await rpc(db, "tools/call", { name, arguments: args })
  const result = (reply.body as any).result
  const text = result.content[0].text as string
  let value: unknown = null
  try {
    value = JSON.parse(text)
  } catch {
    value = null
  }
  return { isError: result.isError === true, value, text }
}

async function protocolChecks() {
  const init = await rpc(EMPTY, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } })
  check("initialize: status", init.status, 200)
  check("initialize: echoes a supported version", (init.body as any).result.protocolVersion, "2025-06-18")
  check("initialize: tools capability", (init.body as any).result.capabilities, { tools: { listChanged: false } })
  check("initialize: server name", (init.body as any).result.serverInfo.name, "motta-hub")
  const initNew = await rpc(EMPTY, "initialize", { protocolVersion: "2099-01-01" })
  check("initialize: unknown version gets our newest", (initNew.body as any).result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0])

  check("ping", (await rpc(EMPTY, "ping")).body, { jsonrpc: "2.0", id: 1, result: {} })
  check("string ids are echoed", ((await rpc(EMPTY, "ping", undefined, "abc")).body as any).id, "abc")

  const notified = await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, ctxWith(EMPTY))
  check("notification: 202, no body", notified, { status: 202 })
  const response = await handleMcpMessage({ jsonrpc: "2.0", id: 9, result: {} }, ctxWith(EMPTY))
  check("stray response: 202, no body", response, { status: 202 })

  const batch = await handleMcpMessage([{ jsonrpc: "2.0", id: 1, method: "ping" }], ctxWith(EMPTY))
  check("batch refused", [batch.status, (batch.body as any).error.code], [400, -32600])
  check("not json-rpc refused", (await handleMcpMessage({ id: 1, method: "ping" }, ctxWith(EMPTY))).status, 400)
  check("object id refused", (await handleMcpMessage({ jsonrpc: "2.0", id: {}, method: "ping" }, ctxWith(EMPTY))).status, 400)
  check("unknown method", ((await rpc(EMPTY, "resources/list")).body as any).error.code, -32601)
  check("unknown tool", ((await rpc(EMPTY, "tools/call", { name: "delete_everything" })).body as any).error.code, -32602)
  check("arguments must be an object", ((await rpc(EMPTY, "tools/call", { name: "hub_status", arguments: [1] })).body as any).error.code, -32602)

  const listed = ((await rpc(EMPTY, "tools/list")).body as any).result.tools as Array<Record<string, any>>
  check("tools: names", listed.map((t) => t.name), ["hub_status", "search_clients", "get_client", "search_work_items", "get_work_item", "summarize_work"])
  check("tools: list matches registry", listed.length, TOOLS.length)
  for (const t of listed) {
    checkTrue(`tools: ${t.name} name is protocol-safe`, /^[A-Za-z0-9_.-]{1,128}$/.test(t.name))
    check(`tools: ${t.name} marked read-only`, [t.annotations.readOnlyHint, t.annotations.destructiveHint], [true, false])
    check(`tools: ${t.name} schema is a closed object`, [t.inputSchema.type, t.inputSchema.additionalProperties], ["object", false])
    checkTrue(`tools: ${t.name} has a description`, typeof t.description === "string" && t.description.length > 40)
  }
  check("tools/list helper agrees", listToolsResult().tools.length, TOOLS.length)

  // Input validation is reported as a tool error Claude can read and fix.
  const bad = await callTool(EMPTY, "search_clients", { query: "a" })
  check("validation: too-short query is a tool error", bad.isError, true)
  const extra = await callTool(EMPTY, "search_clients", { query: "avery", table: "team_members" })
  check("validation: unknown argument refused", extra.isError, true)
  const badKey = await callTool(EMPTY, "get_client", { kind: "person", key: "x'; drop table contacts; --" })
  check("validation: malformed key refused", badKey.isError, true)
  const badDate = await callTool(EMPTY, "search_work_items", { due_from: "2027-02-30" })
  check("validation: impossible date refused", badDate.isError, true)
  const badStage = await callTool(EMPTY, "search_work_items", { statuses: ["Done"] })
  check("validation: unknown stage refused", badStage.isError, true)
  const bigLimit = await callTool(EMPTY, "search_work_items", { limit: 5000 })
  check("validation: oversize limit refused", bigLimit.isError, true)

  // An unexpected failure inside a tool never leaks its message.
  const broken = new FakeDb(() => {
    throw new Error("relation secret_table does not exist")
  })
  const failed = await callTool(broken, "search_work_items", {})
  check("failure: reported as tool error", failed.isError, true)
  check("failure: internal message not shown", failed.text.includes("secret_table"), false)
}

async function toolChecks() {
  // search_clients
  const clientsDb = new FakeDb((table) =>
    table === "contacts"
      ? [
          { id: "c1", karbon_contact_key: "EXCON0000001", full_name: "Jordan Avery", primary_email: "jordan@example.test" },
          { id: "c2", karbon_contact_key: "EXCON0000002", full_name: "Avery Lindqvist", primary_email: "al@example.test" },
          { id: "c3", karbon_contact_key: "EXCON0000003", full_name: "Morgan Okafor", primary_email: "avery.assistant@example.test" },
        ]
      : [{ id: "o1", karbon_organization_key: "EXORG0000001", name: "Avery Marine LLC", full_name: null }],
  )
  const found = await callTool(clientsDb, "search_clients", { query: "avery", limit: 3 })
  check("search_clients: not an error", found.isError, false)
  check("search_clients: total", found.value.total_matches, 4)
  check("search_clients: capped at limit, with note", [found.value.returned, typeof found.value.note], [3, "string"])
  check(
    "search_clients: name-starts-with ranks first",
    found.value.clients.map((c: any) => c.name),
    ["Avery Lindqvist", "Avery Marine LLC", "Jordan Avery"],
  )
  check("search_clients: kinds labelled", found.value.clients.map((c: any) => c.kind), ["person", "business", "person"])
  const two = await callTool(clientsDb, "search_clients", { query: "jordan avery" })
  check("search_clients: every word must match", two.value.clients.map((c: any) => c.name), ["Jordan Avery"])
  const peopleOnly = new FakeDb(() => [])
  await callTool(peopleOnly, "search_clients", { query: "avery", kind: "person" })
  check("search_clients: person search does not query businesses", peopleOnly.recorded.map((r) => r.table), ["contacts"])
  const orCall = clientsDb.callsOn("contacts").find((c) => c[0] === "or")
  checkTrue("search_clients: shortlist filter is quoted", String(orCall?.[1]).includes('full_name.ilike."%avery%"'))
  const none = await callTool(EMPTY, "search_clients", { query: "((" })
  check("search_clients: punctuation-only query is a tool error", none.isError, true)

  // search_work_items
  const workRows = Array.from({ length: 30 }, (_, i) => ({
    karbon_work_item_key: `EXWORK${String(i).padStart(6, "0")}`,
    title: `2026 Individual return ${i}`,
    primary_status: i % 2 ? "InProgress" : "In Progress",
    due_date: "2027-04-15",
  }))
  const workDb = new FakeDb((table) => (table === "work_items" ? workRows : []))
  const page = await callTool(workDb, "search_work_items", { query: "individual return", assignee: "me", limit: 10 })
  check("search_work_items: paging", [page.value.total, page.value.returned, page.value.next_offset], [30, 10, 10])
  check("search_work_items: stage spelling folded", [...new Set(page.value.items.map((i: any) => i.primary_status))], ["In Progress"])
  const workCalls = workDb.callsOn("work_items")
  checkTrue("search_work_items: deleted work excluded", workCalls.some((c) => c[0] === "is" && c[1] === "deleted_in_karbon_at" && c[2] === null))
  checkTrue("search_work_items: open work by default", workCalls.some((c) => c[0] === "or" && c[1] === "primary_status.is.null,primary_status.neq.Completed"))
  checkTrue("search_work_items: 'me' is the signed-in person", workCalls.some((c) => c[0] === "ilike" && c[1] === "assignee_email" && c[2] === "jordan.avery@example.test"))
  checkTrue("search_work_items: text search is prefix words only", workCalls.some((c) => c[0] === "textSearch" && c[2] === "individual:* & return:*"))
  check("search_work_items: filters echoed", page.value.filters.assignee, "jordan.avery@example.test")

  const overdueDb = new FakeDb(() => [])
  await callTool(overdueDb, "search_work_items", { overdue_only: true, assignee: "Aver_" })
  const overdueCalls = overdueDb.callsOn("work_items")
  checkTrue("overdue: due before today (Eastern)", overdueCalls.some((c) => c[0] === "lt" && c[1] === "due_date" && c[2] === "2026-12-31"))
  checkTrue(
    "overdue: open stages in both spellings",
    overdueCalls.some((c) => c[0] === "in" && c[1] === "primary_status" && (c[2] as string[]).includes("InProgress") && !(c[2] as string[]).includes("Completed")),
  )
  checkTrue("assignee name: wildcard escaped", overdueCalls.some((c) => c[0] === "ilike" && c[1] === "assignee_name" && c[2] === "%Aver\\_%"))

  // get_work_item
  const deletedDb = new FakeDb((table) => (table === "work_items" ? [{ karbon_work_item_key: "EXWORK000001", deleted_in_karbon_at: "2026-11-01T00:00:00Z" }] : []))
  const gone = await callTool(deletedDb, "get_work_item", { key: "EXWORK000001" })
  check("get_work_item: deleted work is refused", gone.isError, true)
  const itemDb = new FakeDb((table) =>
    table === "work_items"
      ? [{ karbon_work_item_key: "EXWORK000002", title: "Call re 123-45-6789", primary_status: "ReadyToStart", deleted_in_karbon_at: null }]
      : [{ subject: "Documents received", author_name: "Jordan Avery" }],
  )
  const item = await callTool(itemDb, "get_work_item", { key: "EXWORK000002" })
  check("get_work_item: stage folded", item.value.work_item.primary_status, "Ready To Start")
  check("get_work_item: number in a title is blanked", item.value.work_item.title, "Call re [removed]")
  check("get_work_item: internal flag not returned", "deleted_in_karbon_at" in item.value.work_item, false)
  check("get_work_item: note headers", item.value.recent_note_headers.length, 1)
  const missing = await callTool(EMPTY, "get_work_item", { key: "EXWORK999999" })
  check("get_work_item: unknown key is a tool error", missing.isError, true)

  // get_client
  const clientDb = new FakeDb((table) => {
    if (table === "contacts") return [{ id: "11111111-1111-4111-8111-111111111111", karbon_contact_key: "EXCON0000001", full_name: "Jordan Avery" }]
    if (table === "contact_organizations") return [{ role_or_title: "Owner", organizations: { name: "Avery Marine LLC" } }]
    if (table === "client_profile_summaries") return [{ ignition_client_id: "ig_1", proconnect_client_id: null }]
    if (table === "work_items") return [{ karbon_work_item_key: "EXWORK000003", primary_status: "Planned" }]
    return []
  })
  const client = await callTool(clientDb, "get_client", { kind: "person", key: "EXCON0000001" })
  check("get_client: record", client.value.record.full_name, "Jordan Avery")
  check("get_client: other-system ids", client.value.identifiers_in_other_systems.ignition_client_id, "ig_1")
  check("get_client: linked businesses", client.value.linked_businesses.length, 1)
  check("get_client: open work", [client.value.open_work.total, client.value.open_work.items[0].primary_status], [1, "Planned"])
  checkTrue("get_client: Karbon key looked up by key column", clientDb.callsOn("contacts").some((c) => c[0] === "eq" && c[1] === "karbon_contact_key"))
  checkTrue(
    "get_client: open work matched on Karbon's client key, then the Hub link",
    clientDb
      .callsOn("work_items")
      .some(
        (c) =>
          c[0] === "or" &&
          c[1] === "karbon_client_key.eq.EXCON0000001,and(karbon_client_key.is.null,contact_id.eq.11111111-1111-4111-8111-111111111111)",
      ),
  )
  const hubOnly = new FakeDb((table) => (table === "contacts" ? [{ id: "33333333-3333-4333-8333-333333333333", karbon_contact_key: null, full_name: "Hub Only" }] : []))
  await callTool(hubOnly, "get_client", { kind: "person", key: "33333333-3333-4333-8333-333333333333" })
  checkTrue(
    "get_client: a client with no Karbon key uses the Hub link",
    hubOnly.callsOn("work_items").some((c) => c[0] === "eq" && c[1] === "contact_id" && c[2] === "33333333-3333-4333-8333-333333333333"),
  )
  check("get_client: no profile lookup without a Karbon key", hubOnly.recorded.some((r) => r.table === "client_profile_summaries"), false)
  const byId = new FakeDb(() => [])
  await callTool(byId, "get_client", { kind: "business", key: "11111111-1111-4111-8111-111111111111" })
  checkTrue("get_client: Hub id looked up by id column", byId.callsOn("organizations").some((c) => c[0] === "eq" && c[1] === "id"))
  const twoRows = new FakeDb((table) => (table === "contacts" ? [{ id: "a" }, { id: "b" }] : []))
  check("get_client: duplicate key is a tool error", (await callTool(twoRows, "get_client", { kind: "person", key: "EXCON0000009" })).isError, true)

  // summarize_work
  const summaryDb = new FakeDb((table) =>
    table === "work_items"
      ? [
          { primary_status: "InProgress", assignee_name: "Jordan Avery", due_date: "2026-12-01" },
          { primary_status: "In Progress", assignee_name: "Jordan Avery", due_date: "2027-03-01" },
          { primary_status: "Planned", assignee_name: null, due_date: null },
        ]
      : [],
  )
  const byStage = await callTool(summaryDb, "summarize_work", { group_by: "stage" })
  check("summarize_work: stage groups", byStage.value.groups, [
    { value: "In Progress", count: 2, overdue: 1 },
    { value: "Planned", count: 1, overdue: 0 },
  ])
  check("summarize_work: totals", [byStage.value.total_items, byStage.value.total_overdue], [3, 1])
  const byPerson = await callTool(summaryDb, "summarize_work", { group_by: "assignee", top: 1 })
  check("summarize_work: top groups only, with note", [byPerson.value.groups.length, typeof byPerson.value.note], [1, "string"])

  // hub_status
  const statusDb = new FakeDb((table) => {
    if (table === "karbon_webhook_subscriptions")
      return [
        { webhook_type: "WorkItem", status: "active", failure_count: 0 },
        { webhook_type: "Contact", status: "paused", failure_count: 3 },
      ]
    if (table === "karbon_webhook_events") return [{ received_at: "2026-12-31T14:09:26Z" }]
    return [{ last_synced_at: "2026-12-31T14:09:26Z" }]
  })
  const status = await callTool(statusDb, "hub_status", {})
  check("hub_status: signed-in person", status.value.signed_in_as.email, "jordan.avery@example.test")
  check("hub_status: feeds", [status.value.karbon_change_feeds.total, status.value.karbon_change_feeds.healthy], [2, 1])
  check("hub_status: unhealthy feed named", status.value.karbon_change_feeds.needing_attention[0].type, "Contact")

  // Across every tool run above: no wildcard select, no restricted column.
  const allDbs = [clientsDb, workDb, overdueDb, deletedDb, itemDb, clientDb, byId, summaryDb, statusDb, peopleOnly]
  const everySelect = allDbs.flatMap((d) => d.recorded.flatMap((r) => r.calls.filter((c) => c[0] === "select").map((c) => String(c[1]))))
  checkTrue("selects: some were recorded", everySelect.length > 10)
  check("selects: none uses a wildcard", everySelect.filter((s) => s.includes("*")), [])
  const namedColumns = everySelect.flatMap((s) => s.split(/[\s,()]+/).filter(Boolean))
  check(
    "selects: no restricted column requested",
    namedColumns.filter((c) => (FORBIDDEN_COLUMNS as readonly string[]).includes(c)),
    [],
  )
  const everyMethod = new Set(allDbs.flatMap((d) => d.recorded.flatMap((r) => r.calls.map((c) => c[0]))))
  check(
    "queries: no write method was called",
    ["insert", "update", "upsert", "delete", "rpc"].filter((m) => everyMethod.has(m)),
    [],
  )

  // Rate limit: the 91st call inside a minute is refused, as a tool error.
  resetRateLimitForTests()
  let refusedAt = 0
  for (let i = 1; i <= 95 && !refusedAt; i++) {
    const r = await callTool(EMPTY, "search_work_items", {})
    if (r.isError && r.text.includes("Too many requests")) refusedAt = i
  }
  check("rate limit: refusal starts at call", refusedAt, 91)
  resetRateLimitForTests()
}

// ── 7. Source scan ────────────────────────────────────────────────────
const toolSource = readFileSync(join(__dirname, "..", "lib", "mcp", "tools.ts"), "utf8")
for (const forbidden of [".insert(", ".update(", ".upsert(", ".delete(", ".rpc(", 'select("*")', "select('*')", "karbonFetch", "fetch("]) {
  check(`source: tools.ts has no ${forbidden}`, toolSource.includes(forbidden), false)
}

async function main() {
  await signInChecks()
  await protocolChecks()
  await toolChecks()
  console.log(`${passes} passed, ${failures} failed`)
  process.exit(failures > 0 ? 1 : 0)
}
main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
})
