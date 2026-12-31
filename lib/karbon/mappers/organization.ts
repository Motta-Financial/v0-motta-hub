/**
 * Pure mapper: Karbon Organization JSON -> Supabase organizations row.
 */
const KARBON_TENANT_PREFIX = "https://app2.karbonhq.com/4mTyp9lLRWTC#"

/** True when a Karbon business-card address carries any real content. */
function addressHasContent(a: any): boolean {
  return Boolean(
    (a?.StateProvinceCounty ?? a?.StateProvince ?? a?.State) ||
      a?.City ||
      (a?.ZipCode ?? a?.PostCode ?? a?.PostalCode) ||
      (typeof a?.AddressLines === "string" && a.AddressLines.trim()) ||
      a?.AddressLine1 ||
      a?.Street,
  )
}

/** Registration types that identify a person, not a business. */
export function isPersonalIdentifierType(type: unknown): boolean {
  const t = typeof type === "string" ? type.toLowerCase() : ""
  return t.includes("social security") || t.includes("ssn") || t.includes("social insurance")
}

/** Karbon month index (0–11) → calendar month (1–12); anything else → null. */
export function toCalendarMonth(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 11 ? value + 1 : null
}

/**
 * Columns whose only source is the single-organization GET (they come from
 * `AccountingDetail`). The LIST endpoint never carries them.
 */
const ORG_DETAIL_ONLY_COLUMNS = [
  "legal_name",
  "trading_name",
  "incorporation_state",
  "incorporation_date",
  "ein",
  "business_number",
  "tax_number",
  "sales_tax_id",
  "payroll_tax_id",
  "unemployment_tax_id",
  "state_tax_id",
  "gst_number",
] as const

const ORG_ACCOUNTING_SOURCE_FIELDS = [
  "RegistrationNumbers",
  "LegalName",
  "TradingName",
  "IncorporationState",
  "IncorporationDate",
  "GSTNumber",
]
const ORG_CLIENT_TEAM_SOURCE_FIELDS = ["ClientOwner", "ClientManager", "ClientOwnerKey", "ClientManagerKey"]

/**
 * Remove columns the Karbon payload could not have supplied, so that a sync
 * from the LIST endpoint (no AccountingDetail, no ClientOwner / ClientManager)
 * does not overwrite with NULL what a detail fetch stored. An upsert only
 * touches the columns it is given.
 *
 * Shared by this mapper and the bulk route's own copy
 * (app/api/karbon/organizations/route.ts) so the two cannot drift.
 */
export function dropUnsentOrganizationColumns<T extends Record<string, unknown>>(row: T, org: any): T {
  const out: Record<string, unknown> = { ...row }
  const hasAccountingFacts =
    (org?.AccountingDetail != null && typeof org.AccountingDetail === "object") ||
    ORG_ACCOUNTING_SOURCE_FIELDS.some((field) => org?.[field] != null)
  if (!hasAccountingFacts) {
    for (const column of ORG_DETAIL_ONLY_COLUMNS) delete out[column]
  }
  const hasClientTeam = ORG_CLIENT_TEAM_SOURCE_FIELDS.some((field) => org != null && field in org)
  if (!hasClientTeam) {
    delete out.client_owner_key
    delete out.client_manager_key
  }
  return out as T
}

export function mapKarbonOrganizationToSupabase(org: any) {
  const businessCards = Array.isArray(org.BusinessCards) ? org.BusinessCards : []
  const primaryCard = businessCards.find((bc: any) => bc.IsPrimaryCard) || businessCards[0] || {}

  // Karbon organization business cards use the SAME shape as contacts:
  // `Addresses[]` with `Label` / `StateProvinceCounty` / `ZipCode` /
  // `AddressLines`. This mapper previously read `PostalAddresses[]` with
  // `Type` / `StateProvince` — fields Karbon never sends — so org
  // addresses were silently dropped on every sync (71 orgs had a state
  // sitting unread in the stored business_cards JSON). The legacy names
  // are kept as fallbacks in case older stored payloads used them.
  const rawAddresses = primaryCard.Addresses ?? primaryCard.PostalAddresses
  const postalAddresses = Array.isArray(rawAddresses)
    ? rawAddresses
    : rawAddresses
      ? [rawAddresses]
      : []
  // Prefer the Physical address, but only when it actually has content —
  // Karbon often returns an empty Physical entry next to a populated
  // Legal/Mailing one (an empty pick would null out the org's address).
  const primaryAddress =
    postalAddresses.find(
      (a: any) => (a.Label === "Physical" || a.Type === "Physical" || a.IsPrimary) && addressHasContent(a),
    ) ||
    postalAddresses.find(addressHasContent) ||
    {}

  const phoneNumbers = Array.isArray(primaryCard.PhoneNumbers) ? primaryCard.PhoneNumbers : []
  const workPhone = phoneNumbers.find((p: any) => p.Type === "Work" || p.Type === "Business") || phoneNumbers[0]

  const emailAddresses = Array.isArray(primaryCard.EmailAddresses) ? primaryCard.EmailAddresses : []
  const primaryEmailObj = emailAddresses.find((e: any) => e.IsPrimary) || emailAddresses[0]
  const primaryEmail =
    primaryEmailObj?.Address ||
    primaryEmailObj?.Email ||
    (typeof primaryEmailObj === "string" ? primaryEmailObj : null)

  const webSites = Array.isArray(primaryCard.WebSites) ? primaryCard.WebSites : []
  const primaryWebsite = webSites[0]?.Url || webSites[0]

  // Karbon nests an organization's accounting facts under `AccountingDetail`
  // (returned by GET /Organizations/{key}; absent from the list endpoint).
  // This mapper used to read RegistrationNumbers, LegalName, the fiscal year
  // end and friends from the TOP level, where Karbon never puts them, so
  // `ein`, `fiscal_year_end_month` and `legal_name` were NULL on every row.
  // Top-level reads are kept as fallbacks for older stored payloads.
  const hasAccountingDetail = org.AccountingDetail != null && typeof org.AccountingDetail === "object"
  const accountingDetail: any = hasAccountingDetail ? org.AccountingDetail : {}

  const rawRegNumbers = accountingDetail.RegistrationNumbers ?? org.RegistrationNumbers
  // An individual's government identifier can sit on a business record (a
  // sole proprietor filed under an SSN). Those entries are dropped here and
  // never reach the Hub — neither the typed columns nor the stored JSON.
  const regNumbers = (Array.isArray(rawRegNumbers) ? rawRegNumbers : []).filter(
    (reg: any) => !isPersonalIdentifierType(reg?.Type),
  )

  let ein: string | null = null
  let businessNumber: string | null = null
  let taxNumber: string | null = null
  let salesTaxId: string | null = null
  let payrollTaxId: string | null = null
  let unemploymentTaxId: string | null = null
  let stateTaxId: string | null = null
  let gstNumber: string | null = null

  for (const reg of regNumbers) {
    const regNum = reg.RegistrationNumber || reg.Number
    const regType = (reg.Type || "").toLowerCase()
    // Karbon's registration type for a US EIN is "Tax ID". Matching only on
    // "ein" / "employer" meant no organization ever got an EIN.
    if (regType === "tax id" || regType.includes("ein") || regType.includes("employer")) ein = regNum
    else if (regType.includes("business number") || regType.includes("abn")) businessNumber = regNum
    else if (
      regType.includes("tax") &&
      !regType.includes("sales") &&
      !regType.includes("payroll") &&
      !regType.includes("state")
    )
      taxNumber = regNum
    else if (regType.includes("sales tax")) salesTaxId = regNum
    else if (regType.includes("payroll")) payrollTaxId = regNum
    else if (regType.includes("unemployment") || regType.includes("suta")) unemploymentTaxId = regNum
    else if (regType.includes("state")) stateTaxId = regNum
    else if (regType.includes("gst")) gstNumber = regNum
  }

  // Karbon's /Organizations list endpoint returns FullName as the canonical
  // organization display name (e.g. "145 High St LLC"). The detail endpoint
  // may also expose OrganizationName / Name on richer payloads, so we keep
  // those as preferred sources before falling back to FullName. The
  // "Organization {key}" placeholder is a last-resort guard against fully
  // empty rows — but we should NEVER use it when FullName is available
  // (otherwise Top Clients shows "Organization 7N3TRbHH6ls").
  const resolvedName: string =
    org.OrganizationName ||
    org.Name ||
    org.FullName ||
    (org.OrganizationKey ? `Organization ${org.OrganizationKey}` : "Unnamed Organization")

  return dropUnsentOrganizationColumns({
    karbon_organization_key: org.OrganizationKey,
    name: resolvedName,
    full_name: org.FullName || org.OrganizationName || org.Name || null,
    legal_name: accountingDetail.LegalName || org.LegalName || null,
    trading_name: accountingDetail.TradingName || org.TradingName || null,
    description: org.Description || null,
    // The legal form ("S Corporation", "Partnership", …) lives in
    // AccountingDetail.EntityType. This used to store ContactType here, so
    // the column read "Client" / "Client | Prospect" instead. It is written
    // only when Karbon sent AccountingDetail, so a list sync (which omits
    // it) cannot blank a value a detail fetch stored.
    ...(hasAccountingDetail ? { entity_type: accountingDetail.EntityType || null } : {}),
    contact_type: org.ContactType || null,
    restriction_level: org.RestrictionLevel || null,
    user_defined_identifier: org.UserDefinedIdentifier || null,
    industry: org.Industry || null,
    line_of_business: org.LineOfBusiness || null,
    primary_email: typeof primaryEmail === "string" ? primaryEmail : null,
    phone: workPhone?.Number || null,
    website: typeof primaryWebsite === "string" ? primaryWebsite : null,
    // Address fields are only included when Karbon actually has an
    // address on file. An unconditional `state: null` here would clobber
    // values filled from other integrations (ProConnect tax-return
    // addresses via propagate_proconnect_addresses(), or manual edits
    // from the Sales Dashboard's inline state editor) on the next
    // webhook/sync upsert.
    ...(addressHasContent(primaryAddress)
      ? {
          address_line1:
            (typeof primaryAddress.AddressLines === "string" && primaryAddress.AddressLines.trim()) ||
            primaryAddress.AddressLine1 ||
            primaryAddress.Street ||
            null,
          address_line2: primaryAddress.AddressLine2 || null,
          city: primaryAddress.City || null,
          state:
            primaryAddress.StateProvinceCounty ||
            primaryAddress.StateProvince ||
            primaryAddress.State ||
            null,
          zip_code:
            primaryAddress.ZipCode || primaryAddress.PostCode || primaryAddress.PostalCode || null,
          country: primaryAddress.CountryCode || primaryAddress.Country || null,
        }
      : {}),
    linkedin_url: primaryCard.LinkedInUrl || primaryCard.LinkedIn || null,
    twitter_handle: primaryCard.TwitterUrl || primaryCard.Twitter || null,
    facebook_url: primaryCard.FacebookUrl || primaryCard.Facebook || null,
    incorporation_state: accountingDetail.IncorporationState || org.IncorporationState || null,
    incorporation_date:
      accountingDetail.IncorporationDate || org.IncorporationDate
        ? String(accountingDetail.IncorporationDate || org.IncorporationDate).split("T")[0]
        : null,
    // Karbon's FinancialYearEndMonth is ZERO-indexed (January = 0, December
    // = 11). The Hub column holds the CALENDAR month (1–12), so add one.
    // The old `|| null` also turned January (0) into NULL.
    ...(hasAccountingDetail
      ? {
          fiscal_year_end_month: toCalendarMonth(accountingDetail.FinancialYearEndMonth),
          fiscal_year_end_day:
            typeof accountingDetail.FinancialYearEndDay === "number" ? accountingDetail.FinancialYearEndDay : null,
        }
      : {}),
    annual_revenue: org.AnnualRevenue || null,
    base_currency: org.BaseCurrency || "USD",
    valuation: org.OrganizationValuation || null,
    valuation_date: org.ValuationDate ? String(org.ValuationDate).split("T")[0] : null,
    number_of_employees: org.NumberOfEmployees || null,
    tax_country_code: org.TaxCountryCode || null,
    is_vat_registered: org.IsVATRegistered ?? false,
    pays_tax: org.PaysTax ?? true,
    gst_registered: org.PrepareGST ?? false,
    gst_number: gstNumber || org.GSTNumber || null,
    gst_filing_frequency: org.GstPeriod || null,
    gst_reporting_method: org.GstBasis || null,
    ein,
    business_number: businessNumber,
    tax_number: taxNumber,
    sales_tax_id: salesTaxId,
    payroll_tax_id: payrollTaxId,
    unemployment_tax_id: unemploymentTaxId,
    state_tax_id: stateTaxId,
    tax_provider_key: org.TaxProvider?.OrganizationKey || null,
    tax_provider_name: org.TaxProvider?.Name || null,
    legal_firm_key: org.LegalFirm?.OrganizationKey || null,
    legal_firm_name: org.LegalFirm?.Name || null,
    // Karbon returns these as `ClientOwner` / `ClientManager` (a user key)
    // on GET /Organizations/{key}. The `…Key` names never existed, so both
    // columns were NULL on every row.
    client_owner_key: org.ClientOwner || org.ClientOwnerKey || null,
    client_manager_key: org.ClientManager || org.ClientManagerKey || null,
    client_partner_key: org.ClientPartnerKey || null,
    parent_organization_key: org.ParentOrganizationKey || null,
    source: org.Source || null,
    referred_by: org.ReferredBy || null,
    business_cards: businessCards.length ? businessCards : null,
    accounting_detail: null,
    assigned_team_members: org.AssignedTeamMembers || null,
    shareholders: org.Shareholders || null,
    directors: org.Directors || null,
    officers: org.Officers || null,
    subsidiaries: org.Subsidiaries || null,
    notes: org.Notes?.Body || null,
    custom_fields: org.CustomFieldValues || null,
    karbon_url: `${KARBON_TENANT_PREFIX}/organizations/${org.OrganizationKey}`,
    karbon_created_at: org.CreatedDateTime || null,
    karbon_modified_at: org.LastModifiedDateTime || null,
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, org)
}
