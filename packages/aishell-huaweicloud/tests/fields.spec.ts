/**
 * Reading a response through selectors.
 *
 * ## The rules under test
 *
 * `request` carries a `fields` argument so a caller can read three values out of
 * a large listing instead of the whole document. The three behaviours that matter
 * are what a selector answers, what a bad selector does, and that the evaluator
 * cannot run code the caller wrote.
 *
 * The last is the reason this file exists at all: a path comes from the model,
 * and a filter expression (`[?(@.amount>0)]`) is a program to a JSONPath engine.
 * Measured against `jsonpath-plus` 10.4.0 with `eval: 'safe'`, a filter that
 * reaches for `require` is refused by the interpreter rather than executed —
 * which is the property the connector relies on when it passes the string along.
 */

import { describe, it, expect } from 'vitest'
import { bodyShape, extractFields } from '../src/fields.ts'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/** A body shaped like a Huawei Cloud listing. */
const doc = {
  count: 2,
  servers: [
    { name: 'web-1', addresses: [{ addr: '10.0.0.1' }], n: 1 },
    { name: 'web-2', addresses: [{ addr: '10.0.0.2' }], n: 2 },
  ],
  empty: [],
}

describe('extractFields', () => {
  it('answers a single match unwrapped and several matches as an array', () => {
    expect(extractFields(doc, ['$.count'])).toEqual([{ path: '$.count', value: 2, missing: false }])
    expect(extractFields(doc, ['$.servers[*].name'])).toEqual([
      { path: '$.servers[*].name', value: ['web-1', 'web-2'], missing: false },
    ])
  })

  it('tells a matched empty array from a path that matched nothing', () => {
    // The distinction the whole `missing` flag exists for: measured,
    // `resultType: 'value'` answers `[]` for both, so a hint driven by the value
    // alone would call a correct answer a mistake.
    const [emptyList] = extractFields(doc, ['$.empty'])
    expect(emptyList).toEqual({ path: '$.empty', value: [], missing: false })

    const [absent] = extractFields(doc, ['$.missing'])
    expect(absent).toEqual({ path: '$.missing', value: [], missing: true })
  })

  it('answers the selectors in the order they were given', () => {
    expect(extractFields(doc, ['$.servers[1].name', '$.servers[0].name'])).toEqual([
      { path: '$.servers[1].name', value: 'web-2', missing: false },
      { path: '$.servers[0].name', value: 'web-1', missing: false },
    ])
  })

  it('accepts a dotted path without the dollar', () => {
    expect(extractFields(doc, ['servers[0].name'])).toEqual([
      { path: 'servers[0].name', value: 'web-1', missing: false },
    ])
  })

  it('evaluates a filter expression', () => {
    expect(extractFields(doc, ['$.servers[?(@.n>1)].name'])).toEqual([
      { path: '$.servers[?(@.n>1)].name', value: 'web-2', missing: false },
    ])
  })

  it('refuses a selector whose syntax the engine cannot parse', () => {
    // Measured: the engine is lenient about most malformed input and answers
    // `[]` — `$.a[0`, `['a` and `$.a[*` all do. The inputs it rejects are the
    // ones with a `?` filter it cannot tokenise, which is what this pins: a
    // refusal rather than a silent `[]` for the case the engine does report.
    expect(() => extractFields(doc, ['?(@.a'])).toThrow(ToolRefusal)
  })

  it('does not run code written into a filter', () => {
    // The property the `eval: 'safe'` choice buys: measured, `process` and
    // `require` are not names the sandbox gives an expression, so a filter that
    // reaches for either throws instead of running.
    expect(() => extractFields(doc, ['$.servers[?(@.n>1 || process.exit(1))].name'])).toThrow(/process is not defined/)
    expect(() => extractFields(doc, ['$.servers[?(@.n>1 || require("fs"))].name'])).toThrow(/require is not defined/)
  })
})

describe('bodyShape', () => {
  it('lists an object\'s keys', () => {
    expect(bodyShape(doc)).toBe('top-level keys: count, servers, empty')
  })

  it('tells a top-level array apart, and says how to select from it', () => {
    expect(bodyShape([1, 2, 3])).toBe('the body is a top-level array of 3, so select from it as `$[*]`')
  })

  it('says an empty object is empty', () => {
    expect(bodyShape({})).toBe('the body is an empty object')
  })

  it('answers nothing for a scalar, which has no shape to name', () => {
    expect(bodyShape('text')).toBeUndefined()
    expect(bodyShape(42)).toBeUndefined()
    expect(bodyShape(null)).toBeUndefined()
  })
})