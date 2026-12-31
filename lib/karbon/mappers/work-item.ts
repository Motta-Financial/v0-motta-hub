/**
 * Pure mapper: Karbon WorkItem JSON -> Supabase work_items row.
 */
const KARBON_TENANT_PREFIX = "https://app2.karbonhq.com/4mTyp9lLRWTC#"

function parseTaxYear(item: any): number | null {
  if (item.TaxYear) return item.TaxYear
  if (item.YearEnd) {
    const year = new Date(item.YearEnd).getFullYear()
    if (year > 2000 && year < 2100) return year
  }
  if (item.Title) {
    const match = String(item.Title).match(/\b(20\d{2})\b/)
    if (match) return parseInt(match[1], 10)
  }
  return null
}

/**
 * Karbon spells PrimaryStatus two ways depending on the endpoint: the
 * /WorkItems LIST returns "In Progress" / "Ready To Start", while a single
 * GET /WorkItems/{key} (the path every webhook re-fetch takes) returns
 * "InProgress" / "ReadyToStart". Storing whichever arrived left
 * `work_items.primary_status` holding both spellings for the same stage, so
 * every consumer that compares against "In Progress" silently skipped the
 * rows last touched by a webhook.
 *
 * The mirror stores ONE spelling: the spaced form, which is what the list
 * endpoint, Karbon's `$filter`, the `work_status` mirror and the Hub's own
 * filters all use. Unknown values pass through trimmed.
 */
const PRIMARY_STATUS_DISPLAY: Record<string, string> = {
  planned: "Planned",
  readytostart: "Ready To Start",
  inprogress: "In Progress",
  waiting: "Waiting",
  completed: "Completed",
}

export function canonicalPrimaryStatus(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return PRIMARY_STATUS_DISPLAY[trimmed.replace(/\s+/g, "").toLowerCase()] ?? trimmed
}

export function mapKarbonWorkItemToSupabase(item: any) {
  // FeeSettings is only present on a single GET /WorkItems/{key}; the LIST
  // endpoint omits it. Fee columns are therefore written only when Karbon
  // actually sent FeeSettings — otherwise every list sync would null out
  // the fee a webhook re-fetch had just stored.
  const hasFeeSettings = item.FeeSettings != null && typeof item.FeeSettings === "object"
  const feeSettings = hasFeeSettings ? item.FeeSettings : {}
  const primaryStatus = canonicalPrimaryStatus(item.PrimaryStatus)

  return {
    karbon_work_item_key: item.WorkItemKey,
    karbon_client_key: item.ClientKey || null,
    client_type: item.ClientType || null,
    client_name: item.ClientName || null,
    client_owner_key: item.ClientOwnerKey || null,
    client_owner_name: item.ClientOwnerName || null,
    client_group_key: item.RelatedClientGroupKey || item.ClientGroupKey || null,
    client_group_name: item.RelatedClientGroupName || null,
    assignee_key: item.AssigneeKey || null,
    assignee_name: item.AssigneeName || null,
    assignee_email: item.AssigneeEmailAddress || null,
    // The CLIENT's user-assigned identifier as carried on the work item —
    // distinct from the work item's own UserDefinedIdentifier below.
    client_user_defined_identifier: item.ClientUserDefinedIdentifier || null,
    client_manager_key: item.ClientManagerKey || null,
    client_manager_name: item.ClientManagerName || null,
    client_partner_key: item.ClientPartnerKey || null,
    client_partner_name: item.ClientPartnerName || null,
    title: item.Title || null,
    description: item.Description || null,
    work_type: item.WorkType || null,
    workflow_status: item.WorkStatus || null,
    status: primaryStatus,
    status_code: item.SecondaryStatus || null,
    primary_status: primaryStatus,
    secondary_status: item.SecondaryStatus || null,
    work_status_key: item.WorkStatusKey || null,
    user_defined_identifier: item.UserDefinedIdentifier || null,
    start_date: item.StartDate ? String(item.StartDate).split("T")[0] : null,
    due_date: item.DueDate ? String(item.DueDate).split("T")[0] : null,
    // Karbon's hard deadline — a separate field from DueDate.
    deadline_date: item.DeadlineDate ? String(item.DeadlineDate).split("T")[0] : null,
    todo_period: item.ToDoPeriod || null,
    completed_date: item.CompletedDate ? String(item.CompletedDate).split("T")[0] : null,
    year_end: item.YearEnd ? String(item.YearEnd).split("T")[0] : null,
    tax_year: parseTaxYear(item),
    // NOTE on period_start / period_end:
    // Karbon's /WorkItems list does NOT return PeriodStart or PeriodEnd, so
    // sending `null` on every upsert would clobber the values our
    // `work_items_derive_period` Postgres trigger derives from the title
    // (e.g. "| Aug 2025" -> 2025-08-01..2025-08-31).
    // We only include these fields when Karbon actually surfaces them — the
    // trigger handles the rest (see scripts/032_work_items_derive_period_from_title.sql).
    ...(item.PeriodStart ? { period_start: String(item.PeriodStart).split("T")[0] } : {}),
    ...(item.PeriodEnd ? { period_end: String(item.PeriodEnd).split("T")[0] } : {}),
    internal_due_date: item.InternalDueDate ? String(item.InternalDueDate).split("T")[0] : null,
    regulatory_deadline: item.RegulatoryDeadline ? String(item.RegulatoryDeadline).split("T")[0] : null,
    client_deadline: item.ClientDeadline ? String(item.ClientDeadline).split("T")[0] : null,
    extension_date: item.ExtensionDate ? String(item.ExtensionDate).split("T")[0] : null,
    work_template_key: item.WorkTemplateKey || null,
    work_template_name: item.WorkTemplateTitle || item.WorkTemplateTile || null,
    // Recurring work schedule that generated this item.
    work_schedule_key: item.WorkScheduleKey || null,
    // Karbon's FeeType is `FixedFee | TimeAndMaterials | NonBillable`, and
    // FeeValue is populated only for FixedFee. The previous comparison
    // against "Fixed" / "Hourly" never matched, so fixed_fee_amount was
    // always NULL. There is no hourly rate on a work item (rates are
    // per-user, in EstimateSummaries), so hourly_rate is no longer written.
    ...(hasFeeSettings
      ? {
          fee_type: feeSettings.FeeType || null,
          estimated_fee: feeSettings.FeeValue ?? null,
          fixed_fee_amount: feeSettings.FeeType === "FixedFee" ? (feeSettings.FeeValue ?? null) : null,
        }
      : {}),
    estimated_minutes: item.EstimatedBudgetMinutes || null,
    actual_minutes: item.ActualBudget || null,
    billable_minutes: item.BillableTime || null,
    budget_minutes: item.Budget?.BudgetedHours ? Math.round(item.Budget.BudgetedHours * 60) : null,
    budget_hours: item.Budget?.BudgetedHours || null,
    budget_amount: item.Budget?.BudgetedAmount || null,
    actual_hours: item.ActualHours || null,
    actual_amount: item.ActualAmount || null,
    actual_fee: item.ActualFee || null,
    todo_count: item.TodoCount || 0,
    completed_todo_count: item.CompletedTodoCount || 0,
    has_blocking_todos: item.HasBlockingTodos || false,
    priority: item.Priority || "Normal",
    tags: item.Tags || [],
    is_recurring: item.IsRecurring ?? false,
    is_billable: item.IsBillable ?? true,
    is_internal: item.IsInternal ?? false,
    notes: item.Notes || null,
    custom_fields: item.CustomFields || {},
    related_work_keys: item.RelatedWorkKeys || [],
    karbon_url: `${KARBON_TENANT_PREFIX}/work/${item.WorkItemKey}`,
    karbon_created_at: item.CreatedDate || item.CreatedDateTime || null,
    karbon_modified_at: item.LastModifiedDateTime || item.ModifiedDate || null,
    // If Karbon is returning this item, by definition it is NOT deleted. Clear
    // any stale soft-delete flag (covers the "deleted then restored" case).
    deleted_in_karbon_at: null,
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}
