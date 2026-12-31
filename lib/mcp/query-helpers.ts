/**
 * Pure helpers for the connector's queries: turning what a person typed
 * into something safe to hand to PostgREST, and normalising Karbon's
 * status spellings. No database access here, so every rule can be checked
 * offline (scripts/440-hub-mcp-check.ts).
 */

import { canonicalPrimaryStatus } from "@/lib/karbon/mappers/work-item"

// Karbon spells the stage "InProgress" on some endpoints and "In Progress"
// on others, and older Hub rows hold both. canonicalPrimaryStatus (the
// same helper the sync uses) folds either to the spaced form.
export { canonicalPrimaryStatus }

/** Karbon's five work stages, in the spelling Karbon accepts on write. */
export const PRIMARY_STATUSES = ["Planned", "Ready To Start", "In Progress", "Waiting", "Completed"] as const
export type PrimaryStatus = (typeof PRIMARY_STATUSES)[number]

export const OPEN_PRIMARY_STATUSES: PrimaryStatus[] = ["Planned", "Ready To Start", "In Progress", "Waiting"]

/** Both stored spellings of each requested stage, for an `in` filter. */
export function statusSpellings(statuses: readonly string[]): string[] {
  const out = new Set<string>()
  for (const s of statuses) {
    const canonical = canonicalPrimaryStatus(s)
    if (!canonical) continue
    out.add(canonical)
    out.add(canonical.replace(/\s+/g, ""))
  }
  return [...out]
}

/** Lowercased whitespace-separated words of a search phrase. */
export function searchTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * True when every word of `query` appears somewhere in `fields`. This is
 * the authoritative match for client search; the database filter built by
 * `narrowingOrFilter` only shortlists candidates.
 */
export function matchesAllTokens(fields: Array<unknown>, query: string): boolean {
  const tokens = searchTokens(query)
  if (tokens.length === 0) return false
  const haystack = fields
    .map((f) => (f == null ? "" : String(f)))
    .filter(Boolean)
    .join(" \u0001 ")
    .toLowerCase()
  return tokens.every((t) => haystack.includes(t))
}

/**
 * Reduce a word to characters that are safe inside a double-quoted
 * PostgREST filter value. Letters, digits and the punctuation found in
 * names and email addresses survive; everything else is dropped,
 * including the characters PostgREST and LIKE treat specially
 * ( , ( ) " \ % * : ).
 */
export function sanitizeFilterWord(word: string): string {
  return word.replace(/[^\p{L}\p{N}@._+'&-]/gu, "")
}

/** The most selective word of a phrase to shortlist with: the longest one. */
export function narrowingWord(query: string): string | null {
  const words = searchTokens(query)
    .map(sanitizeFilterWord)
    .filter((w) => /[\p{L}\p{N}]/u.test(w))
  if (words.length === 0) return null
  return words.reduce((best, w) => (w.length > best.length ? w : best), words[0])
}

/**
 * Build the argument for supabase-js `.or()` that shortlists rows where
 * any of `columns` contains `word`. Column names come from our own
 * constants; `word` has been through `sanitizeFilterWord`, and the value
 * is double-quoted so a period or an apostrophe in it stays part of the
 * value. Returns null when there is nothing safe to search for.
 */
export function narrowingOrFilter(columns: readonly string[], word: string | null): string | null {
  if (!word) return null
  const safe = sanitizeFilterWord(word)
  if (!safe || !/[\p{L}\p{N}]/u.test(safe)) return null
  return columns.map((c) => `${c}.ilike."%${safe}%"`).join(",")
}

/**
 * Build a prefix full-text query for work_items.search_vector from a
 * phrase: every run of letters or digits becomes `word:*`, joined with
 * AND. Returns null when the phrase has nothing searchable. Only letters
 * and digits reach the query, so no to_tsquery operator can be injected.
 */
export function prefixTsQuery(query: string): string | null {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, 8)
  if (words.length === 0) return null
  return words.map((w) => `${w}:*`).join(" & ")
}

/**
 * Escape a value for an exact, case-insensitive `.ilike()` match. `%` and
 * `_` are LIKE wildcards and `*` is PostgREST's spelling of `%`; left
 * alone, `a_b@x.com` would also match `aXb@x.com`.
 */
export function escapeLike(value: string): string {
  return value.replace(/\*/g, "").replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/** Today's date in the firm's home time zone (Eastern), as YYYY-MM-DD. */
export function todayInFirmZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID.test(value)
}

const KARBON_KEY = /^[A-Za-z0-9-]{4,64}$/

/**
 * The `.or()` argument selecting one client's work: rows whose Karbon
 * client key is `karbonKey`, plus rows with no Karbon client key whose Hub
 * link column points at `hubId`. Both values come from the database, not
 * from the caller, and are still checked for shape before being placed in
 * the filter. Returns null when either does not have the expected shape,
 * and the caller falls back to the Hub link alone.
 */
export function clientWorkFilter(
  linkColumn: "contact_id" | "organization_id",
  hubId: string,
  karbonKey: string | null,
): string | null {
  if (!karbonKey || !KARBON_KEY.test(karbonKey) || !isUuid(hubId)) return null
  return `karbon_client_key.eq.${karbonKey},and(karbon_client_key.is.null,${linkColumn}.eq.${hubId})`
}

export interface GroupCount {
  value: string
  count: number
  overdue: number
}

/**
 * Count rows by one field. `overdue` counts rows whose due date is before
 * `today` and whose stage is not Completed. Stage values are folded to
 * one spelling first, so "InProgress" and "In Progress" are one group.
 */
export function groupWorkItems(
  rows: Array<Record<string, unknown>>,
  field: string,
  today: string,
): GroupCount[] {
  const groups = new Map<string, GroupCount>()
  for (const row of rows) {
    const stage = canonicalPrimaryStatus(row.primary_status as string | null)
    const raw = field === "primary_status" ? stage : (row[field] as string | null | undefined)
    const value = raw == null || String(raw).trim() === "" ? "(none)" : String(raw)
    const due = typeof row.due_date === "string" ? row.due_date : null
    const isOverdue = stage !== "Completed" && due !== null && due < today
    const g = groups.get(value) ?? { value, count: 0, overdue: 0 }
    g.count += 1
    if (isOverdue) g.overdue += 1
    groups.set(value, g)
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
}
