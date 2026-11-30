/**
 * The SSH form asks for the proof this host accepts, and only that proof.
 *
 * ## What this pins
 *
 * Every SSH host authenticates one way: a password or a private key. Nothing in
 * a cloud account's answer says which — an ECS is enumerated with no protocol
 * and no authentication method — so the person who owns the machine is the only
 * one who knows.
 *
 * The form drew a username, a key and a passphrase. A host configured for
 * password login could not be entered at all: the field it needed was not on the
 * card, so the credential it accepts could never be filed, and a route through
 * that machine could be written but never walked.
 *
 * ## Why the picker is the fix and not a fourth field
 *
 * Both fields on one card is what makes the answer ambiguous. A private key and
 * a password are alternative proofs, so the card asks which one and hides the
 * other pair. `parse` reads the same selector and drops the field it did not
 * name, so a value left over from an earlier attempt cannot be stored by
 * mistake.
 */

import { describe, it, expect } from 'vitest'
import { sshConnector } from '../src/index.ts'

/** One field a serialized schema declares, as this file reads it. */
interface FieldSpec {
  readonly key: string
  readonly description?: string | Readonly<Record<string, string>>
  readonly required: boolean
  readonly secret: boolean
  readonly choices?: readonly { readonly value: string; readonly label: string | Readonly<Record<string, string>> }[]
  readonly chooser: boolean
  readonly initial?: string
}

/**
 * The fields of one serialized schemastery object.
 *
 * **Read here rather than imported from the credential form's browser half.**
 * That file lives in another package, outside this package's `tsconfig`,
 * and importing it makes its return type `any` — a test then compiles against a
 * shape no compiler checked. This is the same walk narrowed to what the cases
 * below need, and it is what the schema format itself documents: `refs[uid]` is
 * the root object, its `dict` maps a name to a `refs` index, and that index
 * names the node carrying `meta`.
 */
function fieldsOf(schema: unknown): readonly FieldSpec[] {
  const root = schema as { uid?: unknown; refs?: Record<string, unknown> } | undefined
  const refs = root?.refs
  if (refs === undefined || typeof root?.uid !== 'number') return []
  type Node = {
    readonly type?: string
    readonly meta?: {
      readonly description?: string | Readonly<Record<string, string>>
      readonly required?: boolean
      readonly role?: string
      readonly default?: unknown
    }
    readonly list?: readonly unknown[]
    readonly value?: unknown
  }
  const nodeAt = (index: unknown): Node | undefined =>
    typeof index === 'number' ? refs[String(index)] as Node | undefined : undefined
  const rootNode = nodeAt(root.uid)
  const dict = rootNode?.type === 'object' ? (rootNode as { dict?: Record<string, unknown> }).dict : undefined
  if (dict === undefined) return []

  const fields: FieldSpec[] = []
  for (const [key, index] of Object.entries(dict)) {
    const node = nodeAt(index)
    if (node === undefined || node.type === 'object') continue
    const branches = node.type === 'union'
      ? (node.list ?? []).map(branch => nodeAt(branch)).filter((b): b is Node => b !== undefined)
      : []
    const closed = branches.length > 0 && branches.every(branch => branch.type === 'const')
    fields.push({
      key,
      ...(node.meta?.description === undefined ? {} : { description: node.meta.description }),
      required: node.meta?.required === true,
      secret: node.meta?.role === 'secret',
      ...(closed ? {
        choices: branches.map(branch => ({
          value: String(branch.value),
          label: (branch.meta?.description ?? String(branch.value)) as string | Readonly<Record<string, string>>,
        })),
      } : {}),
      chooser: node.meta?.role === 'chooser',
      ...(typeof node.meta?.default === 'string' ? { initial: node.meta.default } : {}),
    })
  }
  return fields
}

/** Which fields stay on screen when one choice is picked. */
function showingFields(
  choices: FieldSpec['choices'],
  byChoice: Readonly<Record<string, readonly string[]>> | undefined,
  picked: string | undefined,
): (key: string) => boolean {
  if (choices === undefined || byChoice === undefined) return () => true
  const hidden = byChoice[picked ?? ''] ?? []
  return (key: string) => !hidden.includes(key)
}

/** The one form this connector declares. */
const form = sshConnector.enrollment.find(entry => entry.method === 'form')

/** Its fields, as the browser half reads them. */
const fields = fieldsOf(form?.method === 'form' ? form.schema : undefined)

/** The fields the form would draw for one choice. */
function shownFor(choice: string): readonly string[] {
  const hides = form?.method === 'form' ? form.hidesWhen : undefined
  const picker = fields.find(field => field.choices !== undefined)
  const shows = showingFields(picker?.choices, hides, choice)
  // **The chooser is drawn above the fields, not among them**, so it is filtered
  // out here the way both forms filter it. A list that included it would pass on
  // a card shape no form produces.
  return fields.filter(field => !field.chooser && shows(field.key)).map(field => field.key)
}

describe('the SSH form', () => {
  it('asks how this host proves who is asking', () => {
    const picker = fields.find(field => field.choices !== undefined)
    expect(picker?.key).toBe('authentication')
    // **Each half carries two things: what `parse` reads, and what a person is
    // shown.** They are one record so the card and the parser cannot disagree
    // about what a half means, and the name is declared in both languages because
    // the card draws whichever the reader set.
    //
    // **The names say how you log in, not what the field is.** "Password" alone
    // reads as the label of the input below it; "Password login" is the choice,
    // which is why the chooser draws no heading of its own.
    expect(picker?.choices).toEqual([
      { value: 'password', label: { en: 'Password login', zh: '密码登录' } },
      { value: 'key', label: { en: 'Private key login', zh: '私钥登录' } },
    ])
    // **A chooser carries no name.** It is drawn as the question itself, so a
    // sentence above it would be a heading restating what the halves already
    // say — the explanatory copy a person does not need in order to answer.
    expect(picker?.description).toBeUndefined()
    // Structure, not a field: the card draws it above the fields.
    expect(picker?.chooser).toBe(true)
    // A password is what a person who has just been given the machine knows.
    expect(picker?.initial).toBe('password')
  })

  it('gives every field a name short enough to be the label', () => {
    // **`description` is the field's label, because it is the only member that
    // can hold a translation.** A card that drew it as the name AND as a
    // sentence under the input put the same line on screen twice, which is the
    // duplicate a form must not draw — so a name has to read as a name.
    for (const field of fields.filter(f => !f.chooser)) {
      for (const locale of ['en', 'zh'] as const) {
        const text = typeof field.description === 'string'
          ? field.description
          : field.description?.[locale]
        expect(text, `\`${field.key}\` has no ${locale} name`).toBeDefined()
        expect(text!.length, `\`${field.key}\` ${locale} name is a sentence, not a label`).toBeLessThan(16)
      }
    }
  })

  it('names every field, and every choice, in both languages', () => {
    // **A translated name travels on `description`** because `description()` only
    // takes a plain string and `Meta.description` is the one member typed to
    // accept a dictionary. A card drawn in Chinese beside English field names was
    // the defect this pins.
    const named = [
      // The chooser is the question, not a field, so it declares no name.
      ...fields.filter(field => !field.chooser).map(field => ({ what: field.key, text: field.description })),
      ...fields.flatMap(field => (field.choices ?? []).map(choice => ({
        what: `${field.key}=${choice.value}`,
        text: choice.label,
      }))),
    ]
    for (const { what, text } of named) {
      expect(typeof text === 'object' && text !== null && 'en' in text && 'zh' in text,
        `\`${what}\` is not declared in both languages`).toBe(true)
    }
  })

  it('draws an English reader English and a Chinese reader Chinese', () => {
    // The resolver is the host's, and the card hands it what the schema wrote.
    const say = (text: unknown, locale: string): string | undefined =>
      typeof text === 'string' ? text : (text as Record<string, string> | undefined)?.[locale]
    const picker = fields.find(field => field.choices !== undefined)
    // The halves are what a person reads, in their own language.
    expect(say(picker?.choices?.[0]?.label, 'zh')).toBe('密码登录')
    expect(say(picker?.choices?.[0]?.label, 'en')).toBe('Password login')
    // A field's name too, so the form is not half in English.
    const username = fields.find(field => field.key === 'username')
    expect(say(username?.description, 'zh')).toBe('用户名')
  })

  it('draws every field until the person says which proof it is', () => {
    // The picker's own value is empty on the first render, and an empty value
    // governs nothing — so the card opens showing the record in full, and the
    // choice is what narrows it.
    expect(shownFor('')).toEqual(['username', 'privateKey', 'passphrase', 'password'])
  })

  it('asks for a password, and nothing about a key, when the host takes one', () => {
    // The defect: this card never offered `password`, so a password host had no
    // way to be configured.
    expect(shownFor('password')).toEqual(['username', 'password'])
  })

  it('asks for a key and its passphrase, and nothing about a password, when the host takes one', () => {
    expect(shownFor('key')).toEqual(['username', 'privateKey', 'passphrase'])
  })
})

describe('the SSH parse reads the same choice', () => {
  // `via` says which enrollment the value came in by. This connector has one
  // form, so the arm is always the same — but the parameter is part of the
  // contract and a call without it does not typecheck.
  const parse = (value: Record<string, unknown>) => sshConnector.parse(value, 'form')

  it('files a password for a host that takes one', () => {
    const result = parse({ username: 'ops', authentication: 'password', password: 'p' })
    expect(result.ok).toBe(true)
    expect(result.ok ? result.auth : undefined).toEqual({ username: 'ops', password: 'p' })
  })

  it('files a key and its passphrase for a host that takes one', () => {
    const result = parse({ username: 'ops', authentication: 'key', privateKey: 'k', passphrase: 'pp' })
    expect(result.ok).toBe(true)
    expect(result.ok ? result.auth : undefined).toEqual({ username: 'ops', privateKey: 'k', passphrase: 'pp' })
  })

  it('drops the proof the picker did not name, even when it was filled', () => {
    // Both fields are drawn, so both arrive. Storing the leftover key beside the
    // password would put a secret nobody meant into the record.
    const result = parse({ username: 'ops', authentication: 'password', password: 'p', privateKey: 'stale' })
    expect(result.ok ? result.auth : undefined).toEqual({ username: 'ops', password: 'p' })
  })

  it('refuses the named proof when it is empty', () => {
    // The message names what the person chose, so it reads against the field
    // they were about to fill rather than against the record as a whole.
    const missing = parse({ username: 'ops', authentication: 'key' })
    expect(missing.ok).toBe(false)
    expect(missing.ok ? '' : missing.error).toMatch(/private key/)
    const noPassword = parse({ username: 'ops', authentication: 'password' })
    expect(noPassword.ok).toBe(false)
    expect(noPassword.ok ? '' : noPassword.error).toMatch(/password/)
  })

  it('still accepts a credential filed before the picker existed', () => {
    // A store already holds keys this connector wrote. Refusing an answer with
    // no selector would invalidate every one of them, and the fields it carries
    // already say which proof it is.
    const key = parse({ username: 'ops', privateKey: 'k' })
    expect(key.ok ? key.auth : undefined).toEqual({ username: 'ops', privateKey: 'k' })
    const password = parse({ username: 'ops', password: 'p' })
    expect(password.ok ? password.auth : undefined).toEqual({ username: 'ops', password: 'p' })
    expect(parse({ username: 'ops' }).ok).toBe(false)
  })
})