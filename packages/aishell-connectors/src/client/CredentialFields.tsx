/**
 * A schema a connector declared, drawn as a form.
 *
 * ## Why this is not `aishell-credentials`' `SchemaFields`
 *
 * That one is the same idea and it is not importable from here: the two packages
 * do not depend on each other — the credential *form's* browser half and this
 * framework's browser half meet only through the Cordis waterfall — and adding an
 * import would make the framework depend on the UI it delegates to.
 *
 * What is copied is `fieldsOf`, which is a pure function over a serialized
 * schemastery document: no framework, no state, no policy. A defect in it shows
 * up in both places at once, which is the cost of the decoupling; the alternative
 * is a shared package for one function.
 *
 * ## What is not copied
 *
 * `aishell-credentials`' card is styled for the conversation composer and carries
 * the AK/SK card's measurements. This one is drawn inside a configuration dialog,
 * so it takes the dialog's own spacing and the design system's field tokens.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/CredentialFields
 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectorRow } from './api.ts'
import C from './environments.module.css'

/**
 * A schema's text.
 *
 * **`description()` takes a plain string, so a translated name goes through
 * `extra`** — the library's documented channel for metadata a form renderer
 * consumes. Its type there is `Meta.description`, which is `string | Dict<string>`;
 * a connector writes `{ en, zh }`, which is exactly the host's `LocalizedText`,
 * so the form hands it to `resolveText` unchanged.
 *
 * `Readonly<Record<string, string>>` is the honest reading of `Dict<string>`:
 * the keys are language tags and the values are what a person reads.
 */
export type DeclaredText = string | Readonly<Record<string, string>> | undefined

/** One choice a closed set offers, with the name a person reads. */
export interface FieldChoice {
  /** What the form stores when this choice is picked. */
  readonly value: string
  /**
   * The branch's own name, as the schema declared it.
   *
   * A plain string when the connector named the branch in one language, and a
   * dictionary when it named it in several; `resolveDeclared` draws either.
   */
  readonly label: DeclaredText
}


/** One field the schema asks for. */
export interface FieldSpec {
  readonly key: string
  readonly type: string
  /** The sentence under the field, in whatever shape the connector wrote it. */
  readonly description?: DeclaredText
  /**
   * The field's own name, when the schema declared one.
   *
   * A connector writes `ak` because that is the fact's name in its own world,
   * and a person reads "Access Key". Splitting the key on its capitals gets
   * "Ak", which is nobody's word — so the schema's `comment` is the label when
   * it has one, and the split is the fallback for a schema that does not.
   */
  readonly title?: DeclaredText
  readonly required: boolean
  readonly secret: boolean
  /** Whether the value is a document rather than a word; see `SchemaFields`. */
  readonly multiline: boolean
  /** The closed set this field offers, when it is one. */
  readonly choices?: readonly FieldChoice[]
  /** Whether this field is structure rather than a field; see `SchemaFields`. */
  readonly chooser: boolean
  /** What the form starts with, when the schema declared one. */
  readonly initial?: string
}

/** One node inside a serialized schema. */
interface SerializedNode {
  readonly type?: string
  readonly meta?: {
    readonly description?: DeclaredText
    readonly comment?: DeclaredText
    readonly required?: boolean
    readonly role?: string
    readonly default?: unknown
    /** Renderer hints a connector attached through `role`'s second argument. */
    readonly extra?: unknown
  }
  readonly list?: readonly unknown[]
  readonly value?: unknown
}

/**
 * The choices a union offers, when they are a closed set.
 *
 * @param node - the union node.
 * @param refs - the schema's node table.
 * @returns the choices, or nothing when the union is not all constants.
 */
function unionChoices(node: SerializedNode, refs: Record<string, unknown>): readonly FieldChoice[] | undefined {
  const branches = (node.list ?? []).map(index => refs[String(index)] as SerializedNode | undefined)
  if (branches.length === 0 || branches.some(branch => branch?.type !== 'const')) return undefined
  return branches.map((branch) => {
    const value = String(branch?.value)
    // The branch's own name when it declared one: the same rule the field
    // labels follow, so a chooser never shows a key where a person is reading.
    // It may be a translated dictionary, which the surface resolves.
    const label = branch?.meta?.description
    return { value, label: typeof label === 'string' ? label : (label ?? value) }
  })
}

/**
 * The group each choice governs, for a field that says which of two records.
 *
 * **A picker that only names a value is a dead end unless it decides what is
 * asked.** A host accepts a private key or a password, and the answer says
 * which; showing both fields makes the person fill in one and ignore the other,
 * and a form cannot tell which one they meant.
 *
 * A choice with no entry governs nothing, so every field stays visible — the
 * behaviour a picker had before this existed.
 *
 * Copied from `aishell-credentials`' form for the same reason `fieldsOf` is; see
 * the module header.
 *
 * @param choices - the closed set the picker offers.
 * @param byChoice - which field keys each choice hides.
 * @param picked - what the picker currently reads, or nothing.
 */
export function showingFields(
  choices: readonly FieldChoice[] | undefined,
  byChoice: Readonly<Record<string, readonly string[]>> | undefined,
  picked: string | undefined,
): (key: string) => boolean {
  if (choices === undefined || byChoice === undefined) return () => true
  const hidden = byChoice[picked ?? ''] ?? []
  return (key: string) => !hidden.includes(key)
}

/**
 * The fields of one serialized schemastery object schema.
 *
 * `schema.toJSON()` produces `{ uid, refs }`, and the root's own `dict` lives at
 * `refs[uid]`. Each entry there maps a field name to a `refs` index; each
 * referenced node carries a `type`, a `meta`, and its own shape per type.
 *
 * A nested object is skipped rather than flattened: a credential's fields are
 * scalars, and a layout decision for a nested object is one this form does not
 * make.
 *
 * @param schema - a serialized schemastery object schema.
 * @returns its fields, or none when the schema is not an object.
 */
export function fieldsOf(schema: unknown): readonly FieldSpec[] {
  const root = schema as { uid?: unknown; refs?: Record<string, unknown> } | undefined
  const refs = root?.refs
  if (refs === undefined) return []

  const rootNode = refs[String(root?.uid)] as { type?: string; dict?: Record<string, unknown> } | undefined
  const dict = rootNode?.type === 'object' ? rootNode.dict : undefined
  if (dict === undefined) return []

  const nodeAt = (index: unknown): SerializedNode | undefined => {
    if (typeof index !== 'number') return undefined
    return refs[String(index)] as SerializedNode | undefined
  }

  const fields: FieldSpec[] = []
  for (const [key, index] of Object.entries(dict)) {
    const node = nodeAt(index)
    if (node === undefined) continue
    if (node.type === 'object') continue

    const choices = node.type === 'union' ? unionChoices(node, refs) : undefined
    // **`meta.default` is what the form starts with**, and only a scalar can be
    // one: a default of an object would be a draft the person did not type.
    const fallback = node.meta?.default
    fields.push({
      key,
      type: node.type ?? 'string',
      ...(node.meta?.description === undefined ? {} : { description: node.meta.description }),
      ...(node.meta?.comment === undefined ? {} : { title: node.meta.comment }),
      required: node.meta?.required === true,
      secret: node.meta?.role === 'secret',
      // **`role`'s second argument carries it**, into the node's `meta.extra`.
      multiline: (node.meta?.extra as { readonly multiline?: unknown } | undefined)?.multiline === true,
      // Spread only when there are choices: `exactOptionalPropertyTypes`
      // separates an absent key from a key holding `undefined`, and a form
      // reading `choices === undefined` must find it absent.
      ...(choices === undefined ? {} : { choices }),
      // **`role: 'chooser'` is a layout declaration**, not a behaviour one: the
      // field still holds a value like any other, and where it is drawn changes.
      chooser: node.meta?.role === 'chooser',
      ...(typeof fallback === 'string' ? { initial: fallback } : {}),
    })
  }
  return fields
}

/**
 * The hint inside a credential field's input, for a value already stored.
 *
 * **Every field says the same thing: a value is stored here.** The credential
 * store returns no readable value for any field, secret or not, so the hint
 * cannot be the value. What it must not be either is the row's summary — the
 * account name a probe learned — because that sentence belongs to the
 * environment and is drawn once, under its title. Repeating it inside the first
 * field made the access key read as though it were the account name.
 *
 * One constant rather than a function of the field, so no field can be singled
 * out as the one whose value is shown.
 */
export const STORED_HINT = '••••••••'

/**
 * The value a form starts each field at.
 *
 * **A schema default is where the form opens**, and nothing else sets an initial
 * value: a field a person has not typed into holds what the connector said it
 * starts with, so a host's "password" choice is already picked when the card
 * appears. Copied alongside `fieldsOf`; see the module header.
 *
 * @param fields - the fields the schema declared.
 * @returns the opening draft, keyed by field.
 */
export function initialValues(fields: readonly FieldSpec[]): SchemaValue {
  const value: SchemaValue = {}
  for (const field of fields) {
    if (field.initial !== undefined) value[field.key] = field.initial
  }
  return value
}

/**
 * A schema's text, in the reader's language.
 *
 * **A connector may declare a field's name and description in two languages** —
 * `{ en: 'User name', zh: '用户名' }` — because the same schema is drawn in
 * whichever language the person is reading. A surface that printed the object
 * would put `[object Object]` on screen, and one that only handled strings
 * would leave every localized connector in English.
 *
 * A plain string is already resolved: `fieldLabel`'s camel-case split is the
 * fallback for a schema that declared no name at all.
 *
 * @param text - what the schema declared, in either shape.
 * @param resolveText - the host's own language picker.
 * @returns the sentence to draw, or nothing when the schema declared none.
 */
export function resolveDeclared(
  text: DeclaredText,
  resolveText: ((text: { readonly en: string; readonly [locale: string]: string }) => string) | undefined,
): string | undefined {
  if (text === undefined) return undefined
  if (typeof text === 'string') return text
  // **The host picks the language, not this module.** `resolveText` walks the
  // framework's own fallback chain, which is the same one every other declared
  // name in the product goes through; choosing a key here would be a second
  // opinion about which language is active.
  //
  // Its parameter requires `en`, which a connector that wrote `{ en, zh }`
  // already has. One that wrote a dictionary without it falls back to whatever
  // it did declare, so a form is never blank.
  if (resolveText !== undefined && typeof text['en'] === 'string') {
    return resolveText(text as { readonly en: string; readonly [locale: string]: string })
  }
  return text['en'] ?? Object.values(text)[0]
}

/**
 * The visible name for one field key.
 *
 * A connector declares `securityToken`; a person reads "Security Token". The
 * schema's own `description` is the sentence under it, and this is the label
 * above — split on the camel-case boundary and capitalized, which invents no copy
 * the connector did not write.
 *
 * @param key - the field's key.
 * @returns the label to show.
 */
export function fieldLabel(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/** What the person typed, keyed by field. */
export type SchemaValue = Record<string, string>

/** Props for the schema-driven field set. */
export interface CredentialFieldsProps {
  /** The connector's serialized schema. */
  readonly schema: unknown
  /**
   * Which fields each picker choice hides, when the form asks one of two ways
   * in. Absent shows every field.
   */
  readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
  readonly t: TranslateNS<'aishell-connectors'>
  /** The draft, owned by the dialog so its footer can enable Save. */
  readonly value: SchemaValue
  readonly onChange: (value: SchemaValue) => void
  /**
   * The host's language picker, for a schema that declared its text twice.
   *
   * **Optional, and absent means "use what the schema wrote".** A caller with no
   * locale — a test, a surface outside the framework — draws the English or the
   * plain string rather than the object.
   */
  readonly resolveText?: (text: { readonly en: string; readonly [locale: string]: string }) => string
}

/**
 * Whether every required field is filled.
 *
 * Exported because the dialog owns the draft and the footer owns the button that
 * depends on it: keeping the rule here and asking from there is one copy of it,
 * where a second computation beside the button would be two.
 *
 * @param schema - the connector's serialized schema.
 * @param value - the current draft.
 * @returns whether Save may be pressed.
 */
export function draftComplete(
  schema: unknown,
  value: SchemaValue,
  hidesWhen?: Readonly<Record<string, readonly string[]>>,
): boolean {
  const fields = fieldsOf(schema)
  // The picker's own value decides which fields are asked, so a required field
  // it hid is not required now — the same rule the conversation's card applies.
  const picker = fields.find(field => field.choices !== undefined)
  const shows = showingFields(picker?.choices, hidesWhen, picker === undefined ? undefined : value[picker.key])
  return fields.filter(f => f.required && shows(f.key)).every(f => (value[f.key] ?? '') !== '')
}

/**
 * Whether a visited resource's credential is one a person types.
 *
 * **The page's mirror of the Host's owner resolution, narrowed to what a row
 * needs.** The Host picks the connector a resource's credential belongs to by
 * protocol — the one that speaks it or the one that opens an edge in it — and
 * asks that connector's form. `credentialOwner` is the authority; this is the
 * same question asked of the list the page already holds, so a row can decide
 * whether to offer an edit without a round trip.
 *
 * A resource with a protocol has a form when a connector declares that
 * protocol and collects something. A resource with none is one whose system
 * issues its credential (a cluster's kubeconfig), and the connector that can
 * open an edge to it is the one that declares `issued` — that is the control
 * this page draws as "obtain", because a form would have no fields.
 *
 * @param resource - one roster entry.
 * @param connectors - the installed connectors the page read.
 * @returns whether a person can type this credential.
 */
export function editableBy(
  resource: { readonly protocol?: string },
  connectors: readonly ConnectorRow[],
): boolean {
  if (resource.protocol === undefined) return false
  return connectors.some(candidate =>
    candidate.protocol === resource.protocol
    && candidate.enrollment?.some(entry => entry.method === 'form') === true)
}

/**
 * Whether the system itself can mint one visited resource's credential.
 *
 * **The page's mirror of the Host's owner resolution, narrowed to what a row
 * needs.** A resource with a protocol is asked for a password by the connector
 * that speaks that protocol — a form. A resource with none is one whose system
 * issues its credential (a cluster's kubeconfig), and the connector that can open
 * an edge to it is the one that declares `issued` **for that kind**.
 *
 * **The kind is the whole decision, and asking anything less offered the control
 * where it could only fail.** Before the enrollment carried one, the question this
 * answered was "does some connector in this install declare `issued`", which is a
 * fact about the install rather than about the row — so a Kubernetes pod without a
 * protocol showed an obtain control, and pressing it answered that this account
 * issues a credential for a cluster and a pod is not one of those.
 *
 * @param resource - one roster entry.
 * @param connectors - the installed connectors the page read.
 * @returns whether to offer obtaining it.
 */
export function issuableBy(
  resource: { readonly kind: string; readonly protocol?: string },
  connectors: readonly ConnectorRow[],
): boolean {
  if (resource.protocol !== undefined) return false
  // **The enrollment says which kind it mints for, and this asks that.** The
  // question this used to answer was "some connector in the install declares
  // `issued`", which is a fact about the install and not about the row — so every
  // resource without a protocol got the control, and a Kubernetes pod offered one
  // that could only answer "this account issues a credential for a cluster, and a
  // pod is not one of those".
  return connectors.some(candidate =>
    (candidate.roles === undefined || candidate.roles.includes('transport'))
    && candidate.enrollment?.some(entry => entry.method === 'issued' && entry.kind === resource.kind) === true)
}


/**
 * The form one visited resource's credential is collected with.
 *
 * **Resolved by protocol, because that is the rule the Host applies.** A
 * resource with no protocol is one whose system issues its value, so this
 * answers nothing and the row draws the obtain control instead.
 *
 * @param resource - one roster entry.
 * @param connectors - the installed connectors the page read.
 * @returns the declaration, or nothing when no connector collects it.
 */
export function resourceFormOf(
  resource: { readonly protocol?: string },
  connectors: readonly ConnectorRow[],
): { readonly schema: unknown; readonly hidesWhen?: Readonly<Record<string, readonly string[]>> } | undefined {
  if (resource.protocol === undefined) return undefined
  for (const candidate of connectors) {
    if (candidate.protocol !== resource.protocol) continue
    const form = candidate.enrollment?.find(entry => entry.method === 'form')
    if (form?.method !== 'form') continue
    return {
      schema: form.schema,
      ...(form.hidesWhen === undefined ? {} : { hidesWhen: form.hidesWhen }),
    }
  }
  return undefined
}

/**
 * Render one connector's fields and collect their values.
 *
 * Values stay strings: a credential is material, and the connector's own `parse`
 * decides what the strings mean. Converting here would be a second opinion about
 * types the schema already states.
 *
 * @param props - the schema and the submit callback.
 * @returns the fields, and a button that is dead until every required one is filled.
 */
export function CredentialFields({ schema, t, hidesWhen, value, onChange, resolveText }: CredentialFieldsProps): ReactNode {
  const fields = fieldsOf(schema)
  // **One resolver for the whole card**, so a schema that declared its text
  // twice reads in one language rather than half in each. A caller without a
  // locale still gets every string, because a plain declaration needs none.
  const say = (text: DeclaredText): string | undefined => resolveDeclared(text, resolveText)

  if (fields.length === 0) {
    return <p className={C.formNotice}>{t('page.credentialEmptyForm')}</p>
  }

  // The picker decides which of the fields are asked, so the form draws only
  // those. A field it hides is not validated either — see `draftComplete`.
  const picker = fields.find(field => field.choices !== undefined)
  const shows = showingFields(picker?.choices, hidesWhen, picker === undefined ? undefined : value[picker.key])
  // The chooser is drawn above the fields, so it is not one of them.
  const drawn = fields.filter(field => !field.chooser && shows(field.key))

  return (
    <div className={C.form}>
      {picker === undefined ? null : (
        <div className={C.field}>
          {/* **No label above the chooser.** The two halves are the question —
              "password or private key" — and a heading that restated it in
              words was a sentence about the system, not a thing a person
              needs in order to answer. */}
          <div className={C.split}>
            {(picker.choices ?? []).map((choice, at) => {
              const active = value[picker.key] === choice.value
              return (
                <button
                  key={choice.value}
                  type="button"
                  className={C.half}
                  data-head={at === 0 ? 'true' : undefined}
                  data-active={active ? 'true' : undefined}
                  aria-pressed={active}
                  onClick={() => { onChange({ ...value, [picker.key]: choice.value }) }}
                >
                  {say(choice.label) ?? choice.value}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {drawn.map(field => (
        <label key={field.key} className={C.field}>
          <span className={C.fieldLabel}>
            {say(field.title) ?? say(field.description) ?? fieldLabel(field.key)}
            {field.required ? ' *' : ''}
          </span>
          {field.multiline ? (
            <textarea
              className={C.multiline}
              rows={8}
              spellCheck={false}
              value={value[field.key] ?? ''}
              onChange={event => { onChange({ ...value, [field.key]: event.target.value }) }}
            />
          ) : (
          <input
            className={C.input}
            type={field.secret ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            value={value[field.key] ?? ''}
            onChange={event => {
              onChange({ ...value, [field.key]: event.target.value })
            }}
          />
          )}
        </label>
      ))}
    </div>
  )
}
