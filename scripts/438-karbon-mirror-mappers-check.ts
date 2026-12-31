/**
 * Karbon mirror mappers — offline self-check (no network, no database).
 *
 * Exercises the pure mappers that turn Karbon JSON into Hub rows, for the
 * four mirror faults found on 2026-12-31:
 *
 *   1. `work_items.primary_status` held two spellings of the same stage
 *      ("In Progress" from the list endpoint, "InProgress" from the single
 *      GET every webhook re-fetch uses) — 829 vs 630 rows at the time.
 *   2. `fixed_fee_amount` was always NULL (compared FeeType to "Fixed";
 *      Karbon's value is "FixedFee"), and a list sync nulled fee columns a
 *      webhook re-fetch had stored.
 *   3. `organizations.entity_type` held the CONTACT type; `ein` and
 *      `fiscal_year_end_month` were NULL on every row (read from the top
 *      level instead of `AccountingDetail`; EIN type is "Tax ID"; Karbon's
 *      month is zero-indexed).
 *   4. Client owner / manager keys were NULL everywhere (Karbon's fields
 *      are `ClientOwner` / `ClientManager`, not `…Key`).
 *
 * All payloads below are fictional. Exits 1 when any check fails.
 *
 *   npx tsx scripts/438-karbon-mirror-mappers-check.ts
 */
import { canonicalPrimaryStatus, mapKarbonWorkItemToSupabase } from "../lib/karbon/mappers/work-item"
import {
  isPersonalIdentifierType,
  mapKarbonOrganizationToSupabase,
  toCalendarMonth,
} from "../lib/karbon/mappers/organization"
import { mapKarbonContactToSupabase } from "../lib/karbon/mappers/contact"
import { groupRowsByShape } from "../lib/karbon/mappers/group-by-shape"

let passes = 0
let failures = 0
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) passes++
  else {
    failures++
    console.error(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`)
  }
}

// ── 1. One spelling per stage ─────────────────────────────────────────
check("status: InProgress", canonicalPrimaryStatus("InProgress"), "In Progress")
check("status: In Progress", canonicalPrimaryStatus("In Progress"), "In Progress")
check("status: ReadyToStart", canonicalPrimaryStatus("ReadyToStart"), "Ready To Start")
check("status: ready to start (case)", canonicalPrimaryStatus(" ready to start "), "Ready To Start")
check("status: Planned", canonicalPrimaryStatus("Planned"), "Planned")
check("status: Waiting", canonicalPrimaryStatus("Waiting"), "Waiting")
check("status: Completed", canonicalPrimaryStatus("Completed"), "Completed")
check("status: unknown passes through", canonicalPrimaryStatus("On Hold"), "On Hold")
check("status: empty", canonicalPrimaryStatus(""), null)
check("status: null", canonicalPrimaryStatus(null), null)

const base = { WorkItemKey: "EXWORK000001", Title: "TAX | Individual (1040) | Avery, Jordan | 2026" }
const fromSingleGet: any = mapKarbonWorkItemToSupabase({
  ...base,
  PrimaryStatus: "InProgress",
  SecondaryStatus: "MOTTA | Prelim Review",
  FeeSettings: { FeeType: "FixedFee", FeeValue: 1500 },
})
const fromList: any = mapKarbonWorkItemToSupabase({ ...base, PrimaryStatus: "In Progress" })
check("work item: single GET status stored spaced", fromSingleGet.primary_status, "In Progress")
check("work item: legacy status column matches", fromSingleGet.status, "In Progress")
check("work item: list status unchanged", fromList.primary_status, "In Progress")
check("work item: secondary untouched", fromSingleGet.secondary_status, "MOTTA | Prelim Review")

// ── 2. Fees ───────────────────────────────────────────────────────────
check("fee: type", fromSingleGet.fee_type, "FixedFee")
check("fee: fixed amount", fromSingleGet.fixed_fee_amount, 1500)
check("fee: estimated fee", fromSingleGet.estimated_fee, 1500)
check("fee: no hourly_rate key written", "hourly_rate" in fromSingleGet, false)
check("fee: list sync writes no fee_type key", "fee_type" in fromList, false)
check("fee: list sync writes no fixed_fee_amount key", "fixed_fee_amount" in fromList, false)
const tm: any = mapKarbonWorkItemToSupabase({ ...base, FeeSettings: { FeeType: "TimeAndMaterials", FeeValue: null } })
check("fee: T&M has no fixed amount", tm.fixed_fee_amount, null)
check("fee: T&M type kept", tm.fee_type, "TimeAndMaterials")
const zero: any = mapKarbonWorkItemToSupabase({ ...base, FeeSettings: { FeeType: "FixedFee", FeeValue: 0 } })
check("fee: a zero fixed fee is kept, not nulled", zero.fixed_fee_amount, 0)

// ── 3. Organizations ──────────────────────────────────────────────────
check("month: January (0) -> 1", toCalendarMonth(0), 1)
check("month: December (11) -> 12", toCalendarMonth(11), 12)
check("month: June (5) -> 6", toCalendarMonth(5), 6)
check("month: 12 is out of range", toCalendarMonth(12), null)
check("month: null", toCalendarMonth(null), null)
check("personal id: SSN type", isPersonalIdentifierType("Social Security Number (SSN)"), true)
check("personal id: SIN type", isPersonalIdentifierType("Social Insurance Number (SIN)"), true)
check("personal id: Tax ID is not personal", isPersonalIdentifierType("Tax ID"), false)

const orgDetail: any = mapKarbonOrganizationToSupabase({
  OrganizationKey: "EXORG0000001",
  FullName: "Harborview Dental Group PLLC",
  ContactType: "Client | Prospect",
  ClientOwner: "EXUSER000001",
  ClientManager: "EXUSER000002",
  AccountingDetail: {
    LegalName: "Harborview Dental Group PLLC",
    EntityType: "S Corporation",
    FinancialYearEndMonth: 11,
    FinancialYearEndDay: 31,
    IncorporationState: "NV",
    RegistrationNumbers: [
      { Type: "Tax ID", RegistrationNumber: "00-0000000" },
      { Type: "Social Security Number (SSN)", RegistrationNumber: "000-00-0000" },
    ],
  },
})
check("org: entity type from AccountingDetail", orgDetail.entity_type, "S Corporation")
check("org: contact type kept separately", orgDetail.contact_type, "Client | Prospect")
check("org: calendar month", orgDetail.fiscal_year_end_month, 12)
check("org: day", orgDetail.fiscal_year_end_day, 31)
check("org: EIN from Tax ID", orgDetail.ein, "00-0000000")
check("org: legal name", orgDetail.legal_name, "Harborview Dental Group PLLC")
check("org: incorporation state", orgDetail.incorporation_state, "NV")
check("org: owner key", orgDetail.client_owner_key, "EXUSER000001")
check("org: manager key", orgDetail.client_manager_key, "EXUSER000002")
check("org: no personal identifier anywhere in the row", JSON.stringify(orgDetail).includes("000-00-0000"), false)

const januaryYearEnd: any = mapKarbonOrganizationToSupabase({
  OrganizationKey: "EXORG0000002",
  FullName: "January Year End Co",
  AccountingDetail: { FinancialYearEndMonth: 0, FinancialYearEndDay: 31 },
})
check("org: January year end survives (was nulled by `|| null`)", januaryYearEnd.fiscal_year_end_month, 1)

const orgFromList: any = mapKarbonOrganizationToSupabase({
  OrganizationKey: "EXORG0000003",
  FullName: "List Shape LLC",
  ContactType: "Client",
})
check("org list: entity_type key not written", "entity_type" in orgFromList, false)
check("org list: fiscal month key not written", "fiscal_year_end_month" in orgFromList, false)
check("org list: contact type still written", orgFromList.contact_type, "Client")
// A list-shaped payload must not carry ANY column whose only source is the
// detail fetch — an upsert would overwrite the stored value with NULL.
for (const column of [
  "legal_name",
  "trading_name",
  "incorporation_state",
  "incorporation_date",
  "ein",
  "business_number",
  "tax_number",
  "gst_number",
  "client_owner_key",
  "client_manager_key",
]) {
  check(`org list: ${column} key not written`, column in orgFromList, false)
}
check("org detail: trading name key written", "trading_name" in orgDetail, true)
check("org detail: owner key written", "client_owner_key" in orgDetail, true)
const orgDetailNoOwner: any = mapKarbonOrganizationToSupabase({
  OrganizationKey: "EXORG0000004",
  FullName: "No Owner Yet LLC",
  ClientOwner: null,
  ClientManager: null,
  AccountingDetail: {},
})
check("org detail: an owner Karbon cleared is written as NULL", orgDetailNoOwner.client_owner_key, null)
check("org detail: cleared owner key is present", "client_owner_key" in orgDetailNoOwner, true)
check("org detail: empty AccountingDetail still clears a removed EIN", orgDetailNoOwner.ein, null)

// A bulk import whose detail fetch failed for one organization holds both
// shapes. They must go to the database as separate upserts: sent together,
// the list-shaped row would write NULL to every detail-only column.
const mixedBatch = [orgDetail, orgFromList, januaryYearEnd]
const shapeGroups = groupRowsByShape(mixedBatch)
check("shapes: list and detail rows are separated", shapeGroups.length >= 2, true)
check(
  "shapes: every group has one column set",
  shapeGroups.every((group) => new Set(group.map((row) => Object.keys(row).sort().join(","))).size === 1),
  true,
)
check(
  "shapes: no row lost or duplicated",
  shapeGroups.reduce((n, group) => n + group.length, 0),
  mixedBatch.length,
)
check(
  "shapes: the list row's group carries no ein column",
  shapeGroups.find((group) => group.includes(orgFromList))!.every((row) => !("ein" in row)),
  true,
)
check("shapes: uniform rows stay one group", groupRowsByShape([orgFromList, { ...orgFromList }]).length, 1)
check("shapes: empty input", groupRowsByShape([]).length, 0)

// ── 4. Contacts ───────────────────────────────────────────────────────
const contact: any = mapKarbonContactToSupabase({
  ContactKey: "EXCON0000001",
  FirstName: "Jordan",
  LastName: "Avery",
  ContactType: "Client",
  ClientOwner: "EXUSER000001",
  ClientManager: "EXUSER000002",
})
check("contact: owner key", contact.client_owner_key, "EXUSER000001")
check("contact: manager key", contact.client_manager_key, "EXUSER000002")

console.log(`${passes} passed, ${failures} failed`)
process.exit(failures > 0 ? 1 : 0)
