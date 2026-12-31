/**
 * /oauth/consent — where a team member allows Claude to use the Hub.
 *
 * Supabase Auth sends the browser here, with an `authorization_id`, when
 * Claude starts a sign-in for the Hub connector. The page confirms who is
 * signed in, shows what is being asked, and posts Allow or Cancel to
 * /api/oauth/decision. All checks live in lib/mcp/consent.ts and are run
 * again by the decision route.
 *
 * A signed-out visitor never reaches this component: middleware.ts sends
 * them to /login and brings them back here afterwards.
 */

import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { CONSENT_PROBLEM_TEXT, loadConsentContext } from "@/lib/mcp/consent"

export const metadata: Metadata = {
  title: "Connect Claude | Motta Hub",
  robots: { index: false, follow: false },
}

export const dynamic = "force-dynamic"

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string | string[]; cancelled?: string | string[] }>
}) {
  const params = await searchParams

  if (params.cancelled !== undefined) {
    return (
      <Shell>
        <CardHeader>
          <CardTitle>Not connected</CardTitle>
          <CardDescription>Nothing was shared. You can close this tab.</CardDescription>
        </CardHeader>
      </Shell>
    )
  }

  const { context } = await loadConsentContext(params.authorization_id)

  if (!context.ok) {
    const text = CONSENT_PROBLEM_TEXT[context.problem]
    return (
      <Shell>
        <CardHeader>
          <CardTitle>{text.title}</CardTitle>
          <CardDescription>{text.detail}</CardDescription>
        </CardHeader>
        {context.staff ? (
          <CardContent>
            <p className="text-sm text-muted-foreground">Signed in as {context.staff.email}.</p>
          </CardContent>
        ) : null}
      </Shell>
    )
  }

  // Approved on an earlier occasion: Supabase needs no new answer, and the
  // address was checked against the allowed hosts in loadConsentContext.
  if (context.alreadyApprovedRedirect) redirect(context.alreadyApprovedRedirect)

  return (
    <Shell>
      <CardHeader>
        <CardTitle>Connect Claude to the Motta Hub</CardTitle>
        <CardDescription>
          {context.clientName} is asking to look things up in the Hub for you
          {context.redirectHost ? `, and will return you to ${context.redirectHost}` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p>
          Signed in as <span className="font-medium">{context.staff.fullName || context.staff.email}</span>{" "}
          <span className="text-muted-foreground">({context.staff.email})</span>
        </p>
        <div>
          <p className="font-medium">Claude will be able to</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
            <li>find clients and read their contact details</li>
            <li>list and count Karbon work items, with stages, assignees and due dates</li>
            <li>see how recently the Hub was synced with Karbon</li>
          </ul>
        </div>
        <div>
          <p className="font-medium">Claude will not be able to</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
            <li>change anything in the Hub or in Karbon</li>
            <li>see tax ID numbers, dates of birth, fees or the text of notes</li>
          </ul>
        </div>
        <p className="text-muted-foreground">
          Only allow this if you started it yourself from Claude. You can disconnect at any time from Claude&apos;s
          connector settings.
        </p>
      </CardContent>
      <CardFooter>
        <form action="/api/oauth/decision" method="POST" className="flex w-full gap-3">
          <input type="hidden" name="authorization_id" value={context.authorizationId} />
          <Button type="submit" name="decision" value="deny" variant="outline" className="flex-1">
            Cancel
          </Button>
          <Button type="submit" name="decision" value="approve" className="flex-1">
            Allow
          </Button>
        </form>
      </CardFooter>
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4 py-16">
      <Card className="w-full max-w-md">{children}</Card>
    </main>
  )
}
