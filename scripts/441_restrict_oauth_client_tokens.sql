-- 441_restrict_oauth_client_tokens.sql
--
-- NOT APPLIED. Recommended before the Claude connector is switched on.
-- Run by hand in the Supabase SQL editor, after reading the notes below.
--
-- ─── WHY ─────────────────────────────────────────────────────────────
-- The Hub's Claude connector (app/api/mcp) signs people in through
-- Supabase Auth's OAuth server. A token issued that way is an ordinary
-- Supabase access token for the team member, with one extra claim,
-- `client_id`, naming the OAuth application it was issued to. Supabase's
-- documentation is explicit that such a token has "full access to user
-- data (same as regular session tokens)": presented straight to the
-- project's REST API, it reads and writes whatever that team member's
-- browser session can.
--
-- The connector itself never does that. It checks the token, then reads
-- with the service key through a fixed list of columns. But the token is
-- held outside the Hub (by the application the person approved), and if
-- it ever leaked it would work against the REST API directly, with none
-- of the connector's limits.
--
-- This script closes that path. It adds one RESTRICTIVE row-level-security
-- policy to every table in `public` that already has RLS enabled, saying:
-- a request whose token carries a `client_id` claim sees no rows and can
-- change no rows. Browser sessions (no `client_id`) and the service key
-- (bypasses RLS) are unaffected, so the Hub and the connector keep working
-- exactly as before.
--
-- ─── WHAT IT DOES NOT COVER ──────────────────────────────────────────
-- * Tables in `public` with RLS disabled. They are listed by the final
--   SELECT so they can be reviewed; this script does not enable RLS.
-- * Other schemas, storage buckets and database functions callable over
--   the REST API (`rpc`).
-- * The Hub's own API routes that accept `Authorization: Bearer`
--   (the ALFRED chat surface). They validate the token with Supabase Auth
--   and do not look at `client_id`.
--
-- ─── SAFETY ──────────────────────────────────────────────────────────
-- * Idempotent: an existing policy of the same name is replaced.
-- * Adds policies only. No data, table, grant or existing policy changes.
-- * CREATE POLICY takes a brief exclusive lock on each table; run it at a
--   quiet time.
-- * Tables created later do not get the policy automatically. Re-run the
--   script after adding tables.
-- * To undo, run the block at the bottom of this file.
--
-- Tested on 2026-12-31 against an in-memory Postgres with a stand-in for
-- `auth.jwt()`; not yet run against this project.

DO $$
DECLARE
  t record;
  added integer := 0;
BEGIN
  FOR t IN
    SELECT c.oid::regclass AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
    ORDER BY c.relname
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "no_oauth_client_tokens" ON %s', t.tbl);
    EXECUTE format(
      'CREATE POLICY "no_oauth_client_tokens" ON %s AS RESTRICTIVE FOR ALL TO authenticated '
      || 'USING ((SELECT auth.jwt() ->> ''client_id'') IS NULL) '
      || 'WITH CHECK ((SELECT auth.jwt() ->> ''client_id'') IS NULL)',
      t.tbl
    );
    added := added + 1;
  END LOOP;
  RAISE NOTICE 'no_oauth_client_tokens added to % tables', added;
END
$$;

-- Review: tables in public the policy could not cover (RLS is off).
SELECT c.relname AS table_without_rls
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND NOT c.relrowsecurity
ORDER BY c.relname;

-- ─── UNDO ────────────────────────────────────────────────────────────
-- DO $$
-- DECLARE t record;
-- BEGIN
--   FOR t IN
--     SELECT polrelid::regclass AS tbl FROM pg_policy WHERE polname = 'no_oauth_client_tokens'
--   LOOP
--     EXECUTE format('DROP POLICY IF EXISTS "no_oauth_client_tokens" ON %s', t.tbl);
--   END LOOP;
-- END
-- $$;
