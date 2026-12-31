/**
 * What the Hub's Claude connector is allowed to read, column by column.
 *
 * The connector reads with the service key, so Postgres will hand it any
 * column it asks for. These lists ARE the access control: a column that is
 * not named here cannot leave through the connector. Every query in
 * lib/mcp/tools.ts builds its select list from these constants and never
 * uses `select("*")`.
 *
 * Deliberately absent
 * ───────────────────
 * - Personal identifiers and anything that may hold one:
 *   contacts.ssn_encrypted, ssn_last_four, date_of_birth, drivers_license,
 *   passport_number, registration_numbers, accounting_detail, ein.
 * - Business tax numbers: organizations.ein, business_number, tax_number,
 *   sales_tax_id, payroll_tax_id, unemployment_tax_id, state_tax_id,
 *   gst_number, accounting_detail. A sole proprietor's "tax ID" can be a
 *   Social Security number, so these stay out until the firm decides
 *   otherwise.
 * - Money: fees, rates, revenue, valuation.
 * - Free-form JSON and long free text copied from Karbon (custom_fields,
 *   business_cards, notes, raw payloads). Their contents are not
 *   predictable enough to release wholesale.
 *
 * scripts/440-hub-mcp-check.ts fails if any name in FORBIDDEN_COLUMNS
 * appears in a list below.
 */

export const FORBIDDEN_COLUMNS = [
  "ssn_encrypted",
  "ssn_last_four",
  "date_of_birth",
  "drivers_license",
  "passport_number",
  "registration_numbers",
  "accounting_detail",
  "ein",
  "business_number",
  "tax_number",
  "sales_tax_id",
  "payroll_tax_id",
  "unemployment_tax_id",
  "state_tax_id",
  "gst_number",
  "raw_payload",
  "raw_data",
  "raw_json",
  "custom_fields",
  "business_cards",
  "notes",
  "body",
  "comments",
  "timelines",
  "estimated_fee",
  "actual_fee",
  "fixed_fee_amount",
  "hourly_rate",
  "budget_amount",
  "actual_amount",
  "annual_revenue",
  "valuation",
  "shareholders",
  "directors",
  "officers",
  "auth_user_id",
] as const

/** Person: the row shown in search results. */
export const CONTACT_LIST_COLUMNS = [
  "id",
  "karbon_contact_key",
  "full_name",
  "first_name",
  "last_name",
  "preferred_name",
  "contact_type",
  "primary_email",
  "secondary_email",
  "phone_primary",
  "city",
  "state",
  "status",
  "is_prospect",
  "user_defined_identifier",
  "karbon_url",
] as const

/** Person: the full record. */
export const CONTACT_DETAIL_COLUMNS = [
  ...CONTACT_LIST_COLUMNS,
  "salutation",
  "middle_name",
  "suffix",
  "phone_mobile",
  "phone_work",
  "address_line1",
  "address_line2",
  "zip_code",
  "country",
  "mailing_address_line1",
  "mailing_address_line2",
  "mailing_city",
  "mailing_state",
  "mailing_zip_code",
  "mailing_country",
  "occupation",
  "employer",
  "source",
  "referred_by",
  "contact_preference",
  "tags",
  "client_owner_key",
  "client_manager_key",
  "client_partner_key",
  "legacy_motta_client_id",
  "restriction_level",
  "karbon_created_at",
  "karbon_modified_at",
  "last_synced_at",
] as const

/** Business: the row shown in search results. */
export const ORGANIZATION_LIST_COLUMNS = [
  "id",
  "karbon_organization_key",
  "name",
  "full_name",
  "legal_name",
  "trading_name",
  "contact_type",
  "primary_email",
  "phone",
  "city",
  "state",
  "status",
  "user_defined_identifier",
  "karbon_url",
] as const

/** Business: the full record. */
export const ORGANIZATION_DETAIL_COLUMNS = [
  ...ORGANIZATION_LIST_COLUMNS,
  "entity_type",
  "industry",
  "line_of_business",
  "website",
  "address_line1",
  "address_line2",
  "zip_code",
  "country",
  "incorporation_date",
  "incorporation_state",
  "fiscal_year_end_month",
  "fiscal_year_end_day",
  "source",
  "referred_by",
  "client_owner_key",
  "client_manager_key",
  "client_partner_key",
  "restriction_level",
  "karbon_created_at",
  "karbon_modified_at",
  "last_synced_at",
] as const

/** Work item: the row shown in lists. */
export const WORK_ITEM_LIST_COLUMNS = [
  "karbon_work_item_key",
  "title",
  "work_type",
  "primary_status",
  "secondary_status",
  "client_name",
  "client_type",
  "karbon_client_key",
  "assignee_name",
  "assignee_email",
  "start_date",
  "due_date",
  "deadline_date",
  "completed_date",
  "karbon_url",
] as const

/** Work item: the full record. */
export const WORK_ITEM_DETAIL_COLUMNS = [
  ...WORK_ITEM_LIST_COLUMNS,
  "id",
  "description",
  "contact_id",
  "organization_id",
  "client_group_key",
  "client_group_name",
  "assignee_key",
  "client_owner_key",
  "client_owner_name",
  "client_manager_key",
  "client_manager_name",
  "client_partner_name",
  "year_end",
  "tax_year",
  "extension_date",
  "period_start",
  "period_end",
  "todo_count",
  "completed_todo_count",
  "has_blocking_todos",
  "work_template_key",
  "work_template_name",
  "work_schedule_key",
  "is_recurring",
  "fee_type",
  "estimated_minutes",
  "budget_minutes",
  "actual_minutes",
  "user_defined_identifier",
  "client_user_defined_identifier",
  "karbon_created_at",
  "karbon_modified_at",
  "last_synced_at",
] as const

/** Work item: the few columns needed to count and group. */
export const WORK_ITEM_SUMMARY_COLUMNS = [
  "primary_status",
  "secondary_status",
  "work_type",
  "assignee_name",
  "client_name",
  "due_date",
] as const

/** The same client's identifiers in the firm's other systems. */
export const PROFILE_ID_COLUMNS = [
  "display_name",
  "client_kind",
  "karbon_contact_key",
  "karbon_organization_key",
  "ignition_client_id",
  "proconnect_client_id",
  "legacy_motta_client_id",
  "user_defined_identifier",
  "computed_at",
] as const

/** A business shown as a link on a person's record. */
export const LINKED_BUSINESS_COLUMNS = ["id", "karbon_organization_key", "name", "contact_type"] as const

/** A person shown as a link on a business's record. */
export const LINKED_PERSON_COLUMNS = ["id", "karbon_contact_key", "full_name", "contact_type", "primary_email"] as const

/** Karbon note headers. Note text itself is not released. */
export const NOTE_HEADER_COLUMNS = ["subject", "note_type", "author_name", "karbon_created_at", "karbon_url"] as const

export const ALL_COLUMN_LISTS: Record<string, readonly string[]> = {
  CONTACT_LIST_COLUMNS,
  CONTACT_DETAIL_COLUMNS,
  ORGANIZATION_LIST_COLUMNS,
  ORGANIZATION_DETAIL_COLUMNS,
  WORK_ITEM_LIST_COLUMNS,
  WORK_ITEM_DETAIL_COLUMNS,
  WORK_ITEM_SUMMARY_COLUMNS,
  PROFILE_ID_COLUMNS,
  LINKED_BUSINESS_COLUMNS,
  LINKED_PERSON_COLUMNS,
  NOTE_HEADER_COLUMNS,
}

export function selectList(columns: readonly string[]): string {
  return columns.join(", ")
}

/**
 * Last line of defence for free text: blank out anything shaped like a
 * Social Security number before it leaves. The column lists above already
 * keep identifier columns out; this covers a number typed into a title,
 * description or name by hand.
 *
 * Matches 123-45-6789 and 123 45 6789. A bare run of nine digits is left
 * alone on purpose: phone numbers, ZIP+4 codes and business tax IDs share
 * that shape, and masking them would corrupt ordinary data.
 */
const SSN_LIKE = /(?<!\d)\d{3}([- ])\d{2}\1\d{4}(?!\d)/g

export function maskSensitiveText(text: string): string {
  return text.replace(SSN_LIKE, "[removed]")
}

/** Apply maskSensitiveText to every string inside a JSON-like value. */
export function scrub<T>(value: T): T {
  if (typeof value === "string") return maskSensitiveText(value) as unknown as T
  if (Array.isArray(value)) return value.map((v) => scrub(v)) as unknown as T
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrub(v)
    return out as unknown as T
  }
  return value
}
