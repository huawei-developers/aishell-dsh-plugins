/**
 * The operations panel: what this Session can reach, and what is happening to it.
 *
 * ## What a person actually wants here
 *
 * Not a row of records — **the answer to one question, asked twice a minute**:
 * *"what is the agent doing to my systems right now, and may it?"*
 *
 * That reading drives every decision below, and it is the argument
 * `content-first-noise-reduction` makes: keep the frame small, keep secondary
 * content behind disclosure, and never move what the person is reading. A panel
 * that shows a badge per row, a word per row and a button per row is a demo — it
 * renders the data model rather than the answer.
 *
 * So the panel shows, in order of what a person scans:
 *
 * 1. **A state line the eye can find without reading** — a shape and a word. A
 *    busy environment leads, because it is the only thing that changes on its
 *    own.
 * 2. **The environments**, one line each: the name, and the single fact that
 *    decides whether it can be used.
 * 3. **Everything else behind disclosure** — authority, resource count, the
 *    credential's identity. They are true and worth having; they are not what the
 *    person opened the panel for, and printing them on every row is the noise the
 *    guidance names.
 *
 * ## Why the busy state is a shape and not colour alone
 *
 * WCAG 1.4.1: colour is never the only carrier. `●` means "this Session holds a
 * channel", `◐` means "a tool call is using it now", `○` means neither. The shape
 * changes, the row height does not — a list that grows as work starts is a list
 * that jumps under the pointer.
 *
 * ## Why every colour is a host token
 *
 * The panel is rendered inside the shell's own sidebar, in whichever theme the
 * person chose. A palette of its own would be a second theme to keep in step and
 * would be wrong in half the app. The names used here are the ones it defines
 * (`--dsw-alias-label-*`,
 * `--dsw-alias-state-*`, `--dsw-radius-*`), so the panel follows a theme change
 * with no code of its own.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/OperationsPanel
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { RiskConfirmation, Tag, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  gateStillAsks, list, probeTarget, setPermission, subscribeEvents, subscribeReconnected, TIER_ORDER, widensAuthority,
  type ConnectorRow,
  type PermissionTier,
  type TargetRow,
} from './api.ts'
import { ConnectorMark } from './ConnectorMark.tsx'
import styles from './panel.module.css'

/** The bound translator for this plugin's dictionary. */
type Translate = TranslateNS<'aishell-connectors'>

/**
 * What the Host injects into this tab's body.
 *
 * `t` is not this package's to build: the slot declaration names a locale
 * namespace, and the framework injects the bound translator for it. Declaring it
 * here is what makes a typo in a key a compile error rather than an empty
 * string on screen.
 */
export interface OperationsPanelInjected {
  /** The Session the tab is drawn in. */
  readonly sessionId: string
  /**
   * Open the configuration page.
   *
   * **Injected rather than reached for**, because a slot body has no `ctx`: the
   * framework owns the component and hands it only what the registration's
   * `inject` callback returned. The client plugin holds the context and supplies
   * this, which is also what keeps the panel and the left-sidebar entry pointing
   * at one panel id instead of two spellings of it.
   */
  readonly openConfiguration: () => void
  /**
   * The active language, resolved by the framework.
   *
   * **A connector's name is `LocalizedText`, and this is how a surface picks one
   * spelling.** `t` translates this package's own copy; it knows nothing about a
   * connector that shipped its name in two languages, and a row that fell back to
   * `en` would read a Chinese panel out in English on exactly the word a person
   * needs to identify the environment.
   */
  readonly resolveText: (text: { readonly en: string; readonly zh?: string }) => string
}

/**
 * What the framework injects: this package's own face plus the locale seat.
 *
 * The two are separate because only the first is filled by the slot's `inject`
 * callback. `t` comes from the registration's `locale:` field, and folding it
 * into the injected shape asked the callback to produce a translator it does not
 * have.
 */
type OperationsPanelProps =
  & { readonly useTabInfo: () => TabInfoLike }
  & OperationsPanelInjected
  & PropsLocale<'aishell-connectors'>

/**
 * How many rows the panel shows before the rest go behind disclosure.
 *
 * Five is what a sidebar holds without scrolling on a laptop, and the "N more"
 * row is one click — the panel is a glance, not a registry browser, and the
 * configuration page is the place that lists everything.
 */
const VISIBLE_ROWS = 5

/** What the tab hook gives the body. */
interface TabInfoLike {
  readonly tab: { readonly visible: boolean }
  readonly panel: { readonly isFloating: boolean }
}

/**
 * The capsule a fact is shown in.
 *
 * **A tag, because the design system already has one.** `@deepseek-ai/dsh-client-ui-primitives`
 * exports `Tag` — a read-only capsule at 11px, exactly what a kind name or a
 * credential state is. Its own doc says so: "the 11px read-only badge is `Tag`".
 * Writing a second capsule beside a shipped one is how a product ends up with
 * two slightly different pills that drift apart.
 *
 * `Pill` is the other half of that pair: the *selectable* capsule, which takes
 * `onClick`. The permission track is neither a badge nor a one-shot button — it
 * is a slider with a travelling handle — so it stays this package's own.
 *
 * @param props - the tone, the label, and an optional class for placement.
 */
function Capsule({ tone, className, children }: {
  readonly tone?: TagTone | undefined
  readonly className?: string | undefined
  readonly children?: ReactNode
}): ReactNode {
  // `Tag`'s own `tone` is `TagTone | undefined`-incompatible under
  // exactOptionalPropertyTypes, so the absent case is expressed by *omitting*
  // the prop rather than by passing `undefined` — which is also what lets `Tag`
  // keep its `'outline'` default.
  return (
    <Tag {...(tone === undefined ? {} : { tone })} {...(className === undefined ? {} : { className })}>
      {children}
    </Tag>
  )
}

/**
 * The one phrase the meta line carries, when there is one worth carrying.
 *
 * `content-first-noise-reduction`: a row that says something on every line
 * teaches the eye to skip the line. So a healthy environment says its kind and
 * nothing else; only a fact that changes what the person does next gets words.
 *
 * **The tone is a `Tag` tone**, because the phrase is rendered as one — the
 * capsule the kind uses — so a state reads as the same kind of mark as the
 * classification beside it rather than as a different one. `undefined` means "no
 * capsule at all": silence is a different thing from a neutral badge.
 *
 * @param target - the row being drawn.
 * @param busy - whether a tool call is using it now.
 * @returns the phrase and its tag tone, or `undefined` when silence is the answer.
 */
function metaFor(
  target: TargetRow,
  t: Translate,
): { text: string; tone: TagTone } | undefined {
  if (!target.served) return { text: t('row.connectorMissing'), tone: 'danger' }
  switch (target.credential) {
    case 'absent': return { text: t('row.noCredential'), tone: 'warning' }
    case 'rejected': return { text: t('row.credentialRejected'), tone: 'danger' }
    // "Not verified" is not a warning: nothing was decided. `outline` is the
    // quietest tone the design system has, which is the right strength for a
    // fact that needs no action.
    case 'unverified': return { text: t('row.unverified'), tone: 'outline' }
    default: return undefined
  }
}

/** The stops, in the order the rail draws them. */
const TIERS = TIER_ORDER

/** The word for one tier, at the tier's own weight of meaning. */
function tierLabel(permission: PermissionTier, t: Translate): string {
  if (permission === 'readOnly') return t('permission.readOnly')
  if (permission === 'approvedWrite') return t('permission.approvedWrite')
  return t('permission.autonomousWrite')
}

/**
 * The permission control: a rail with one stop per tier, and the word for the
 * stop the handle rests on.
 *
 * ## Why a rail and not a switch
 *
 * A switch has two positions, so it cannot express "allowed, but ask me every
 * time" — the answer that makes this control worth its space. The rail draws
 * every tier as a resting place, so the two the handle is *not* on stay visible,
 * and a person can see what the next move would get them.
 *
 * ## Why it is dragged
 *
 * **A segmented control implies one press lands where it points; this one has
 * one handle.** Dragging is the gesture the shape already promises, so the hand
 * and the control agree: the handle follows the pointer, and the tier it is over
 * is the tier it will commit. The pointer is captured, because a gesture that
 * ended the moment it left a narrow rail would be unusable at speed.
 *
 * ## Why the word sits under the rail
 *
 * **Position alone is not a label.** The tiers differ in consequence, not in
 * degree, and the middle one behaves unlike both its neighbours. The current
 * word under the control is read in one glance; decoding a position against a
 * legend is two, and the legend is the part that gets skipped.
 *
 * ## Why each stop has its own tone
 *
 * The tiers are not a scale of one thing; they are different authorisations.
 * Green reads as the safe default, amber as "a person looks first", red as "this
 * lands without asking". That mapping is the design system's own — the same
 * `state-*` tones every other surface uses — so a person who has learned the
 * palette elsewhere reads this control without being taught it here.
 *
 * @param props - the tier in force, whether a write is in flight, the translator,
 *   the environment's name for the spoken label, and the handler.
 */
function PermissionTrack({ permission, pending, t, target, onChange, settling }: {
  readonly permission: PermissionTier
  readonly pending: boolean
  readonly t: Translate
  readonly target: string
  /** The tier an open confirmation is asking about, when this row is the one. */
  readonly settling?: PermissionTier | undefined
  readonly onChange: (next: PermissionTier) => void
}): ReactNode {
  const index = TIERS.indexOf(permission)
  /**
   * Which of the three segments is drawn as chosen.
   *
   * **Not the same as `permission` while a widening is being confirmed.** The
   * store still holds the old tier until the card is answered, and drawing from
   * it would put the marker back under the segment the person just left. So the
   * marker follows the tier being asked about, and only falls back to the one in
   * force when nothing is pending.
   */
  const chosen = settling === undefined ? index : TIERS.indexOf(settling)

  /**
   * The pill's box, read from the stop it sits under.
   *
   * **The three stops are not equal widths** — the chosen one carries a word and
   * the others a dot — so a fixed step per position would drift over the word it
   * is meant to highlight. Measuring the chosen stop and publishing its offset
   * and width is what keeps the pill exactly on it, whatever the language's
   * words are.
   */
  const track = useRef<HTMLSpanElement | null>(null)
  const [pill, setPill] = useState<{ readonly left: number; readonly width: number } | undefined>(undefined)
  /**
   * The width one stop takes when it carries its word.
   *
   * **Fixed across the three stops, so the control does not change size when the
   * answer changes.** `只读` is two characters and `授权写` three, and in English
   * `Read` against `Write`: sizing the chosen slot to its own word made the tray
   * narrow on one answer and wide on the next, and everything laid out beside it
   * moved. The widest stop of the current language sets the slot, so the tray is
   * one size for all three answers.
   *
   * Read by measuring real stops rather than from a hard-coded number: the width
   * depends on the font the host draws with and on the language, neither of which
   * this component can compute.
   */
  const [slot, setSlot] = useState<number | undefined>(undefined)

  useEffect(() => {
    const tray = track.current
    if (tray === null) return
    /**
     * Measure every stop's chosen shape, and keep the widest.
     *
     * A temporary copy of each stop is laid out invisibly with the chosen shape's
     * padding and its word shown, because the words of the stops not in force are
     * not in the document — they are drawn for the chosen one only.
     */
    const measureSlot = (): number => {
      let widest = 0
      for (const tier of TIERS) {
        const probe = document.createElement('button')
        probe.type = 'button'
        probe.className = C.tierDot ?? ''
        probe.dataset['chosen'] = 'true'
        probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none'
        probe.append(document.createElement('span'), document.createElement('span'))
        const [mark, word] = probe.children as unknown as [HTMLElement, HTMLElement]
        mark.className = C.tierSpot ?? ''
        word.className = C.tierWord ?? ''
        word.textContent = tierLabel(tier, t)
        tray.append(probe)
        widest = Math.max(widest, Math.ceil(probe.getBoundingClientRect().width))
        probe.remove()
      }
      return widest
    }

    const measure = (): void => {
      const widest = measureSlot()
      setSlot(current => (current === widest ? current : widest))
      const under = tray.querySelector<HTMLElement>('[data-chosen="true"]')
      if (under === null) return
      const outer = tray.getBoundingClientRect()
      const inner = under.getBoundingClientRect()
      const next = { left: inner.left - outer.left, width: inner.width }
      // **Only written when it moved**, so a re-measure from a resize does not
      // restart the pill's transition on every frame.
      setPill(current => (current?.left === next.left && current.width === next.width ? current : next))
    }
    measure()
    // **A language change re-renders the words at new widths**, and the tray is
    // sized by them; one observer on the tray catches both that and a resize.
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(tray)
    return () => { observer.disconnect() }
  }, [chosen, t])

  return (
    /*
     * **Three stops in one track, the chosen one named.** The shape is the design
     * system's own segmented control — a translucent tray and one raised pill that
     * slides — sized by what the stops say rather than by equal cells.
     *
     * ## Why only the stop in force carries its word
     *
     * Naming all three costs about 189px in a row that also holds the
     * environment's name, and the panel lists one row per environment. Naming the
     * one in force spends about 105px, still shows all three stops as reachable
     * dots, and answers the question a glance actually asks: which answer is in
     * force. The full sentence for a stop the pointer is over is still in its
     * `title` and `aria-label`.
     */
    <div
      className={C.tiers}
      data-pending={pending}
      style={{
        ...(pill === undefined ? {} : { '--pill-left': `${String(pill.left)}px`, '--pill-width': `${String(pill.width)}px` }),
        ...(slot === undefined ? {} : { '--stop-size': `${String(slot)}px` }),
      } as CSSProperties}
      role="group"
      aria-label={t('permission.group', { target, mode: tierLabel(permission, t) })}
    >
      <span className={C.tierTrack} ref={track}>
        <span aria-hidden className={C.tierPill} />
        {TIERS.map((tier, position) => (
          <button
            key={tier}
            type="button"
            className={C.tierDot}
            data-tier={tier}
            data-chosen={position === chosen}
            // **The chosen stop is disabled, which is what a switch does.** Asking
            // for the answer already in force is not an action, and a control
            // that offered it would send a write to record a no-op.
            disabled={pending || position === chosen}
            aria-pressed={position === chosen}
            aria-label={t(tierTitleKey(tier), { target })}
            title={t(tierTitleKey(tier), { target })}
            onClick={() => { onChange(tier) }}
          >
            <span aria-hidden className={C.tierSpot} />
            {/* Only the stop in force is named; the others are a dot. */}
            {position === chosen && <span className={C.tierWord}>{tierLabel(tier, t)}</span>}
          </button>
        ))}
      </span>
    </div>
  )
}

/**
 * Where one tier's hover text lives.
 *
 * The three titles are separate keys rather than one string listing all three:
 * a hover says what the thing under the pointer does, and a sentence naming the
 * other two answers a question the person did not ask.
 */
function tierTitleKey(tier: PermissionTier): 'permission.title.readOnly' | 'permission.title.approvedWrite' | 'permission.title.autonomousWrite' {
  if (tier === 'readOnly') return 'permission.title.readOnly'
  if (tier === 'approvedWrite') return 'permission.title.approvedWrite'
  return 'permission.title.autonomousWrite'
}

/**
 * One environment, as one line.
 *
 * ## Why the row is a single line
 *
 * The panel answers one question — what is this conversation doing to these
 * systems — and a row's second line was carrying facts that are configuration:
 * a hop count, a state capsule. Both belong on the page the gear opens, and the
 * row paid for them with height it did not need.
 *
 * What is left is the question's own answer, read left to right: **where the
 * settings are**, **which connector serves it**, **what it is called**, and
 * **what this conversation may do to it**. The last one is the only control that
 * changes a real system, so it owns the trailing edge and nothing competes with
 * it there.
 *
 * ## Why the state dot is gone
 *
 * A dot that said "healthy / needs attention" beside the name could not say
 * *which* fact it was about — a missing credential, a missing connector, a
 * refused key and a hop count all collapsed into one mark. The connector's own
 * mark carries the credential state in its colour, and the words for anything a
 * person must act on (a rejected credential, a missing connector) are said where
 * the row has room for a sentence. A target that is being operated gets its
 * indication from the row's own treatment, not from a bullet.
 */
function Row({ target, busy, pending, asking, connectors, t, resolveText, onSelectTier, onConfigure, onVerify }: {
  readonly target: TargetRow
  /** Whether a tool call is occupying this target right now. */
  readonly busy: boolean
  readonly pending: boolean
  readonly t: Translate
  /** The installed connectors, for the mark this row draws. */
  readonly connectors: readonly ConnectorRow[]
  /** The reader's language, for the connector's own name. */
  readonly resolveText: (text: { readonly en: string; readonly zh?: string }) => string
  /** The tier an open confirmation is about, when it is about this row. */
  readonly asking?: PermissionTier | undefined
  readonly onSelectTier: (next: PermissionTier) => void
  readonly onConfigure: () => void
  /** Ask the system whether this environment's credential works. */
  readonly onVerify: () => void
}): ReactNode {
  const alert = metaFor(target, t)

  return (
    <li className={C.row}>
      <div className={C.summary}>
        {/*
          **The gear leads.** It is the door to everything about this environment
          — its credential, its settings, the resources AI Shell has visited —
          and every row has one, so putting it first makes a column down the list
          that the eye finds without reading a single name.
        */}
        <button
          type="button"
          className={C.gear}
          data-busy={busy || undefined}
          aria-label={busy ? t('row.configureBusy', { target: target.label }) : t('row.configure', { target: target.label })}
          title={busy ? t('row.configureBusy', { target: target.label }) : t('row.configure', { target: target.label })}
          onClick={onConfigure}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
            />
            <path
              d="M13 8c0-.4 0-.7-.1-1l1.2-.9-1.2-2.1-1.4.5a4.9 4.9 0 0 0-1.7-1L9.6 2H6.4l-.2 1.5a4.9 4.9 0 0 0-1.7 1l-1.4-.5L1.9 6l1.2.9a5.6 5.6 0 0 0 0 2l-1.2.9 1.2 2.1 1.4-.5a4.9 4.9 0 0 0 1.7 1l.2 1.5h3.2l.2-1.5a4.9 4.9 0 0 0 1.7-1l1.4.5 1.2-2.1-1.2-.9c.1-.3.1-.6.1-1Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.1"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        {/*
          **A hairline, because two glyphs side by side read as one pair.** The
          gear is a control and the mark is a label; without a divider the eye
          files them as two icons of the same kind, and the row's first item stops
          saying "settings". The rule is vertical and one pixel tall in the row's
          own rhythm, so it separates without adding weight.
        */}
        <span aria-hidden className={C.gearRule} />

        {/*
          **The connector's mark, tinted by this target's credential state.** A
          drawing rather than the kind's name: it says which package serves the
          environment in the space a word would have taken from the label, and
          its colour says whether the credential is usable — the one fact about
          a row that changes what a person does next.
        */}
        <ConnectorMark target={target} connectors={connectors} t={t} resolveText={resolveText} />

        <span className={C.name} title={target.description ?? target.label}>{target.label}</span>

        {/*
          **What a person has to act on, in words.** A capsule here is the row's
          only spoken fact, so it appears only for something that needs a
          decision: a connector that is not installed, a credential that was
          refused, or one that was never filed.

          **"Not verified" is a button, and the rest are labels.** That badge is
          the one this row can settle in place: the credential is filed and
          nothing has asked the system whether it works, so a press runs the
          probe and the badge follows the answer. The others report a fact the
          person has to go and fix, which is not this row's action.
        */}
        {alert === undefined ? null : target.credential === 'unverified' ? (
          <button
            type="button"
            className={C.verifyBadge}
            onClick={() => { onVerify() }}
            disabled={busy || pending}
            title={t('row.verifyHint')}
          >
            <Tag tone={alert.tone}>{alert.text}</Tag>
          </button>
        ) : (
          <Capsule tone={alert.tone}>{alert.text}</Capsule>
        )}

        {/*
          **Authority owns the trailing edge.** It is the row's only control that
          changes a real system, and pinning it to the same place on every row is
          what makes the column scannable — the eye learns one position and reads
          the answer there without hunting.
        */}
        <span className={C.authority}>
          {target.served ? (
            <PermissionTrack
              permission={target.permission ?? (target.writable ? 'autonomousWrite' : 'readOnly')}
              pending={pending}
              settling={asking}
              t={t}
              target={target.label}
              onChange={onSelectTier}
            />
          ) : (
            <span
              className={C.permissionMissing}
              title={t('permission.titleMissing')}
              aria-label={t('permission.ariaMissing', { target: target.label })}
            >
              {t('permission.missing')}
            </span>
          )}
        </span>
      </div>
    </li>
  )
}

/**
 * The words the confirmation shows for the tier it is moving to.
 *
 * **The card only appears on a widening**, so it describes what starts rather
 * than what starts or stops: a move up hands the agent authority it did not
 * have. Which of the two write tiers it is moving to decides the sentence — one
 * puts a person in front of every write, the other stops doing that.
 *
 * @param to - the tier the control was moved to.
 * @param target - the environment's name, for the sentence.
 * @param t - the translator.
 * @returns the title and description the card shows.
 */
function gateCopy(
  to: PermissionTier,
  target: string,
  t: Translate,
): { readonly title: string; readonly description: string } {
  const title = to === 'approvedWrite' ? t('gate.title.approvedWrite') : t('gate.title.autonomousWrite')
  const description = to === 'approvedWrite'
    ? t('gate.description.confirm', { target })
    : t('gate.description.autonomous', { target })
  return { title, description }
}

/**
 * A refusal, as a sentence rather than a code.
 *
 * **`code: message` is for a log, not for a person.** The code belongs to the
 * protocol; a person reads the sentence, and the two are different audiences.
 * So this prints the message alone, and only for the codes a
 * person can do something about; anything else becomes one honest sentence
 * rather than a raw identifier they cannot act on.
 *
 * @param error - the refusal the Host answered with.
 * @returns what to show.
 */
function sentenceFor(error: { readonly code: string; readonly message: string }, t: Translate): string {
  // **An empty message is a transport failure**, which the client returns that
  // way: `fetch`'s own text is `TypeError: Failed to fetch`, a console's sentence
  // rather than a person's. Every other code carries a message the Host wrote for
  // a person, and a code with none falls back to the generic phrase rather than
  // printing the identifier.
  if (error.message !== '') return error.message
  return error.code === 'NO_TRANSPORT' ? t('error.noTransport') : t('error.generic')
}

/**
 * The panel body.
 *
 * @param props - the framework's tab hook and this plugin's business face.
 */
export function OperationsPanel({
  useTabInfo, sessionId, t, openConfiguration: leaveForConfiguration, resolveText,
}: OperationsPanelProps): ReactNode {
  const info = useTabInfo()
  const [targets, setTargets] = useState<readonly TargetRow[]>([])
  /**
   * The installed connectors, for their marks.
   *
   * **The icon belongs to the connector, not to the target.** A target row knows
   * only its `kind`, and the drawing is declared by the package that serves that
   * kind — one connector, many targets, one mark. Keeping the list here is what
   * lets a row look its own up without the Host repeating it per target.
   */
  const [connectors, setConnectors] = useState<readonly ConnectorRow[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  /**
   * Which environments a tool call is occupying right now.
   *
   * A set, not a "current one": several operations can run on different
   * environments at once, and the person's question is "which of mine are being
   * worked on". Kept from the stream alone — `busy: true` adds, `busy: false`
   * removes, and that frame is paired on every path, so a row cannot stay busy
   * after its work ended.
   */
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  /**
   * Environments whose authority write is in flight.
   *
   * A second press while the first is unanswered would race it: two writes for
   * one fact, and whichever reply lands last decides what the row shows. The pill
   * is disabled for the round trip, which is one small request.
   */
  const [pendingPermission, setPendingPermission] = useState<ReadonlySet<string>>(() => new Set())
  /**
   * The environment waiting on a widening acknowledgement, if any.
   *
   * One at a time: the dialog is modal, so a second press while it is open would
   * be a second gate over one decision.
   */
  const [confirmation, setConfirmation] = useState<
    { readonly target: string; readonly to: PermissionTier } | undefined
  >(undefined)
  /**
   * Whether the acknowledgement box is ticked. The confirm button stays dead
   * until it is, which is the point of `RiskConfirmation`.
   */
  const [acknowledged, setAcknowledged] = useState(false)
  /**
   * Synchronous guard for the confirmation's own submit.
   *
   * React state lags a frame, so a second click on "Switch out of read-only" would
   * read the same `confirmation` this closure captured and fire a second write.
   * A ref is the only thing updated in time to stop it.
   */
  const settling = useRef(false)
  /**
   * Targets whose authority write is in flight, checked synchronously.
   *
   * State is for drawing; this is for deciding. Two presses on one row inside a
   * single frame must not both reach `setWritable`.
   */
  const inFlight = useRef(new Set<string>())
  const [showAll, setShowAll] = useState(false)

  /**
   * The read in flight, so a stale answer cannot overwrite a newer one.
   *
   * **`reload` is fired from five places** — mount, a `target-changed`, a
   * `mode-changed`, the refresh button, and this panel's own write — with no
   * ordering between them. A `mode-changed` broadcast issued before a write lands
   * starts an earlier `list`; that answer arrives last and overwrites the
   * post-write rows with `writable:false`, so the row
   * draws a mode the gate is not enforcing and `gateStillAsks` reopens a dialog
   * that had just been answered.
   *
   * A number, not a cancellation: the older request is harmless to finish, it
   * just must not be the one that draws.
   */
  const readGeneration = useRef(0)

  const reload = useCallback(async () => {
    const generation = ++readGeneration.current
    const answer = await list(sessionId)
    // A newer read has already answered or is about to; this one describes a
    // moment that has passed.
    if (generation !== readGeneration.current) return
    if (answer.ok) {
      setTargets(answer.value.targets)
      setConnectors(answer.value.connectors)
      setError(undefined)
      // **The gate is re-checked against the snapshot, not only against events.**
      // A dialog asks whether one target may be widened, so any newer snapshot —
      // a `mode-changed` from another tab, a removal, this tab's own write coming
      // back — can settle that question. Checking here covers every one of them
      // from the truth itself, where the event path covered only the writes
      // somebody happened to broadcast.
      setConfirmation(pending => gateStillAsks(pending?.target, answer.value.targets) ? pending : undefined)
    } else {
      setError(sentenceFor(answer.error, t))
    }
    setLoaded(true)
  }, [sessionId, t])

  useEffect(() => { void reload() }, [reload])

  // **Events arrive on the host's shared WebSocket**, mounted once by the client
  // plugin (see `./index.ts`); the panel only subscribes to what it already has,
  // so no surface opens a connection of its own.
  // **A reconnect means the `busy:false` frames of calls that ended during the
  // outage will never arrive.** `busy` is kept from the stream alone — no snapshot
  // field carries it — so the set has to be cleared explicitly, or a row stays
  // `◐ Operating` for the life of the tab.
  useEffect(() => subscribeReconnected(() => {
    setBusy(new Set())
    void reload()
  }), [reload])

  useEffect(() => subscribeEvents(event => {
    if (event.kind === 'busy') {
      if (event.session !== sessionId) return
      setBusy(current => {
        const next = new Set(current)
        if (event.busy) next.add(event.target)
        else next.delete(event.target)
        return next
      })
      return
    }
    // **Rows are stale: re-read the snapshot.** The surface redraws from the
    // event, and the event carries no value.
    //
    // **`mode-changed` is not filtered by session, deliberately.** The frame names
    // the session the Host resolved for the write, and this panel knows the
    // session the slot handed it; the two are the same conversation, but an
    // equality test makes the redraw depend on two different spellings of one
    // identity agreeing. A change that has landed is invisible on screen until a
    // reload shows the new state, which is what a discarded frame looks like. The
    // re-read costs one request and is authoritative about
    // which session it asked for, so a frame for another conversation simply
    // re-reads rows that did not change.
    // **One path withdraws a gate: the snapshot.** `reload()` re-checks it against
    // the rows it just read, and every event below re-reads. Checking the event
    // instead covered only writes somebody broadcast — a target removed from the
    // registry, or truth that changed by another route, would leave the card
    // naming something no longer there. The snapshot cannot disagree with itself.
    if (event.kind === 'target-changed' || event.kind === 'mode-changed') void reload()
  }), [sessionId, reload])

  /**
   * Leave for the configuration page.
   *
   * **Configuration belongs to that page and this panel edits none of it.** An
   * environment's credential, its settings and the resources it has visited are
   * facts somebody changes deliberately, and two surfaces editing one record is
   * how they start to disagree. So the row carries one control that says where
   * those facts live, and it opens the same page the left-sidebar entry does.
   */
  const openConfiguration = useCallback(() => { leaveForConfiguration() }, [leaveForConfiguration])

  /**
   * Flip one environment's authority for this conversation.
   *
   * **The row does not draw from this reply.** The reply says whether the write
   * was accepted; the row's new state arrives as `mode-changed`, which
   * `subscribeEvents` below turns into a re-read. Two writers for one fact is how
   * a row ends up showing a mode the gate is not enforcing.
   *
   * **It waits for the answer anyway**, unlike the credential form — this is one
   * small write with no person in the loop, so there is nothing to return early
   * for, and the button has to know whether to re-enable itself.
   */
  const setTier = useCallback(async (label: string, permission: PermissionTier) => {
    // **A ref, because the `disabled` prop cannot stop a same-frame second press.**
    // React state lands on the next render, so two clicks within one frame both
    // saw `pending === false` and both sent the write. The confirmation dialog
    // already guards itself this way; the narrowing direction is the one reachable
    // without a dialog, and it had no guard at all.
    if (inFlight.current.has(label)) return
    inFlight.current.add(label)
    setPendingPermission(current => new Set(current).add(label))
    try {
      const answer = await setPermission(sessionId, label, permission)
      if (!answer.ok) setError(sentenceFor(answer.error, t))
      // **Re-read whatever the outcome.** The row draws what the gate does; this
      // is how the row is made to agree with it after a write this
      // panel initiated. Relying on `mode-changed` alone made the redraw depend on
      // a frame arriving *and* on its session string matching the one this slot
      // was given, a change that had landed was invisible until a
      // manual reload. The event still drives other tabs; this tab does not have
      // to wait for news of something it just did.
      await reload()
    } finally {
      inFlight.current.delete(label)
      setPendingPermission(current => {
        const next = new Set(current)
        next.delete(label)
        return next
      })
    }
  }, [sessionId, reload, t])

  /**
   * A tier the person moved the handle to: widening asks, narrowing does not.
   *
   * **A drag can reach a higher stop by accident**, so the card stands between
   * the gesture and the authority: the handle travels under the pointer, and one
   * that overshoots lands somewhere the person did not name. That is the
   * asymmetry worth guarding — a write that lands is usually not undoable.
   *
   * **Narrowing asks nothing, because it takes authority away.** Nothing it can
   * do is unrecoverable: the control is still there, and moving it back up is a
   * gesture. A card in front of the safe direction would be a step spent on a
   * mistake that has no consequence, and a person who learns to dismiss it
   * dismisses the one that matters. A drag that slid past a stop on the way down
   * leaves the session stricter than intended, which is the direction that fails
   * safe.
   *
   * The dialog names the tier it is moving to, so a person who dragged past the
   * middle stop is asked about the tier they actually chose.
   *
   * @param target - the environment whose track the person moved.
   * @param next - the stop the handle was released on.
   */
  const pressPermission = useCallback((target: TargetRow, next: PermissionTier) => {
    const current = target.permission ?? (target.writable ? 'autonomousWrite' : 'readOnly')
    if (next === current) return
    if (!widensAuthority(current, next)) {
      void setTier(target.label, next)
      return
    }
    setAcknowledged(false)
    setConfirmation({ target: target.label, to: next })
  }, [setTier])

  /**
   * Test one environment's credential, because its row says it was never checked.
   *
   * **The badge is the only place that fact is actionable.** "Not verified" means
   * a credential is filed and nothing has asked the system whether it works; the
   * row that says so is where a person can fix that, and sending them to a
   * settings page for it would name a surface that does not exist. So the badge
   * itself is the button.
   *
   * **One guard, the same one the tier control uses.** A second press while the
   * first is in flight would run two probes against the same cluster, and the
   * later answer would overwrite the earlier one for a system that was only
   * asked once.
   *
   * A connector that declares no `probe` leaves the credential `unverified`,
   * so the badge stays: that is the honest result of asking a connector that
   * cannot answer.
   */
  const verifyTarget = useCallback(async (label: string) => {
    if (inFlight.current.has(label)) return
    inFlight.current.add(label)
    setPendingPermission(current => new Set(current).add(label))
    try {
      const answer = await probeTarget(sessionId, label)
      if (!answer.ok) setError(sentenceFor(answer.error, t))
      await reload()
    } finally {
      inFlight.current.delete(label)
      setPendingPermission(current => {
        const next = new Set(current)
        next.delete(label)
        return next
      })
    }
  }, [sessionId, reload, t])

  /**
   * Apply the pending widening, once the acknowledgement is ticked.
   *
   * **The ref guard is not belt-and-braces.** `setConfirmation(undefined)` does
   * not take effect until the next render, so two clicks inside one frame both
   * read the same `confirmation` from this closure and both fire the write. The
   * value is idempotent so nothing corrupts, but the person asked once and two
   * requests went out — the second landing after a re-read that already showed
   * the result. A ref updates synchronously, so the second click sees the lock.
   */
  const applyPermission = useCallback(() => {
    const pending = confirmation
    if (pending === undefined || settling.current) return
    settling.current = true
    setConfirmation(undefined)
    void setTier(pending.target, pending.to).finally(() => { settling.current = false })
  }, [confirmation, setTier])

  if (!loaded) {
    // A skeleton the size of the real rows, so nothing under the panel moves when
    // the data lands (`content-first-noise-reduction`: don't move content while
    // the user reads it).
    return (
      <div className={C.frame} aria-busy="true" aria-label={t('panel.loading')}>
        {[0, 1, 2].map(i => (
          <div key={i} className={C.skeleton}>
            <div className={C.skeletonLine} />
            <div className={C.skeletonLine} data-short="true" />
          </div>
        ))}
      </div>
    )
  }

  // **No empty state.** The panel answers "what is this conversation doing", so
  // a conversation that has reached nothing has nothing to answer, and a heading
  // over no rows would spend the space saying so.
  if (error === undefined && targets.length === 0) return null

  const shown = showAll ? targets : targets.slice(0, VISIBLE_ROWS)
  const hidden = targets.length - shown.length
  const anyBusy = targets.some(t => busy.has(t.label))

  return (
    <div className={C.frame}>
      <header className={C.header}>
        <span className={C.heading}>
          {t('panel.title')}
          {/*
            **`role="status"` is what makes this announceable.** A bare `<span>`
            carries no role, so an `aria-label` on it is not reliably exposed, and
            a busy transition said nothing to a screen reader.
          */}
          {anyBusy && <span className={C.live} role="status" aria-label={t('panel.working')}>●</span>}
        </span>
        <button
          type="button"
          className={C.iconButton}
          onClick={() => { void reload() }}
          aria-label={t('panel.refresh')}
          title={t('panel.refresh')}
        >
          {/* The shell's own refresh glyph: a circular arrow, 12px, currentColor. */}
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
      </header>

      {error !== undefined && <p className={C.error}>{error}</p>}

      <ul className={C.list}>
        {shown.map(target => (
          <Row
            key={target.label}
            target={target}
            busy={busy.has(target.label)}
            pending={pendingPermission.has(target.label)}
            t={t}
            {...(confirmation?.target === target.label ? { asking: confirmation.to } : {})}
            connectors={connectors}
            resolveText={resolveText}
            onSelectTier={next => { pressPermission(target, next) }}
            onConfigure={openConfiguration}
            onVerify={() => { void verifyTarget(target.label) }}
          />
        ))}
      </ul>

      {hidden > 0 && (
        <button type="button" className={C.more} onClick={() => { setShowAll(true) }}>
          {t('footer.more', { count: hidden })}
        </button>
      )}
      {showAll && targets.length > VISIBLE_ROWS && (
        <button type="button" className={C.more} onClick={() => { setShowAll(false) }}>{t('footer.less')}</button>
      )}

      {info.panel.isFloating && <div className={C.floating}>{t('panel.floating')}</div>}

      {/*
        **The widening gate.** Read-only is enforced by the framework, so leaving
        it is the one press in this panel whose consequence is not recoverable by
        pressing again. `RiskConfirmation` is the product's own primitive for
        that: the sandbox's "Full access" gate is the same component, so the two
        escalations look and behave the same, and it brings the modal, the focus
        trap and Escape handling rather than an approximation of them.

        It renders for the pending environment only; `open` is unconditional
        because the element is mounted only while something is pending.
      */}
      <RiskConfirmation
        open={confirmation !== undefined}
        {...(confirmation === undefined
          ? { title: '', description: '' }
          : gateCopy(confirmation.to, confirmation.target, t))}
        acknowledgeLabel={t('gate.acknowledge')}
        cancelLabel={t('gate.cancel')}
        closeLabel={t('gate.close')}
        confirmLabel={t('gate.confirm')}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
        onCancel={() => { setConfirmation(undefined) }}
        onConfirm={applyPermission}
      />
    </div>
  )
}

/**
 * The panel's classes.
 *
 * A CSS module rather than inline styles: `summary::-webkit-details-marker`,
 * `:hover`, `[open]` and `@media (prefers-reduced-motion)` are selectors, and a
 * style object cannot express any of them. The shared bundle preset compiles this
 * with lightningcss and scopes it to the plugin's lifetime.
 */
const C = styles

