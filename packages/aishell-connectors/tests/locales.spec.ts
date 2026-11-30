/**
 * The panel's dictionaries: two languages, one key set.
 *
 * ## What can go wrong, and why a test rather than a type
 *
 * `zh` is the source of truth and `AishellPanelLocaleKey` is derived from it, so
 * `en` is typed as `Record<that union, string>` at the registration site — a
 * missing English key *is* a compile error there. What the type cannot see:
 *
 *   - a key present in `en` but not `zh` (the union is built from `zh`, so an
 *     extra English key is silently dropped from the vocabulary and a `t()` for
 *     it would never type — but the dictionary would carry dead copy);
 *   - an empty string, which renders as a blank capsule or a blank dialog label
 *     rather than throwing;
 *   - a placeholder one language interpolates and the other drops, which the
 *     framework leaves as the literal `{target}` on screen (its replace only
 *     substitutes names it is given, and a template that never had one keeps the
 *     sentence readable only in the language that did).
 *
 * Each of those reaches a person as a half-translated surface, which is exactly
 * what this dictionary exists to end.
 */

import { describe, it, expect } from 'vitest'
import { en, zh } from '../src/client/locales.ts'

/** Placeholder names a template interpolates, sorted for comparison. */
function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map(match => match[1]!).sort()
}

describe('panel dictionaries — zh and en agree', () => {
  it('serve the same key set', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('have no empty string', () => {
    // A blank label renders as an empty capsule, which looks like a bug in the
    // layout rather than a gap in the copy.
    for (const dict of [zh, en] as const) {
      for (const [key, value] of Object.entries(dict)) {
        expect(value.trim(), `key ${key} is blank`).not.toBe('')
      }
    }
  })

  it('interpolate the same placeholders', () => {
    // The framework substitutes only what a template names, so a translation
    // that drops `{target}` shows a sentence with no subject — and one that
    // invents a placeholder renders it literally.
    for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
      expect(placeholders(en[key]), `key ${key}`).toEqual(placeholders(zh[key]))
    }
  })
})