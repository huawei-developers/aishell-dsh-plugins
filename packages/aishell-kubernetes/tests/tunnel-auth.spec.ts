/**
 * A tunnel has to present the client certificate itself.
 *
 * ## Why this is not the library's job here
 *
 * `@kubernetes/client-node` builds a TLS agent from a kubeconfig's
 * `certData`/`keyData` when it dials. A cluster reached through a `serviceRoute`
 * never dials: `tunnelMiddleware` replaces that agent with one whose socket is
 * already opened, and TLS is then performed over that stream. **Whatever the
 * replacement does not carry is a credential the API server never receives.**
 *
 * ## The failure this pins
 *
 * Measured on a private cluster: the kubeconfig's certificate, the server address
 * and the tunnel were all correct — the same kubeconfig authenticated from a host
 * inside the network — and AI Shell's requests arrived anonymous, with the API
 * answering 401. `TunnelledServer` carried the cluster's authority and not the
 * user's certificate, so `tls.connect` had one half of a mutual handshake.
 */

import { describe, it, expect } from 'vitest'
import { KubeConfig } from '@kubernetes/client-node'
import { serverOf } from '../src/tunnel.ts'

/** A kubeconfig with inline credentials, in the shape the library resolves. */
const KUBECONFIG = `apiVersion: v1
kind: Config
current-context: default
clusters:
- name: default
  cluster:
    server: https://192.0.2.10:6443
    certificate-authority-data: Q0E=
contexts:
- name: default
  context:
    cluster: default
    user: default
users:
- name: default
  user:
    client-certificate-data: Q0VSVA==
    client-key-data: S0VZ
`

/** The parsed kubeconfig a connector would hold. */
function parsed(): KubeConfig {
  const kc = new KubeConfig()
  kc.loadFromString(KUBECONFIG)
  return kc
}

describe('the server a tunnel hands TLS', () => {
  it('carries the client certificate and key, not only the authority', () => {
    // **The half that was missing.** A handshake with only `ca` completes and
    // authenticates nobody.
    const server = serverOf(parsed())
    expect(server.cert).toBe('CERT')
    expect(server.key).toBe('KEY')
  })

  it('carries the cluster authority alongside them', () => {
    // The other half, which was already right — asserted so a future change that
    // drops one of the three is caught here rather than at a 401.
    expect(serverOf(parsed()).ca).toBe('CA')
  })

  it('names the host TLS should verify the certificate against', () => {
    // The stream carries no address of its own, so `servername` is the only way
    // TLS knows which certificate to expect.
    expect(serverOf(parsed()).host).toBe('192.0.2.10')
    expect(serverOf(parsed()).port).toBe(6443)
  })

  it('answers nothing for a user declared without a certificate', () => {
    // **Absent is a fact, not an empty string.** A kubeconfig authenticating by
    // token carries no client certificate, and passing `cert: undefined` would
    // make `tls.connect` reject the options rather than leave the field out.
    const tokenOnly = new KubeConfig()
    tokenOnly.loadFromString(KUBECONFIG.replace('client-certificate-data: Q0VSVA==\n    client-key-data: S0VZ',
      'token: abc'))
    const server = serverOf(tokenOnly)
    expect(server.cert).toBeUndefined()
    expect(server.key).toBeUndefined()
    expect('cert' in server).toBe(false)
  })
})
