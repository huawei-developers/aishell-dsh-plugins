/**
 * Browser half: the operations panel, as a page in the right sidebar.
 *
 * ## Why a page and not a strip
 *
 * `rightbar.session` is the **tab container's**
 * own seat — its `Children` are `sidebar.right.pane.tab` and
 * `.title`, and its props are the docking kit's store, split, fullscreen and
 * guidance face. Rendering a panel into it would fight that kit. A page type is
 * the supported way to add one tab beside Files and Terminal, which is what this
 * registers.
 *
 * ## The two stages
 *
 * `sidebarRightTabs.register` declares **what the type is** — its kind, its
 * guide entry, the title a chip shows. `sidebar.right.pane.tab` supplies the
 * **body** under that type's `id`. Both are needed: a type with no body draws
 * the kit's "nothing can view this" notice.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the `ctx.slots` merge (the renderer owns the slot registry)
// and the sidebar's own slot declarations.
// Type-only: merges the conversation slot declarations, including the
// `conversation.composer` chain this package claims for the write card.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the ctx.locale merge (the dictionary registry).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the `ctx.sidebarRightTabs` merge and the right sidebar's own
// slot declarations (`sidebar.right.pane.tab` and its title seat).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// Type-only: pulls the `ctx.remote` merge (the Gateway's generated namespace).
import { OperationsPanel, type OperationsPanelInjected } from './OperationsPanel.tsx'
import { publishEvent, publishReconnected, subscribeEvents, type ClientEvent } from './api.ts'
import { TYPERT_REMOTE } from './typert.remote.ts'
// Type-only: pulls the ctx.remote merge (the Gateway's generated namespace).
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import { environmentsPageComponent } from './EnvironmentsPage.tsx'
import { EnvironmentsIcon } from './EnvironmentsIcon.tsx'
import { EnvironmentsTitle } from './EnvironmentsTitle.tsx'
import { WriteCard, type ResolveText, type WriteCardMatched } from './WriteCard.tsx'
import { isTargetWrite } from '../question-id.ts'
import { en, NS, zh } from './locales.ts'
// Type-only: pulls the left sidebar's `sidebar.panellist` slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** The tab type's discriminator, and what `openTab` names. *//**
 * The configuration page's id.
 *
 * One value, used by the left-sidebar entry, the `main` page body, and every
 * `selectPanel` call — a second spelling would be a link to nothing.
 */
export const ENVIRONMENTS_PANEL_ID = '@huaweidevtools/aishell-dsh-connectors/environments'

export const OPERATIONS_KIND = 'aishell-operations'

/** This implementation's identity; the body registers under it. */
export const OPERATIONS_ID = '@huaweidevtools/aishell-dsh-connectors/operations'


/**
 * Services this half needs: the slot registry and the right sidebar.
 *
 * Nothing else — the panel talks to the Host over `fetch`, so no service has to
 * be injected for the data path. `locale` is for the dictionary, and `remote` for
 * the stream; the module table already carries both `zod` and `ui-primitives`
 * (`dsh-client-web/src/platform.ts`), so neither import needs bundling.
 */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'remote', 'layout']

/**
 * How long a dropped stream waits before it is reopened.
 *
 * Doubling up to a ceiling: a host that is restarting is back within a second or
 * two, and one that is gone should not be polled every frame. The backoff resets
 * whenever an attempt delivered a frame, so a healthy stream that later drops
 * recovers fast instead of inheriting an outage's delay.
 */
const RETRY_BASE_MS = 400
const RETRY_MAX_MS = 8000

export function apply(ctx: ClientContext): void {
  // **The panel is a user-facing surface, so it ships a dictionary.** `zh` is the
  // key-set source of truth and the registration carries the namespace the slot
  // declaration names, which is what makes `props.t` resolve.
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'aishell-connectors: dictionaries')

  // **One mount, one stream, for every surface on this page.** The busy stream
  // rides the Gateway's shared WebSocket, so it costs no connection of its own;
  // it is mounted here rather than by the panel because the panel is one of
  // several readers and each would otherwise mount its own copy.
  //
  // **The namespace is reached through `ctx.inject`, not `ctx.remote.x`.** Cordis
  // refuses a service read that was not declared in the plugin's `inject` list —
  // `cannot get property "remote.aishellBusy" without inject` — and the namespace
  // only exists after `$mount`, so the declaration cannot be static. `inject`
  // inside the effect is the shape the Gateway's own consumer uses.
  ctx.effect(() => {
    const fiber = ctx.plugin({
      name: 'aishell-connectors-busy',
      apply: async (scope: ClientContext) => {
        await scope.remote.$mount(TYPERT_REMOTE as never)
        scope.inject(['remote.aishellBusy'], (remoteCtx: ClientContext) => {
          const stream = (remoteCtx.remote as unknown as {
            aishellBusy: { stream(signal: AbortSignal): AsyncIterable<ClientEvent> }
          }).aishellBusy
          const controller = new AbortController()
          remoteCtx.effect(() => () => { controller.abort() }, 'aishell-connectors: busy stream lifetime')
          // **A dropped carrier ends this stream for good, so it is reopened.**
          // In the shipped gateway (`stream-client.ts`), `open()` is the
          // only generator and it has no supervisor — the `ClientStreamHandle`
          // that a generated stream method returns wraps it without a retry, and
          // only the *physical* mux reconnects. So a socket loss (`laptop slept`,
          // a proxy restart) completes the `for await` and nothing pulls again.
          //
          // That left the panel wrong rather than empty: `busy` is kept from this
          // stream alone, and no snapshot field can restore it, so a row whose
          // `busy:false` frame never arrived showed `◐ Operating` forever and every
          // later operation went unseen.
          //
          // The reopen waits between attempts so a host that is down does not
          // become a spin loop, and stops when the fiber is disposed.
          void (async () => {
            let attempt = 0
            while (!controller.signal.aborted) {
              let sawFrame = false
              try {
                // Frames arrive in order and each is handled before the next.
                // oxlint-disable-next-line no-await-in-loop -- see above
                for await (const event of stream.stream(controller.signal)) {
                  sawFrame = true
                  publishEvent(event)
                }
              } catch {
                // A closed tab or a carrier failure; both are handled below.
              }
              if (controller.signal.aborted) return
              // **Every closure is a gap, so every surface re-reads.** A stream
              // that delivered frames may have dropped the `busy:false` of a call
              // that finished during the outage, and one that delivered none
              // still ended — the host went away, and whatever a surface drew
              // before that is now unverifiable. Waiting for `attempt > 0` meant
              // the *first* closure — the common one, a host restart — told
              // nobody, and a page that had failed its read stayed failed until
              // the person pressed Refresh.
              publishReconnected()
              // A stream that delivered frames before ending was healthy, so the
              // next attempt starts from the fast delay again rather than
              // inheriting a backoff from an unrelated outage.
              attempt = sawFrame ? 0 : attempt + 1
              const wait = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS)
              // The wait IS the loop: a retry that came back instantly would spin
              // against a host that is restarting.
              // oxlint-disable-next-line no-await-in-loop -- see above
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, wait)
                controller.signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
            }
          })()
        })
      },
    } as never, {} as never)
    return () => { void fiber.dispose() }
  }, 'aishell-connectors: busy stream')

  // Stage one: what the type is. `patterns` is omitted on purpose — that makes
  // it a PAGE type, opened by kind, which is what this is; a resource type would
  // claim an address it has no way to interpret.
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: OPERATIONS_ID,
    kind: OPERATIONS_KIND,
    priority: 'extension',
    // **What the person reads.** The concept is called an *environment* on every
    // surface — a configured system this AI Shell can operate, with a way in and
    // a way to reach what is inside it. The code and the model's tool names keep
    // `target`, because renaming a tool name changes the model's request prefix
    // and every reference in the design; the two vocabularies are split at this
    // boundary on purpose.
    // **Both are thunks, and both read the dictionary.** The type supports a
    // function precisely so the copy can be resolved when it is drawn: the tab
    // title and its guide card are read on every repaint, so a language switch
    // reaches them without re-registering the type. The panellist entry below
    // does the same; leaving these as literals put a Chinese panel inside an
    // English tab.
    title: () => ctx.locale.bind(NS)('panel.tabTitle'),
    guide: [{
      id: 'operations',
      order: 100,
      title: () => ctx.locale.bind(NS)('panel.tabTitle'),
      description: () => ctx.locale.bind(NS)('panel.tabGuide'),
      // **The guide card draws its own artwork**, the way every other tab's
      // does (`ui-sidebar-files` passes `GuideArtworkFiles` here). The same mark
      // serves the left-sidebar entry, so the two doors look like one feature.
      icon: EnvironmentsIcon,
    }],
  }), 'aishell-connectors: operations tab type')

  // Stage three: the chip's own face. Without this the strip draws the plain
  // title text it captured at open time; registering here is how a type puts a
  // glyph before it (`ui-sidebar-right`'s guide does the same with a compass).
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: OPERATIONS_ID,
  }, EnvironmentsTitle)), 'aishell-connectors: operations tab title')

  // Stage two: the body, dispatched by the type's `id`.
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: OPERATIONS_ID,
      // The framework passes the session this tab is drawn in. Nothing else is
      // needed: the panel reaches the Host over `fetch`, which every browser has.
      // **The page's door is handed in, not reached for.** A slot body has no
      // `ctx`; the client plugin holds it and passes `selectPanel` bound to the
      // one panel id the left-sidebar entry also uses.
      inject: (sessionId: string): OperationsPanelInjected => ({
        sessionId,
        openConfiguration: () => {
          try {
            ctx.layout.selectPanel(ENVIRONMENTS_PANEL_ID as never)
          } catch {
            // The page is not registered — a profile that mounts the panel
            // without the page. A gear that does nothing is a smaller lie than
            // one that throws under the person's cursor.
          }
        },
        // **The same resolver the configuration page gets.** A connector ships
        // its own name as `LocalizedText` — `{ en, zh }` — because only it knows
        // what it is called; the framework's `resolveText` walks the active
        // fallback chain and picks the reader's language. Without it the panel
        // announced a connector in English inside a Chinese interface, which is
        // the one word on a row a person cannot act on.
        resolveText: text => ctx.locale.resolveText(text),
      }),
      // **Declaring `locale` is what injects `t`.** A registration without it
      // renders a component whose copy is whatever the file happens to contain,
      // which is how this panel came to show hard-coded English beside translated
      // rows.
      locale: NS,
    }, OperationsPanel)), 'aishell-connectors: operations panel body')

  // ── The configuration page, and the left-sidebar door to it ───────────────
  //
  // Two stages, the shape `dsh-client-ui-schedule` uses for Schedules: a
  // `sidebar.panellist` entry puts a row in the left navigation, and a `main`
  // registration under the same id is the page `ctx.layout.selectPanel` shows.
  // Both live in one `slots.inject` so an unload removes the entry and its page
  // together — a row pointing at a page nobody registered is a dead link.
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => {
    // **The label is translated here and re-read on a language switch.** The
    // sidebar syncs its panel rows on `locale/change` (`ui-sidebar` subscribes
    // for exactly this), so a label built from `t` follows the person's choice
    // without this package re-registering anything.
    const t = ctx.locale.bind(NS)
    const entry = ctx.slots.register({
      name: 'sidebar.panellist',
      id: ENVIRONMENTS_PANEL_ID,
      order: 40,
      label: () => t('page.title'),
    }, EnvironmentsIcon)
    // No `inject`: `main` is `scope: 'root'`, and a key other than the reserved
    // `conversation` receives no Session binding (declared by
    // `dsh-client-ui-layout`). The page draws the registry, which is AI Shell's —
    // a conversation is not its subject. `locale` still applies: a root-scoped
    // entry has no session, which is not the same as having no dictionary.
    const page = ctx.slots.register({
      name: 'main',
      key: ENVIRONMENTS_PANEL_ID,
      locale: NS,
    }, environmentsPageComponent(text => ctx.locale.resolveText(text)))
    return () => { entry(); page() }
  }), 'aishell-connectors: environments page')

  /**
   * Open the panel for every conversation that comes on screen.
   *
   * **A tab a person has to find in the guide is a feature they do not know
   * exists.** The panel's whole job is to say what this conversation can reach,
   * and a conversation nobody has opened it in says nothing — including a new
   * one, which is exactly when the answer is worth seeing. So it opens on the
   * mounted conversation rather than once at start-up.
   *
   * **`openTab` is idempotent for a page kind**: a second call reveals the tab
   * that is already there rather than stacking another, so switching back to a
   * conversation that already has it costs nothing. The call is made a turn
   * later because the mounted Session changes before React renders the
   * selection that causes it; opening synchronously would act on a frame that is
   * not composed yet.
   *
   * A conversation the host has not minted a frame for yet is the case the
   * `catch` swallows — headless, or not-yet-composed. The guide entry above is
   * the door a person can still use.
   */
  ctx.effect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined
    const open = (): void => {
      if (pending !== undefined) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = undefined
        if (ctx.sidebarRight.mounted.getSnapshot() === undefined) return
        try {
          ctx.sidebarRight.openTab(OPERATIONS_KIND)
        } catch {
          // See above.
        }
      }, 0)
    }
    open()
    const stop = ctx.sidebarRight.mounted.subscribe(open)
    return () => {
      if (pending !== undefined) clearTimeout(pending)
      stop()
    }
  }, 'aishell-connectors: open the operations panel per conversation')

  /**
   * Bring the panel back when a `targets_*` call starts touching an environment.
   *
   * **A closed tab stays closed through the conversation otherwise.** The panel
   * opens when a conversation comes on screen; a person who closed it and then
   * asked the agent to do something to an environment watched the work happen
   * with no view of which system it was changing. Every call that touches one
   * announces `busy` — `runTarget`, `openChannel` and `runOnChannel` all do — so
   * that frame is the signal.
   *
   * **It watches here, not in the panel.** A closed tab's component is gone and
   * receives no events; this registration outlives it. `openTab` is idempotent
   * for a page kind, so a call that lands while the tab is already up reveals
   * it rather than stacking a second one.
   *
   * **Only `busy: true`, and only for its own conversation.** The host hands
   * every surface every frame; a call in another conversation must not pull
   * this one's panel open.
   */
  ctx.effect(() => subscribeEvents(event => {
    if (event.kind !== 'busy' || !event.busy) return
    // **Only the conversation on screen.** The host delivers every session's
    // frames to every surface, and `openTab` acts on the mounted Session: a call
    // in another conversation would pull this one's panel open for a change it
    // does not show.
    if (event.session !== ctx.sidebarRight.mounted.getSnapshot()) return
    try {
      ctx.sidebarRight.openTab(OPERATIONS_KIND)
    } catch {
      // No frame to open into — the same case the start-up call swallows.
    }
  }), 'aishell-connectors: reveal the panel on a call')

  // ── The write authorisation card ──────────────────────────────────────────
  //
  // **A target's write permission is not the host's approval policy.** The
  // three tiers answer what this conversation may do *to that target*; the
  // host's gate answers whether the sandbox lets a call execute, per Session.
  // So this card is the target permission's own surface, and it claims the
  // composer only for the one question this package raised.
  //
  // **`null` is what leaves every other card alone.** The chain elects the
  // first non-null selector, so declining here is how the host's approval card,
  // `ask_user_question`, plan review and the credential form keep their own
  // renderers — a surface that rendered whatever it was handed would take them
  // all over.
  ctx.effect(() => ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    select: ({ pendingInteraction }): WriteCardMatched | null => {
      if (pendingInteraction === null || pendingInteraction === undefined) return null
      // Structural, because this package does not import the question owner's
      // module: one question, and its id is the discriminator.
      const candidate = pendingInteraction as {
        readonly questions?: unknown
        readonly key?: unknown
        readonly answer?: unknown
      }
      if (typeof candidate.key !== 'string' || typeof candidate.answer !== 'function') return null
      if (!isTargetWrite(candidate.questions)) return null
      return candidate as unknown as WriteCardMatched
    },
    inject: (): WriteCardInjected => ({
      // **The reader's language, chosen at render time.** A language switched
      // while the card is up is redrawn in the new one, because the resolver
      // reads the active locale on every call rather than a value captured once.
      resolveText: text => ctx.locale.resolveText(text),
      rejectLabel: ctx.locale.bind(NS)('write.reject'),
      argumentsLabel: ctx.locale.bind(NS)('write.arguments'),
    }),
    locale: NS,
  }, WriteCard)), 'aishell-connectors: write authorisation card')
}

/**
 * What the write card's slot body is handed beyond the framework's own seats.
 *
 * `resolveText` comes through `inject` because the chain slot hands the body the
 * elected request, not a locale service; `rejectLabel` is translated there too,
 * so the card holds one string rather than a namespace of its own.
 */
export interface WriteCardInjected {
  readonly resolveText: ResolveText
  readonly rejectLabel: string
  /** The heading over the arguments block. */
  readonly argumentsLabel: string
}

export default { name: 'aishell-connectors-client', inject, apply }