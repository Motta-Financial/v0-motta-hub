/**
 * Split rows into groups that carry exactly the same set of columns.
 *
 * Why: the Karbon mappers leave a column OUT of a row when the Karbon
 * payload could not have supplied it (see `dropUnsentOrganizationColumns`
 * and the fee columns in `work-item.ts`), so that a list-shaped sync does
 * not overwrite stored values. That only works if every row in one upsert
 * has the same columns. supabase-js sends a bulk upsert with `columns=` set
 * to the UNION of all rows' keys, and PostgREST fills a key a row lacks
 * with NULL — so one detail-shaped row in a batch would make every
 * list-shaped row beside it write NULL to the detail-only columns.
 *
 * Upserting each shape separately keeps "column absent" meaning "leave it
 * alone". A batch is normally one shape; it is mixed only when some detail
 * fetches in it failed and fell back to the list payload.
 */
export function groupRowsByShape<T extends Record<string, unknown>>(rows: T[]): T[][] {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const signature = Object.keys(row).sort().join("\u0000")
    const group = groups.get(signature)
    if (group) group.push(row)
    else groups.set(signature, [row])
  }
  return [...groups.values()]
}
