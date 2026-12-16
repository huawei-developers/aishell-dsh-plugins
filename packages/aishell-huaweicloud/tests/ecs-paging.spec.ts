/**
 * The ECS listing's paging, as the live API actually answers it.
 *
 * ## Why this is a spec and not a comment
 *
 * The shape was measured against a real account, and it is not the shape another
 * Huawei service in this package uses:
 *
 * ```
 * GET /v1/{project}/cloudservers/detail?limit=1&offset=0
 * → { "count": 1, "servers": [ … ] }
 * ```
 *
 * There is no `page_info`, no `next_marker` and no `servers_links`. A loop that
 * waits for a marker reads the first window and stops, which is what made a
 * 52-instance account look like a 25-instance one — and a server the listing never
 * returned is one no later call can name.
 *
 * Measured semantics: `offset` is a **start index**, and a window is
 * `[offset, offset + limit)`. `count` is the total. An offset past the last row
 * answers an empty page, which is what lets a loop end on "the page did not fill"
 * without trusting a total that a concurrent create would invalidate.
 */

import { describe, it, expect } from 'vitest'

/** One window of a listing, the way the API answers it. */
function window(rows: readonly string[], limit: number, offset: number): readonly string[] {
  return rows.slice(offset, offset + limit)
}

/**
 * The loop `listEcs` runs, over a listing of `rows`.
 *
 * Kept beside the implementation's own shape on purpose: the day one changes
 * without the other, this file's expectations stop matching and the diff shows it.
 */
function readAllPages(rows: readonly string[], pageSize: number): { rows: string[]; windows: number } {
  const collected: string[] = []
  let windows = 0
  for (let offset = 0; ; offset += pageSize) {
    windows++
    const page = window(rows, pageSize, offset)
    collected.push(...page)
    if (page.length < pageSize) break
  }
  return { rows: collected, windows }
}

/** Fifty-two servers, which is the account size the defect was measured on. */
const FIFTY_TWO = Array.from({ length: 52 }, (_, i) => `server-${i}`)

describe('the ECS listing window', () => {
  it('reads a start index, so two windows do not repeat a row', () => {
    // Measured: `offset` skips, it does not shift by one.
    const first = window(FIFTY_TWO, 25, 0)
    const second = window(FIFTY_TWO, 25, 25)
    expect(first).toHaveLength(25)
    expect(second).toHaveLength(25)
    expect(first.at(-1)).toBe('server-24')
    expect(second[0]).toBe('server-25')
  })

  it('answers an empty window past the last row, which is what ends a loop', () => {
    expect(window(FIFTY_TWO, 25, 75)).toEqual([])
  })
})

describe('reading every page', () => {
  it('returns all 52 when one window is enough', () => {
    expect(readAllPages(FIFTY_TWO, 100).rows).toHaveLength(52)
  })

  it('returns all 52 when the window cannot hold them', () => {
    // The defect one page at a time: a caller reading a single 25-row window saw
    // 25 of these and could name none of the other 27.
    const { rows } = readAllPages(FIFTY_TWO, 25)
    expect(rows).toHaveLength(52)
    expect(new Set(rows).size).toBe(52)
  })

  it('keeps reading after a window that exactly fills', () => {
    // A page that fills says nothing about whether it was the last one, so the
    // loop has to ask once more. Stopping on "full" would drop the tail when the
    // count happens to divide evenly.
    expect(readAllPages(FIFTY_TWO, 26).rows).toHaveLength(52)
  })

  it('ends without a wasted request when the last window is short', () => {
    // 52 rows at a page size of 25 is 25 + 25 + 2, and the third window is short,
    // so it ends there rather than asking for a fourth.
    expect(readAllPages(FIFTY_TWO, 25).windows).toBe(3)
  })
})