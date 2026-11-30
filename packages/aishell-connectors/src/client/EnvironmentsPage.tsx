/**
 * The environments page: every configured environment, and what each one is.
 *
 * ## What this page is for, and what it is not
 *
 * It is the **configuration** surface: the whole registry, not this Session's
 * working set. The two answer different questions — "what exists" and
 * "what is this conversation doing" — and a page that showed only the working
 * set would make a person wonder where the rest went.
 *
 * It is reached two ways, and both are the product's own navigation rather than
 * a new one: a left-sidebar entry (`sidebar.panellist`, the list Schedules and
 * Plugins live in) and `ctx.layout.selectPanel`, which any surface can call.
 * The right-sidebar tab is the third door and draws the Session's view instead.
 *
 * ## Why it holds no state about authority
 *
 * Write authority is per `(session, target)`, and this page is global. So it
 * shows the credential — which belongs to the environment, like its name — and
 * leaves the switch where it lives: **the Session panel's per-row permission
 * pill**. A row here that claimed "autonomousWrite" would be claiming something about
 * a conversation the page cannot see.
 *
 * ## What a row carries, and in what order
 *
 * Name first, because that is what a person looks for. The kind beside it in a
 * capsule, because it classifies without competing. The description on its own
 * line, because it is the only prose here. The credential state last, as a
 * capsule whose tone says whether it needs anything — the one fact about this
 * page that a person acts on.
 *
 * Counts are quiet text, not capsules: how many resources exist is context, and
 * a row of four equally-weighted capsules is the "everything shouts" look the
 * summary panel was pulled back from.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/EnvironmentsPage
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Button, IconEditOutlineRegular, IconPlusOutlineRegular, IconSettingsOutlineRegular,
  IconTrashOutlineRegular, IconTriangleRightFillRegular, Input, Modal, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  issueResourceCredential, list, removeResource, setDescription,
  setConfig as writeConfig, setCredential,
  subscribeEvents, subscribeReconnected,
  type ConnectorRow, type RemovedHopRow, type TargetRow,
} from './api.ts'
import { AddEnvironment } from './AddEnvironment.tsx'
import { ConnectorMark } from './ConnectorMark.tsx'
import {
  CredentialFields, draftComplete, editableBy, fieldLabel, fieldsOf, initialValues, issuableBy, resolveDeclared,
  resourceFormOf, STORED_HINT, type SchemaValue,
} from './CredentialFields.tsx'
import C from './environments.module.css'

/** The bound translator for this plugin's dictionary. */
type Translate = TranslateNS<'aishell-connectors'>

/** Which of the open row's sections is showing its contents. */
type Section = 'credentials' | 'settings' | 'visited'

/**
 * One section of the open row: a header that collapses, and its fields.
 *
 * **The Save sits at the end of what it saves.** It belongs to the fields above
 * it and to nothing else, so it follows them — at the section's trailing corner
 * once the section is open. A Save on the header line would be a button that
 * belongs to a different row of the layout, and it would compete with the
 * disclosure for the same glance.
 *
 * **The triangle is the product's own disclosure mark** — the one the sidebar's
 * rows use — and it turns rather than swapping glyphs, so the same element reads
 * as closed and open.
 *
 * @param props - the section's name, its state, its action, and its fields.
 * @returns the section.
 */
function Block(props: {
  readonly title: string
  readonly open: boolean
  readonly onToggle: () => void
  readonly t: TranslateNS<'aishell-connectors'>
  readonly save: ReactNode
  readonly error: string | undefined
  readonly children: ReactNode
}): ReactNode {
  const { title, open, onToggle, save, error, children } = props
  const id = `section-${title.replace(/\s+/g, '-').toLowerCase()}`
  return (
    <section className={C.block} data-open={open || undefined}>
      <div className={C.blockHeader}>
        <button
          type="button"
          className={C.blockToggle}
          aria-expanded={open}
          {...(open ? { 'aria-controls': id } : {})}
          onClick={onToggle}
        >
          <span aria-hidden className={C.blockTriangle} data-open={open || undefined}>
            <IconTriangleRightFillRegular />
          </span>
          {title}
        </button>
      </div>
      {open && (
        <div className={C.blockBody} id={id}>
          {children}
          {/* The action and its refusal, at the end of the fields they concern. */}
          <div className={C.blockActions}>
            {error !== undefined && <p className={C.blockError} role="alert">{error}</p>}
            {save}
          </div>
        </div>
      )}
    </section>
  )
}

/**
 * The credential form's schema for one target's kind.
 *
 * The same declaration the field list is drawn from, so the Save button and the
 * inputs never disagree about what the form requires.
 *
 * @param target - the row being drawn.
 * @param connectors - the roster the page read.
 * @returns the serialized schema, or nothing when this kind declares no form.
 */
function credentialSchemaOf(target: TargetRow, connectors: readonly ConnectorRow[]): unknown {
  return connectors
    .find(candidate => candidate.kind === target.kind)
    ?.enrollment?.find(entry => entry.method === 'form')?.schema
}

/**
 * The configuration schema one connector declares, if it declares one.
 *
 * @param target - the row being drawn.
 * @param connectors - the roster the page read.
 * @returns the serialized schema, or nothing when this kind has no settings.
 */
export function configSchemaOf(
  target: TargetRow,
  connectors: readonly ConnectorRow[],
): unknown {
  return connectors.find(candidate => candidate.kind === target.kind)?.configSchema
}

/**
 * Whether this environment's kind has a configuration to set.
 *
 * Asked of the connector the row's kind names, because the schema is its
 * declaration — a kind that declares none gets no control on its row.
 *
 * @param target - the row being drawn.
 * @param connectors - the roster the page read.
 * @returns whether a configuration dialog has fields to show.
 */
function hasConfig(target: TargetRow, connectors: readonly ConnectorRow[]): boolean {
  return configSchemaOf(target, connectors) !== undefined
}

/**
 * The fields the credential form asks for, by name.
 *
 * The same schema the dialog draws, read for its field list — so a row can say
 * "Access Key / Secret Key / Security Token" without opening the form. A
 * connector that declares no form has no credential to set, and the block shows
 * one row saying so.
 *
 * @param target - the row being drawn.
 * @param connectors - the roster the page read.
 * @returns the field names, in the order the schema declares them.
 */
function credentialFields(
  target: TargetRow,
  connectors: readonly ConnectorRow[],
  resolveText: (text: { readonly en: string; readonly [locale: string]: string }) => string,
): readonly { readonly key: string; readonly secret: boolean; readonly label: string }[] {
  const schema = connectors
    .find(candidate => candidate.kind === target.kind)
    ?.enrollment?.find(entry => entry.method === 'form')?.schema
  return schema === undefined
    ? []
    : fieldsOf(schema).map(field => ({
      key: field.key,
      secret: field.secret,
      // The schema's own name when it declared one, and the camel-case split
      // only as the fallback. A name declared in two languages is resolved in
      // the reader's, so a card is never half English.
      label: resolveDeclared(field.title, resolveText) ?? fieldLabel(field.key),
    }))
}

/** The fields one target's configuration schema declares. */
function configFields(
  target: TargetRow,
  connectors: readonly ConnectorRow[],
  resolveText: (text: { readonly en: string; readonly [locale: string]: string }) => string,
): readonly { readonly key: string; readonly label: string }[] {
  const schema = configSchemaOf(target, connectors)
  return schema === undefined
    ? []
    : fieldsOf(schema).map(field => ({
      key: field.key,
      label: resolveDeclared(field.title, resolveText) ?? fieldLabel(field.key),
    }))
}

/** What the row shows beside one configuration field. */
function configFieldValue(target: TargetRow, key: string): string {
  const config = target.config
  if (typeof config !== 'object' || config === null) return ''
  const value = (config as Record<string, unknown>)[key]
  // **Empty, not a dash.** This is the field's own value now, not a line to
  // read: a dash would be typed back on save and stored as the address.
  return typeof value === 'string' ? value : ''
}

/**
 * Build the page component with the locale service already bound in.
 *
 * **A factory, because the `main` slot cannot inject anything.** Its props are
 * `GlobalStandardProps` (empty) plus the locale seat — `t` and no language id —
 * so a `scope: 'root'` component receives no `inject` face at all, and
 * `ctx.locale.resolveText` is unreachable from inside it. Closing over the
 * service where the plugin body has it is the way to pass it without adding a
 * mutable module global: the closure is created once per registration and
 * disposed with it.
 *
 * @param resolveText - the framework's own current-language resolver.
 * @returns the component the slot registers.
 */
export function environmentsPageComponent(
  resolveText: EnvironmentsPageInjected['resolveText'],
): (props: PropsLocale<'aishell-connectors'>) => ReactNode {
  return function Page(props) {
    return <EnvironmentsPage {...props} resolveText={resolveText} />
  }
}

/**
 * What the slot injects beyond the locale seat.
 *
 * **`resolveText` is the framework's own answer to "which language is this in".**
 * A connector ships `LocalizedText` (`{ en, zh }`) so a surface can say
 * "Huawei Cloud" rather than "huaweicloud#2", and the choice of language is not
 * this package's to make: `ctx.locale.resolveText` walks the active fallback
 * chain, so a person who picks Chinese sees `华为云` and one on a locale with no
 * `zh` falls back to `en` — the same rule the plugin market applies to index
 * names.
 *
 * It arrives through `inject` because the page is `scope: 'root'` and has no
 * other way to reach a service; `t` comes from the `locale:` declaration, which
 * carries keys but not the active language.
 */
export interface EnvironmentsPageInjected {
  readonly resolveText: (text: { readonly en: string; readonly [locale: string]: string }) => string
}

/**
 * How one credential state is drawn: the words, and whether they are a problem.
 *
 * The credential states as five readings. `tone` is `undefined` for the healthy case —
 * a capsule in a status tone per row would make every row look like it wants
 * attention, and the one that does would stop standing out.
 *
 * @param target - the row being drawn.
 * @param t - the dictionary.
 * @returns the label and its tone, or `undefined` when the row is fine.
 */
function credentialFor(
  target: TargetRow,
  t: Translate,
): { readonly text: string; readonly dot: 'ok' | 'quiet' | 'warn' | 'bad' } {
  // **The tone is the dot's, not a capsule's.** The button is one control and
  // states its own state through a leading mark; a nested Tag would be a
  // statement drawn inside a control, which is the nesting this replaced.
  /**
   * What this credential is, in the best answer available.
   *
   * **A name learned by a probe outranks the name `describe` composed**, because
   * an access key carries no account of its own and only IAM knows one. `id` is
   * the floor: it is always there, and it says which credential this is even when
   * nothing has been probed yet.
   */
  const who = target.probe?.outcome === 'verified' && target.probe.identity?.name !== undefined
    ? target.probe.identity.name
    : target.identity?.name ?? target.identity?.id

  switch (target.credential) {
    case 'verified':
      return { text: who ?? t('page.credentialVerified'), dot: 'ok' }
    case 'rejected':
      return { text: t('page.credentialRejected'), dot: 'bad' }
    case 'unverified':
      // **What the person reads is the credential, not the checking.** A stored
      // value that nothing has tested is still a stored value, and the identity
      // `describe` composed — a cluster's own name — is the fact they recognise.
      // The word this replaces, "not checked", described this framework's
      // bookkeeping instead: a Kubernetes target has no probe at all, so it would
      // have read that way forever, through every successful operation.
      //
      // The dot stays quiet: nothing was decided, so nothing needs attention.
      return { text: who ?? t('page.credentialUnchecked'), dot: 'quiet' }
    case 'absent':
      return { text: t('page.credentialAbsent'), dot: 'warn' }
    default:
      return { text: t('page.credentialVerified'), dot: 'ok' }
  }
}

/**
 * How many hops this environment's two routes hold, together.
 *
 * The two routes are alternatives, so at most one is non-empty; counting both is
 * the same number as counting the one, and needs no assumption about which.
 *
 * @param target - the row being drawn.
 * @returns the hop count.
 */
function hops(target: TargetRow): number {
  return (target.route?.length ?? 0) + (target.serviceRoute?.length ?? 0)
}

/**
 * The page body.
 *
 * **It takes no session, and that is a fact about the slot, not an omission.** The
 * `main` slot is `scope: 'root'`, and a key other than the reserved
 * `conversation` receives no Session binding (declared by
 * `dsh-client-ui-layout`). So this page knows no conversation, which is right:
 * it draws the registry, and the registry is AI Shell's.
 *
 * @returns the page.
 */
export function EnvironmentsPage({ t, resolveText }: {
  readonly resolveText: EnvironmentsPageInjected['resolveText']
} & PropsLocale<'aishell-connectors'>): ReactNode {
  const [targets, setTargets] = useState<readonly TargetRow[]>([])
  const [connectors, setConnectors] = useState<readonly ConnectorRow[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  /**
   * Whether the add form is up.
   *
   * **Creating a record is a write to the registry**, and `target/set` accepts it
   * without a session: the page is `scope: 'root'` and has no conversation to
   * name. Adding an environment is therefore this page's own act.
   */
  const [adding, setAdding] = useState(false)
  /**
   * The environment whose credential dialog is open.
   *
   * Held here rather than in the row: one dialog at a time, and closing it must
   * not depend on the row still being in the list a re-read just replaced.
   */
  /**
   * The environment whose own configuration is being edited.
   *
   * Separate from `editing`, which is the credential: the two are different
   * values with different lifetimes, and one dialog at a time means opening
   * either must not leave the other on screen.
   */
  /**
   * The row whose settings are disclosed.
   *
   * One at a time: the list is a scan, and two rows open at once would push the
   * rest off the screen for a person who only wanted to check one environment.
   */
  const [opened, setOpened] = useState<string | undefined>(undefined)
  /**
   * Which sections the open row is showing.
   *
   * **Independent, and both closed to begin with.** A person who pressed the
   * gear is looking at the environment's settings; they have not said which
   * part they are changing. Opening one section must not close the other —
   * somebody comparing a credential against a configuration needs both on
   * screen, and a disclosure that forces a choice is a radio control drawn as
   * a list.
   */
  const [sections, setSections] = useState<ReadonlySet<Section>>(() => new Set())
  /**
   * The two drafts the open row holds.
   *
   * **One pair, not one per row.** Only one row is open, so a field typed into
   * the wrong environment cannot happen — and closing the row discards both,
   * which is what "the disclosure closed" means.
   */
  const [credentials, setCredentials] = useState<Record<string, string>>({})
  const [credentialSaving, setCredentialSaving] = useState(false)
  const [credentialError, setCredentialError] = useState<string | undefined>(undefined)
  /**
   * Whether this block may be saved: something typed, and every required field
   * among them.
   *
   * **Dirty alone is not enough.** A connector that requires an access key and a
   * secret refuses a value carrying one of them, and the refusal would arrive as
   * a sentence against a form the person already pressed Save on. Asking the
   * schema up front disables the button instead of failing after the fact; the
   * schema is the connector's own declaration, so this knows exactly what it
   * requires without knowing what the fields mean.
   */
  const [config, setConfig] = useState<Record<string, string>>({})
  const [configSaving, setConfigSaving] = useState(false)
  const [configError, setConfigError] = useState<string | undefined>(undefined)
  /**
   * Which row's description is being edited, and the text typed so far.
   *
   * **One at a time, and held here rather than in the row.** A description is a
   * field of the environment; a draft that lived in an unmounted row would be
   * lost by the re-read every write triggers — the same reason the credential
   * drafts live at this level.
   */
  const [editingDescription, setEditingDescription] = useState<string | undefined>(undefined)
  const [descriptionDraft, setDescriptionDraft] = useState('')
  const [descriptionSaving, setDescriptionSaving] = useState(false)
  const [descriptionError, setDescriptionError] = useState<string | undefined>(undefined)
  /**
   * The roster entry whose removal is being confirmed.
   *
   * **Confirmation is a dialog, not a press-through**, because the removal is
   * wider than the row it is on: it takes out route hops in other targets and
   * deletes the entry's credential. The person is told which paths stop working
   * before any of that happens — and the list is read from the snapshot, so the
   * text describes what is true now rather than what was true when the row was
   * first drawn.
   */
  const [forgetting, setForgetting] = useState<
    { readonly target: string; readonly kind: string; readonly id: string; readonly namespace?: string } | undefined
  >(undefined)
  const [forgetSaving, setForgetSaving] = useState(false)
  const [forgetError, setForgetError] = useState<string | undefined>(undefined)
  /**
   * The roster entries whose credential is being obtained right now.
   *
   * **A per-entry marker, because the answer is not instant.** A cluster's
   * certificate is a cloud round trip, and a row that showed nothing while it ran
   * would let a person press again and start a second request for one credential.
   * The key is the roster key, so two entries on one environment are marked
   * independently.
   */
  const [issuing, setIssuing] = useState<ReadonlySet<string>>(() => new Set())
  const [issueError, setIssueError] = useState<string | undefined>(undefined)
  /**
   * The visited resource whose credential is being edited, and the draft.
   *
   * **A dialog rather than the conversation's card.** This page is `scope:
   * 'root'` and names no conversation, so the card that lands in a composer has
   * nowhere to land here. The fields are the same declaration the card draws —
   * the resource's protocol connector's form — and the write is `credential/set`,
   * which needs no session for the same reason.
   *
   * Held at this level, like the target's own credential draft: a re-read after
   * every write replaces the rows, and a draft inside one would go with them.
   */
  const [editingResource, setEditingResource] = useState<
    {
      readonly target: TargetRow
      readonly kind: string
      readonly id: string
      readonly namespace?: string
      /** Carried so the form can be resolved from it: the owner is found by
       *  protocol, and a dialog that re-read the roster to find its own row
       *  would draw a different resource after a re-read replaced it. */
      readonly protocol?: string
    } | undefined
  >(undefined)
  const [resourceDraft, setResourceDraft] = useState<Record<string, string>>({})
  const [resourceSaving, setResourceSaving] = useState(false)
  const [resourceError, setResourceError] = useState<string | undefined>(undefined)
  /**
   * The row whose settings are open, read from the list this render drew.
   *
   * A lookup rather than a stored copy: the list is re-read after every write, so
   * a copy taken when the row opened would show the values from before it.
   */
  const openedTarget = opened === undefined ? undefined : targets.find(row => row.label === opened)

  /**
   * Whether anything in the settings block differs from what is stored.
   *
   * **A write replaces the whole value**, so the fields start from what the
   * target holds and this asks whether any of them was edited. Comparing them
   * against the stored value is what lets an untouched field stay untouched —
   * a form that opened empty would delete every field the person did not retype,
   * and the one they came to change would look like the only one there was.
   */
  const configDirty = openedTarget !== undefined
    && Object.entries(config).some(([key, value]) => value !== configFieldValue(openedTarget, key))

  const reload = useCallback(async () => {
    setBusy(true)
    // **No session, and the Host accepts that.** This page draws the registry,
    // and the `main` slot is `scope: 'root'`: it has no conversation to name. Each
    // row's `writable` comes back `false`, which is the honest value — the pair
    // `(session, target)` does not exist here, so no authority is being claimed.
    const answer = await list()
    if (answer.ok) {
      setTargets(answer.value.targets)
      setConnectors(answer.value.connectors)
      setError(undefined)
    } else {
      // **A refusal is a sentence for a person, and an empty message means the
      // transport never answered.** Printing the code there (`NO_TRANSPORT`) is
      // the framework's vocabulary; the phrase below is the product's. Every
      // other code carries a message the Host wrote for a person.
      setError(answer.error.message === ''
        ? (answer.error.code === 'NO_TRANSPORT' ? t('error.noTransport') : answer.error.code)
        : answer.error.message)
    }
    setLoaded(true)
    setBusy(false)
    // **`t` is a dependency, not a constant.** The renderer mints a new translator
    // per locale revision, and this callback stamps a phrase from it into state —
    // a captured mount-time translator would leave the error in the language the
    // page was opened in after a switch.
  }, [t])

  /**
   * Open one row, or close the open one.
   *
   * **The drafts are seeded on open and discarded on close.** A field left
   * typed into a row that is now closed would either be saved by a Save nobody
   * pressed or shown as if it were the stored value; the disclosure closing is
   * the person saying they are done with it.
   */
  const toggleRow = useCallback((target: TargetRow) => {
    setOpened(current => (current === target.label ? undefined : target.label))
    setSections(new Set())
    setCredentials({})
    setConfig({})
    setCredentialError(undefined)
    setConfigError(undefined)
    // The description editor belongs to the row that is open, so closing it
    // discards a draft nobody saved — the same rule the credential and settings
    // drafts follow.
    setEditingDescription(undefined)
    setDescriptionDraft('')
    setDescriptionError(undefined)
  }, [])

  /** Open one section or close it, leaving the other where it was. */
  const toggleSection = useCallback((which: Section) => {
    setSections(current => {
      const next = new Set(current)
      if (next.has(which)) next.delete(which)
      else next.add(which)
      return next
    })
  }, [])

  /**
   * Save the credential block one row is showing.
   *
   * **Only the fields the person filled are sent**, so a form opened to change a
   * token does not restate a secret key the store never handed back. The
   * connector's `parse` decides what a partial value means; a refused field
   * comes back as its sentence.
   */
  const saveCredentials = useCallback(async (target: TargetRow) => {
    setCredentialSaving(true)
    setCredentialError(undefined)
    const answer = await setCredential({ target: target.label }, 'form', credentials)
    setCredentialSaving(false)
    if (!answer.ok) {
      setCredentialError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    setCredentials({})
    await reload()
  }, [credentials, reload])

  /**
   * Save one visited resource's credential.
   *
   * **The same write the conversation's card makes**, through `credential/set`:
   * the connector that owns the resource's protocol parses the fields and the
   * value lands under the resource's own scope. The only difference is who
   * asked — a person pressing Save on this page rather than a card in a
   * composer.
   *
   * **Replacing is the point.** A host that used to take a password and now
   * takes a key is configured by writing the new one over the old; nothing here
   * reads the stored value first, and nothing needs to.
   */
  const saveResourceCredential = useCallback(async () => {
    const pending = editingResource
    if (pending === undefined) return
    setResourceSaving(true)
    setResourceError(undefined)
    const answer = await setCredential({
      target: pending.target.label,
      resource: pending.id,
      ...(pending.namespace === undefined ? {} : { namespace: pending.namespace }),
    }, 'form', resourceDraft)
    setResourceSaving(false)
    if (!answer.ok) {
      // **The refusal stays on the dialog, not on the row.** It is a sentence
      // about the fields in front of the person, and a row that closed its
      // dialog would show it nowhere they could act on it.
      setResourceError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    setEditingResource(undefined)
    setResourceDraft({})
    await reload()
  }, [editingResource, resourceDraft, reload])

  /** Save the settings block one row is showing. */
  const saveConfig = useCallback(async (target: TargetRow) => {
    setConfigSaving(true)
    setConfigError(undefined)
    const answer = await writeConfig(target.label, config)
    setConfigSaving(false)
    if (!answer.ok) {
      setConfigError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    setConfig({})
    await reload()
  }, [config, reload])

  /** Rewrite one environment's description, and leave every other field alone. */
  const saveDescription = useCallback(async (target: TargetRow) => {
    setDescriptionSaving(true)
    setDescriptionError(undefined)
    const trimmed = descriptionDraft.trim()
    const answer = await setDescription(target.label, target.kind, trimmed === '' ? undefined : trimmed)
    setDescriptionSaving(false)
    if (!answer.ok) {
      setDescriptionError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    setEditingDescription(undefined)
    setDescriptionDraft('')
    await reload()
  }, [descriptionDraft, reload])

  /**
   * Obtain one visited resource's credential from the system that issues it.
   *
   * **Awaited, and the row redraws from the answer.** There is no event for this
   * path — the panel's background arm announces because a button must not hold a
   * connection, but a page button has nothing to hold — so returning early would
   * leave the row unchanged whether the call worked or not.
   */
  const obtainCredential = useCallback(async (
    target: TargetRow,
    resource: { readonly kind: string; readonly id: string; readonly namespace?: string },
  ) => {
    const key = `${resource.kind}/${resource.namespace ?? ''}/${resource.id}`
    // **A ref would be the synchronous guard**; this set is enough because the
    // only way to press twice before a render is a keyboard repeat, and the
    // button is disabled by the same state that draws the marker.
    if (issuing.has(key)) return
    setIssuing(current => new Set(current).add(key))
    setIssueError(undefined)
    const answer = await issueResourceCredential(target.label, resource.id, resource.namespace)
    setIssuing(current => {
      const next = new Set(current)
      next.delete(key)
      return next
    })
    if (!answer.ok) {
      setIssueError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    await reload()
  }, [issuing, reload])

  /**
   * Forget one roster entry, and report what went with it.
   *
   * **The Host does the whole removal in one call**, so this cannot half-succeed:
   * the hops come out of every route and the credential is deleted before the
   * click ever reaches a person's confirmation dialog as a decision.
   */
  const confirmForget = useCallback(async () => {
    const pending = forgetting
    if (pending === undefined) return
    setForgetSaving(true)
    setForgetError(undefined)
    const answer = await removeResource(pending.target, pending.id, pending.namespace, pending.kind)
    setForgetSaving(false)
    if (!answer.ok) {
      setForgetError(answer.error.message === '' ? answer.error.code : answer.error.message)
      return
    }
    setForgetting(undefined)
    await reload()
  }, [forgetting, reload])


  useEffect(() => { void reload() }, [reload])

  // **The page draws the registry, so it is stale the moment the registry
  // moves.** `subscribeEvents` is already published process-wide by the client
  // plugin — importing `list` alone meant a credential filed from a conversation,
  // or a route the model added, left this page showing `No credential yet` until
  // somebody pressed Refresh. The panel and the page draw the same facts and must
  // recover from the same frames.
  useEffect(() => subscribeEvents(event => {
    if (event.kind === 'target-changed' || event.kind === 'mode-changed') void reload()
  }), [reload])

  useEffect(() => subscribeReconnected(() => { void reload() }), [reload])

  return (
    <div className={C.page}>
      <div className={C.column}>
        <header className={C.header}>
          <div className={C.titleRow}>
            <h1 className={C.title}>{t('page.title')}</h1>
            {/*
              **Two icon buttons, side by side.** Add is the page's primary
              action and refresh is maintenance; making one a word and the other
              a glyph would read as two kinds of thing rather than two actions on
              the same list.
            */}
            <div className={C.actions}>
              <button
                type="button"
                className={C.refresh}
                onClick={() => { setAdding(true) }}
                aria-label={t('add.open')}
                title={t('add.open')}
              >
                <IconPlusOutlineRegular />
              </button>
              <button
                type="button"
                className={C.refresh}
                data-busy={busy}
                onClick={() => { void reload() }}
                aria-label={t('page.refresh')}
                title={t('page.refresh')}
              >
                {/* The shell's own refresh glyph: a circular arrow in currentColor. */}
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path
                    d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3.2h-3.2"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </div>
          <p className={C.lead}>{t('page.lead')}</p>
        </header>

        {error !== undefined && <p className={C.error} role="alert">{error}</p>}

        <section className={C.section} aria-label={t('page.title')}>
          <div className={C.rows} aria-busy={!loaded}>
            {!loaded && [0, 1, 2].map(index => (
              <div key={index} className={C.row}>
                <div className={C.skeletonLine} />
                <div className={C.skeletonLine} data-short="true" />
              </div>
            ))}

            {loaded && targets.length === 0 && (
              <div className={C.empty}>{t('page.empty')}</div>
            )}

            {loaded && targets.map(target => {
              const credential = credentialFor(target, t)
              const hopCount = hops(target)
              return (
                <div key={target.label} className={C.row}>
                  <div className={C.identity}>
                    {/*
                      **The connector's mark, then the name.** The same drawing
                      the panel draws, for the same reason: the kind's name is a
                      fact about the install, and the environment's own label is
                      what a person is looking for. The mark says which connector
                      in the space the capsule was taking, and its tone says
                      whether the credential is usable.
                    */}
                    <ConnectorMark target={target} connectors={connectors} t={t} resolveText={resolveText} />
                    <span className={C.name}>{target.label}</span>
                    {!target.served && (
                      <Tag tone="danger">{t('page.connectorMissing')}</Tag>
                    )}
                  </div>

                  {/*
                    **The description, and the only control that edits it.**
                    The model reads this sentence to know which environment a
                    person meant, so it is a field somebody will want to fix
                    without deleting the target and every credential filed under
                    it. Editing is in place: the row is where the sentence is
                    read, so it is where it is rewritten.

                    An environment with no description still gets the control —
                    otherwise the one state a person most wants to change would
                    be the one with nothing to press.
                  */}
                  {editingDescription === target.label ? (
                    <div className={C.descriptionEdit}>
                      {/* **A textarea, because a description is prose that may
                          run to more than one line — and because Enter belongs
                          to the text, not to Save.** A single-line input strips
                          the newlines a person types; an Enter handler that
                          submitted instead made the one key they use to start a
                          sentence commit the change. Saving is the button.
                          Escape still cancels, which is the only key binding a
                          form needs when nothing else is competing for it. */}
                      <textarea
                        className={C.descriptionInput}
                        value={descriptionDraft}
                        placeholder={t('page.descriptionPlaceholder')}
                        disabled={descriptionSaving}
                        rows={2}
                        autoFocus
                        onChange={event => { setDescriptionDraft(event.target.value) }}
                        onKeyDown={event => {
                          if (event.key === 'Escape') {
                            setEditingDescription(undefined)
                            setDescriptionDraft('')
                            setDescriptionError(undefined)
                          }
                        }}
                      />
                      {descriptionError !== undefined && (
                        <p className={C.blockError} role="alert">{descriptionError}</p>
                      )}
                      <div className={C.descriptionActions}>
                        <Button
                          size="sm"
                          disabled={descriptionSaving}
                          onClick={() => {
                            setEditingDescription(undefined)
                            setDescriptionDraft('')
                            setDescriptionError(undefined)
                          }}
                        >
                          {t('page.descriptionCancel')}
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={descriptionSaving}
                          onClick={() => { void saveDescription(target) }}
                        >
                          {t('page.descriptionSave')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className={C.descriptionRow}>
                      {target.description !== undefined && (
                        <p className={C.description}>{target.description}</p>
                      )}
                      <button
                        type="button"
                        className={C.descriptionEditButton}
                        aria-label={t('page.descriptionEdit')}
                        title={t('page.descriptionEdit')}
                        onClick={() => {
                          setEditingDescription(target.label)
                          setDescriptionDraft(target.description ?? '')
                          setDescriptionError(undefined)
                        }}
                      >
                        <IconEditOutlineRegular />
                      </button>
                    </div>
                  )}

                  <div className={C.facts}>
                    {/*
                      **The credential's state, stated; the gear, acted on.** Two
                      different kinds of thing, drawn as two: a fact about the
                      environment has no hover and no pointer, and the one control
                      on the row is the gear that opens its settings. A single
                      capsule carrying both would be a statement shaped like a
                      button.

                      The dot is the state's shape, not its colour alone — a
                      reader who cannot separate the tones still sees that there
                      is a state here, and the words name it (WCAG 1.4.1).
                    */}
                    <span className={C.state} data-tone={credential.dot}>
                      <span aria-hidden className={C.credentialDot} />
                      {credential.text}
                    </span>
                    {target.resources.length > 0 && (
                      <span>
                        {t(target.resources.length === 1 ? 'page.resourceOne' : 'page.resourceMany', {
                          count: target.resources.length,
                        })}
                      </span>
                    )}
                    {target.resources.length > 0 && hopCount > 0 && (
                      <span aria-hidden className={C.dot}>·</span>
                    )}
                    {hopCount > 0 && (
                      <span>
                        {t(hopCount === 1 ? 'row.hopOne' : 'row.hopMany', { count: hopCount })}
                      </span>
                    )}
                    <button
                      type="button"
                      className={C.gearButton}
                      aria-expanded={opened === target.label}
                      // **Only while the block exists.** `aria-controls` names an
                      // element; pointing it at an id nothing renders tells a
                      // screen reader about a region it cannot find.
                      {...(opened === target.label ? { 'aria-controls': `configure-${target.label}` } : {})}
                      aria-label={t('page.configure')}
                      title={t('page.configure')}
                      onClick={() => { toggleRow(target) }}
                    >
                      <IconSettingsOutlineRegular />
                    </button>
                  </div>

                  {opened === target.label && (
                    <div className={C.blocks} id={`configure-${target.label}`}>
                      {/*
                        **Two collapsed sections, not two open forms.** Opening
                        the row says "I am looking at this environment's
                        settings"; it does not say "fill in every field". A person
                        who came to change one thing opens the one section that
                        holds it, and the other keeps its place without spending
                        the row's height.

                        **Each section saves on its own, from its own header.**
                        A credential is a secret written through the connector's
                        `parse`; a configuration is an opaque value the connector
                        validates. One Save across both could not say which store
                        refused it, and the two live at different urls anyway.
                      */}
                      <Block
                        title={t('block.credentials')}
                        open={sections.has('credentials')}
                        onToggle={() => { toggleSection('credentials') }}
                        t={t}
                        save={(
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={!target.served || credentialSaving
                              || !draftComplete(credentialSchemaOf(target, connectors), credentials as SchemaValue)}
                            onClick={() => { void saveCredentials(target) }}
                          >
                            {t('block.save')}
                          </Button>
                        )}
                        error={credentialError}
                      >
                        {credentialFields(target, connectors, resolveText).map(field => (
                          <label key={field.key} className={C.inlineField}>
                            <span className={C.fieldName}>{field.label}</span>
                            <Input
                              {...(C.fieldInput === undefined ? {} : { className: C.fieldInput })}
                              type={field.secret ? 'password' : 'text'}
                              autoComplete={field.secret ? 'new-password' : 'off'}
                              value={credentials[field.key] ?? ''}
                              placeholder={STORED_HINT}
                              disabled={!target.served || credentialSaving}
                              onChange={event => {
                                setCredentials(current => ({ ...current, [field.key]: event.target.value }))
                              }}
                            />
                          </label>
                        ))}
                      </Block>

                      {hasConfig(target, connectors) && (
                        <Block
                          title={t('block.settings')}
                          open={sections.has('settings')}
                          onToggle={() => { toggleSection('settings') }}
                          t={t}
                          save={(
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={configSaving || !configDirty}
                              onClick={() => { void saveConfig(target) }}
                            >
                              {t('block.save')}
                            </Button>
                          )}
                          error={configError}
                        >
                          {configFields(target, connectors, resolveText).map(field => (
                            <label key={field.key} className={C.inlineField}>
                              <span className={C.fieldName}>{field.label}</span>
                              <Input
                                {...(C.fieldInput === undefined ? {} : { className: C.fieldInput })}
                                value={config[field.key] ?? configFieldValue(target, field.key)}
                                disabled={configSaving}
                                onChange={event => {
                                  setConfig(current => ({ ...current, [field.key]: event.target.value }))
                                }}
                              />
                            </label>
                          ))}
                        </Block>
                      )}

                      {/*
                        **Visited resources: a record of what has been learned,
                        not a manifest of what exists.** Every name a listing
                        returned, every hop a route filed, and every entry a
                        person typed. It is the list `targets_connect` can name
                        from, which is why it belongs beside the settings rather
                        than in the sidebar: it is configuration-shaped.

                        **It sits outside the Save-bearing blocks.** Nothing here
                        is a draft — the only action is forgetting an entry, and
                        that is a call of its own with its own confirmation.
                      */}
                      <Block
                        title={t('page.visited')}
                        open={sections.has('visited')}
                        onToggle={() => { toggleSection('visited') }}
                        t={t}
                        save={null}
                        error={undefined}
                      >
                        <p className={C.blockLead}>{t('page.visitedLead')}</p>
                        {/* **The failure belongs beside the section it came from.**
                            A refusal on one row would disappear the moment that
                            row scrolled; one sentence for the section is what a
                            person can read after the row was redrawn. */}
                        {issueError !== undefined && (
                          <p className={C.blockError} role="alert">{issueError}</p>
                        )}
                        {target.resources.length === 0 ? (
                          <p className={C.blockEmpty}>{t('page.visitedEmpty')}</p>
                        ) : (
                          <ul className={C.visited}>
                            {target.resources.map(resource => {
                              const state = target.resourceCredential?.[
                                `${resource.kind}/${resource.namespace ?? ''}/${resource.id}`
                              ]
                              return (
                                <li key={`${resource.kind}/${resource.namespace ?? ''}/${resource.id}`} className={C.visitedRow}>
                                  <span className={C.visitedKind}>{resource.kind}</span>
                                  <span className={C.visitedId} title={resource.id}>{resource.id}</span>
                                  {resource.namespace !== undefined && (
                                    <span className={C.visitedMeta}>{resource.namespace}</span>
                                  )}
                                  {resource.protocol !== undefined && (
                                    <span className={C.visitedMeta}>{resource.protocol}</span>
                                  )}
                                  {/*
                                    **The state is the control.** A resource whose
                                    credential a person types says what it is and
                                    opens the card in the same place: two words for
                                    one action, drawn twice at the same size, was
                                    the row asking the same question twice.

                                    **A credential a person types is the only case
                                    this can be.** A cluster's credential is
                                    minted by its system, so there is nothing to
                                    type and the row keeps the obtain control.

                                    **It reads the state to choose its word, and
                                    nothing else.** A credential already filed
                                    says Update; one that is not says Set. What
                                    it is — a key or a password — is not shown,
                                    because nothing durable records it: whether a
                                    value works is decided when a channel opens.
                                  */}
                                  {editableBy(resource, connectors) ? (
                                    <button
                                      type="button"
                                      className={C.visitedState}
                                      data-tone={state === undefined || state === 'absent' ? 'warn' : 'quiet'}
                                      data-action="true"
                                      onClick={() => {
                                        setEditingResource({
                                          target,
                                          kind: resource.kind,
                                          id: resource.id,
                                          ...(resource.namespace === undefined ? {} : { namespace: resource.namespace }),
                                          ...(resource.protocol === undefined ? {} : { protocol: resource.protocol }),
                                        })
                                        // **The dialog opens at the schema's own starting
                                        // point**, so the chooser is already on whichever proof
                                        // the connector says this kind of system takes.
                                        const form = resourceFormOf(resource, connectors)
                                        setResourceDraft(
                                          form === undefined ? {} : initialValues(fieldsOf(form.schema)),
                                        )
                                        setResourceError(undefined)
                                      }}
                                    >
                                      {state === undefined || state === 'absent'
                                        ? t('page.resourceCredentialSet')
                                        : t('page.resourceCredentialUpdate')}
                                    </button>
                                  ) : (
                                    <span className={C.visitedState} data-tone={state === 'absent' ? 'warn' : 'quiet'}>
                                      {state === undefined || state === 'absent'
                                        ? t('page.credentialAbsent')
                                        : t('page.credentialUnchecked')}
                                    </span>
                                  )}
                                  {/*
                                    **The one action a person cannot do elsewhere.**
                                    A credential its system mints — a cluster's
                                    kubeconfig — has no fields to type, so the
                                    form that collects an account's key pair would
                                    put the wrong secret in the right slot. The
                                    button asks the system for it instead, and
                                    only where that is true: a resource with a
                                    protocol asks its protocol connector for a
                                    password, which the dialog above draws.
                                  */}
                                  {issuableBy(resource, connectors) && (
                                    <button
                                      type="button"
                                      className={C.visitedObtain}
                                      aria-label={t('page.visitedObtain')}
                                      title={t('page.visitedObtain')}
                                      disabled={issuing.has(`${resource.kind}/${resource.namespace ?? ''}/${resource.id}`)}
                                      onClick={() => { void obtainCredential(target, resource) }}
                                    >
                                      {t('page.visitedObtain')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={C.visitedForget}
                                    aria-label={t('page.visitedForget')}
                                    title={t('page.visitedForget')}
                                    onClick={() => {
                                      setForgetting({
                                        target: target.label,
                                        kind: resource.kind,
                                        id: resource.id,
                                        ...(resource.namespace === undefined ? {} : { namespace: resource.namespace }),
                                      })
                                      setForgetError(undefined)
                                    }}
                                  >
                                    <IconTrashOutlineRegular />
                                  </button>
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </Block>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        <section className={C.section} aria-label={t('page.connectors')}>
          <h2 className={C.sectionTitle}>{t('page.connectors')}</h2>
          <div className={C.rows}>
            {connectors.length === 0 && loaded && (
              <div className={C.empty}>{t('page.connectorsEmpty')}</div>
            )}
            {connectors.length > 0 && (
              <div className={C.connectors}>
                {connectors.map(connector => (
                  <div key={connector.id} className={C.connector}>
                    {/*
                      **The connector's own name, and nothing that belongs to the
                      install.** `huaweicloud#5` was a registration counter and
                      `kind huaweicloud` was the same word twice — neither is a
                      fact a person chooses anything by. What this list answers is
                      "what can I add", so it says the name and, when the
                      connector has an icon, draws it.
                    */}
                    {connector.icon !== undefined && (
                      <span className={C.connectorMark} aria-hidden="true">
                        <svg viewBox="0 0 16 16" focusable="false">
                          {connector.icon.paths.map((d, ordinal) => (
                            <path
                              // oxlint-disable-next-line no-array-index-key -- a path's position is its identity
                              key={ordinal}
                              d={d}
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          ))}
                        </svg>
                      </span>
                    )}
                    <span className={C.connectorName}>
                      {connector.label === undefined ? connector.id : resolveText(connector.label)}
                    </span>
                    {/* **What it can be used for, in a word a person knows.**
                        The kind and protocol ids are the framework's vocabulary;
                        this says the same thing in the product's. */}
                    <span className={C.connectorMeta}>
                      {connector.roles?.includes('target') === true && (
                        <span className={C.connectorRole}>{t('page.roleTarget')}</span>
                      )}
                      {connector.roles?.includes('transport') === true && (
                        <span className={C.connectorRole}>{t('page.roleTransport')}</span>
                      )}
                      {connector.roles?.includes('protocol') === true && (
                        <span className={C.connectorRole}>{t('page.roleSpeaks', { protocol: connector.protocol ?? '' })}</span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      <AddEnvironment
        open={adding}
        connectors={connectors}
        t={t}
        resolveText={resolveText}
        onClose={() => { setAdding(false) }}
        onCreated={() => { void reload() }}
      />

      {/*
        **One visited resource's credential, drawn from the declaration its
        protocol connector owns.** The same fields the conversation's card would
        draw — the form's schema and the picker's hiding rule — but this page
        names no conversation, so a card inside one is not available here.

        **Nothing reads the stored value.** A host that used to take a password
        and now takes a key is switched by writing the new one; the fields open
        empty every time, because the store hands nothing back and a prefilled
        secret would be one the page could read.
      */}
      <Modal
        open={editingResource !== undefined}
        onClose={() => { setEditingResource(undefined); setResourceDraft({}); setResourceError(undefined) }}
        title={editingResource === undefined
          ? ''
          : t('page.resourceCredentialTitle', { resource: editingResource.id })}
        closeLabel={t('page.resourceCredentialCancel')}
        {...(C.dialog === undefined ? {} : { className: C.dialog })}
        footer={(
          <>
            <Button
              variant="outline"
              disabled={resourceSaving}
              onClick={() => { setEditingResource(undefined); setResourceDraft({}); setResourceError(undefined) }}
            >
              {t('page.resourceCredentialCancel')}
            </Button>
            <Button
              variant="primary"
              disabled={resourceSaving || editingResource === undefined
                || !draftComplete(
                  resourceFormOf(editingResource, connectors)?.schema,
                  resourceDraft as SchemaValue,
                  resourceFormOf(editingResource, connectors)?.hidesWhen,
                )}
              onClick={() => { void saveResourceCredential() }}
            >
              {t('page.resourceCredentialSave')}
            </Button>
          </>
        )}
      >
        {editingResource !== undefined && (() => {
          const form = resourceFormOf(editingResource, connectors)
          if (form === undefined) return <p className={C.blockEmpty}>{t('page.credentialEmptyForm')}</p>
          return (
            <>
              <CredentialFields
                schema={form.schema}
                {...(form.hidesWhen === undefined ? {} : { hidesWhen: form.hidesWhen })}
                t={t}
                value={resourceDraft as SchemaValue}
                onChange={next => { setResourceDraft(next) }}
                // **The connector's own words, in the reader's language.** A
                // schema may declare a field's name as `{ en, zh }`, and only
                // this surface's host knows which half to draw.
                resolveText={resolveText}
              />
              {resourceError !== undefined && <p className={C.blockError} role="alert">{resourceError}</p>}
            </>
          )
        })()}
      </Modal>

      {/*
        **Forgetting one entry is a wider change than the row it sits on**, so it
        is confirmed rather than pressed through: the hops that named it come out
        of every route — in this environment and in any other — and the
        credential filed for it is deleted. The hop list is worked out from the
        snapshot, so it describes what is true now rather than what was true when
        the row was drawn, and it names each affected route by target so a person
        can check the list instead of trusting a count.
      */}
      <Modal
        open={forgetting !== undefined}
        onClose={() => { setForgetting(undefined); setForgetError(undefined) }}
        title={t('page.forgetTitle', {
          resource: forgetting === undefined ? '' : `${forgetting.kind}/${forgetting.id}`,
        })}
        description={t('page.forgetNothingOnSystem')}
        tone="warning"
        closeLabel={t('page.forgetClose')}
        {...(C.dialog === undefined ? {} : { className: C.dialog })}
        footer={(
          <>
            <Button variant="outline" disabled={forgetSaving} onClick={() => {
              setForgetting(undefined)
              setForgetError(undefined)
            }}>
              {t('page.forgetCancel')}
            </Button>
            <Button variant="primary" disabled={forgetSaving} onClick={() => { void confirmForget() }}>
              {t('page.forgetConfirm')}
            </Button>
          </>
        )}
      >
        {forgetting !== undefined && (
          <>
            <p className={C.dialogBody}>{t('page.forgetCredential')}</p>
            <ForgetPaths target={targets.find(row => row.label === forgetting.target)} forgetting={forgetting} t={t} />
            {forgetError !== undefined && <p className={C.blockError} role="alert">{forgetError}</p>}
          </>
        )}
      </Modal>
    </div>
  )
}

/**
 * The paths a removal would take out, as sentences.
 *
 * **Counted from the snapshot, not from the roster entry**, because the entry
 * itself says nothing about who names it — the routes do. A caller that showed
 * "1 path" from a number would have no way to say which path, and the person
 * confirming the removal is exactly the one who needs to know.
 *
 * @param props - the target the entry belongs to, the entry, and the translator.
 * @returns the sentence and, when there are any, the hops themselves.
 */
function ForgetPaths({ target, forgetting, t }: {
  readonly target: TargetRow | undefined
  readonly forgetting: { readonly target: string; readonly kind: string; readonly id: string; readonly namespace?: string }
  readonly t: Translate
}): ReactNode {
  if (target === undefined) return null

  // The same resolution `walkRoute` uses: a hop with no `target` names the
  // roster of the target whose route it was written in.
  const affected: RemovedHopRow[] = []
  for (const row of [target]) {
    for (const field of ['route', 'serviceRoute'] as const) {
      for (const hop of row[field] ?? []) {
        if (hop.resource.kind !== forgetting.kind || hop.resource.id !== forgetting.id) continue
        if ((hop.resource.namespace ?? undefined) !== forgetting.namespace) continue
        affected.push({ target: row.label, field, resource: `${hop.resource.kind}/${hop.resource.id}` })
      }
    }
  }

  // A hop in another target's route is not on this page's snapshot of the open
  // row, so it is not visible here; the Host's report is what names those. This
  // sentence therefore speaks only for what this page can see.
  if (affected.length === 0) return <p className={C.dialogBody}>{t('page.forgetNoHops')}</p>
  return (
    <>
      <p className={C.dialogBody}>{t('page.forgetHops', { count: affected.length })}</p>
      <ul className={C.forgetList}>
        {affected.map(hop => (
          <li key={`${hop.target}/${hop.field}/${hop.resource}`} className={C.forgetHop}>
            {t('page.forgetHopLine', { target: hop.target, field: hop.field, resource: hop.resource })}
          </li>
        ))}
      </ul>
    </>
  )
}