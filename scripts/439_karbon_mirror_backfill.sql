-- 439: One-time repair of values the Karbon mirror stored wrongly.
--
-- Pairs with the mapper fixes in lib/karbon/mappers/* and the bulk sync
-- routes (checked offline by scripts/438-karbon-mirror-mappers-check.ts).
-- Apply AFTER that code is deployed: applied first, the next webhook
-- re-fetch would simply write the old spellings back.
--
-- ═══ 1. work_items.primary_status: one spelling per stage ════════════
--
-- Karbon's list endpoint returns "In Progress" / "Ready To Start"; a
-- single GET (every webhook re-fetch) returns "InProgress" /
-- "ReadyToStart". Both were stored as received. On 2026-12-31:
--
--     In Progress     630      InProgress     829
--     Ready To Start  118      ReadyToStart   245
--
-- Every Hub filter compares against the spaced form, so 1,074 open work
-- items — whichever a webhook touched last — were missing from any view
-- that filters on stage. `status` carries the same value and gets the
-- same repair.
--
-- ═══ 2. organizations.entity_type: contact types are not entity types ═
--
-- The mapper wrote ContactType into entity_type, so the column reads
-- "Client", "Client | Prospect", "Partner (Referral)" … for ~640 rows.
-- Those are cleared. The corrected mapper refills the column with the
-- legal form from AccountingDetail.EntityType the next time each
-- organization is fetched in detail (a webhook event, or a full sync with
-- expand=true). Values that are not contact types ("Organization",
-- "Household", "Non-Profit") were entered some other way and are left.
--
-- Not repaired here, because the data is not in the database to repair it
-- from: fixed_fee_amount, ein, fiscal_year_end_month and the owner /
-- manager keys. They fill in as records are re-fetched from Karbon.
--
-- Idempotent: safe to re-run.

begin;

update public.work_items
set
  primary_status = case replace(lower(primary_status), ' ', '')
    when 'inprogress'   then 'In Progress'
    when 'readytostart' then 'Ready To Start'
    else primary_status
  end,
  status = case replace(lower(coalesce(status, '')), ' ', '')
    when 'inprogress'   then 'In Progress'
    when 'readytostart' then 'Ready To Start'
    else status
  end
where primary_status in ('InProgress', 'ReadyToStart')
   or status in ('InProgress', 'ReadyToStart');

update public.organizations
set entity_type = null
where entity_type is not null
  and (
       entity_type = contact_type
    or entity_type like 'Client%'
    or entity_type like 'Partner (%'
    or entity_type like 'Motta |%'
    or entity_type like 'Suffolk |%'
    or entity_type in ('Other', 'Non-Client | Client Employer')
  );

comment on column public.organizations.fiscal_year_end_month is
  'CALENDAR month of the fiscal year end, 1-12 (December = 12). Karbon''s '
  'AccountingDetail.FinancialYearEndMonth is zero-indexed (December = 11); '
  'the mapper adds one on the way in. Subtract one before writing back to Karbon.';

comment on column public.work_items.primary_status is
  'Karbon PrimaryStatus in its SPACED form only: Planned | Ready To Start | '
  'In Progress | Waiting | Completed. Karbon returns the no-space form on '
  'single GETs; the mapper canonicalises it (lib/karbon/mappers/work-item.ts).';

commit;
