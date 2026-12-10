/**
 * The Kubernetes probe: what a stored kubeconfig is worth.
 *
 * ## The defect this replaces
 *
 * The connector declared no `probe`, so a cluster's credential was `unverified`
 * for the life of the target — the badge said "nothing has checked this" and no
 * press could change that. Every row carried it, which is the failure the
 * panel's own comment names: a row that says something on every line teaches the
 * eye to skip the line.
 *
 * ## What is asserted
 *
 * The three outcomes a probe can produce, from the one read it makes:
 *
 *   - **verified** when the cluster answers, carrying the cluster's own name;
 *   - **rejected** when it answers 401 or 403 — the credential was asked for and
 *     refused;
 *   - **unknown** when it does not answer at all, because an unreachable server
 *     is a different repair from a refused key and only the status tells them
 *     apart.
 *
 * The API call is stubbed: what is in question is which answer becomes which
 * outcome, not what a cluster holds.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { CoreV1Api } from '@kubernetes/client-node'
import { kubernetesConnector } from '../src/index.ts'

/** A kubeconfig naming a cluster nothing dials: the API call is stubbed below. */
const KUBECONFIG = JSON.stringify({
  apiVersion: 'v1',
  kind: 'Config',
  clusters: [{ name: 'k3s-test', cluster: { server: 'https://192.0.2.10:6443' } }],
  users: [{ name: 'u', user: {} }],
  contexts: [{ name: 'x', context: { cluster: 'k3s-test', user: 'u' } }],
  'current-context': 'x',
})

const original = CoreV1Api.prototype.listNamespacedPod

afterEach(() => { CoreV1Api.prototype.listNamespacedPod = original })

/**
 * A refusal as the client reports it.
 *
 * `@kubernetes/client-node` attaches the HTTP response to the error rather than a
 * bare status code, and the probe reads `response.statusCode`; this is the shape
 * it has to find.
 */
function httpError(statusCode: number): Error {
  return Object.assign(new Error(`HTTP ${String(statusCode)}`), { response: { statusCode } })
}

describe('a cluster probe', () => {
  it('answers verified when the cluster reads, naming the cluster', async () => {
    CoreV1Api.prototype.listNamespacedPod = async () => ({ items: [] }) as never
    const probe = kubernetesConnector.probe
    expect(probe).toBeDefined()
    if (probe === undefined) return
    const outcome = await probe({ kubeconfig: KUBECONFIG })
    expect(outcome).toMatchObject({ outcome: 'verified', identity: { name: 'k3s-test' } })
    expect(typeof (outcome as { checkedAt?: unknown }).checkedAt).toBe('number')
  })

  it('answers rejected when the cluster refuses the kubeconfig', async () => {
    // 401 and 403 both mean the cluster was asked and said no. They differ only
    // in whether the credential was recognized, and both are the same repair to
    // the person: replace it.
    for (const status of [401, 403]) {
      CoreV1Api.prototype.listNamespacedPod = async () => { throw httpError(status) }
      const probe = kubernetesConnector.probe
      if (probe === undefined) return
      // eslint-disable-next-line no-await-in-loop -- one case per status
      const outcome = await probe({ kubeconfig: KUBECONFIG })
      expect(outcome).toMatchObject({ outcome: 'rejected' })
      expect((outcome as { reason?: string }).reason).toContain(String(status))
    }
  })

  it('answers unknown when the cluster does not answer at all', async () => {
    // A dead address or a TLS mismatch is a fact about the connection, not about
    // the credential: reporting it as `rejected` would send a person to replace a
    // key that works.
    CoreV1Api.prototype.listNamespacedPod = async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 192.0.2.10:6443'), { code: 'ECONNREFUSED' })
    }
    const probe = kubernetesConnector.probe
    if (probe === undefined) return
    const outcome = await probe({ kubeconfig: KUBECONFIG })
    expect(outcome).toMatchObject({ outcome: 'unknown' })
    expect((outcome as { reason?: string }).reason).toMatch(/ECONNREFUSED/u)
  })

  it('answers rejected when the kubeconfig itself cannot be read', async () => {
    // The value was filed but is not a document: there is no cluster to ask, and
    // the credential is what is wrong.
    const probe = kubernetesConnector.probe
    if (probe === undefined) return
    const outcome = await probe({ kubeconfig: 'not: a: kubeconfig: at: all: [[' })
    expect(outcome).toMatchObject({ outcome: 'rejected' })
  })
})