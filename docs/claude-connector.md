# Claude connector for the Hub

The Hub has a connector endpoint at `/api/mcp` that lets Claude look things up in the Hub for a signed-in team member. Version 1 is read-only. It is **off** until the steps under "Switching it on" are done.

## What Claude can and cannot do through it

| Tool | What it returns |
|---|---|
| `hub_status` | Who is signed in, when clients and work were last synced from Karbon, and whether Karbon's change feed is healthy |
| `search_clients` | People and businesses matching a name, email address or client identifier |
| `get_client` | One client's record: names, contact type, emails, phones, addresses, owner and manager keys, Ignition and ProConnect identifiers, linked people or businesses, open work |
| `search_work_items` | Work items filtered by words, client, assignee, stage, workflow step, work type and due date, paged |
| `get_work_item` | One work item, with the headers (not the text) of recent Karbon notes |
| `summarize_work` | Counts of work items by stage, workflow step, work type, assignee or client, with the number overdue |

It cannot:

- change anything in the Hub or in Karbon. Every tool runs `SELECT` only, and the endpoint makes no call to Karbon;
- return tax ID numbers, dates of birth, driver's licence or passport numbers, fee amounts, custom fields or the text of notes. These columns are not in the lists in `lib/mcp/columns.ts`, and that file is the access control;
- return work that was deleted in Karbon.

Any active team member who connects sees every client and every work item, the same as in the Hub itself. Karbon's per-person permissions do not apply.

## How sign-in works

Supabase Auth acts as the OAuth server, so people sign in with their existing Hub login and no new password store is involved.

1. Claude calls `/api/mcp` with no token and gets a 401 that points to `/.well-known/oauth-protected-resource/api/mcp`, which names this project's Supabase Auth server.
2. Claude sends the person's browser to Supabase, which sends it to the Hub's `/oauth/consent` page. A signed-out person is sent to `/login` first and brought back, whether they sign in with a password or with Microsoft (`lib/mcp/consent-return.ts` explains how the Microsoft round trip finds its way back).
3. The page checks the person is an active team member and the application is one the firm approved, then shows what is being asked. Allow or Cancel is posted to `/api/oauth/decision`.
4. Supabase issues the token to Claude. The Hub never sees or stores it.
5. On every call, `/api/mcp` checks the token's signature and expiry, that it was issued to an approved application, and that the person is still an active team member.

## Switching it on

Do these in order. Steps 1 to 4 are done once by an owner.

1. **Run `scripts/441_restrict_oauth_client_tokens.sql`** in the Supabase SQL editor (recommended; see "Why step 1 matters").
2. **Supabase > Authentication > OAuth Server.** Enable it. Set the authorization path to `/oauth/consent`. Leave dynamic client registration **off**. Under Authentication > URL Configuration, confirm the Site URL is the address staff use to open the Hub; the consent page is served from that address.
3. **Supabase > Authentication > OAuth Apps > Add a new client.** Name: `Claude`. Redirect URI: `https://claude.ai/api/mcp/auth_callback`. Client type: Public. Copy the Client ID.
4. **Vercel > Environment Variables.** Add `HUB_MCP_OAUTH_CLIENT_IDS` with that Client ID, for Production, on each Vercel project that serves the Hub. Redeploy.
5. **Claude > Organization settings > Connectors > Add > Custom > Web.** Server URL: the Hub's address followed by `/api/mcp`. Under OAuth client choose "Your own OAuth client" and paste the Client ID. Leave the secret empty. Add.
6. **Each team member:** Customize > Connectors > Motta Hub > Connect, sign in to the Hub, choose Allow.

Optional settings: `HUB_MCP_PUBLIC_URL` (the Hub's public origin, if it ever differs from the address requests arrive on) and `HUB_MCP_ALLOWED_REDIRECT_HOSTS` (defaults to `claude.ai,claude.com`).

## Switching it off

- Remove `HUB_MCP_OAUTH_CLIENT_IDS` in Vercel and redeploy. The endpoint then answers 503 and the consent page approves nothing.
- To cut off tokens already issued, delete the client under Supabase > Authentication > OAuth Apps.
- One person can disconnect from Claude's connector settings.

## Why step 1 matters

A token from Supabase's OAuth server is an ordinary Supabase token for the team member, plus a `client_id` claim. Supabase's own documentation says it has the same database access as a browser session. The connector does not use it that way: it checks the token and then reads through its own column lists. But the token is held outside the Hub, and if it leaked it would work against the project's REST API directly.

`scripts/441_restrict_oauth_client_tokens.sql` adds a restrictive row-level-security policy to every RLS-enabled table in `public` so that a token carrying `client_id` reads and writes nothing there. Browser sessions and the service key are unaffected. The script lists what it does not cover.

Two further controls limit who can obtain such a token at all: dynamic client registration stays off, and the consent page refuses any application whose id is not in `HUB_MCP_OAUTH_CLIENT_IDS`.

## Watching it

Each tool call writes one line to the Vercel logs under the context `mcp`: the tool, the team member's id, whether it succeeded and how long it took. Arguments and results are never logged. Refused sign-ins are logged with the reason and nothing else.

## Checking it

```
npx tsx scripts/440-hub-mcp-check.ts
```

Runs offline against stand-ins: configuration, every sign-in refusal, the text-to-query helpers, the column lists, the protocol messages, each tool against a recording fake database, and a scan of the tool file for write calls.

## Adding a tool

Add an entry to `TOOLS` in `lib/mcp/tools.ts` with a JSON Schema for the client and a zod schema enforcing the same shape. Take columns only from `lib/mcp/columns.ts`. Keep version 1 read-only: a tool that changes Karbon or the Hub needs its own confirmation design and review before it is added. Extend the check script.

## Files

| File | Purpose |
|---|---|
| `app/api/mcp/route.ts` | The endpoint: origin check, sign-in check, request limits |
| `lib/mcp/auth.ts`, `lib/mcp/supabase-deps.ts` | Who is allowed through, and the live checks behind it |
| `lib/mcp/server.ts` | The protocol (stateless Streamable HTTP, 2025-11-25) |
| `lib/mcp/tools.ts`, `lib/mcp/query-helpers.ts` | The tools and the helpers that make typed text safe to query with |
| `lib/mcp/columns.ts` | The columns the connector may read |
| `lib/mcp/config.ts` | Environment settings and the discovery document |
| `lib/mcp/consent.ts`, `app/oauth/consent/page.tsx`, `app/api/oauth/decision/route.ts` | The Allow or Cancel step |
| `lib/mcp/consent-return.ts`, `app/login/page.tsx`, `app/auth/callback/route.ts` | Returning to the consent page after a Microsoft sign-in |
| `app/.well-known/oauth-protected-resource/` | The discovery document |
| `middleware.ts` | Lets `/api/mcp` reach its own sign-in check; sends signed-out visitors to `/oauth/consent` through `/login` |
