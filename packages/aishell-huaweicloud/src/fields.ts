/**
 * Reading only the values a caller asked for out of a response body.
 *
 * ## Why a selector rather than the whole body
 *
 * One ECS listing is hundreds of kilobytes, and a conversation that reads a few
 * of them spends its context on fields nobody looked at. A caller that knows
 * which values it needs asks for those, and the answer carries them.
 *
 * ## Why JSONPath
 *
 * Huawei Cloud's listings are arrays wherever there is a list, so the shape a
 * caller wants is `$.servers[*].name` — a set, not one field. Dotted paths still
 * work (`$.count` is a JSONPath of one member), so the syntax a caller writes is
 * either the standard one or a subset of it, never a third thing.
 *
 * ## Why `eval: 'safe'`
 *
 * A path comes from the model, and a filter expression is code to a JSONPath
 * engine that evaluates it. `'safe'` runs the expression in a sandboxed
 * interpreter that refuses `require`, `process` and any other name the
 * expression does not need. `'native'` would hand a
 * model-written string to `Function` in this process, which is the account's
 * key and every store on this machine.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/fields
 */

import { JSONPath } from 'jsonpath-plus'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/** One selector's answer. */
export interface ExtractedField {
  /** The selector, echoed so a caller can tell which answer is which. */
  readonly path: string
  /**
   * What the selector found.
   *
   * One match is unwrapped, so `$.count` answers `3` rather than `[3]`. Zero and
   * many stay arrays.
   */
  readonly value: unknown
  /**
   * Whether the selector matched nothing at all.
   *
   * **Not inferable from `value`.** A path that matched one member holding an
   * empty array and a path that matched nothing both answer `[]` — measured:
   * `$.tags` over `{ tags: [] }` and `$.missing` are indistinguishable by value
   * alone. The match count is what separates them, and it is what a caller needs
   * to tell "this list is empty" from "that field is not here".
   */
  readonly missing: boolean
}

/**
 * Extract the requested values from one response.
 *
 * @param body - the parsed response body.
 * @param paths - the selectors, in the caller's order.
 * @returns one entry per selector.
 * @throws ToolRefusal when a selector is not a syntactically valid JSONPath —
 *         guessing at what it meant would answer a question nobody asked.
 */
export function extractFields(body: unknown, paths: readonly string[]): ExtractedField[] {
  return paths.map((path) => {
    let matches: { readonly value: unknown }[]
    try {
      // `resultType: 'all'` answers one entry per match with its value, so the
      // count is known and an empty array that was matched is distinguishable
      // from a member that is absent. `resultType: 'value'` loses that: both
      // answer `[]`.
      matches = JSONPath({ path, json: body as object, resultType: 'all', eval: 'safe' }) as { readonly value: unknown }[]
    } catch (error) {
      throw new ToolRefusal(
        'UNKNOWN_OPERATION',
        `\`${path}\` is not a JSONPath this can read: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return {
      path,
      value: matches.length === 1 ? matches[0]!.value : matches.map(match => match.value),
      missing: matches.length === 0,
    }
  })
}

/**
 * What a caller whose selector missed could have meant.
 *
 * A wrong path among several correct ones is the common case, and a hint that
 * fired only when every selector missed would stay silent for it.
 *
 * **An array body gets its length, not its keys.** A top-level array has no
 * members to name, and the fact a caller needs is that the root is a list —
 * `$.items[*]` is the shape then — rather than nothing at all.
 *
 * @param body - the parsed response body.
 * @returns the keys or a shape note, and nothing when the body is a scalar.
 */
export function bodyShape(body: unknown): string | undefined {
  if (Array.isArray(body)) return `the body is a top-level array of ${body.length}, so select from it as \`$[*]\``
  if (typeof body === 'object' && body !== null) {
    const keys = Object.keys(body as Record<string, unknown>)
    return keys.length === 0 ? 'the body is an empty object' : `top-level keys: ${keys.join(', ')}`
  }
  return undefined
}