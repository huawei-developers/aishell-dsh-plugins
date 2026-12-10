/**
 * The plugin: registers the connectors service, the target tools, and the
 * fallback transport.
 *
 * ## What this file is responsible for
 *
 * Turning the framework's interfaces into AI Shell's concrete choices —
 * where the index lives, which store holds credentials, which connectors ship with
 * the plugin — and mounting them behind `ctx.effect` so an unload undoes every
 * registration in reverse.
 *
 * ## Why the fallback is registered here and not by a provider
 *
 * `direct` is not a system: it is the answer when nothing else serves a hop. If
 * AI Shell had to install it separately there would be a hole in the commonest
 * case — a database this host can dial — and would only find it at the first
 * `connect`.
 *
 * @module @huaweidevtools/aishell-dsh-connectors
 */

import type { Context } from '@deepseek-ai/cordis'
import type { LocalizedText, Permission } from './types.ts'
import z from '@deepseek-ai/schemastery'
// Type-only: pulls the `ctx.tools` registry merge.
import type {} from '@deepseek-ai/dsh-tools'
// Type-only: pulls the `ctx.connection` merge (the authenticated fetch registry).
import type {} from '@deepseek-ai/dsh-client-connection'

import { createCredentialsStore, type CredentialsStore } from '@huaweidevtools/aishell-dsh-credentials-store'
import { dshHome } from '@huaweidevtools/aishell-dsh-credentials-store/paths'
import type { Connector } from './types.ts'
import { directConnector } from './direct.ts'
import { ConnectorsService, type CredentialScope, type ServiceDeps } from './service.ts'
import { FileTargetStore } from './store.ts'
import { registerTargetTools } from './tools.ts'
import { Recorder } from './record.ts'
import { API_PATH, apiRoute } from './api-route.ts'
import { backgroundSpec } from './jobs.ts'
import { currentScope } from './call.ts'
import { BusyRemote, BusyStream } from './busy-stream.ts'
import { HandleRegistry, SWEEP_INTERVAL_MS } from './registry.ts'
import { registerTargetsGuidance } from './prompt.ts'
import { approvalAsk } from './approval-request.ts'

export const name = 'aishell-connectors'
export const inject = ['tools', 'jobs', 'connection']

/**
 * The credential store's account key for one scope.
 *
 * The scope is spelled into a flat key because the store cannot be enumerated and
 * the two scopes must never collide. The namespace segment is present exactly
 * when the record has one, so a kind without a scope keeps the shorter key — and a
 * credential written for `prod/mysql-0` is never found by a lookup for `mysql-0`.
 */
export function credentialKey(scope: CredentialScope): string {
  if (scope.resource === undefined) return `target/${scope.target}`
  return scope.namespace === undefined
    ? `resource/${scope.target}/${scope.resource}`
    : `resource/${scope.target}/${scope.namespace}/${scope.resource}`
}

/** What the plugin reads from its settings document. */
export interface Config {
  /**
   * Where the index lives. Empty means the host's own data directory.
   *
   * Read through the same `dshHome()` the credential store uses, so the index
   * and the credentials it names are found under one root — two resolutions of
   * the same variable would let each land in a different directory.
   */
  readonly home: string
  /**
   * The authority every conversation starts at: `read_only`, or `read_write`.
   *
   * **Where every conversation starts is an AIShell configuration decision**, so a sandbox
   * AI Shell can begin writable without anybody moving rows. It is a starting
   * point, not a ceiling — a session sets its own tier on top of it.
   */
  readonly startupPosture: Permission
}

/**
 * Settings schema.
 *
 * `home` has a default rather than being required: a profile patch that says
 * nothing must still mount, and the default is the one the credential store
 * already uses. Without a schema the loader passes `undefined` to `apply`,
 * which turns a plugin that is merely unconfigured into one that cannot load.
 *
 * Named `Config` to sit beside the interface of that name and merge with it —
 * the loader finds the schema and the author sees the type — the way
 * `aishell-e2b` declares its own.
 */
export const Config = z.object({
  home: z.string().default(''),
  /**
   * The authority every conversation starts at.
   *
   * `readOnly` is the default, and the only safe one: an AI Shell that has not
   * been told it may change production must not begin able to. It is a
   * configuration decision rather than a per-target one, so a sandbox AIShell instance
   * can start the conversations in it at `autonomousWrite` without anybody
   * moving every row.
   *
   * **Three values, matching the tiers the panel draws.** `approvedWrite` is
   * the one a production AIShell instance is likely to want: the agent may change
   * things, and every change is shown to a person first.
   *
   * It is a **starting point, not a ceiling**: a session may set a target below
   * the posture it started with, and above it. Both are kept, so the posture
   * decides the default and the session decides the exceptions.
   */
  startupPosture: z.union([
    z.const('readOnly'),
    z.const('approvedWrite'),
    z.const('autonomousWrite'),
  ]).default('readOnly'),
})

/**
 * Mount the framework.
 *
 * @param ctx - the plugin context; `ctx.tools`, `ctx.effect` and, when the
 *   AI Shell has one, `ctx.sessions` drive it.
 * @param config - AI Shell settings.
 */
export function apply(ctx: Context, config: Config): void {
  const credentials: CredentialsStore = createCredentialsStore()
  // Empty means "the host's own data directory", resolved here rather than by
  // the caller: the credential store under this root is the one the index's
  // keys name, and a caller-chosen directory could put them in different trees.
  const store = new FileTargetStore(config.home === '' ? dshHome() : config.home)
  const handles = new HandleRegistry()
  /**
   * **The card a configuration change raises, on the host's own question
   * surface.**
   *
   * `ctx.userQuestions` is the service `ask_user_question` rides: the person
   * sees the product's ordinary question card, the labels are the answer, and
   * it comes back as a value. A second dialog surface would be a second place a
   * person has to look for the same kind of question.
   *
   * **Why not `ctx.approval`.** Approval is the host's *execution* gate: it is
   * bound to a tool call, it carries the session's approval policy — so a
   * session under `never` answers `rejected` without asking anybody — and its
   * card is the escalation card with fixed allow/reject verbs. A configuration
   * change is a question about AI Shell's own registry, with a consequence the
   * person has to read (which hops, which credentials go), and it is not a
   * statement about executing anything.
   *
   * **The answer authorises one change and grants nothing.** Nothing in this
   * path calls `setWritable`; the environments panel's switch stays the only
   * writer of a `(session, target)` pair.
   *
   * @param request - the question, the consequence, the approving label, and
   *   the call the card belongs to.
   * @returns `true` for an approval; `false` or `undefined` means no decision,
   *   which is not an approval.
   */
  const confirmConfiguration = async (request: {
    readonly purpose: string
    readonly detail: LocalizedText
    /** The call's own arguments, shown beside the sentence. */
    readonly args?: unknown
    readonly agent?: object
    readonly callId?: string
    readonly signal?: AbortSignal
  }): Promise<boolean | undefined | { readonly refused: string }> => {
    const questions = ctx.get('userQuestions') as
      | { ask?: (ask: unknown) => Promise<{ answers?: { selected?: readonly string[] }[] }> }
      | undefined
    // **No surface means no decision**, which is not an approval; the tool answers
    // with a refusal naming the person's page. Which of the two is missing is
    // logged, because they point at different repairs: one is a composition that
    // mounted no question service, the other a tool call the host gave no agent.
    if (questions?.ask === undefined || request.agent === undefined) {
      ctx.logger('aishell-connectors').warn(
        'no approval card was raised: '
        + `${questions?.ask === undefined ? 'the userQuestions service is absent' : 'it offers no ask'}; `
        + `${request.agent === undefined ? 'the call carries no agent' : 'the call carries one'}`,
      )
      return undefined
    }
    try {
      // **The request is built by a function, not inline.** Its shape is what the
      // host validates — a `wait` in it is `BAD_INTENT` before any card is drawn —
      // and a value a test can hold is the only way that rule stays enforced.
      // **The two verbs are this function's, not the caller's.** Every card this
      // raises is one permission decision with two actions, so the words are the
      // same on all of them — an operation that wanted its own would be asking for
      // a different card, which is not what a change to a target is.
      const answer = await questions.ask(approvalAsk({
        purpose: request.purpose,
        detail: request.detail,
        approve: { en: 'Approve', zh: '批准' },
        cancel: { en: 'Cancel', zh: '取消' },
        ...(request.args === undefined ? {} : { args: request.args }),
      }, {
        agent: request.agent,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }))
      const picked = answer.answers?.[0]?.selected?.[0]
      // **The echoed label is compared with the one this function sent.** Anything
      // else — a dismissal, a different option — is a decline.
      return picked === 'Approve'
    } catch (cause: unknown) {
      // **The refusal is reported, not swallowed.** A bare `catch` here read every
      // failure as "no decision was made", so the tool told the model that no
      // dialog was available — a sentence about a surface, standing in front of
      // whatever the surface actually said. A host that rejected the request and a
      // host with no answerer are different answers, and only one of them means
      // there is no dialog here.
      const said = cause instanceof Error ? cause.message : String(cause)
      ctx.logger('aishell-connectors').warn(`the approval card was refused: ${said}`)
      // **The cause travels, not just a silence.** A request the host rejected and
      // a host with no answerer are different answers, and only one of them means
      // "there is no dialog here".
      return { refused: said }
    }
  }

  const deps: ServiceDeps = {
    readCredential: scope => {
      const raw = credentials.get(credentialKey(scope))
      if (raw === undefined) return undefined
      try {
        return JSON.parse(raw) as unknown
      } catch {
        // A stored value that is not JSON is a fact about the store, not a parse
        // to hide: a connector's `parse` is the one place that decides whether it
        // is usable, and handing it the raw text would be a different contract.
        return raw
      }
    },
    writeCredential: (scope, value) => {
      try {
        credentials.set(credentialKey(scope), JSON.stringify(value))
        return true
      } catch {
        return false
      }
    },
    deleteCredential: scope => {
      try {
        credentials.delete(credentialKey(scope))
      } catch {
        // A delete that fails leaves a credential nobody points at, which is
        // visible to the person and repairable by hand; throwing here would
        // abort a target removal half-done.
      }
    },
    store,
    /**
     * Whether the host holds this conversation, live or persisted.
     *
     * **Two lookups, because the question has two answers.** `sessions.get`
     * covers conversations this process has open, and is cheap; a restored
     * conversation is not in it until something resumes it. `sessionQuery`
     * covers the durable corpus, which is where a restored conversation lives
     * while the page is drawing its panel.
     *
     * `readSession` is asked last and only for an id neither other source
     * knows: it throws for an id nothing holds, which is exactly the refusal
     * the fence wants. Both are read through `ctx.get`, so a host with neither
     * answers `undefined` and the fence takes the name as given.
     */
    hasSession: async (id: string): Promise<boolean> => {
      const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      if (sessions?.get?.(id) !== undefined) return true
      const query = ctx.get('sessionQuery') as
        | { readSession?: (sessionId: string) => Promise<unknown> }
        | undefined
      if (query?.readSession === undefined) return false
      try {
        await query.readSession(id)
        return true
      } catch {
        return false
      }
    },
    /**
     * The session's directory, from the host's own service.
     *
     * Read through `ctx.get`, not an injection: an AI Shell without it loses
     * relative paths, not the framework. `ensure` rather than a stored value,
     * because a directory the person deleted must not be handed back — every
     * operation under it would then fail with the wrong reason.
     *
     * **The agent is what `ensure` takes, and only a tool call has one.** A
     * browser call resolves nothing here, which is right: it runs no operation
     * whose argument is a relative path.
     */
    workingDirectory: async () => {
      const service = ctx.get('workingDirectory') as
        | { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> }
        | undefined
      // The scope's agent, else the host's own initiator — the same two sources
      // `tools.ts` resolves the session from, so an operation sees one caller.
      const agent = currentScope()?.agent ?? initiator()
      if (service?.ensure === undefined || agent === undefined) return undefined
      return await service.ensure(agent)
    },
    // The registry is the host's, not ours: retention, owner fencing and
    // settlement notices there are the same ones `bash` and `workflow` get, and a
    // private one would be a second answer to all three.
    jobs: work => ctx.jobs.start(backgroundSpec(work)),
    // The form is another package's surface: this one asks, that one draws. Its
    // absence is a headless AI Shell, and the answer says so rather than
    // leaving a tool waiting for a person with nowhere to answer.
    askCredentialForm: {
      open: async (request) => {
        try {
          // Waterfall, so an AI Shell whose only answerer declined falls through
          // to the end of the chain and gets `unavailable`.
          return await ctx.waterfall('aishell/credential-request', request, async () => ({ kind: 'unavailable' as const }))
        } catch {
          return { kind: 'unavailable' as const }
        }
      },
      /**
       * Bring the open form back to the front.
       *
       * The answerer is the only party that holds the card, so it is the only
       * party that can focus it. A second request for the same conversation is
       * that person asking to see it again — which is why this exists rather
       * than a second form.
       */
      reveal: (sessionId: string) => {
        // **An emit that the answerer turns into a push frame.** The host cannot
        // focus a DOM node — the page is a separate Cordis — so this only says
        // whose card should come forward, and the credentials package carries it
        // across on the stream it already owns.
        try {
          ctx.emit('aishell/credential-reveal', { sessionId })
        } catch {
          // A listener that threw must not break the click that revealed a card.
        }
      },
    },
  }

  const service = new ConnectorsService(
    deps,
    handles,
    config.startupPosture === 'autonomousWrite'
      ? 'autonomousWrite'
      : config.startupPosture === 'approvedWrite' ? 'approvedWrite' : 'readOnly',
  )

  // **The busy stream, on the host's own carrier.** A `text/event-stream` route
  // holds a connection from the browser's per-origin pool for its whole life, and
  // a page with more than one stream reaches the limit: every later request
  // queues. This is the same information as a Remote stream on
  // `/api/remote.mux`, which every tab already holds — so it costs no new
  // connection and adds no ceiling on tabs.
  const busy = new BusyStream(ctx as never)
  // `ctx.plugin` returns the fiber it mounted; its `dispose` is the teardown, and
  // the effect owns it so an unload removes the Remote face with this plugin.
  ctx.effect(() => {
    const fiber = ctx.plugin(BusyRemote as never, busy as never)
    return () => { void fiber.dispose() }
  }, 'aishell-connectors: busy remote')
  // **Every subscriber ends with this plugin**, the same teardown the credential
  // stream has. Disposing the Remote face stops the endpoint; without this the
  // queues it was draining stay in the set, so the next mount would fan out to
  // readers nothing is pulling from.
  ctx.effect(() => () => { busy.closeAll() }, 'aishell-connectors: busy stream teardown')

  // **The trail and the event bus, wired once.** `audit` is optional: an
  // AIShell instance without it loses the record, not the action. The actor is read
  // when the record is written, never captured when work started — a
  // background operation settles minutes later, and the person may sign in in
  // between.
  const recorder = new Recorder(
    ctx,
    () => currentScope()?.session,
    () => (ctx.get('oidc') as { identity?: () => { subject: string } } | undefined)?.identity?.()?.subject,
  )
  // The browser's two carriers: one RPC channel for request/response,
  // one fetch route for the stream. Both live behind the same effect as every
  // other registration, so an unload removes them in reverse.
  recorder.attachStream(busy.recorderFace())
  service.attachRecorder(recorder)
  // The registry closes channels for five reasons; the service turns each into
  // the `handle-changed` event's `reason`, so a trail can tell an investigation
  // that ended from one that was cut short.
  handles.observeClosed((handle, reason) => {
    recorder.handleChanged(handle.session, handle.target, handle.resource, 'closed', { reason })
  })
  const disposers: (() => void)[] = [service.registerConnector(directConnector as Connector<unknown>)]
  // **The initiator is the host's own fallback for a tool call that arrived
  // without its Agent.** `dsh-tool-goal` reads the same lookup for the same
  // reason; a turn runs inside the initiator boundary, so it survives a
  // dispatcher that dropped the field. Read through `ctx.get` so a host without
  // an agent registry simply has no fallback.
  const initiator = (): { readonly session?: { readonly id?: string } } | undefined =>
    (ctx.get('agents') as { currentInitiator?: () => { readonly session?: { readonly id?: string } } } | undefined)
      ?.currentInitiator?.()
  disposers.push(...registerTargetTools(ctx, {
    service,
    initiator,
    // **The card a configuration change raises.** The tool surface and the
    // browser's credential form ride one question service, so a person has one
    // place to answer and no second dialog to watch.
    confirm: confirmConfiguration,
  }))
  // One effect over every registration, disposed in reverse: a reload or an
  // unload then removes the tools, the fallback and the service together, and a
  // second row of the same kind cannot leave half of one behind.
  ctx.effect(() => () => { for (const dispose of disposers) dispose() }, 'aishell-connectors: registrations')

  // A disposed session's state is released by the framework, not by a call. The
  // rule is the same one every teardown path uses: let its work settle, then drop
  // everything it held. Nothing is kept, because a caller does the same thing
  // whether a handle ended a minute ago or was never minted.
  ctx.effect(() => ctx.on('session/disposed', (session: { id: string }) => {
    void service.forgetSession(session.id)
  }), 'aishell-connectors: session disposal')

  // The sweep is the TTL's only path to closing a handle nobody closed by hand:
  // a conversation that ends without calling `targets_close` leaves a socket
  // open, and an idle deadline is what reclaims it.
  ctx.effect(() => {
    const timer = setInterval(() => { void handles.sweep() }, SWEEP_INTERVAL_MS)
    timer.unref()
    return () => clearInterval(timer)
  }, 'aishell-connectors: handle sweep')

  // **The panel's request/response route**, one path with the endpoints the
  // browser half names. The handler never throws to the host: a throw would become
  // `internal`, and the page would lose the code it matches on. `connection` is
  // in this module's `inject`, so a plain `ctx.effect` sees it — the shape every
  // other package in this repository registers its routes with.
  ctx.effect(() => ctx.connection.fetch.register({
    path: API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request) => await apiRoute(service, request),
  }), 'aishell-connectors: api route')

  // `provide` and not `set`: a service must be declared before it is assigned,
  // and the declaration is what makes it visible to `ctx.get` elsewhere.
  ctx.effect(() => ctx.provide('connectors', service), 'aishell-connectors: service')

  // **What the tools are for, stated once.** A tool's description says what
  // calling it does; this says which call comes next, which no description can
  // say because it is a fact about the set. Deferred behind `ctx.inject`, so a
  // host with no system prompt loses the guidance rather than the plugin.
  registerTargetsGuidance(ctx)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * The connectors service, provided by this plugin.
     *
     * Declared non-optional, like every other Cordis service, because any
     * AI Shell that mounts this plugin has it. A caller that must also
     * work where the plugin is absent reads it through `ctx.get('connectors')`.
     */
    connectors: ConnectorsService
  }
}