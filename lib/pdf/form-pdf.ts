/**
 * Printable PDF for any Hub form (intake, prospect, debrief, feedback…).
 *
 * Each form type turns its record into a `FormPdfDocument` — a title,
 * a few header facts, and sections of label / value rows, paragraphs and
 * bullet lists (see `lib/pdf/form-documents.ts`). This module lays that
 * out on US Letter pages with pdf-lib, the PDF library the project
 * already uses, so there is no new dependency and no headless browser.
 *
 * Generated on demand for the person downloading it; nothing is stored
 * or emailed.
 */

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib"

export type FormPdfValue = string | number | boolean | null | undefined | Array<string | null | undefined>

export interface FormPdfRow {
  label: string
  value: FormPdfValue
}

export interface FormPdfSection {
  heading: string
  /** Small grey line under the heading, e.g. "Internal: not for clients". */
  note?: string
  /** Label / value pairs. Rows with no value are left out. */
  rows?: FormPdfRow[]
  /** Free text, one entry per paragraph. Newlines are kept. */
  paragraphs?: Array<string | null | undefined>
  /** Bullet list. */
  items?: Array<string | null | undefined>
}

export interface FormPdfDocument {
  /** e.g. "Intake Form". Shown in the header band. */
  formName: string
  /** e.g. the client's name. The big line under the band. */
  title: string
  subtitle?: string | null
  /** Short facts printed under the title (Submitted, Status, Owner…). */
  facts?: FormPdfRow[]
  sections: FormPdfSection[]
  /** Firm name for the header band and footer. */
  firmName: string
}

// ── Page geometry (US Letter, points) ─────────────────────────────────
const PAGE_W = 612
const PAGE_H = 792
const MARGIN_X = 54
const MARGIN_TOP = 54
const MARGIN_BOTTOM = 60
const CONTENT_W = PAGE_W - MARGIN_X * 2
const LABEL_W = 168
const VALUE_X = MARGIN_X + LABEL_W + 12
const VALUE_W = PAGE_W - MARGIN_X - VALUE_X

// ── Colors (printer-friendly; olive accent from the Hub brand) ────────
const INK = rgb(0.11, 0.12, 0.1)
const MUTED = rgb(0.42, 0.44, 0.4)
const RULE = rgb(0.85, 0.86, 0.83)
const ACCENT = rgb(107 / 255, 116 / 255, 93 / 255) // #6B745D
const BAND_TEXT = rgb(1, 1, 1)

/** Turn a value into display text; `null` when there is nothing to show. */
export function formatPdfValue(value: FormPdfValue): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null
  if (Array.isArray(value)) {
    const parts = value.map((v) => (v ?? "").toString().trim()).filter(Boolean)
    return parts.length ? parts.join(", ") : null
  }
  const s = value.toString().trim()
  return s ? s : null
}

/**
 * The standard PDF fonts only cover Windows-1252. Map the usual
 * typographic characters to plain equivalents and replace anything else
 * the font cannot draw, instead of letting pdf-lib throw on an emoji or
 * a non-Latin name and fail the whole download.
 */
function makeSanitizer(font: PDFFont): (text: string) => string {
  const supported = new Set(font.getCharacterSet())
  const map: Record<string, string> = {
    "‘": "'", "’": "'", "‚": "'", "‛": "'",
    "“": '"', "”": '"', "„": '"', "‟": '"',
    "–": "-", "—": "-", "―": "-", "−": "-",
    "…": "...", "•": "-", " ": " ", " ": " ", " ": " ",
    "→": "->", "←": "<-", "≤": "<=", "≥": ">=",
    "✓": "x", "✔": "x", "›": ">", "‹": "<",
    "\t": "    ",
  }
  return (text: string) => {
    let out = ""
    for (const ch of text.normalize("NFC")) {
      if (ch === "\n") {
        out += ch
        continue
      }
      const mapped = map[ch]
      if (mapped !== undefined) {
        out += mapped
        continue
      }
      const cp = ch.codePointAt(0) ?? 0
      if (supported.has(cp)) {
        out += ch
        continue
      }
      // Try the character without accents (é -> e) before giving up.
      const base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "")
      if (base && [...base].every((c) => supported.has(c.codePointAt(0) ?? 0))) {
        out += base
      } else if (cp > 0x1f) {
        out += "?"
      }
    }
    return out
  }
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!paragraph.trim()) {
      lines.push("")
      continue
    }
    let line = ""
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate
        continue
      }
      if (line) lines.push(line)
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        line = word
        continue
      }
      // A single word wider than the column (a long URL): hard-break it.
      let chunk = ""
      for (const ch of word) {
        if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth && chunk) {
          lines.push(chunk)
          chunk = ch
        } else {
          chunk += ch
        }
      }
      line = chunk
    }
    if (line) lines.push(line)
  }
  // Drop leading / trailing blank lines.
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  return lines
}

export async function renderFormPdf(doc: FormPdfDocument, now: Date = new Date()): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.setTitle(`${doc.formName} - ${doc.title}`)
  pdf.setCreator(`${doc.firmName} Hub`)
  pdf.setProducer(`${doc.firmName} Hub`)
  pdf.setCreationDate(now)

  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const clean = makeSanitizer(regular)

  let page: PDFPage = pdf.addPage([PAGE_W, PAGE_H])
  let y = PAGE_H - MARGIN_TOP

  const newPage = () => {
    page = pdf.addPage([PAGE_W, PAGE_H])
    y = PAGE_H - MARGIN_TOP
  }
  /** Start a new page when `height` more points will not fit. */
  const ensure = (height: number) => {
    if (y - height < MARGIN_BOTTOM) newPage()
  }
  const text = (s: string, x: number, size: number, font: PDFFont, color = INK) => {
    page.drawText(s, { x, y, size, font, color })
  }

  // ── Header band ─────────────────────────────────────────────────────
  const bandH = 30
  page.drawRectangle({ x: 0, y: PAGE_H - bandH, width: PAGE_W, height: bandH, color: ACCENT })
  page.drawText(clean(doc.firmName.toUpperCase()), {
    x: MARGIN_X,
    y: PAGE_H - bandH + 11,
    size: 9,
    font: bold,
    color: BAND_TEXT,
  })
  const formLabel = clean(doc.formName.toUpperCase())
  page.drawText(formLabel, {
    x: PAGE_W - MARGIN_X - bold.widthOfTextAtSize(formLabel, 9),
    y: PAGE_H - bandH + 11,
    size: 9,
    font: bold,
    color: BAND_TEXT,
  })
  y = PAGE_H - bandH - 34

  // ── Title + subtitle ───────────────────────────────────────────────
  for (const line of wrap(clean(doc.title || doc.formName), bold, 20, CONTENT_W)) {
    ensure(24)
    text(line, MARGIN_X, 20, bold)
    y -= 24
  }
  if (doc.subtitle) {
    for (const line of wrap(clean(doc.subtitle), regular, 10.5, CONTENT_W)) {
      ensure(14)
      text(line, MARGIN_X, 10.5, regular, MUTED)
      y -= 14
    }
  }
  y -= 4

  // ── Label / value rows (shared by facts and sections) ───────────────
  const drawRows = (rows: FormPdfRow[], size: number) => {
    for (const row of rows) {
      const value = formatPdfValue(row.value)
      if (value === null) continue
      const labelLines = wrap(clean(row.label), bold, size, LABEL_W)
      const valueLines = wrap(clean(value), regular, size, VALUE_W)
      const lineH = size + 4
      const rowLines = Math.max(labelLines.length, valueLines.length, 1)
      // Keep short rows together; long ones may break across pages.
      ensure(Math.min(rowLines, 4) * lineH + 4)
      for (let i = 0; i < rowLines; i++) {
        if (i > 0) ensure(lineH)
        if (labelLines[i]) text(labelLines[i], MARGIN_X, size, bold, MUTED)
        if (valueLines[i]) text(valueLines[i], VALUE_X, size, regular)
        y -= lineH
      }
      y -= 3
    }
  }

  if (doc.facts?.length) {
    drawRows(doc.facts, 9.5)
  }

  // ── Sections ────────────────────────────────────────────────────────
  for (const section of doc.sections) {
    const rows = (section.rows ?? []).filter((r) => formatPdfValue(r.value) !== null)
    const paragraphs = (section.paragraphs ?? []).map((p) => (p ?? "").trim()).filter(Boolean)
    const items = (section.items ?? []).map((p) => (p ?? "").trim()).filter(Boolean)
    if (!rows.length && !paragraphs.length && !items.length) continue

    y -= 10
    ensure(48) // heading + rule + at least one line
    text(clean(section.heading), MARGIN_X, 12, bold, ACCENT)
    y -= 6
    page.drawLine({
      start: { x: MARGIN_X, y },
      end: { x: PAGE_W - MARGIN_X, y },
      thickness: 0.75,
      color: RULE,
    })
    y -= 14
    if (section.note) {
      for (const line of wrap(clean(section.note), regular, 8.5, CONTENT_W)) {
        ensure(12)
        text(line, MARGIN_X, 8.5, regular, MUTED)
        y -= 12
      }
      y -= 2
    }

    drawRows(rows, 10)

    for (const paragraph of paragraphs) {
      for (const line of wrap(clean(paragraph), regular, 10, CONTENT_W)) {
        ensure(14)
        if (line) text(line, MARGIN_X, 10, regular)
        y -= 14
      }
      y -= 6
    }

    for (const item of items) {
      const lines = wrap(clean(item), regular, 10, CONTENT_W - 14)
      ensure(Math.min(lines.length, 3) * 14)
      lines.forEach((line, i) => {
        if (i > 0) ensure(14)
        if (i === 0) text("-", MARGIN_X + 2, 10, bold, ACCENT)
        text(line, MARGIN_X + 14, 10, regular)
        y -= 14
      })
      y -= 2
    }
  }

  // ── Footer on every page ────────────────────────────────────────────
  const pages = pdf.getPages()
  const stamp = now.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: "America/New_York",
  })
  const left = clean(`${doc.firmName} - Confidential - Downloaded ${stamp}`)
  pages.forEach((p, i) => {
    p.drawLine({
      start: { x: MARGIN_X, y: MARGIN_BOTTOM - 22 },
      end: { x: PAGE_W - MARGIN_X, y: MARGIN_BOTTOM - 22 },
      thickness: 0.5,
      color: RULE,
    })
    p.drawText(left, { x: MARGIN_X, y: MARGIN_BOTTOM - 36, size: 8, font: regular, color: MUTED })
    const right = `Page ${i + 1} of ${pages.length}`
    p.drawText(right, {
      x: PAGE_W - MARGIN_X - regular.widthOfTextAtSize(right, 8),
      y: MARGIN_BOTTOM - 36,
      size: 8,
      font: regular,
      color: MUTED,
    })
  })

  return pdf.save()
}

/** `Content-Disposition` value for a download, safe for any name. */
export function pdfContentDisposition(filename: string): string {
  const base = filename.replace(/[\r\n"\\/]+/g, " ").replace(/\s+/g, " ").trim() || "form.pdf"
  const ascii = base.normalize("NFD").replace(/[^\x20-\x7e]/g, "").trim() || "form.pdf"
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`
}
