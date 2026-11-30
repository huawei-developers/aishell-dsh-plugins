/**
 * What one approval card says to the person.
 *
 * ## The rules under test
 *
 * A card that asks somebody to approve a change is the only place they see it
 * before it happens, so its wording is the decision's evidence. What it must
 * not do is make that decision harder to take:
 *
 *   - **The model's sentence is the heading.** The intent exists nowhere else:
 *     an operation's arguments are bytes, and `POST /v1/…/security-group-rules`
 *     with a rule body says nothing about a port being opened.
 *   - **The arguments are shown beside it, verbatim.** A sentence can describe a
 *     gentler change than the bytes carry; the bytes are the change.
 *   - **One shape for every change.** A target's write and a change to AI
 *     Shell's own registry are the same decision to the person — what is about
 *     to happen, and the values it carries. Who authorises them differs, and
 *     that is a fact about the trigger, not the card.
 *   - **Every tool that raises a card asks for the sentence as a required
 *     parameter**, so a card is never an unexplained change.
 *
 * The fake below stands in for the host's question surface and records what it
 * was handed, so every rule is checked against the exact request.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { registerTargetTools, type ConfirmRequest, type ToolDeps } from '../src/tools.ts'
import { HandleRegistry } from '../src/registry.ts'

/** One target, as the store holds it. */
const target = {
  label: 'hw-prod',
  kind: 'huaweicloud',
  description: 'production account',
  resources: [{ kind: 'rds', id: 'rds-prod' }, { kind: 'ecs', id: 'bastion-1', protocol: 'ssh' }],
  route: [],
  serviceRoute: [],
}

/** What the tool asked the person, and the answer it was given. */
let asked: ConfirmRequest[] = []
let allow = true

/** One write operation the middle tier can raise a card for. */
const WRITE_OP = {
  name: 'delete_thing',
  description: 'delete one thing',
  readOnly: false,
  runsOn: 'target',
  args: { type: 'object' } as never,
  output: { type: 'json' } as never,
} as const

/**
 * A service over an in-memory store, with a connector the card can name.
 *
 * The connector's `label` is what the add card shows: a person reading "Huawei
 * Cloud" is looking at the product they know, while the kind id tells them
 * nothing.
 */
function make(posture: 'readOnly' | 'approvedWrite' = 'readOnly'): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: () => ({ ak: 'test', sk: 'test' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: (label: string) => (label === target.label ? (target.resources as never) : []),
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), posture)
  service.registerConnector({
    id: 'huaweicloud#1',
    kind: 'huaweicloud',
    description: 'a cloud account',
    label: { en: 'Huawei Cloud', zh: '华为云' },
    enrollment: [],
    needsCredential: true,
    targetOps: [WRITE_OP as never],
    run: async () => ({}),
  } as never)
  return service
}

/** The tool surface over that service, with a recording confirmation channel. */
function tools(service: ConnectorsService): Record<string, (args: Record<string, unknown>) => Promise<unknown>> {
  const registered = new Map<string, (args: unknown, exec: unknown) => Promise<unknown>>()
  const deps: ToolDeps = {
    service,
    confirm: async (request) => { asked.push(request); return allow },
  }
  registerTargetTools({
    tools: {
      register: (definition: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
        registered.set(definition.name, definition.execute)
        return () => {}
      },
    },
  } as never, deps)
  const exec = {
    agent: { session: { id: 'conversation-1', header: { origin: 'user' } } },
    callId: 'call-1',
    signal: new AbortController().signal,
  }
  return Object.fromEntries([...registered].map(([name, execute]) => [
    name,
    (args: Record<string, unknown>) => execute(args, exec),
  ]))
}

beforeEach(() => { asked = []; allow = true })

describe('the card, whichever change raised it', () => {
  it('is titled by the model\'s own sentence', async () => {
    // **The heading is the sentence, not a caption.** One id, one card, and the
    // title follows the request — which is what lets it say "open the office SSH
    // port" for one call and "remove production" for the next.
    await tools(make())['aishell__targets_add']!({
      target: 'hw-stg', kind: 'huaweicloud', purpose: 'Add a staging account for the test runs',
    })

    expect(asked).toHaveLength(1)
    expect(asked[0]!.purpose).toBe('Add a staging account for the test runs')
  })

  it('shows the values the change carries, not a paraphrase', async () => {
    // **What the record will be, as the values themselves.** The connector is
    // named twice — the id this call stores, and the product name a person
    // recognises — because a person who later sees only one of them has been
    // given two names for one thing without being told.
    await tools(make())['aishell__targets_add']!({
      target: 'hw-stg', kind: 'huaweicloud', purpose: 'Add a staging account',
    })

    expect(asked[0]!.args).toMatchObject({ target: 'hw-stg', kind: 'huaweicloud', connector: 'Huawei Cloud' })
  })

  it('names what a removal takes with it, as the entries themselves', async () => {
    // The card is the only place the person sees this: the answer comes back as
    // a list of what was deleted, which is too late to decide on.
    await tools(make())['aishell__targets_remove']!({
      target: 'hw-prod', purpose: 'Remove the production account',
    })

    expect(asked[0]!.args).toMatchObject({ target: 'hw-prod', removesCredentialsFor: ['rds-prod', 'bastion-1'] })
  })

  it('shows every hop, including the address one overrides', async () => {
    // An `endpoint` override decides where a stored credential travels on the
    // next connect. A card that omitted it would describe a different change
    // than the one being approved.
    await tools(make())['aishell__targets_route']!({
      target: 'hw-prod',
      purpose: 'Route production through the bastion',
      route: [{ resource: { kind: 'ecs', id: 'bastion-1', endpoint: { host: '34.1.2.3', port: 22 } }, protocol: 'ssh' }],
    })

    const args = asked[0]!.args as { route?: readonly Record<string, unknown>[] }
    expect(args.route).toHaveLength(1)
    expect(args.route?.[0]).toMatchObject({
      resource: { kind: 'ecs', id: 'bastion-1', endpoint: { host: '34.1.2.3', port: 22 } },
    })
  })

  it('shows a configuration as before and after, because the write replaces it whole', async () => {
    // A partial object replaces the whole config, so a card that showed only
    // what was sent would describe a change smaller than the one that happens.
    // **The card is raised before the write**, which is the whole point of it;
    // the store behind this fixture refuses the write that follows, so the call
    // is caught here and the assertion stays on the request.
    await tools(make())['aishell__targets_config']!({
      target: 'hw-prod',
      purpose: 'Point the state store at the shared bucket',
      config: { terraformBackend: 'obs://b/k' },
    }).catch(() => undefined)

    expect(asked).toHaveLength(1)
    expect(asked[0]!.args).toMatchObject({ after: { terraformBackend: 'obs://b/k' } })
  })

  it('carries no eyebrow and no label of its own', async () => {
    // The card is one change about one thing. An eyebrow naming the feature, or
    // a caller-chosen button label, is a member a card would have to forward.
    await tools(make())['aishell__targets_add']!({
      target: 'hw-stg', kind: 'huaweicloud', purpose: 'Add a staging account',
    })

    expect(asked[0]).not.toHaveProperty('header')
    expect(asked[0]).not.toHaveProperty('approve')
    expect(asked[0]).not.toHaveProperty('cancel')
  })

  it('refuses an add it can decide is impossible, before asking', async () => {
    const surface = tools(make())
    // A name another environment holds, and a connector nothing serves. Both are
    // facts about the registry, so neither needs a person's answer.
    await expect(surface['aishell__targets_add']!({ target: 'hw-prod', kind: 'huaweicloud', purpose: 'x' }))
      .rejects.toMatchObject({ code: 'LABEL_TAKEN' })
    await expect(surface['aishell__targets_add']!({ target: 'hw-new', kind: 'aliyun', purpose: 'x' }))
      .rejects.toMatchObject({ code: 'CONNECTOR_NOT_INSTALLED' })
    // No card was raised for a change that could not happen.
    expect(asked).toHaveLength(0)
  })
})

describe('a write on a target at the middle tier', () => {
  it('asks with the model\'s sentence as the heading and the arguments beside it', async () => {
    // The middle tier is the one a card is raised at: a write there is permitted
    // and asked about, which is the exact pair this drives.
    await tools(make('approvedWrite')).aishell__targets_run!({
      target: 'hw-prod',
      op: 'delete_thing',
      args: { thing: 'x', nested: { port: 22 } },
      purpose: 'Delete thing x, which nothing can restore',
    })

    expect(asked).toHaveLength(1)
    expect(asked[0]!.purpose).toBe('Delete thing x, which nothing can restore')
    // **The arguments verbatim.** The shape a person checks is the shape the
    // call sends, which is why nothing in between paraphrases it.
    expect(asked[0]!.args).toEqual({ thing: 'x', nested: { port: 22 } })
    // Where it lands, in the one line the heading does not carry.
    expect(asked[0]!.detail.en).toContain('hw-prod')
    expect(asked[0]!.detail.zh).toContain('hw-prod')
  })

  it('shows no arguments section for a call that sends none', async () => {
    // Absent rather than `{}`: an empty object would claim the call sends an
    // empty body, where it sends nothing at all.
    await tools(make('approvedWrite')).aishell__targets_run!({
      target: 'hw-prod', op: 'delete_thing', args: {}, purpose: 'Delete the default thing',
    })

    expect(asked[0]).not.toHaveProperty('args')
  })
})