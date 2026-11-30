/**
 * GET /api/form-pdfs/[kind]/[id]
 *
 * Downloads a Hub form (intake, prospect, debrief, client feedback) as a
 * PDF, built on request from the record as it stands now. Nothing is
 * stored or emailed.
 *
 * Staff only: middleware rejects any /api request without a signed-in
 * teammate (see middleware.ts), the same gate the forms' own detail
 * routes rely on.
 */
import { NextResponse, type NextRequest } from "next/server"
import { createAdminClient } from "@/lib/supabase/server"
import { buildFormPdfDocument, isFormPdfKind } from "@/lib/pdf/form-documents"
import { pdfContentDisposition, renderFormPdf } from "@/lib/pdf/form-pdf"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(_req: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params
  if (!isFormPdfKind(kind)) {
    return NextResponse.json({ error: "Unknown form type" }, { status: 404 })
  }
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 })
  }

  try {
    const built = await buildFormPdfDocument(createAdminClient(), kind, id)
    if (!built) {
      return NextResponse.json({ error: "Form not found" }, { status: 404 })
    }
    const bytes = await renderFormPdf(built.document)
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": pdfContentDisposition(built.filename),
        "Content-Length": String(bytes.byteLength),
        // Client data: never cached by a browser, proxy or CDN.
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch (err) {
    console.error(`[form-pdfs] ${kind} PDF failed:`, err instanceof Error ? err.message : err)
    return NextResponse.json({ error: "Could not build the PDF" }, { status: 500 })
  }
}
