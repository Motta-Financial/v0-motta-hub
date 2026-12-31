/**
 * The tools the Hub's Claude connector offers. Version 1 is READ-ONLY:
 * every tool below only runs SELECT statements against the Hub's copy of
 * Karbon. Nothing here writes to the Hub or calls Karbon.
 *
 * Rules every tool follows
 * ────────────────────────
 * - Columns come from lib/mcp/columns.ts and nowhere else.
 * - Work removed in Karbon (deleted_in_karbon_at set) is never returned.
 * - Text typed by the caller reaches PostgREST only through the helpers
 *   in lib/mcp/query-helpers.ts, or as the single value of a filter
 *   method (which supabase-js encodes as one token).
 * - Results are size-capped, and passed through scrub() before leaving.
 *
 * To add a tool: add an entry to TOOLS with a JSON Schema for the client
 * and a zod schema that enforces the same shape, keep it read-only, and
 * extend scripts/440-hub-mcp-check.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { z } from "zod"
import type { McpIdentity } from "@/lib/mcp/auth"
import {
  CONTACT_DETAIL_COLUMNS,
  CONTACT_LIST_COLUMNS,
  LINKED_BUSINESS_COLUMNS,
  LINKED_PERSON_COLUMNS,
  NOTE_HEADER_COLUMNS,
  ORGANIZATION_DETAIL_COLUMNS,
  ORGANIZATION_LIST_COLUMNS,
  PROFILE_ID_COLUMNS,
  WORK_ITEM_DETAIL_COLUMNS,
  WORK_ITEM_LIST_COLUMNS,
  WORK_ITEM_SUMMARY_COLUMNS,
  scrub,
  selectList,
} from "@/lib/mcp/columns"
import {
  OPEN_PRIMARY_STATUSES,
  PRIMARY_STATUSES,
  canonicalPrimaryStatus,
  clientWorkFilter,
  escapeLike,
  groupWorkItems,
  isIsoDate,
  isUuid,
  matchesAllTokens,
  narrowingOrFilter,
  narrowingWord,
  prefixTsQuery,
  statusSpellings,
  todayInFirmZone,
} from "@/lib/mcp/query-helpers"
import { fetchAllPaged } from "@/lib/supabase/fetch-all"

export interface ToolContext {
  identity: McpIdentity
  /** Service-key client. Used for SELECT only. */
  db: SupabaseClient
  now: Date
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  /** Enforces the same shape as inputSchema, with defaults applied. */
  args: z.ZodTypeAny
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any, ctx: ToolContext) => Promise<unknown>
}

/** A failure the caller can act on. Its message is shown to Claude as is. */
export class ToolError extends Error {}

const KEY = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{4,64}$/, "must be a Karbon key or Hub id (letters, digits and hyphens)")
const ISO_DAY = z.string().refine(isIsoDate, "must be a date written YYYY-MM-DD")
const STATUS = z.enum(PRIMARY_STATUSES)

const KEY_SCHEMA = { type: "string", pattern: "^[A-Za-z0-9-]{4,64}$" }
const DAY_SCHEMA = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "A date written YYYY-MM-DD." }
const STATUS_SCHEMA = { type: "string", enum: [...PRIMARY_STATUSES] }

const SEARCH_SHORTLIST = 200
const SUMMARY_MAX_ROWS = 20_000

// ─── shared pieces ──────────────────────────────────────────────────────

function dbFailure(what: string): ToolError {
  // The database's own message can name columns and values; keep it in the
  // server log (written by the caller) and give Claude a plain sentence.
  return new ToolError(`The Hub could not read ${what} just now. Try again shortly.`)
}

async function latest(db: SupabaseClient, table: string, column: string): Promise<string | null> {
  const { data, error } = await db
    .from(table)
    .select(column)
    .not(column, "is", null)
    .order(column, { ascending: false })
    .limit(1)
  if (error) throw dbFailure("its sync times")
  const row = (data as unknown as Array<Record<string, string | null>> | null)?.[0]
  return row ? row[column] : null
}

const workFilterArgs = {
  statuses: z.array(STATUS).min(1).max(5).optional(),
  include_completed: z.boolean().default(false),
  secondary_status: z.string().trim().min(1).max(120).optional(),
  work_type: z.string().trim().min(1).max(120).optional(),
  assignee: z.string().trim().min(2).max(120).optional(),
  client_key: KEY.optional(),
  due_from: ISO_DAY.optional(),
  due_to: ISO_DAY.optional(),
  overdue_only: z.boolean().default(false),
}

const workFilterSchema = {
  statuses: {
    type: "array",
    items: STATUS_SCHEMA,
    minItems: 1,
    maxItems: 5,
    description: "Karbon stages to include. Leave out for all open work (everything except Completed).",
  },
  include_completed: {
    type: "boolean",
    default: false,
    description: "Set true to include Completed work when no stages are given.",
  },
  secondary_status: {
    type: "string",
    maxLength: 120,
    description: "Exact Motta workflow step (Karbon secondary status), e.g. 'Ready for Tax' or 'Send Client Requests'.",
  },
  work_type: { type: "string", maxLength: 120, description: "Exact Karbon work type, e.g. 'TAX | Individual (1040)'." },
  assignee: {
    type: "string",
    maxLength: 120,
    description: "'me' for the signed-in person, an email address, or part of a name.",
  },
  client_key: { ...KEY_SCHEMA, description: "Karbon key of the client the work is for." },
  due_from: { ...DAY_SCHEMA, description: "Earliest due date, YYYY-MM-DD." },
  due_to: { ...DAY_SCHEMA, description: "Latest due date, YYYY-MM-DD." },
  overdue_only: {
    type: "boolean",
    default: false,
    description: "Only open work whose due date has passed (firm time zone, Eastern).",
  },
}

type WorkFilters = {
  statuses?: string[]
  include_completed: boolean
  secondary_status?: string
  work_type?: string
  assignee?: string
  client_key?: string
  due_from?: string
  due_to?: string
  overdue_only: boolean
}

/** Apply the shared work-item filters to a query on work_items. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyWorkFilters(query: any, f: WorkFilters, ctx: ToolContext): any {
  let q = query.is("deleted_in_karbon_at", null)

  if (f.overdue_only) {
    q = q.in("primary_status", statusSpellings(f.statuses ?? OPEN_PRIMARY_STATUSES)).lt("due_date", todayInFirmZone(ctx.now))
  } else if (f.statuses) {
    q = q.in("primary_status", statusSpellings(f.statuses))
  } else if (!f.include_completed) {
    // Fixed text, no caller input. Keeps rows with no stage recorded.
    q = q.or("primary_status.is.null,primary_status.neq.Completed")
  }

  if (f.secondary_status) q = q.eq("secondary_status", f.secondary_status)
  if (f.work_type) q = q.eq("work_type", f.work_type)
  if (f.client_key) q = q.eq("karbon_client_key", f.client_key)
  if (f.due_from) q = q.gte("due_date", f.due_from)
  if (f.due_to) q = q.lte("due_date", f.due_to)

  if (f.assignee) {
    const who = f.assignee.toLowerCase() === "me" ? ctx.identity.email : f.assignee
    q = who.includes("@")
      ? q.ilike("assignee_email", escapeLike(who))
      : q.ilike("assignee_name", `%${escapeLike(who)}%`)
  }
  return q
}

function describeFilters(f: WorkFilters, ctx: ToolContext): Record<string, unknown> {
  const stages = f.overdue_only
    ? (f.statuses ?? OPEN_PRIMARY_STATUSES)
    : (f.statuses ?? (f.include_completed ? "all" : "all except Completed"))
  return {
    stages,
    ...(f.overdue_only ? { due_before: todayInFirmZone(ctx.now) } : {}),
    ...(f.secondary_status ? { secondary_status: f.secondary_status } : {}),
    ...(f.work_type ? { work_type: f.work_type } : {}),
    ...(f.assignee ? { assignee: f.assignee.toLowerCase() === "me" ? ctx.identity.email : f.assignee } : {}),
    ...(f.client_key ? { client_key: f.client_key } : {}),
    ...(f.due_from ? { due_from: f.due_from } : {}),
    ...(f.due_to ? { due_to: f.due_to } : {}),
  }
}

function tidyWorkItem<T extends Record<string, unknown>>(row: T): T {
  return { ...row, primary_status: canonicalPrimaryStatus(row.primary_status as string | null) }
}

// ─── hub_status ─────────────────────────────────────────────────────────

const hubStatus: ToolDefinition = {
  name: "hub_status",
  title: "Hub status and data freshness",
  description:
    "Shows who is signed in and how current the Hub's copy of Karbon is: when clients and work were last synced, " +
    "when the last Karbon change arrived, and whether Karbon's change feed is healthy. Call this first in a session, " +
    "and before any report, so answers can state how fresh the data is. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  args: z.object({}).strict(),
  async run(_args, ctx) {
    const { db } = ctx
    const [people, businesses, work, lastEvent, subs] = await Promise.all([
      latest(db, "contacts", "last_synced_at"),
      latest(db, "organizations", "last_synced_at"),
      latest(db, "work_items", "last_synced_at"),
      latest(db, "karbon_webhook_events", "received_at"),
      db.from("karbon_webhook_subscriptions").select("webhook_type, status, failure_count"),
    ])
    if (subs.error) throw dbFailure("the Karbon change feed status")
    const feeds = (subs.data || []) as Array<{ webhook_type: string; status: string; failure_count: number | null }>
    const unhealthy = feeds.filter((s) => s.status !== "active" || (s.failure_count ?? 0) > 0)
    return {
      signed_in_as: { name: ctx.identity.fullName, email: ctx.identity.email, title: ctx.identity.title },
      checked_at: ctx.now.toISOString(),
      last_synced: { people, businesses, work_items: work },
      last_karbon_change_received_at: lastEvent,
      karbon_change_feeds: {
        total: feeds.length,
        healthy: feeds.length - unhealthy.length,
        needing_attention: unhealthy.map((s) => ({ type: s.webhook_type, status: s.status, failures: s.failure_count })),
      },
      about: [
        "This connector reads the Hub's copy of Karbon. It cannot change Karbon or the Hub.",
        "Tax ID numbers, dates of birth, fees and note text are not available through it.",
        "Client owner, client manager, entity type and year end are only filled for records synced after 31 Dec 2026.",
      ],
    }
  },
}

// ─── search_clients ─────────────────────────────────────────────────────

const PERSON_SEARCH_COLUMNS = [
  "full_name",
  "first_name",
  "last_name",
  "preferred_name",
  "primary_email",
  "secondary_email",
  "user_defined_identifier",
] as const
const BUSINESS_SEARCH_COLUMNS = [
  "name",
  "full_name",
  "legal_name",
  "trading_name",
  "primary_email",
  "user_defined_identifier",
] as const

const searchClients: ToolDefinition = {
  name: "search_clients",
  title: "Find a client",
  description:
    "Finds people (Karbon contacts) and businesses (Karbon organizations) by name, email address or the firm's client " +
    "identifier. Every word typed must appear in the record. Returns contact type, email, phone, city, the Karbon key " +
    "and a link to the record in Karbon. Use the Karbon key with get_client and search_work_items. If several records " +
    "match, show them and let the person choose; never pick one. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 2, maxLength: 100, description: "Name, email address or client identifier." },
      kind: {
        type: "string",
        enum: ["any", "person", "business"],
        default: "any",
        description: "Limit the search to people or to businesses.",
      },
      limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  args: z
    .object({
      query: z.string().trim().min(2).max(100),
      kind: z.enum(["any", "person", "business"]).default("any"),
      limit: z.number().int().min(1).max(25).default(10),
    })
    .strict(),
  async run(args: { query: string; kind: "any" | "person" | "business"; limit: number }, ctx) {
    const word = narrowingWord(args.query)
    if (!word) throw new ToolError("Search needs at least one letter or digit.")

    const wantPeople = args.kind !== "business"
    const wantBusinesses = args.kind !== "person"

    const [people, businesses] = await Promise.all([
      wantPeople
        ? ctx.db
            .from("contacts")
            .select(selectList(CONTACT_LIST_COLUMNS))
            .or(narrowingOrFilter(PERSON_SEARCH_COLUMNS, word)!)
            .order("full_name", { ascending: true })
            .limit(SEARCH_SHORTLIST)
        : Promise.resolve({ data: [], error: null }),
      wantBusinesses
        ? ctx.db
            .from("organizations")
            .select(selectList(ORGANIZATION_LIST_COLUMNS))
            .or(narrowingOrFilter(BUSINESS_SEARCH_COLUMNS, word)!)
            .order("name", { ascending: true })
            .limit(SEARCH_SHORTLIST)
        : Promise.resolve({ data: [], error: null }),
    ])
    if (people.error || businesses.error) throw dbFailure("the client list")

    const personRows = ((people.data || []) as unknown as Array<Record<string, unknown>>)
      .filter((r) => matchesAllTokens(PERSON_SEARCH_COLUMNS.map((c) => r[c]), args.query))
      .map((r) => ({ kind: "person" as const, name: (r.full_name as string) || null, ...r }))
    const businessRows = ((businesses.data || []) as unknown as Array<Record<string, unknown>>)
      .filter((r) => matchesAllTokens(BUSINESS_SEARCH_COLUMNS.map((c) => r[c]), args.query))
      .map((r) => ({ kind: "business" as const, ...r, name: (r.name as string) || (r.full_name as string) || null }))

    const q = args.query.toLowerCase()
    const rank = (name: string | null) => {
      const n = (name || "").toLowerCase()
      return n === q ? 0 : n.startsWith(q) ? 1 : 2
    }
    const all = [...personRows, ...businessRows].sort(
      (a, b) => rank(a.name) - rank(b.name) || (a.name || "").localeCompare(b.name || ""),
    )

    const shortlistFull =
      (people.data || []).length >= SEARCH_SHORTLIST || (businesses.data || []).length >= SEARCH_SHORTLIST
    return {
      query: args.query,
      total_matches: all.length,
      returned: Math.min(all.length, args.limit),
      clients: all.slice(0, args.limit),
      ...(all.length > args.limit ? { note: "More records match than were returned. Add a word to narrow the search." } : {}),
      ...(shortlistFull
        ? { caution: "The search was very broad and may have missed records. Use a longer or more specific word." }
        : {}),
    }
  },
}

// ─── get_client ─────────────────────────────────────────────────────────

const getClient: ToolDefinition = {
  name: "get_client",
  title: "Get one client's record",
  description:
    "Returns one person's or business's record from the Hub's copy of Karbon: names, contact type, emails, phones, " +
    "addresses, client owner and manager keys, the same client's identifiers in Ignition and ProConnect, the people or " +
    "businesses linked to it, and its open work. Identify the client by Karbon key (from search_clients) or Hub id. " +
    "Tax ID numbers and dates of birth are never returned. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["person", "business"], description: "Whether the client is a person or a business." },
      key: { ...KEY_SCHEMA, description: "Karbon key or Hub id of the client." },
    },
    required: ["kind", "key"],
    additionalProperties: false,
  },
  args: z.object({ kind: z.enum(["person", "business"]), key: KEY }).strict(),
  async run(args: { kind: "person" | "business"; key: string }, ctx) {
    const isPerson = args.kind === "person"
    const table = isPerson ? "contacts" : "organizations"
    const keyColumn = isPerson ? "karbon_contact_key" : "karbon_organization_key"
    const columns = isPerson ? CONTACT_DETAIL_COLUMNS : ORGANIZATION_DETAIL_COLUMNS

    const found = await ctx.db
      .from(table)
      .select(selectList(columns))
      .eq(isUuid(args.key) ? "id" : keyColumn, args.key)
      .limit(2)
    if (found.error) throw dbFailure("that client")
    const rows = (found.data || []) as unknown as Array<Record<string, unknown>>
    if (rows.length === 0) {
      throw new ToolError(
        `No ${args.kind} with that key is in the Hub. Check the key with search_clients, or try the other kind.`,
      )
    }
    if (rows.length > 1) {
      throw new ToolError("More than one record has that key in the Hub. Identify the client by its Hub id instead.")
    }
    const record = rows[0]
    const hubId = record.id as string
    const karbonKey = (record[keyColumn] as string | null) ?? null

    const linkQuery = isPerson
      ? ctx.db
          .from("contact_organizations")
          .select(`role_or_title, is_primary_contact, organizations(${selectList(LINKED_BUSINESS_COLUMNS)})`)
          .eq("contact_id", hubId)
          .limit(50)
      : ctx.db
          .from("contact_organizations")
          .select(`role_or_title, is_primary_contact, contacts(${selectList(LINKED_PERSON_COLUMNS)})`)
          .eq("organization_id", hubId)
          .limit(50)

    // Which work belongs to this client. Karbon's own client key on the work
    // item is the authority; the Hub's link column (contact_id /
    // organization_id) is filled in by the sync and is missing on some rows
    // and out of date on others. So: work whose Karbon client key is this
    // client's, plus work with no Karbon client key that the Hub linked
    // here. A client with no Karbon key has only the Hub link to go on.
    const linkColumn = isPerson ? "contact_id" : "organization_id"
    const workBase = applyWorkFilters(
      ctx.db.from("work_items").select(selectList(WORK_ITEM_LIST_COLUMNS), { count: "exact" }),
      { include_completed: false, overdue_only: false },
      ctx,
    )
    const ownedBy = clientWorkFilter(linkColumn, hubId, karbonKey)
    const workQuery = (ownedBy ? workBase.or(ownedBy) : workBase.eq(linkColumn, hubId))
      .order("due_date", { ascending: true, nullsFirst: false })
      .limit(25)

    const idsQuery = karbonKey
      ? ctx.db.from("client_profile_summaries").select(selectList(PROFILE_ID_COLUMNS)).eq(keyColumn, karbonKey).limit(1)
      : Promise.resolve({ data: [], error: null })

    const [links, work, ids] = await Promise.all([linkQuery, workQuery, idsQuery])
    if (links.error || work.error || ids.error) throw dbFailure("that client's linked records")

    return {
      kind: args.kind,
      record,
      identifiers_in_other_systems: ((ids.data || []) as unknown as Array<Record<string, unknown>>)[0] ?? null,
      [isPerson ? "linked_businesses" : "linked_people"]: links.data || [],
      open_work: {
        total: work.count ?? (work.data || []).length,
        shown: (work.data || []).length,
        items: ((work.data || []) as Array<Record<string, unknown>>).map(tidyWorkItem),
      },
    }
  },
}

// ─── search_work_items ──────────────────────────────────────────────────

const searchWorkItems: ToolDefinition = {
  name: "search_work_items",
  title: "List work items",
  description:
    "Lists Karbon work items (jobs, returns, engagements) from the Hub's copy, filtered by words in the title or " +
    "client name, client, assignee, Karbon stage, Motta workflow step, work type and due date. Open work only unless " +
    "told otherwise. Results are sorted by due date and paged: pass next_offset back as offset for the next page. " +
    "Work deleted in Karbon is never included. For counts across many items use summarize_work instead. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", maxLength: 100, description: "Words to find in the title, client name or assignee name." },
      ...workFilterSchema,
      limit: { type: "integer", minimum: 1, maximum: 50, default: 25 },
      offset: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
    },
    additionalProperties: false,
  },
  args: z
    .object({
      query: z.string().trim().min(2).max(100).optional(),
      ...workFilterArgs,
      limit: z.number().int().min(1).max(50).default(25),
      offset: z.number().int().min(0).max(10_000).default(0),
    })
    .strict(),
  async run(args: WorkFilters & { query?: string; limit: number; offset: number }, ctx) {
    let q = applyWorkFilters(
      ctx.db.from("work_items").select(selectList(WORK_ITEM_LIST_COLUMNS), { count: "exact" }),
      args,
      ctx,
    )
    if (args.query) {
      const ts = prefixTsQuery(args.query)
      if (!ts) throw new ToolError("The search words need at least one letter or digit.")
      q = q.textSearch("search_vector", ts, { config: "simple" })
    }
    const { data, error, count } = await q
      .order("due_date", { ascending: true, nullsFirst: false })
      .order("karbon_work_item_key", { ascending: true })
      .range(args.offset, args.offset + args.limit - 1)
    if (error) throw dbFailure("the work list")

    const items = ((data || []) as Array<Record<string, unknown>>).map(tidyWorkItem)
    const total = count ?? items.length
    const nextOffset = args.offset + items.length
    return {
      filters: { ...(args.query ? { query: args.query } : {}), ...describeFilters(args, ctx) },
      total,
      returned: items.length,
      offset: args.offset,
      ...(nextOffset < total ? { next_offset: nextOffset } : {}),
      items,
    }
  },
}

// ─── get_work_item ──────────────────────────────────────────────────────

const getWorkItem: ToolDefinition = {
  name: "get_work_item",
  title: "Get one work item",
  description:
    "Returns one Karbon work item from the Hub's copy: title, work type, stage and workflow step, client, assignee, " +
    "client owner and manager, dates, checklist progress, template, schedule and time budget, plus the headers of " +
    "recent Karbon notes on it. Identify it by its Karbon work key (from search_work_items). Fee amounts and note " +
    "text are not returned. Read-only.",
  inputSchema: {
    type: "object",
    properties: { key: { ...KEY_SCHEMA, description: "Karbon work item key." } },
    required: ["key"],
    additionalProperties: false,
  },
  args: z.object({ key: KEY }).strict(),
  async run(args: { key: string }, ctx) {
    const [item, notes] = await Promise.all([
      ctx.db
        .from("work_items")
        .select(selectList(WORK_ITEM_DETAIL_COLUMNS) + ", deleted_in_karbon_at")
        .eq("karbon_work_item_key", args.key)
        .limit(1),
      ctx.db
        .from("karbon_notes")
        .select(selectList(NOTE_HEADER_COLUMNS))
        .eq("karbon_work_item_key", args.key)
        .order("karbon_created_at", { ascending: false })
        .limit(10),
    ])
    if (item.error || notes.error) throw dbFailure("that work item")
    const row = ((item.data || []) as unknown as Array<Record<string, unknown>>)[0]
    if (!row) throw new ToolError("No work item with that key is in the Hub. Check the key with search_work_items.")
    if (row.deleted_in_karbon_at) {
      throw new ToolError("That work item was deleted in Karbon. The Hub keeps no further detail on it.")
    }
    const { deleted_in_karbon_at: _deleted, ...rest } = row
    return {
      work_item: tidyWorkItem(rest),
      recent_note_headers: notes.data || [],
      note_headers_caveat:
        "The Hub holds only the Karbon notes it has received since its note feed was switched on, so this list is partial.",
    }
  },
}

// ─── summarize_work ─────────────────────────────────────────────────────

const GROUP_FIELDS = {
  stage: "primary_status",
  workflow_step: "secondary_status",
  work_type: "work_type",
  assignee: "assignee_name",
  client: "client_name",
} as const

const summarizeWork: ToolDefinition = {
  name: "summarize_work",
  title: "Count work items by group",
  description:
    "Counts Karbon work items in the Hub's copy, grouped by stage, Motta workflow step, work type, assignee or " +
    "client, with the number overdue in each group. Takes the same filters as search_work_items. Use it for status " +
    "reports, workload and 'what is overdue' questions instead of paging through lists. Open work only unless told " +
    "otherwise. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      group_by: {
        type: "string",
        enum: Object.keys(GROUP_FIELDS),
        description: "What to count by.",
      },
      ...workFilterSchema,
      top: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "How many groups to return, largest first." },
    },
    required: ["group_by"],
    additionalProperties: false,
  },
  args: z
    .object({
      group_by: z.enum(["stage", "workflow_step", "work_type", "assignee", "client"]),
      ...workFilterArgs,
      top: z.number().int().min(1).max(200).default(50),
    })
    .strict(),
  async run(args: WorkFilters & { group_by: keyof typeof GROUP_FIELDS; top: number }, ctx) {
    let rows: Array<Record<string, unknown>>
    try {
      rows = await fetchAllPaged<Record<string, unknown>>(
        () =>
          applyWorkFilters(ctx.db.from("work_items").select(selectList(WORK_ITEM_SUMMARY_COLUMNS)), args, ctx).order(
            "karbon_work_item_key",
            { ascending: true },
          ),
        { maxRows: SUMMARY_MAX_ROWS },
      )
    } catch {
      throw dbFailure("the work list")
    }
    const today = todayInFirmZone(ctx.now)
    const groups = groupWorkItems(rows, GROUP_FIELDS[args.group_by], today)
    return {
      group_by: args.group_by,
      filters: describeFilters(args, ctx),
      overdue_means: `open and due before ${today}`,
      total_items: rows.length,
      total_overdue: groups.reduce((n, g) => n + g.overdue, 0),
      group_count: groups.length,
      groups: groups.slice(0, args.top),
      ...(groups.length > args.top ? { note: `Only the ${args.top} largest groups are shown.` } : {}),
      ...(rows.length >= SUMMARY_MAX_ROWS ? { caution: "The item limit was reached, so these counts are incomplete." } : {}),
    }
  },
}

// ─── registry ───────────────────────────────────────────────────────────

export const TOOLS: ToolDefinition[] = [hubStatus, searchClients, getClient, searchWorkItems, getWorkItem, summarizeWork]

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((t) => t.name === name)
}

/** Run a tool and scrub what it returns. Throws ToolError for the caller. */
export async function runTool(tool: ToolDefinition, rawArgs: unknown, ctx: ToolContext): Promise<unknown> {
  const parsed = tool.args.safeParse(rawArgs ?? {})
  if (!parsed.success) {
    const problems = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ")
    throw new ToolError(`The request was not valid. ${problems}`)
  }
  return scrub(await tool.run(parsed.data, ctx))
}
