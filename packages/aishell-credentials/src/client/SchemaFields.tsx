/**
 * The generic credential form — fields from a serialized schemastery schema.
 *
 * ## Why this exists beside the Huawei card
 *
 * `CredentialRequestForm` collects one specific credential: an AK/SK pair, with
 * a browser login beside it. This collects **whatever a connector declared**
 * — a kubeconfig, a database password, a token — and it knows nothing about any
 * of them. A connector that wants a form ships a schema; this renders it.
 *
 * ## Why the schema is rehydrated rather than interpreted
 *
 * `settingsSchema.rehydrate` is the host's own operation for turning
 * `schema.toJSON()` back into a live node, and `validate` is its own check. A
 * hand-written walker over `{refs, dict}` would be a second parser for a format
 * the host already owns, and the two would disagree the first time a field type
 * was added.
 *
 * ## What it does not do
 *
 * It does not save. A submit hands the value back to whatever asked for it; the
 * asker decides where it goes. That keeps the form usable for a target's
 * credential, a resource's, and anything else that needs one field at a time.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/SchemaFields
 */

import { useMemo, useState, type ReactNode } from 'react'
import { CREDENTIAL_ACTION } from './form-motion.ts'

/** One choice a closed set offers, with the name a person reads. */
export interface FieldChoice {
  /** What the form stores when this choice is picked. */
  readonly value: string
  /**
   * What the code above the control is on screen.
   *
   * The branch's own `description` when it declared one, and the value only as
   * the fallback: a connector writes `key` because that is the fact's name in
   * its own world, and a person reads "私钥". A picker showing raw values is a
   * picker speaking the connector's language on a person's screen.
   */
  readonly label: DeclaredText
}

/**
 * A schema's text.
 *
 * `description()` takes a plain string, so a translated name goes through
 * schemastery's `extra`, whose value is `string | Dict<string>`. A connector
 * writes `{ en, zh }`, which is the host's `LocalizedText`.
 */
export type DeclaredText = string | Readonly<Record<string, string>> | undefined

/** One field the schema asks for, as the renderer needs it. */
export interface FieldSpec {
  readonly key: string
  readonly type: string
  /** The field's sentence, or a dictionary of them; see `DeclaredText`. */
  readonly description?: DeclaredText
  readonly required: boolean
  readonly secret: boolean
  /**
   * Whether the value is a document rather than a word.
   *
   * **A single-line `<input>` drops line breaks as it takes a paste**, so a
   * YAML kubeconfig arrives as one long line and every parser downstream reads
   * a broken document. The flag is the schema's to declare — it is the only
   * party that knows the field holds a file's contents.
   */
  readonly multiline: boolean
  /** The closed set this field offers, when it is one. */
  readonly choices?: readonly FieldChoice[]
  /**
   * Whether this field is structure rather than a field.
   *
   * **A chooser decides what the rest of the form asks**, so it is drawn above
   * the fields as a full-width pair of halves rather than as a dropdown sitting
   * among inputs. A person reads "which proof does this host take" before "type
   * the proof", and a control nested in the list cannot carry that order.
   */
  readonly chooser: boolean
  /** What the form starts with, when the schema declared one. */
  readonly initial?: string
}

/**
 * The fields of one object schema, in declaration order.
 *
 * ## The serialized shape
 *
 * `schema.toJSON()` produces `{ uid, refs }`, and the **root's own `dict` lives
 * at `refs[uid]`** — not at the top level. Each `dict` entry maps a field name to
 * a `refs` index; each referenced node carries a `type`, a `meta` (with
 * `description`, `required`, `role`), and its own shape per type: a union keeps
 * its branches in `list` as `const` nodes with a `value`, an object keeps its
 * members in a nested `dict`.
 *
 * Only the immediate properties are read. A nested object would need a layout
 * decision this form does not make, and a credential is a flat record by
 * contract — `parse` normalizes to plain fields.
 *
 * @param schema - a serialized schemastery object schema.
 * @returns its fields, or none when the schema is not an object.
 */
export function fieldsOf(schema: unknown): readonly FieldSpec[] {
  const root = schema as { uid?: unknown; refs?: Record<string, unknown> } | undefined
  const refs = root?.refs
  if (refs === undefined) return []

  /** One `refs` entry, or nothing when the index is not one. */
  const nodeAt = (index: unknown): SerializedNode | undefined => {
    if (typeof index !== 'number') return undefined
    return refs[String(index)] as SerializedNode | undefined
  }

  const rootNode = nodeAt(root?.uid) as { type?: string; dict?: Record<string, unknown> } | undefined
  const dict = rootNode?.type === 'object' ? rootNode.dict : undefined
  if (dict === undefined) return []

  const fields: FieldSpec[] = []
  for (const [key, index] of Object.entries(dict)) {
    const node = nodeAt(index)
    if (node === undefined) continue
    // A nested object is skipped rather than flattened: the person is filling a
    // credential, and a credential's fields are scalars.
    if (node.type === 'object') continue

    // **A field a closed set of constants governs is a choice, not a value.**
    // A credential that offers two ways in — a private key or a password —
    // states which one through a field whose branches are a closed set: the
    // picker says which proof this system accepts, and only that field's group
    // is asked for. A plain secret beside it would make the person fill both
    // and the connector guess which one they meant.
    const choices = node.type === 'union' ? unionChoices(node, refs) : undefined
    // **`meta.default` is what the form starts with**, and only a scalar can be
    // one: a schema default of an object would be a draft the person did not
    // type. Absent means the form opens empty, which is what every field did
    // before a schema could name a default.
    const fallback = node.meta?.default

    fields.push({
      key,
      type: node.type ?? 'string',
      ...(node.meta?.description === undefined ? {} : { description: node.meta.description }),
      required: node.meta?.required === true,
      secret: node.meta?.role === 'secret',
      // **`role`'s second argument carries it.** `role(text, extra)` writes
      // `extra` into the node's `meta`, which is where a renderer reads it; the
      // `extra` method would nest the same object one level deeper.
      multiline: (node.meta?.extra as { readonly multiline?: unknown } | undefined)?.multiline === true,
      ...(choices === undefined ? {} : { choices }),
      // **`role: 'chooser'` is a layout declaration, not a behaviour one.** The
      // field still carries a value like any other; what changes is where the
      // form draws it.
      chooser: node.meta?.role === 'chooser',
      ...(typeof fallback === 'string' ? { initial: fallback } : {}),
    })
  }
  return fields
}

/** One node inside a serialized schema. */
interface SerializedNode {
  readonly type?: string
  readonly meta?: {
    readonly description?: DeclaredText
    readonly required?: boolean
    readonly role?: string
    readonly default?: unknown
    /** Renderer hints a connector attached through `role`'s second argument. */
    readonly extra?: unknown
  }
  /** Union branches, as `refs` indexes. */
  readonly list?: readonly unknown[]
  /** A `const` branch's value. */
  readonly value?: unknown
}

/**
 * The values a union offers, when they are a closed set.
 *
 * A union whose every branch is a `const` is a closed set, and a select is the
 * right control for it. A union of anything else has no list a person can pick
 * from, so the field falls back to free text and the schema's own `validate`
 * decides whether the answer is acceptable.
 */
function unionChoices(node: SerializedNode, refs: Record<string, unknown>): readonly FieldChoice[] | undefined {
  const branches = (node.list ?? []).map(index => refs[String(index)] as SerializedNode | undefined)
  if (branches.length === 0 || branches.some(branch => branch?.type !== 'const')) return undefined
  return branches.map((branch) => {
    const value = String(branch?.value)
    // The branch's own name when it declared one: the same rule the field
    // labels follow, so a picker never shows a key where a person is reading.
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
 * and a form cannot tell which one they meant. A schema that pairs its choices
 * with keys declares that link: `{ password: ['privateKey', 'passphrase'],
 * key: ['password'] }` reads as "choosing password hides the key fields".
 *
 * A choice with no entry governs nothing, so every field stays visible — the
 * behaviour a picker had before this existed.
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
 * The value a form starts each field at.
 *
 * **A schema default is where the form opens**, and nothing else sets an
 * initial value: a field a person has not typed into holds what the connector
 * said it starts with, so a host's "password" choice is already picked when the
 * card appears.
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

/** What the person typed, keyed by field. */
export type SchemaValue = Record<string, string>

/** Props for one schema-driven form. */
export interface SchemaFieldsProps {
  /** The connector's own serialized schema. */
  readonly schema: unknown
  /** Heading, already localized by the caller. */
  readonly title: string
  /** Validation failure text, when the host's schema refused the draft. */
  readonly error?: string
  /**
   * The host's language picker, for a schema that declared its text twice.
   *
   * `description()` takes a plain string, so a translated name goes through
   * schemastery's `extra`, whose value is `string | Dict<string>` — the same
   * `{ en, zh }` shape this resolver takes. Absent means draw the default the
   * connector wrote.
   */
  readonly resolveText?: (text: { readonly en: string; readonly [locale: string]: string }) => string
  /**
   * Which fields each choice hides, when a picker decides what is asked.
   *
   * Declared by the surface that knows the connector's fields, because the
   * serialized schema has no way to say it: the link is between a field's value
   * and other fields' keys, and schemastery describes one node at a time. A
   * surface that omits it shows every field, which is the behaviour the form
   * had before a picker could govern anything.
   */
  readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
  /** Hand the value back. The caller decides where it goes. */
  readonly onSubmit: (value: SchemaValue) => void
  /** Withdraw without a value. */
  readonly onCancel: () => void
}

/**
 * Render one connector's fields and collect their values.
 *
 * Values stay strings: a credential is material, and the schema's own
 * `validate` is what decides whether the draft is acceptable. Converting here
 * would be a second opinion about types the schema already states.
 *
 * @param props - the schema, its heading, and the two outcomes.
 */
export function SchemaFields(props: SchemaFieldsProps): ReactNode {
  const fields = useMemo(() => fieldsOf(props.schema), [props.schema])
  // **One answer for the whole card**, so a schema that declared its text twice
  // reads in one language rather than half in each.
  const say = useMemo(() => {
    const pick = (text: DeclaredText): string | undefined => {
      if (text === undefined) return undefined
      if (typeof text === 'string') return text
      // The resolver's parameter requires `en`, which a connector that wrote
      // `{ en, zh }` already has; one that wrote a dictionary without it falls
      // back to whatever it did declare, so a card is never blank.
      if (props.resolveText !== undefined && typeof text['en'] === 'string') {
        return props.resolveText(text as { readonly en: string; readonly [locale: string]: string })
      }
      return text['en'] ?? Object.values(text)[0]
    }
    return pick
  }, [props.resolveText])
  // **The opening draft is the schema's**, so a connector that says which proof
  // its system takes has that choice already picked when the card appears.
  const [value, setValue] = useState<SchemaValue>(() => initialValues(fields))
  const [busy, setBusy] = useState(false)

  // **The picker's value is the state of the form, not a field beside it.** A
  // choice that governs other fields decides which of them are asked, so it is
  // read once and applied to what the person is being shown.
  const picker = fields.find(field => field.choices !== undefined)
  const shows = showingFields(picker?.choices, props.hidesWhen, picker === undefined ? undefined : value[picker.key])
  // The chooser is drawn above the fields, so it is not one of them.
  const shown = fields.filter(field => !field.chooser && shows(field.key))

  // A required field the picker hid is not required now — the whole point of
  // hiding it is that this proof is not the one being used.
  const canSubmit = !busy && shown.filter(f => f.required).every(f => (value[f.key] ?? '') !== '')

  if (fields.length === 0) {
    return (
      <div style={S.wrap}>
        <div style={S.card}>
          <span style={S.title}>{props.title}</span>
          <p style={S.notice}>{'This connector declared an empty form.'}</p>
          <div style={S.actions}>
            <button type="button" style={S.button(false)} onClick={props.onCancel}>{'Cancel'}</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={S.wrap}>
      <form
        style={S.card}
        aria-label={props.title}
        // The marker a repeat request looks for: see `revealCard` in
        // `credential-form-visibility.ts`. A second click on "Update credential"
        // means "show me the card", and this is how it is found.
        data-credential-form
        onSubmit={event => {
          event.preventDefault()
          if (!canSubmit) return
          setBusy(true)
          props.onSubmit(value)
        }}
      >
        <span style={S.title}>{props.title}</span>

        {picker === undefined ? null : (
          <div style={S.field}>
            <div style={S.split}>
              {(picker.choices ?? []).map((choice, at) => {
                const active = value[picker.key] === choice.value
                return (
                  <button
                    key={choice.value}
                    type="button"
                    style={S.half(at === 0, active)}
                    aria-pressed={active}
                    onClick={() => { setValue(current => ({ ...current, [picker.key]: choice.value })) }}
                  >
                    {say(choice.label) ?? choice.value}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <div style={S.fields}>
          {shown.map(field => (
            <label key={field.key} style={S.field}>
              <span style={S.label}>
                {/* **The schema's own name, and the key only as a last resort.**
                    `comment` cannot carry a translation — its type is a plain
                    string — so a localized name travels on `description`. That
                    makes `description` the label, so it is drawn once: a second
                    line repeating it is the duplicate a card must not draw. */}
                {field.description === undefined ? fieldLabel(field.key) : say(field.description)}
                {field.required ? <span style={S.required}>{' *'}</span> : null}
              </span>
              {field.multiline ? (
                <textarea
                  style={S.multiline(false)}
                  autoComplete="off"
                  spellCheck={false}
                  rows={8}
                  value={value[field.key] ?? ''}
                  onChange={event => setValue(current => ({ ...current, [field.key]: event.target.value }))}
                />
              ) : (
                <input
                  style={S.input(false)}
                  type={field.secret ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  value={value[field.key] ?? ''}
                  onChange={event => setValue(current => ({ ...current, [field.key]: event.target.value }))}
                />
              )}
            </label>
          ))}
        </div>

        {props.error === undefined ? null : <p style={S.notice} role="alert">{props.error}</p>}

        <div style={S.actions}>
          <button
            type="button"
            style={S.button(busy)}
            {...{ [CREDENTIAL_ACTION]: 'secondary' }}
            onClick={props.onCancel}
            disabled={busy}
          >
            {'Cancel'}
          </button>
          <button
            type="submit"
            style={S.button(!canSubmit, 'primary')}
            {...{ [CREDENTIAL_ACTION]: 'primary' }}
            disabled={!canSubmit}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * The visible name for one field key.
 *
 * A credential's fields are declared by the connector as identifiers
 * (`securityToken`, `privateKey`), and a person reading a form is not one: the
 * schema's `description` is the sentence, and this is the label above it.
 * Capitalizing and splitting on the camel-case boundary is the smallest rule that
 * makes `securityToken` read as "Security Token" without inventing copy the
 * connector did not write.
 *
 * @param key - the field's key.
 * @returns the label to show.
 */
function fieldLabel(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/**
 * The card's styling, taken from the AK/SK card this form replaces.
 *
 * ## Why the same tokens and the same numbers
 *
 * The credential card was the product's one surface for entering a secret, and
 * people have read it for months. A connector-declared form is the same question
 * asked with different fields, so it has to look like the same thing: the same
 * composer insets, the same 20px card radius, the same 34px controls, the same
 * token names (`--dsw-alias-*`, `--dsh-*`). Inventing a second look would make
 * one product answer one question two ways.
 *
 * ## Why inline styles and not a stylesheet
 *
 * The composer slot renders inside a surface whose theme this package does not
 * own. These read the host's custom properties, so they follow its light and dark
 * themes without a second palette to keep in step — a stylesheet would have to
 * restate them.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/SchemaFields
 */
const S = {
  /** The composer's own insets, so the card sits where the input box was. */
  wrap: {
    padding: '6px calc(var(--dsh-composer-side-clearance, 0px) + 16px) 10px',
    display: 'flex',
    justifyContent: 'center',
  } as const,
  card: {
    width: '100%',
    maxWidth: 'var(--dsh-chat-content-width, 46rem)',
    boxSizing: 'border-box',
    background: 'var(--dsw-specific-input-major)',
    boxShadow: 'var(--dsw-elevation-panel)',
    border: '0.5px solid var(--dsw-alias-border-l2-darkmode-thin)',
    borderRadius: 20,
    padding: '16px 20px',
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
  } as const,
  title: {
    fontSize: 14,
    fontWeight: 600,
    lineHeight: '22px',
    color: 'var(--dsw-alias-label-primary)',
  } as const,
  fields: { display: 'flex', flexDirection: 'column', gap: 12 } as const,
  field: { display: 'flex', flexDirection: 'column', gap: 6 } as const,
  /** Small caps, as the card's field labels were. */
  label: {
    fontSize: 11,
    lineHeight: '16px',
    fontWeight: 500,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: 'var(--dsw-alias-label-tertiary)',
  } as const,
  required: { color: 'var(--dsw-alias-state-warn-label)' } as const,
  hint: {
    fontSize: 12,
    lineHeight: '18px',
    color: 'var(--dsw-alias-label-tertiary)',
  } as const,
  input: (disabled: boolean): React.CSSProperties => ({
    boxSizing: 'border-box',
    width: '100%',
    height: 34,
    padding: '0 10px',
    border: '0.5px solid var(--dsw-alias-border-l4)',
    borderRadius: 8,
    font: 'inherit',
    fontSize: 14,
    lineHeight: '22px',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    opacity: disabled ? 0.5 : 1,
    cursor: disabled ? 'not-allowed' : 'text',
  }),
  /**
   * A field holding a document rather than a word.
   *
   * **The same border, radius and fill as `input`, and a height of its own.** A
   * kubeconfig is read as a block and scanned by its shape, so it needs the room;
   * `resize: vertical` lets a person make more of it without the card growing
   * past what they meant.
   *
   * **Not `type="password"`.** The content is a secret, but masking it hides the
   * indentation, which is the one thing a person can check by eye — and the value
   * never leaves the submitted form either way.
   */
  multiline: (disabled: boolean): React.CSSProperties => ({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 132,
    padding: '8px 10px',
    border: '0.5px solid var(--dsw-alias-border-l4)',
    borderRadius: 8,
    font: 'inherit',
    fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
    fontSize: 12,
    lineHeight: '18px',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    opacity: disabled ? 0.5 : 1,
    resize: 'vertical',
  }),
  /**
   * The chooser's track: one box, exactly an input's geometry.
   *
   * **The same height, border and radius as `input` above**, because the
   * chooser sits in the same column of controls and a row that were shorter
   * would break the rhythm the card already has. It does not need a look of its
   * own — it is a place where two answers are offered.
   */
  split: {
    boxSizing: 'border-box',
    display: 'flex',
    width: '100%',
    height: 34,
    border: '0.5px solid var(--dsw-alias-border-l4)',
    borderRadius: 8,
    // The border is drawn by the track, so the halves that meet in the middle
    // must not each draw their own: one hairline between them is the whole
    // reference, and two would double it.
    overflow: 'hidden',
    background: 'var(--dsw-alias-bg-layer-3)',
  } as const,
  /**
   * One half of the chooser.
   *
   * **Equal halves, no gap.** They share the track's box and are separated by
   * the first half's trailing border, which is the same hairline the track
   * draws. `atHead` is positional for that reason: a border on both halves
   * would double the hairline against the track's own edge.
   *
   * **The chosen half carries a shape, not a shade.** The card is `bg-layer-1`
   * and the track is `bg-layer-3`; a chosen half that merely swapped those read
   * as two identical halves with one word bolder. Weight alone is not an
   * indicator — it is a colour-and-weight difference a person cannot verify, and
   * forced-colors mode drops it. So the underline is the indicator, drawn as
   * absolutely positioned content so it takes no layout and cannot shift the row.
   *
   * @param atHead - whether this is the first half, which draws the seam.
   * @param active - whether this is the chosen one.
   */
  half: (atHead: boolean, active: boolean): React.CSSProperties => ({
    position: 'relative',
    flex: '1 1 0',
    minWidth: 0,
    height: '100%',
    border: 0,
    borderRight: atHead ? '0.5px solid var(--dsw-alias-border-l4)' : 0,
    font: 'inherit',
    fontSize: 13,
    lineHeight: '20px',
    fontWeight: active ? 500 : 400,
    color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
    background: 'transparent',
    cursor: active ? 'default' : 'pointer',
    transition: 'color 120ms ease',
    // The indicator: the accent, under the chosen word.
    boxShadow: active ? 'inset 0 -2px 0 0 var(--dsw-alias-state-business-primary)' : 'none',
  }),
  /**
   * A content-width control, right-aligned in the card's action row.
   *
   * **Not `flex: 1`.** The card fills the composer's width, so two buttons with
   * equal flex shared the whole of it and each ended up about 200px wide for a
   * four-letter label — the one thing in this card that did not look like the
   * rest of the product, whose dialogs put their actions at the trailing edge at
   * their own size (`Modal`'s footer: `justify-content: flex-end`).
   *
   * `min-width` keeps the label change (`Save` → `Saving…`) from resizing the
   * control under the pointer, which is the property the old comment wanted and
   * did not need `flex: 1` to get.
   */
  button: (disabled: boolean, kind: 'primary' | 'secondary' = 'secondary'): React.CSSProperties => ({
    flex: 'none',
    minWidth: 88,
    // The product's `Button.md` measurements, not invented ones: 36px tall, the
    // control-radius token, 14px of side padding, and 0.4 for a disabled control.
    height: 36,
    padding: '0 14px',
    borderRadius: 'var(--dsw-radius-md)',
    font: 'inherit',
    fontSize: 14,
    cursor: disabled ? 'default' : 'pointer',
    opacity: disabled ? 0.4 : 1,
    border: 0,
    // **The outline is an inset shadow, not a border.** A 0.5px border breaks up
    // at fractional widths; `Button` solves it the same way (`inset 0 0 0
    // var(--dsh-hairline-width)`), so this card strokes like every other control.
    boxShadow: kind === 'primary'
      ? undefined
      : 'inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3))',
    background: kind === 'primary'
      ? 'var(--dsw-alias-button-primary-fill)'
      : 'transparent',
    color: kind === 'primary'
      ? 'var(--dsw-alias-label-primary-foreground)'
      : 'var(--dsw-alias-label-primary)',
  }),
  // Trailing edge, the way every dialog in the product places its actions.
  actions: { display: 'flex', gap: 12, justifyContent: 'flex-end' } as const,
  notice: {
    margin: 0,
    fontSize: 12,
    lineHeight: '18px',
    color: 'var(--dsw-alias-state-warn-label)',
  } as const,
}