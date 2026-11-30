/**
 * A cluster the account owns: issued, filed, entered.
 *
 * ## The rule under test
 *
 * A cluster is **a resource of the cloud target**, not a target of its own. The
 * key pair that reaches the account is enough to ask the cloud for the one thing
 * that reaches the cluster, so a person never downloads a kubeconfig by hand.
 *
 * Three steps, and each is a place this can go wrong:
 *
 *   - **issued** — the request goes to the cluster's own regional endpoint, with
 *     the project its roster entry was filed under.
 *   - **filed** — the document is parsed by the connector and stored under the
 *     cluster's scope, so the edge that enters it reads what was filed.
 *   - **entered** — the channel that comes back offers Kubernetes' operations,
 *     which are the Kubernetes package's rather than a second copy.
 *
 * The kubeconfig in `fixture.json` is the shape a real cluster answered, with the
 * certificate material replaced: it is a document, and what matters here is its
 * structure rather than the bytes in it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixture.json'), 'utf8'),
) as unknown

/** What the connector's issuer was asked for, and what it answers. */
const answered: { status: number; body: unknown }[] = []
const asked: string[] = []

vi.mock('../src/http.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/http.ts')>('../src/http.ts')
  return {
    ...actual,
    signedRequest: vi.fn(async (call: { readonly url: string }) => {
      asked.push(call.url)
      const answer = answered.shift() ?? { status: 200, body: null }
      return { ...answer, ok: answer.status < 400, headers: {}, truncated: false }
    }),
  }
})

const { huaweicloudConnector } = await import('../src/index.ts')

beforeEach(() => {
  answered.length = 0
  asked.length = 0
})

/** The shape a cluster's roster entry has: the region is its namespace. */
const entry = { kind: 'huaweicloud-cce', id: 'mycluster', namespace: 'cn-north-4' }

describe('a cluster credential is issued, filed and read back', () => {
  it('asks the cluster\'s own regional endpoint, under the project the roster named', async () => {
    // The project is read from IAM first, then the certificate endpoint is asked.
    answered.push({ status: 200, body: { projects: [{ id: 'project-1', name: 'cn-north-4' }] } })
    answered.push({ status: 200, body: FIXTURE })
    const issuer = huaweicloudConnector.enrollment.find(e => e.method === 'issued')!
    const issued = await issuer.issue({ ak: 'ak', sk: 'sk' }, { target: 'hw', resource: entry })

    expect(asked[0]).toContain('/v3/auth/projects')
    expect(asked[1]).toContain('cce.cn-north-4.myhuaweicloud.com')
    expect(asked[1]).toContain('/projects/project-1/clusters/mycluster/clustercert')
    expect(issued).toEqual({ kubeconfig: JSON.stringify(FIXTURE) })
  })

  it('refuses a resource kind it does not issue for', async () => {
    const issuer = huaweicloudConnector.enrollment.find(e => e.method === 'issued')!
    await expect(issuer.issue({ ak: 'ak', sk: 'sk' },
      { target: 'hw', resource: { kind: 'rds', id: 'rds-prod' } })).rejects.toThrow(/issues a credential for `huaweicloud-cce`/)
  })

  it('refuses a cluster whose entry forgot the region', async () => {
    // Without it the endpoint cannot be built, and guessing one would ask the
    // wrong project — measured, that answers `403 Project id in url undefined`.
    const issuer = huaweicloudConnector.enrollment.find(e => e.method === 'issued')!
    await expect(issuer.issue({ ak: 'ak', sk: 'sk' },
      { target: 'hw', resource: { kind: 'huaweicloud-cce', id: 'mycluster' } })).rejects.toThrow(/which region/)
  })

  it('parses the issued document as the cluster\'s credential', () => {
    const parsed = huaweicloudConnector.parse({ kubeconfig: JSON.stringify(FIXTURE) }, 'issued')
    expect(parsed).toEqual({ ok: true, auth: { kubeconfig: JSON.stringify(FIXTURE) } })
  })

  it('parses an access key pair as the other credential it can be', () => {
    // Each lives in its own scope, and a `via` that answered both ways would let
    // a kubeconfig be filed as an account key.
    expect(huaweicloudConnector.parse({ ak: 'a', sk: 's' }, 'form'))
      .toEqual({ ok: true, auth: { ak: 'a', sk: 's' } })
  })

  it('describes a cluster by its name, never by its certificate', () => {
    const description = huaweicloudConnector.describe({ kubeconfig: JSON.stringify(FIXTURE) })
    expect(description.method).toBe('kubeconfig')
    expect(description.identity.id).toBe('internalCluster')
    expect(JSON.stringify(description)).not.toContain('CERT-DATA')
    expect(JSON.stringify(description)).not.toContain('KEY-DATA')
  })
})

describe('a cluster channel', () => {
  /**
   * The connector's own `connect`, named once so each case reads the same
   * function. It is optional on the interface because most connectors have no
   * edge to open, and this one does — the assertion is that it exists.
   */
  const openCluster = async (ref: { kind: string; id: string; namespace?: string }, next?: typeof entry) => {
    if (huaweicloudConnector.connect === undefined) throw new Error('this connector opens no edge')
    return await huaweicloudConnector.connect(
      { kubeconfig: JSON.stringify(FIXTURE) },
      ref,
      next,
    )
  }

  it('offers the Kubernetes operations, with their own read/write answers', async () => {
    const channel = await openCluster(entry)
    const ops = Object.fromEntries(channel.ops.map(op => [op.name, op.readOnly]))
    expect(ops).toEqual({ list_pods: true, logs: true, get: true, apply: false, delete: false })
    // No stream: each operation signs and sends its own request.
    expect(channel.stream).toBeUndefined()
    expect(channel.credential).toBe('none')
  })

  it('refuses a resource kind it does not open channels to', async () => {
    await expect(openCluster({ kind: 'ecs', id: 'bastion-1' }))
      .rejects.toThrow(/opens channels to a cluster/)
  })

  it('refuses when no kubeconfig was filed, and names the step that files one', async () => {
    if (huaweicloudConnector.connect === undefined) throw new Error('this connector opens no edge')
    await expect(huaweicloudConnector.connect({ ak: 'a', sk: 's' }, entry, undefined))
      .rejects.toThrow(/aishell__resource_credential/)
  })
})

describe('what the connector tells the framework it can reach', () => {
  it('carries the provider in each name, so no two connectors can produce one', () => {
    // The rule Terraform and Kubernetes both follow: a type carries its provider
    // or group, so a name resolves without asking which target listed it.
    expect(huaweicloudConnector.connectFor).toEqual(['huaweicloud-cce', 'huaweicloud-cce-pod'])
  })
})