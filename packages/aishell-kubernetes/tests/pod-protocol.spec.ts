/**
 * Where a pod's protocol comes from.
 *
 * ## Why the cluster cannot answer it
 *
 * `containerPort` is informational in the Kubernetes API: it declares a number a
 * container listens on and nothing about what speaks there. So `list_pods` reports
 * ports and no protocol, and a pod reaches the roster without one — which means no
 * protocol connector wraps its channel and it offers only the port-forward's own
 * `exec`.
 *
 * ## The one way a pod can carry it
 *
 * The pod's own annotation. A person who knows what listens on that port says so
 * once, on the object, and every enumeration afterwards files it — the roster merge
 * keeps the protocol an arriving record carries. That is the only road for a
 * cluster reached through a `serviceRoute`: a `route` hop would also file a
 * protocol, but a target takes a route or a service route and never both, so
 * writing one there would cut the private API server's path.
 *
 * This is asserted against the mapping rather than the API server: the API's own
 * answer is stubbed because what is in question is which field of a pod becomes a
 * resource record, not what a cluster holds.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { CoreV1Api } from '@kubernetes/client-node'
import { clientOf, configurationFor, listPods } from '../src/index.ts'


/** A kubeconfig for a cluster nothing dials: the API call is stubbed below. */
const KUBECONFIG = JSON.stringify({
  apiVersion: 'v1',
  kind: 'Config',
  clusters: [{ name: 'c', cluster: { server: 'https://192.0.2.10:6443' } }],
  users: [{ name: 'u', user: {} }],
  contexts: [{ name: 'x', context: { cluster: 'c', user: 'u' } }],
  'current-context': 'x',
})

/** One pod object as the API returns it, carrying the annotated protocol. */
const POD = {
  metadata: { name: 'redis-0', annotations: { 'aishell.io/protocol': 'redis' } },
  spec: { containers: [{ name: 'redis', ports: [{ containerPort: 6379 }] }] },
}

const original = CoreV1Api.prototype.listNamespacedPod

afterEach(() => { CoreV1Api.prototype.listNamespacedPod = original })

describe('a pod as the roster takes it', () => {
  it('carries the protocol its annotation declares', async () => {
    CoreV1Api.prototype.listNamespacedPod = async () => ({ items: [POD] }) as never
    const [record] = await listPods(configurationFor(clientOf(KUBECONFIG)), 'default')
    expect(record?.protocol).toBe('redis')
    // The port is the pod's own first container port, which is what a
    // port-forward opens; without it the channel has no endpoint to dial.
    expect(record?.endpoint?.port).toBe(6379)
  })

  it('carries no protocol when the annotation is absent', async () => {
    // **Absent is the ordinary case**, and it must stay absent: inferring a
    // protocol from a port number would put a claim on the roster that the
    // cluster never made, and a wrong guess refuses the channel as a protocol
    // mismatch rather than offering `exec`.
    CoreV1Api.prototype.listNamespacedPod = async () => ({
      items: [{ ...POD, metadata: { name: 'redis-0' } }],
    }) as never
    const [record] = await listPods(configurationFor(clientOf(KUBECONFIG)), 'default')
    expect(record?.protocol).toBeUndefined()
  })

  it('carries the container name, which is not the pod name', async () => {
    // **`exec` takes a container, and a pod's name is not one.** Measured against
    // a real cluster: an exec naming the pod as the container was refused with
    // `container redis-cbd644d46-6msjv is not valid for pod redis-cbd644d46-6msjv`.
    // The pod object read for its ports names its container in the same read, so
    // the roster records it rather than making a second connection ask.
    CoreV1Api.prototype.listNamespacedPod = async () => ({ items: [POD] }) as never
    const [record] = await listPods(configurationFor(clientOf(KUBECONFIG)), 'default')
    expect(record?.container).toBe('redis')
    expect(record?.container).not.toBe(record?.id)
  })
})
