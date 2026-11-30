/**
 * Hub form records → printable documents.
 *
 * One builder per form the Hub captures. Each reads the record (plus
 * the teammate and client names it points at) and returns the
 * `FormPdfDocument` that `lib/pdf/form-pdf.ts` lays out. The fields are
 * the ones the Hub shows on the form's detail view; system plumbing
 * (raw Jotform answers, IP address, sync timestamps, push errors) is
 * left out.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { firmConfigSync } from "@/lib/firm-settings"
import type { FormPdfDocument, FormPdfRow, FormPdfSection } from "@/lib/pdf/form-pdf"

export const FORM_PDF_KINDS = ["intake", "prospect", "debrief", "feedback"] as const
export type FormPdfKind = (typeof FORM_PDF_KINDS)[number]

export function isFormPdfKind(value: string): value is FormPdfKind {
  return (FORM_PDF_KINDS as readonly string[]).includes(value)
}

export interface BuiltFormPdf {
  document: FormPdfDocument
  /** Suggested download name, e.g. "Intake Form - Jane Doe - 2026-11-30.pdf". */
  filename: string
}

type Row = Record<string, any>

const TZ = "America/New_York"

// ── Formatting helpers ──────────────────────────────────────────────────

function dateTime(iso: unknown): string | null {
  if (!iso || typeof iso !== "string") return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: TZ,
  })
}

/** A calendar date ("2026-04-15") printed without timezone drift. */
function dateOnly(value: unknown): string | null {
  if (!value || typeof value !== "string") return null
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return dateTime(value)
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`
}

function money(value: unknown): string | null {
  const n = typeof value === "string" ? Number(value) : (value as number)
  if (typeof n !== "number" || !Number.isFinite(n)) return null
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
}

function titleCase(value: unknown): string | null {
  if (!value || typeof value !== "string") return null
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
}

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => (typeof v === "string" ? v : asLabel(v))).filter(Boolean) as string[]
  if (typeof value === "string" && value.trim()) return [value.trim()]
  return []
}

/** Best human label for a loosely-shaped JSON item. */
function asLabel(item: unknown): string | null {
  if (item === null || item === undefined) return null
  if (typeof item === "string") return item.trim() || null
  if (typeof item !== "object") return String(item)
  const o = item as Row
  return (o.name ?? o.title ?? o.label ?? o.description ?? o.full_name ?? null)?.toString().trim() || null
}

function address(value: unknown, fallback: Array<string | null | undefined> = []): string | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const a = value as Row
    const cityLine = [a.city, [a.state, a.postal ?? a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")
    const parts = [a.addr_line1 ?? a.line1 ?? a.street, a.addr_line2 ?? a.line2, cityLine, a.country]
      .map((p) => (p ?? "").toString().trim())
      .filter(Boolean)
    if (parts.length) return parts.join("\n")
  }
  if (typeof value === "string" && value.trim()) return value.trim()
  const fb = fallback.map((p) => (p ?? "").toString().trim()).filter(Boolean)
  return fb.length ? fb.join(", ") : null
}

/** "Do this — Jane Doe, due Dec 4, 2026, high priority" */
function actionItemLine(item: unknown): string | null {
  if (typeof item === "string") return item.trim() || null
  if (!item || typeof item !== "object") return null
  const o = item as Row
  const what = (o.description ?? o.title ?? o.text ?? o.name ?? "").toString().trim()
  if (!what) return null
  const extras = [
    o.assignee_name ? `assigned to ${o.assignee_name}` : null,
    o.due_date ? `due ${dateOnly(o.due_date)}` : null,
    o.priority ? `${o.priority} priority` : null,
  ].filter(Boolean)
  return extras.length ? `${what} (${extras.join(", ")})` : what
}

function fileStamp(iso: unknown): string {
  // A bare calendar date is already the right day; converting it through
  // a timezone would print the day before.
  if (typeof iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso
  const d = typeof iso === "string" ? new Date(iso) : new Date()
  const ok = !Number.isNaN(d.getTime()) ? d : new Date()
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(ok)
}

function filenameFor(formName: string, who: string, when: unknown): string {
  return `${formName} - ${who || "Unnamed"} - ${fileStamp(when)}.pdf`
}

// ── Lookups ─────────────────────────────────────────────────────────────

async function teamMemberNames(supabase: SupabaseClient, ids: Array<string | null | undefined>) {
  const unique = Array.from(new Set(ids.filter((v): v is string => !!v)))
  const names = new Map<string, string>()
  if (!unique.length) return names
  const { data } = await supabase.from("team_members").select("id, full_name").in("id", unique)
  for (const r of data ?? []) if (r.full_name) names.set(r.id as string, r.full_name as string)
  return names
}

async function clientName(
  supabase: SupabaseClient,
  contactId: string | null | undefined,
  organizationId: string | null | undefined,
): Promise<string | null> {
  const [contact, org] = await Promise.all([
    contactId
      ? supabase.from("contacts").select("full_name").eq("id", contactId).maybeSingle()
      : Promise.resolve({ data: null as Row | null }),
    organizationId
      ? supabase.from("organizations").select("name").eq("id", organizationId).maybeSingle()
      : Promise.resolve({ data: null as Row | null }),
  ])
  const names = [contact.data?.full_name, org.data?.name].filter(Boolean) as string[]
  return names.length ? names.join(" / ") : null
}

async function loadRow(supabase: SupabaseClient, table: string, id: string): Promise<Row | null> {
  const { data, error } = await supabase.from(table).select("*").eq("id", id).maybeSingle()
  if (error) throw new Error(error.message)
  return (data as Row | null) ?? null
}

// ── Builders ────────────────────────────────────────────────────────────

async function buildIntake(supabase: SupabaseClient, id: string): Promise<BuiltFormPdf | null> {
  const s = await loadRow(supabase, "jotform_intake_submissions", id)
  if (!s) return null
  const [names, linked] = await Promise.all([
    teamMemberNames(supabase, [s.assigned_to_id, s.preferred_team_member_id]),
    clientName(supabase, s.contact_id, s.organization_id),
  ])
  const who =
    s.submitter_full_name ||
    [s.submitter_first_name, s.submitter_last_name].filter(Boolean).join(" ") ||
    s.business_name ||
    "Intake submission"

  const fee = s.fee_estimate as Row | null
  const feeRange =
    fee && Number.isFinite(Number(fee.low)) && Number.isFinite(Number(fee.high)) && Number(fee.high) > 0
      ? `${money(fee.low)} - ${money(fee.high)}${fee.annual_recurring ? " per year" : ""}`
      : null

  const sections: FormPdfSection[] = [
    {
      heading: "Contact",
      rows: [
        { label: "Name", value: who },
        { label: "Email", value: s.submitter_email },
        { label: "Phone", value: s.submitter_phone },
        { label: "Address", value: address(s.submitter_address, [s.submitter_city, s.submitter_state, s.submitter_zip]) },
        { label: "Referred by", value: s.referral_source },
        { label: "Preferred team member", value: names.get(s.preferred_team_member_id) ?? s.preferred_team_member },
      ],
    },
    {
      heading: "Services requested",
      rows: [
        { label: "Services", value: strings(s.services_requested) },
        { label: "Service focus", value: s.service_focus },
        { label: "Entity types", value: strings(s.entity_types) },
        { label: "Business situation", value: s.business_situation },
      ],
    },
    {
      heading: "Business",
      rows: [
        { label: "Business name", value: s.business_name },
        { label: "Business email", value: s.business_email },
        { label: "Business phone", value: s.business_phone },
        { label: "Business address", value: address(s.business_address, [s.business_street_address]) },
        { label: "Business state", value: s.business_state },
        { label: "Tax classification", value: s.business_tax_classification },
        { label: "Revenue range", value: s.business_revenue_range },
        { label: "Employees", value: s.business_employee_count },
        { label: "Uses accounting system", value: s.business_uses_accounting_system },
        { label: "About the business", value: s.business_summary },
      ],
    },
    {
      heading: "Tax situation",
      rows: [
        { label: "Behind on filings", value: s.behind_on_filings },
        { label: "Open tax notices", value: s.pending_tax_notices },
        { label: "Current CPA", value: s.current_cpa_status },
        { label: "Reason for switching", value: s.cpa_switch_reason },
      ],
    },
    { heading: "Questions or concerns", paragraphs: [s.questions_or_concerns] },
    { heading: "Additional notes", paragraphs: [s.additional_notes] },
    {
      heading: "Consents",
      rows: [
        { label: "Terms accepted", value: s.terms_accepted },
        { label: "Store my data", value: s.consent_store_data },
        { label: "Marketing contact", value: s.consent_marketing_contact },
      ],
    },
    {
      heading: "Firm notes",
      note: "Internal to the firm.",
      rows: [
        { label: "Lead status", value: titleCase(s.lead_status) },
        { label: "Assigned to", value: names.get(s.assigned_to_id) },
        { label: "Linked client", value: linked },
        { label: "Meeting booked", value: dateTime(s.first_booked_at) },
        { label: "Karbon work item", value: s.karbon_work_item_title },
        { label: "ALFRED fee estimate", value: feeRange },
        { label: "Triage notes", value: s.triage_notes },
      ],
      items: (Array.isArray(s.action_items) ? s.action_items : []).map(actionItemLine),
    },
    {
      heading: "ALFRED research",
      note: "Internal to the firm. Generated from public sources when the form came in.",
      paragraphs: [(s.enrichment as Row | null)?.summary, fee?.rationale],
    },
  ]

  return {
    filename: filenameFor("Intake Form", who, s.jotform_created_at ?? s.created_at),
    document: {
      firmName: firmConfigSync().name,
      formName: "Intake Form",
      title: who,
      subtitle: s.business_name && s.business_name !== who ? s.business_name : null,
      facts: [
        { label: "Submitted", value: dateTime(s.jotform_created_at ?? s.created_at) },
        { label: "Submission ID", value: s.jotform_submission_id },
      ],
      sections,
    },
  }
}

async function buildProspect(supabase: SupabaseClient, id: string): Promise<BuiltFormPdf | null> {
  const p = await loadRow(supabase, "prospect_submissions", id)
  if (!p) return null
  const [names, linked] = await Promise.all([
    teamMemberNames(supabase, [p.created_by_id, p.assigned_to_id]),
    clientName(supabase, p.contact_id, p.organization_id),
  ])
  const who =
    p.submitter_full_name ||
    [p.submitter_first_name, p.submitter_last_name].filter(Boolean).join(" ") ||
    p.business_name ||
    "Prospect"

  const pushes = [
    p.push_to_karbon ? `Karbon: ${titleCase(p.karbon_push_status) ?? "requested"}` : null,
    p.push_to_proconnect ? `ProConnect: ${titleCase(p.proconnect_push_status) ?? "requested"}` : null,
    p.push_to_ignition ? `Ignition: ${titleCase(p.ignition_push_status) ?? "requested"}` : null,
  ]

  const sections: FormPdfSection[] = [
    { heading: "Meeting context", paragraphs: [p.meeting_context] },
    {
      heading: "Contact",
      rows: [
        { label: "Name", value: who },
        { label: "Email", value: p.submitter_email },
        { label: "Phone", value: p.submitter_phone },
        { label: "Address", value: address(p.submitter_address, [p.submitter_city, p.submitter_state, p.submitter_zip]) },
        { label: "Website", value: p.website },
        { label: "LinkedIn", value: p.linkedin_url },
        { label: "Referred by", value: p.referred_by_raw },
      ],
    },
    {
      heading: "Services",
      rows: [
        { label: "Prospect type", value: titleCase(p.prospect_type) },
        { label: "Services", value: strings(p.services_requested) },
        { label: "Service focus", value: p.service_focus },
        { label: "Entity types", value: strings(p.entity_types) },
        { label: "Business situation", value: p.business_situation },
      ],
    },
    {
      heading: "Business",
      rows: [
        { label: "Business name", value: p.business_name },
        { label: "Business email", value: p.business_email_same_as_owner ? "Same as contact" : p.business_email },
        { label: "Business phone", value: p.business_phone_same_as_owner ? "Same as contact" : p.business_phone },
        { label: "Business address", value: address(p.business_address) },
        { label: "Business state", value: p.business_state },
        { label: "Tax classification", value: p.business_tax_classification },
        { label: "Revenue range", value: p.business_revenue_range },
        { label: "Employees", value: p.business_employee_count },
        { label: "Uses accounting system", value: p.business_uses_accounting_system },
        { label: "Website", value: p.business_website },
        { label: "LinkedIn", value: p.business_linkedin_url },
        { label: "About the business", value: p.business_summary },
      ],
    },
    { heading: "Action items", items: (Array.isArray(p.action_items) ? p.action_items : []).map(actionItemLine) },
    { heading: "Attachments", items: (Array.isArray(p.attachments) ? p.attachments : []).map(asLabel) },
    {
      heading: "Firm notes",
      note: "Internal to the firm.",
      rows: [
        { label: "Lead status", value: titleCase(p.lead_status) },
        { label: "Assigned to", value: names.get(p.assigned_to_id) },
        { label: "Linked client", value: linked },
        { label: "Karbon work item", value: p.karbon_work_item_title },
        { label: "Sent to", value: pushes.filter(Boolean) as string[] },
        { label: "Triage notes", value: p.triage_notes },
        { label: "Internal notes", value: p.internal_notes },
      ],
    },
    {
      heading: "ALFRED research",
      note: "Internal to the firm. Generated from public sources.",
      paragraphs: [(p.enrichment as Row | null)?.summary],
    },
  ]

  return {
    filename: filenameFor("Prospect Form", who, p.created_at),
    document: {
      firmName: firmConfigSync().name,
      formName: "Prospect Form",
      title: who,
      subtitle: p.business_name && p.business_name !== who ? p.business_name : null,
      facts: [
        { label: "Captured", value: dateTime(p.created_at) },
        { label: "Captured by", value: names.get(p.created_by_id) },
      ],
      sections,
    },
  }
}

async function buildDebrief(supabase: SupabaseClient, id: string): Promise<BuiltFormPdf | null> {
  const d = await loadRow(supabase, "debriefs", id)
  if (!d || d.deleted_at) return null
  const extra = (d.action_items && typeof d.action_items === "object" && !Array.isArray(d.action_items)
    ? d.action_items
    : { items: Array.isArray(d.action_items) ? d.action_items : [] }) as Row
  const [names, linked] = await Promise.all([
    teamMemberNames(supabase, [d.team_member_id, d.created_by_id]),
    clientName(supabase, d.contact_id, d.organization_id),
  ])
  const client =
    linked ?? d.organization_name ?? asLabel(extra.primary_contact) ?? "Debrief"
  const teammate = names.get(d.team_member_id) ?? names.get(d.created_by_id) ?? extra.team_member_name ?? null

  const research = Array.isArray(extra.research_topics)
    ? extra.research_topics.map(asLabel)
    : strings(extra.research_topics)

  const sections: FormPdfSection[] = [
    {
      heading: "Client",
      rows: [
        { label: "Client", value: client },
        { label: "Organization", value: d.organization_name !== client ? d.organization_name : null },
        { label: "Also tagged", value: (Array.isArray(extra.related_clients) ? extra.related_clients : []).map(asLabel) },
        { label: "Client type", value: d.client_type },
        { label: "Contact type", value: d.contact_type },
        { label: "Role", value: d.role },
        { label: "Client owner", value: d.client_owner_name },
        { label: "Client manager", value: d.client_manager_name },
      ],
    },
    { heading: "Notes", paragraphs: [d.notes] },
    { heading: "Client summary", paragraphs: [d.client_summary] },
    {
      heading: "Tax snapshot",
      rows: [
        { label: "Tax year", value: d.tax_year },
        { label: "Filing status", value: d.filing_status },
        { label: "Adjusted gross income", value: money(d.adjusted_gross_income) },
        { label: "Taxable income", value: money(d.taxable_income) },
        { label: "Schedule C", value: d.has_schedule_c },
        { label: "Schedule E", value: d.has_schedule_e },
        { label: "State tax", value: d.state_tax },
      ],
    },
    {
      heading: "Services and fees",
      rows: [
        { label: "Service lines", value: (Array.isArray(extra.service_lines) ? extra.service_lines : []).map(asLabel) },
        { label: "Recurring revenue", value: money(d.recurring_revenue) },
        { label: "Fee adjustment", value: extra.fee_adjustment },
        { label: "Reason", value: extra.fee_adjustment_reason },
      ],
    },
    { heading: "Action items", items: (Array.isArray(extra.items) ? extra.items : []).map(actionItemLine) },
    { heading: "Research topics", items: research },
    {
      heading: "Related work",
      rows: [
        { label: "Work items", value: (Array.isArray(extra.related_work_items) ? extra.related_work_items : []).map(asLabel) },
        { label: "Follow-up date", value: dateOnly(d.follow_up_date) },
      ],
    },
    { heading: "Attachments", items: (Array.isArray(extra.attachments) ? extra.attachments : []).map(asLabel) },
  ]

  return {
    filename: filenameFor("Debrief", client, d.debrief_date ?? d.created_at),
    document: {
      firmName: firmConfigSync().name,
      formName: "Debrief",
      title: client,
      subtitle: [titleCase(d.debrief_type), dateOnly(d.debrief_date)].filter(Boolean).join(" - ") || null,
      facts: [
        { label: "Meeting date", value: dateOnly(d.debrief_date) },
        { label: "Team member", value: teammate },
        { label: "Status", value: titleCase(d.status) },
        { label: "Filed", value: dateTime(d.created_at) },
      ],
      sections,
    },
  }
}

async function buildFeedback(supabase: SupabaseClient, id: string): Promise<BuiltFormPdf | null> {
  const f = await loadRow(supabase, "jotform_feedback_submissions", id)
  if (!f) return null
  const [names, linked] = await Promise.all([
    teamMemberNames(supabase, [f.reviewed_by_id]),
    clientName(supabase, f.contact_id, f.organization_id),
  ])
  const who =
    f.submitter_full_name || [f.submitter_first_name, f.submitter_last_name].filter(Boolean).join(" ") || "Client feedback"
  const rating = (v: unknown) => (typeof v === "number" ? `${v} / 5` : null)

  const referrals = (Array.isArray(f.referrals) ? f.referrals : []).map((r: Row) => {
    if (!r || typeof r !== "object") return asLabel(r)
    const name = r.name || [r.first_name, r.last_name].filter(Boolean).join(" ")
    return [name, r.email, r.notes].filter(Boolean).join(" - ") || null
  })

  const ratings: FormPdfRow[] = [
    { label: "Overall", value: rating(f.rating_overall) },
    { label: "Service quality", value: rating(f.rating_service_quality) },
    { label: "Communication", value: rating(f.rating_communication) },
    { label: "Responsiveness", value: rating(f.rating_responsiveness) },
    { label: "Friendliness", value: rating(f.rating_friendliness) },
  ]

  return {
    filename: filenameFor("Client Feedback", who, f.jotform_created_at ?? f.ingested_at),
    document: {
      firmName: firmConfigSync().name,
      formName: "Client Feedback",
      title: who,
      subtitle: f.karbon_work_item_title ?? null,
      facts: [
        { label: "Submitted", value: dateTime(f.jotform_created_at ?? f.ingested_at) },
        { label: "Email", value: f.submitter_email },
        { label: "Client status", value: titleCase(f.client_status) },
      ],
      sections: [
        { heading: "Ratings", rows: ratings },
        { heading: "Comments", paragraphs: [f.feedback_comments] },
        {
          heading: "Sharing and referrals",
          rows: [
            { label: "OK to share publicly", value: f.permission_to_share },
            { label: "Interested in referring", value: f.has_referral_interest },
          ],
          items: referrals,
        },
        {
          heading: "Firm notes",
          note: "Internal to the firm.",
          rows: [
            { label: "Linked client", value: linked },
            { label: "Triage status", value: titleCase(f.triage_status) },
            { label: "Reviewed by", value: names.get(f.reviewed_by_id) },
            { label: "Reviewed", value: dateTime(f.reviewed_at) },
            { label: "Internal notes", value: f.internal_notes },
          ],
        },
      ],
    },
  }
}

/** Build the printable document for one form record, or `null` when it doesn't exist. */
export async function buildFormPdfDocument(
  supabase: SupabaseClient,
  kind: FormPdfKind,
  id: string,
): Promise<BuiltFormPdf | null> {
  switch (kind) {
    case "intake":
      return buildIntake(supabase, id)
    case "prospect":
      return buildProspect(supabase, id)
    case "debrief":
      return buildDebrief(supabase, id)
    case "feedback":
      return buildFeedback(supabase, id)
  }
}
