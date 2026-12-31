import { type NextRequest, NextResponse } from "next/server"
import { groupRowsByShape } from "@/lib/karbon/mappers/group-by-shape"
import {
  dropUnsentOrganizationColumns,
  isPersonalIdentifierType,
  toCalendarMonth,
} from "@/lib/karbon/mappers/organization"
import { getKarbonCredentials, karbonFetchAll } from "@/lib/karbon-api"
import { tryCreateAdminClient } from "@/lib/supabase/server"

function getSupabaseClient() {
  return tryCreateAdminClient()
}

function mapKarbonOrganizationToSupabase(org: any) {
  // ============================================
  // BUSINESS CARDS - from $expand=BusinessCards
  // ============================================
  const businessCards = Array.isArray(org.BusinessCards) ? org.BusinessCards : []
  const primaryCard = businessCards.find((bc: any) => bc.IsPrimaryCard) || businessCards[0] || {}

  // ============================================
  // ADDRESSES from BusinessCard
  // Karbon org cards use the same shape as contacts: `Addresses[]` with
  // `Label` / `StateProvinceCounty` / `ZipCode` / `AddressLines`. The old
  // `PostalAddresses` / `Type` / `StateProvince` names are kept as
  // fallbacks for older stored payloads.
  // ============================================
  const rawAddresses = primaryCard.Addresses ?? primaryCard.PostalAddresses
  const postalAddresses = Array.isArray(rawAddresses) ? rawAddresses : rawAddresses ? [rawAddresses] : []
  const addressHasContent = (a: any): boolean =>
    Boolean(
      (a?.StateProvinceCounty ?? a?.StateProvince ?? a?.State) ||
        a?.City ||
        (a?.ZipCode ?? a?.PostCode ?? a?.PostalCode) ||
        (typeof a?.AddressLines === "string" && a.AddressLines.trim()) ||
        a?.AddressLine1 ||
        a?.Street,
    )
  const primaryAddress =
    postalAddresses.find(
      (a: any) => (a.Label === "Physical" || a.Type === "Physical" || a.IsPrimary) && addressHasContent(a),
    ) ||
    postalAddresses.find(addressHasContent) ||
    {}

  // ============================================
  // PHONE NUMBERS from BusinessCard
  // ============================================
  const phoneNumbers = Array.isArray(primaryCard.PhoneNumbers) ? primaryCard.PhoneNumbers : []
  const workPhone = phoneNumbers.find((p: any) => p.Type === "Work" || p.Type === "Business") || phoneNumbers[0]

  // ============================================
  // EMAIL ADDRESSES from BusinessCard
  // ============================================
  const emailAddresses = Array.isArray(primaryCard.EmailAddresses) ? primaryCard.EmailAddresses : []
  const primaryEmailObj = emailAddresses.find((e: any) => e.IsPrimary) || emailAddresses[0]
  const primaryEmail =
    primaryEmailObj?.Address || primaryEmailObj?.Email || (typeof primaryEmailObj === "string" ? primaryEmailObj : null)

  // ============================================
  // WEBSITES from BusinessCard
  // ============================================
  const webSites = Array.isArray(primaryCard.WebSites) ? primaryCard.WebSites : []
  const primaryWebsite = webSites[0]?.Url || webSites[0]

  // ============================================
  // SOCIAL MEDIA from BusinessCard
  // ============================================
  const linkedInUrl = primaryCard.LinkedInUrl || primaryCard.LinkedIn || null
  const twitterHandle = primaryCard.TwitterUrl || primaryCard.Twitter || null
  const facebookUrl = primaryCard.FacebookUrl || primaryCard.Facebook || null

  // ============================================
  // REGISTRATION NUMBERS - check both org level and any nested location
  // ============================================
  // Same rules as lib/karbon/mappers/organization.ts: accounting facts live
  // under AccountingDetail (single GET only), and a person's government
  // identifier on a business record is never brought into the Hub.
  const hasAccountingDetail = org.AccountingDetail != null && typeof org.AccountingDetail === "object"
  const accountingDetail: any = hasAccountingDetail ? org.AccountingDetail : {}
  const rawRegNumbers = accountingDetail.RegistrationNumbers ?? org.RegistrationNumbers
  const regNumbers = (Array.isArray(rawRegNumbers) ? rawRegNumbers : []).filter(
    (reg: any) => !isPersonalIdentifierType(reg?.Type),
  )
  const regNumbersArray = Array.isArray(regNumbers) ? regNumbers : []

  let ein: string | null = null
  let businessNumber: string | null = null
  let taxNumber: string | null = null
  let salesTaxId: string | null = null
  let payrollTaxId: string | null = null
  let unemploymentTaxId: string | null = null
  let stateTaxId: string | null = null
  let gstNumber: string | null = null

  regNumbersArray.forEach((reg: any) => {
    const regNum = reg.RegistrationNumber || reg.Number
    const regType = (reg.Type || "").toLowerCase()

    if (regType === "tax id" || regType.includes("ein") || regType.includes("employer")) {
      ein = regNum
    } else if (regType.includes("business number") || regType.includes("abn")) {
      businessNumber = regNum
    } else if (
      regType.includes("tax") &&
      !regType.includes("sales") &&
      !regType.includes("payroll") &&
      !regType.includes("state")
    ) {
      taxNumber = regNum
    } else if (regType.includes("sales tax")) {
      salesTaxId = regNum
    } else if (regType.includes("payroll")) {
      payrollTaxId = regNum
    } else if (regType.includes("unemployment") || regType.includes("suta")) {
      unemploymentTaxId = regNum
    } else if (regType.includes("state")) {
      stateTaxId = regNum
    } else if (regType.includes("gst")) {
      gstNumber = regNum
    }
  })

  // ContactType is Karbon's classification field (Client, Prospect, Supplier, etc.)
  const entityType = accountingDetail.EntityType || null

  // ============================================
  // FINAL MAPPING
  // ============================================
  return dropUnsentOrganizationColumns({
    karbon_organization_key: org.OrganizationKey,
    // Karbon's /Organizations payloads populate FullName (not
    // OrganizationName), so FullName must be in the chain before the key
    // placeholder — otherwise every imported org gets persisted as
    // "Organization <key>" and that string leaks into every UI that reads
    // organizations.name. Mirrors lib/karbon/mappers/organization.ts.
    name: org.OrganizationName || org.Name || org.FullName || `Organization ${org.OrganizationKey}`,
    full_name: org.FullName || org.OrganizationName || org.Name || null,
    legal_name: accountingDetail.LegalName || org.LegalName || null,
    trading_name: accountingDetail.TradingName || org.TradingName || null,
    description: org.Description || null,

    ...(hasAccountingDetail ? { entity_type: entityType } : {}),
    contact_type: org.ContactType || null,
    restriction_level: org.RestrictionLevel || null,
    user_defined_identifier: org.UserDefinedIdentifier || null,

    industry: org.Industry || null,
    line_of_business: org.LineOfBusiness || null,
    primary_email: typeof primaryEmail === "string" ? primaryEmail : null,
    phone: workPhone?.Number || null,
    website: typeof primaryWebsite === "string" ? primaryWebsite : null,
    // Only included when Karbon has an address — unconditional nulls
    // would clobber ProConnect-propagated or manually entered values.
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
            primaryAddress.StateProvinceCounty || primaryAddress.StateProvince || primaryAddress.State || null,
          zip_code: primaryAddress.ZipCode || primaryAddress.PostCode || primaryAddress.PostalCode || null,
          country: primaryAddress.CountryCode || primaryAddress.Country || null,
        }
      : {}),
    linkedin_url: linkedInUrl,
    twitter_handle: twitterHandle,
    facebook_url: facebookUrl,
    incorporation_state: accountingDetail.IncorporationState || org.IncorporationState || null,
    incorporation_date:
      accountingDetail.IncorporationDate || org.IncorporationDate
        ? String(accountingDetail.IncorporationDate || org.IncorporationDate).split("T")[0]
        : null,
    // Karbon's month is zero-indexed; the Hub stores the calendar month (1-12).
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
    valuation_date: org.ValuationDate ? org.ValuationDate.split("T")[0] : null,
    number_of_employees: org.NumberOfEmployees || null,
    tax_country_code: org.TaxCountryCode || null,
    is_vat_registered: org.IsVATRegistered ?? false,
    pays_tax: org.PaysTax ?? true,
    gst_registered: org.PrepareGST ?? false,
    gst_number: gstNumber || org.GSTNumber || null,
    gst_filing_frequency: org.GstPeriod || null,
    gst_reporting_method: org.GstBasis || null,
    ein: ein,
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
    client_owner_key: org.ClientOwner || org.ClientOwnerKey || null,
    client_manager_key: org.ClientManager || org.ClientManagerKey || null,
    client_partner_key: org.ClientPartnerKey || null,
    parent_organization_key: org.ParentOrganizationKey || null,
    source: org.Source || null,
    referred_by: org.ReferredBy || null,
    business_cards: businessCards.length > 0 ? businessCards : null,
    accounting_detail: null, // AccountingDetail cannot be expanded via API
    assigned_team_members: org.AssignedTeamMembers || null,
    shareholders: org.Shareholders || null,
    directors: org.Directors || null,
    officers: org.Officers || null,
    subsidiaries: org.Subsidiaries || null,
    notes: org.Notes?.Body || null,
    custom_fields: org.CustomFieldValues || null,
    karbon_url: `https://app2.karbonhq.com/4mTyp9lLRWTC#/organizations/${org.OrganizationKey}`,
    karbon_created_at: org.CreatedDateTime || null,
    karbon_modified_at: org.LastModifiedDateTime || null,
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, org)
}

async function fetchExpandedOrganization(
  organizationKey: string,
  credentials: { bearerToken: string; accessKey: string },
): Promise<any | null> {
  try {
    const response = await fetch(`https://api.karbonhq.com/v3/Organizations/${organizationKey}?$expand=BusinessCards`, {
      headers: {
        Authorization: `Bearer ${credentials.bearerToken}`,
        AccessKey: credentials.accessKey,
        "Content-Type": "application/json",
      },
    })

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(`[v0] Failed to fetch org ${organizationKey}: ${response.status} - ${errorBody}`)
      return null
    }

    const data = await response.json()
    console.log(
      `[v0] Expanded org ${organizationKey} - has BusinessCards:`,
      Array.isArray(data.BusinessCards) && data.BusinessCards.length > 0,
    )

    return data
  } catch (error) {
    console.error(`[v0] Error fetching org ${organizationKey}:`, error)
    return null
  }
}

export async function GET(request: NextRequest) {
  const credentials = getKarbonCredentials()

  if (!credentials) {
    return NextResponse.json({ error: "Karbon API credentials not configured" }, { status: 401 })
  }

  try {
    const searchParams = request.nextUrl.searchParams
    const debug = searchParams.get("debug") === "true"
    const importToSupabase = searchParams.get("import") === "true"
    const top = searchParams.get("top")
    const incrementalSync = searchParams.get("incremental") === "true"
    const expandDetails = searchParams.get("expand") === "true" || importToSupabase

    const queryOptions: any = {}
    if (top) {
      queryOptions.top = Number.parseInt(top, 10)
    }

    let lastSyncTimestamp: string | null = null
    if (incrementalSync && importToSupabase) {
      const supabase = getSupabaseClient()
      if (supabase) {
        const { data: lastSync } = await supabase
          .from("organizations")
          .select("karbon_modified_at")
          .not("karbon_modified_at", "is", null)
          .order("karbon_modified_at", { ascending: false })
          .limit(1)
          .maybeSingle()

        if (lastSync?.karbon_modified_at) {
          lastSyncTimestamp = lastSync.karbon_modified_at
        }
      }
    }

    // First fetch the list of organizations (without expanded data)
    const {
      data: allOrganizations,
      error,
      totalCount,
    } = await karbonFetchAll<any>("/Organizations", credentials, queryOptions)

    if (error) {
      return NextResponse.json({ error: `Karbon API error: ${error}` }, { status: 500 })
    }

    let organizationsToProcess = allOrganizations

    // Filter for incremental sync if applicable
    if (incrementalSync && lastSyncTimestamp) {
      const lastSyncDate = new Date(lastSyncTimestamp)
      organizationsToProcess = allOrganizations.filter((org: any) => {
        if (!org.LastModifiedDateTime) return true
        return new Date(org.LastModifiedDateTime) > lastSyncDate
      })
      console.log(
        `[v0] Incremental sync: ${organizationsToProcess.length} of ${allOrganizations.length} orgs modified since ${lastSyncTimestamp}`,
      )
    }

    if (expandDetails && organizationsToProcess.length > 0) {
      console.log(`[v0] Fetching expanded details for ${organizationsToProcess.length} organizations...`)
      const expandedOrganizations: any[] = []
      const batchSize = 10

      for (let i = 0; i < organizationsToProcess.length; i += batchSize) {
        const batch = organizationsToProcess.slice(i, i + batchSize)
        console.log(
          `[v0] Processing batch ${Math.floor(i / batchSize) + 1} of ${Math.ceil(organizationsToProcess.length / batchSize)}`,
        )

        const expandedBatch = await Promise.all(
          batch.map(async (org: any) => {
            const expanded = await fetchExpandedOrganization(org.OrganizationKey, credentials)
            return expanded || org
          }),
        )
        expandedOrganizations.push(...expandedBatch)

        // Small delay to avoid rate limiting
        if (i + batchSize < organizationsToProcess.length) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      organizationsToProcess = expandedOrganizations
    }

    const entityTypes: Record<string, number> = {}
    const industries: Record<string, number> = {}
    const countries: Set<string> = new Set()
    const states: Set<string> = new Set()

    organizationsToProcess.forEach((org: any) => {
      // Entity type from ContactType
      const et = org.ContactType || "Unknown"
      entityTypes[et] = (entityTypes[et] || 0) + 1

      // Industry
      const ind = org.Industry || "Unknown"
      industries[ind] = (industries[ind] || 0) + 1

      // Get address from BusinessCard if available (same Addresses[] shape
      // as contacts — PostalAddresses kept as a legacy fallback).
      const businessCards = Array.isArray(org.BusinessCards) ? org.BusinessCards : []
      const primaryCard = businessCards.find((bc: any) => bc.IsPrimaryCard) || businessCards[0] || {}
      const rawAddrs = primaryCard.Addresses ?? primaryCard.PostalAddresses
      const postalAddresses = Array.isArray(rawAddrs) ? rawAddrs : rawAddrs ? [rawAddrs] : []
      const primaryAddress = postalAddresses[0] || {}

      const country = primaryAddress.CountryCode || primaryAddress.Country || org.Country
      const state =
        primaryAddress.StateProvinceCounty || primaryAddress.StateProvince || primaryAddress.State || org.State

      if (country) countries.add(country)
      if (state) states.add(state)
    })

    const analysis = {
      totalOrganizations: organizationsToProcess.length,
      uniqueEntityTypes: Object.keys(entityTypes),
      entityTypeBreakdown: entityTypes,
      uniqueIndustries: Object.keys(industries),
      industryBreakdown: industries,
      uniqueCountries: Array.from(countries),
      uniqueStates: Array.from(states),
      sampleRawItems: organizationsToProcess.slice(0, 3),
    }

    // Debug mode - show additional field information
    if (debug) {
      const sampleOrgs = organizationsToProcess.slice(0, 3)

      return NextResponse.json({
        analysis,
        debug: {
          sampleOrganizations: sampleOrgs.map((org: any) => ({
            OrganizationKey: org.OrganizationKey,
            OrganizationName: org.OrganizationName,
            topLevelKeys: Object.keys(org),
            BusinessCards: org.BusinessCards
              ? {
                  count: org.BusinessCards.length,
                  primaryCardKeys: org.BusinessCards[0] ? Object.keys(org.BusinessCards[0]) : [],
                }
              : null,
          })),
        },
        expandedDetails: expandDetails,
      })
    }

    // Import to Supabase
    let importResult = null
    if (importToSupabase) {
      const supabase = getSupabaseClient()
      if (!supabase) {
        importResult = { error: "Supabase not configured" }
      } else {
        let synced = 0
        let errors = 0
        const errorDetails: string[] = []

        const batchSize = 50
        for (let i = 0; i < organizationsToProcess.length; i += batchSize) {
          const batch = organizationsToProcess.slice(i, i + batchSize)
          const mappedBatch = batch.map((org: any) => ({
            ...mapKarbonOrganizationToSupabase(org),
            created_at: new Date().toISOString(),
          }))

          // One upsert per column set: a row that lacks a column must leave
          // it untouched, not write NULL (see lib/karbon/mappers/group-by-shape.ts).
          for (const sameShapeRows of groupRowsByShape(mappedBatch)) {
            const { error: upsertError } = await supabase.from("organizations").upsert(sameShapeRows, {
              onConflict: "karbon_organization_key",
              ignoreDuplicates: false,
            })

            if (upsertError) {
              console.error("[v0] Batch upsert error:", upsertError)
              errors += sameShapeRows.length
              errorDetails.push(upsertError.message)
            } else {
              synced += sameShapeRows.length
            }
          }
        }

        importResult = {
          success: errors === 0,
          synced,
          errors,
          incrementalSync,
          lastSyncTimestamp,
          expandedDetails: expandDetails,
          errorDetails: errorDetails.length > 0 ? errorDetails.slice(0, 5) : undefined,
        }
      }
    }

    return NextResponse.json({
      organizations: organizationsToProcess,
      analysis,
      count: organizationsToProcess.length,
      totalCount: totalCount || organizationsToProcess.length,
      importResult,
    })
  } catch (error) {
    console.error("[v0] Error fetching Karbon organizations:", error)
    return NextResponse.json(
      {
        error: "Failed to fetch organizations from Karbon",
        details: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 },
    )
  }
}
