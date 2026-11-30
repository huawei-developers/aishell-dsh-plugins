/**
 * The configuration page's copy of the field reader, and the row that offers it.
 *
 * ## Why this file exists beside `enrollment-form.spec.ts`
 *
 * The browser half of this framework cannot import the browser half of
 * `aishell-credentials` — the two packages meet only through the Cordis
 * waterfall — so `fieldsOf` and the picker's hiding rule live in two places, and
 * a defect in either shows up only in the surface that package owns. The
 * conversation card's copy is covered by `enrollment-form.spec.ts`; this covers
 * the configuration dialog's.
 *
 * ## The rule both copies implement
 *
 * A union of constants is a closed set the form draws as a picker, and a choice
 * can hide the fields it makes unnecessary. A host that accepts a private key or
 * a password states which through one such field, so the dialog — like the card —
 * asks for one pair and not both.
 */

import { describe, it, expect } from 'vitest'
import { draftComplete, editableBy, fieldsOf, issuableBy, resourceFormOf, showingFields, STORED_HINT } from '../src/client/CredentialFields.tsx'
import type { ConnectorRow } from '../src/client/api.ts'

/** A serialized schema shaped the way `schemastery` emits one. */
const schema = {
  uid: 9,
  refs: {
    '1': { type: 'string', meta: { required: true, description: 'User to log in as.' } },
    '2': { type: 'const', meta: { description: '密码' }, value: 'password' },
    '3': { type: 'const', meta: { description: '私钥' }, value: 'key' },
    // A chooser, as a connector declares one: the form draws it above the fields.
    '4': { type: 'union', meta: { required: true, role: 'chooser' }, list: [2, 3] },
    '5': { type: 'string', meta: { role: 'secret' } },
    '6': { type: 'string', meta: { role: 'secret' } },
    '9': {
      type: 'object',
      meta: {},
      dict: { username: 1, authentication: 4, privateKey: 5, password: 6 },
    },
  },
} as const

/** What each choice hides, as the SSH connector declares it. */
const hidesWhen = { password: ['privateKey'], key: ['password'] }

/** The field keys this schema would draw for one picker value. */
function shownFor(picked: string): readonly string[] {
  const fields = fieldsOf(schema)
  const picker = fields.find(field => field.choices !== undefined)
  const shows = showingFields(picker?.choices, hidesWhen, picked)
  // **The chooser is drawn above the fields, not among them**, so it is filtered
  // out here the way the form filters it — a list that kept it would pass on a
  // shape no surface produces.
  return fields.filter(field => !field.chooser && shows(field.key)).map(field => field.key)
}

describe('the configuration page reads a picker', () => {
  it('finds a closed set of constants as choices', () => {
    const picker = fieldsOf(schema).find(field => field.choices !== undefined)
    expect(picker?.key).toBe('authentication')
    // A choice carries the value and the word, so the chooser never shows `key`
    // where a person is reading.
    expect(picker?.choices).toEqual([
      { value: 'password', label: '密码' },
      { value: 'key', label: '私钥' },
    ])
  })

  it('leaves the choices key absent on a union that is not a closed set', () => {
    // `exactOptionalPropertyTypes` separates an absent key from one holding
    // `undefined`, and the form's own branch is `choices === undefined`. A key
    // that were present and undefined would draw a picker with no options.
    const open = {
      // The root's own node is `refs[uid]`, and it has to be the object.
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { value: 3 } },
        '2': { type: 'string', meta: {} },
        '3': { type: 'union', meta: {}, list: [2] },
      },
    }
    const field = fieldsOf(open)[0]
    expect(field).toBeDefined()
    expect(field !== undefined && 'choices' in field).toBe(false)
    // The branch the form reads: a union with no closed set is free text.
    expect(field?.choices).toBeUndefined()
  })

  it('falls back to the value when a branch declared no name', () => {
    // A connector that gave its constants no `description` still gets a
    // working chooser: the value is the label, which is worse to read but never
    // blank.
    const unnamed = {
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { pick: 3 } },
        '2': { type: 'const', meta: {}, value: 'a' },
        '3': { type: 'union', meta: {}, list: [2] },
      },
    }
    expect(fieldsOf(unnamed)[0]?.choices).toEqual([{ value: 'a', label: 'a' }])
  })

  it('hides the pair a password choice makes unnecessary', () => {
    expect(shownFor('password')).toEqual(['username', 'password'])
  })

  it('hides the field a key choice makes unnecessary', () => {
    expect(shownFor('key')).toEqual(['username', 'privateKey'])
  })

  it('shows every field while nothing is chosen', () => {
    expect(shownFor('')).toEqual(['username', 'privateKey', 'password'])
  })
})

describe('the configuration page decides when Save may be pressed', () => {
  it('ignores a required field the picker hid', () => {
    // The key and the password are both optional in the schema, so this case
    // is about the rule rather than the fields: a required field a choice hides
    // must not keep Save dead.
    const withRequiredPair = {
      // The root's own node is `refs[uid]`, and it has to be the object.
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { authentication: 2, privateKey: 3, password: 4 } },
        '2': { type: 'union', meta: { required: true }, list: [5, 6] },
        '3': { type: 'string', meta: { required: true, role: 'secret' } },
        '4': { type: 'string', meta: { required: true, role: 'secret' } },
        '5': { type: 'const', meta: {}, value: 'password' },
        '6': { type: 'const', meta: {}, value: 'key' },
        '7': { type: 'const', meta: {}, value: 'unused' },
      },
    }
    // Choosing a password leaves the required private key hidden, so a draft
    // carrying only the password is complete.
    expect(draftComplete(withRequiredPair, { authentication: 'password', password: 'p' },
      { password: ['privateKey'], key: ['password'] })).toBe(true)
    // The same draft with nothing typed where it counts is not.
    expect(draftComplete(withRequiredPair, { authentication: 'password' },
      { password: ['privateKey'], key: ['password'] })).toBe(false)
  })

  it('requires every field when no hiding rule was declared', () => {
    expect(draftComplete(schema, { username: 'ops', authentication: 'key' })).toBe(true)
    expect(draftComplete(schema, {})).toBe(false)
  })
})

describe('which resources offer the obtain control', () => {
  /** One connector that mints a credential for a kind, as the list answers it. */
  const issuer = (kind: string): ConnectorRow => ({
    id: `issuer#${kind}`,
    roles: ['transport'],
    enrollment: [{ method: 'issued', kind }],
  } as never)

  it('offers it only where the connector mints for that kind', () => {
    // **The kind is the whole decision.** A row that asked "does any connector
    // declare `issued`" offered the control for every resource without a protocol,
    // and pressing it answered that the account issues for a cluster and this is
    // not one — a control that could only fail.
    expect(issuableBy({ kind: 'cloud-cluster' }, [issuer('cloud-cluster')])).toBe(true)
    expect(issuableBy({ kind: 'pod' }, [issuer('cloud-cluster')])).toBe(false)
  })

  it('offers nothing when no connector mints anything', () => {
    expect(issuableBy({ kind: 'cloud-cluster' }, [])).toBe(false)
    expect(issuableBy({ kind: 'pod' }, [{ id: 'cloud', roles: ['target'], enrollment: [{ method: 'form', schema: {} }] } as never]))
      .toBe(false)
  })

  it('never offers it for a resource that has a protocol', () => {
    // A protocol means a person types the credential into the owner's form; an
    // obtain control beside it would be a second door to the same credential.
    expect(issuableBy({ kind: 'cloud-cluster', protocol: 'redis' }, [issuer('cloud-cluster')])).toBe(false)
  })
})

describe('which visited resources offer a credential dialog', () => {
  /** Only the members the resolution reads. */
  const connectors: readonly ConnectorRow[] = [
    {
      id: 'ssh#1',
      protocol: 'ssh',
      enrollment: [{ method: 'form', schema, hidesWhen }],
    },
    {
      id: 'mysql#1',
      protocol: 'mysql',
      enrollment: [{ method: 'form', schema: { uid: 1, refs: {} } }],
    },
    {
      id: 'cloud#1',
      kind: 'cloud',
      roles: ['target', 'transport'],
      connectFor: ['cloud-cluster'],
      enrollment: [{ method: 'issued' }],
    } as unknown as ConnectorRow,
  ]

  it('finds the form by the resource protocol', () => {
    const form = resourceFormOf({ protocol: 'ssh' }, connectors)
    expect(form?.hidesWhen).toEqual(hidesWhen)
  })

  it('offers nothing for a protocol no connector declares', () => {
    expect(resourceFormOf({ protocol: 'postgres' }, connectors)).toBeUndefined()
  })

  it('offers the dialog exactly where a connector declares that protocol and a form', () => {
    // The row's condition and the dialog's resolver are the same fact, so a
    // button that appeared where no form exists would open an empty dialog.
    expect(editableBy({ protocol: 'ssh' }, connectors)).toBe(true)
    expect(editableBy({ protocol: 'postgres' }, connectors)).toBe(false)
    // A cluster: its credential is issued, so the row draws obtain instead.
    expect(editableBy({}, connectors)).toBe(false)
    // A transport that declares a protocol but collects nothing offers nothing
    // to fill in, and a row must not open a dialog with no fields.
    expect(editableBy({ protocol: 'tcp' }, [
      { id: 'tcp#1', protocol: 'tcp', enrollment: [{ method: 'none' }] },
    ])).toBe(false)
  })

  it('offers nothing for a resource with no protocol, which its system issues', () => {
    // A cluster: the row draws the obtain control instead, because a form would
    // have no fields for it.
    expect(resourceFormOf({}, connectors)).toBeUndefined()
  })
})

describe('the hint inside a credential field', () => {
  it('is one mask for every field, carrying no name of any', () => {
    // **The stored value is unreadable for every field, secret or not**, so the
    // hint cannot be the value. It must not be the row's summary either: that
    // sentence already shows once under the title, and repeating it inside the
    // first field made the access key read as the account name. Measured: a
    // Huawei Cloud row drew `hvc_gaoyusheng` — its probe's account name — in the
    // Access Key input while the same text stood above it.
    expect(STORED_HINT).toBe('••••••••')
    // No field's name can be read out of it, which is what the previous shape got
    // wrong by handing the non-secret field the row's text.
    expect(STORED_HINT).not.toMatch(/[A-Za-z0-9]/u)
  })
})