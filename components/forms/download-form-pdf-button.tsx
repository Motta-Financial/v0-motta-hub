"use client"

/**
 * "Download PDF" for any Hub form. A plain link to the PDF route, so the
 * browser handles the download (and the user's session cookie is sent).
 */
import { FileDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { FormPdfKind } from "@/lib/pdf/form-documents"

interface Props {
  kind: FormPdfKind
  id: string | null | undefined
  /** Icon-only, for dense rows. */
  iconOnly?: boolean
  size?: "sm" | "default" | "icon"
  variant?: "outline" | "ghost" | "secondary"
  className?: string
}

export function formPdfUrl(kind: FormPdfKind, id: string): string {
  return `/api/form-pdfs/${kind}/${encodeURIComponent(id)}`
}

export function DownloadFormPdfButton({ kind, id, iconOnly, size = "sm", variant = "outline", className }: Props) {
  if (!id) return null
  return (
    <Button asChild variant={variant} size={size} className={className} title="Download as PDF">
      <a
        href={formPdfUrl(kind, id)}
        download
        onClick={(e) => e.stopPropagation()}
        aria-label="Download as PDF"
      >
        <FileDown className={iconOnly ? "h-4 w-4" : "mr-1.5 h-4 w-4"} />
        {iconOnly ? null : "Download PDF"}
      </a>
    </Button>
  )
}
