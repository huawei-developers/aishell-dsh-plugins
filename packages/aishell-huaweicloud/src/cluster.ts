/**
 * Entering a CCE cluster the account owns.
 *
 * ## What this answers
 *
 * A cluster the account holds is a **resource of the cloud target**, filed beside
 * the instances and databases the other enumerations report. The pods inside it
 * are the next level of the same roster: once the cluster is entered, they become
 * resources the model can name, and a channel to one is what reads a log or opens
 * a port.
 *
 * A person who wants that should not have to fetch a kubeconfig from a console
 * and enrol a second target. The key pair that already reaches the account is
 * enough to ask the cloud for the one thing that reaches the cluster.
 *
 * ## The request, and why nothing else is needed
 *
 * ```
 * POST /api/v3/projects/{project}/clusters/{cluster}/clustercert
 *   { duration: 7 }
 * → a kubeconfig
 * ```
 *
 * **Signed like any other call.** Measured: the endpoint authenticates an AK/SK
 * signature exactly as `ListClusters` does — a request for a cluster that does not
 * exist answers `404 Resource not found`, which is the cluster lookup running,
 * not a refusal. A `403 Forbidden` comes from a **project** the account does not
 * belong to, so the project id is the one that matters and it is the cluster's
 * own: the project IAM names after the cluster's region.
 *
 * **The response is a credential.** The catalogue's own words are that its format
 * follows Kubernetes' `v1.Config`; it carries a client certificate and the
 * cluster's authority. It is therefore written to the credential store under the
 * cluster's scope, never to the index and never into a conversation — the same
 * rule every other secret in this framework follows.
 *
 * ## Why a session token is not involved
 *
 * The catalogue marks `X-Auth-Token` required on cluster operations, and it is —
 * for the token *authentication* the console uses. A signed request carries its
 * own identity, measured on the same host and the same project. Minting a token
 * first would add a round trip and a secret to keep, and buy nothing.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/cluster
 */

import type { Duplex } from 'node:stream'
import type {
  ConnectorChannel,
  ResourceRecord,
  ResourceRef,
} from '@huaweidevtools/aishell-dsh-connectors'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { clientOf, configurationFor, listPods, openPortForward, runClusterOperation } from '@huaweidevtools/aishell-dsh-kubernetes'
import { signedRequest, type CloudCredentials } from './http.ts'

/** The API server's port when a cluster's kubeconfig omits one. */
const DEFAULT_KUBE_PORT = 5443

/** How long the issued client certificate remains valid, in days. */
const CERT_DAYS = 7

/** One cluster, and the account facts needed to ask for its certificate. */
export interface ClusterTarget {
  /** The cluster's name, which the cluster API accepts as its id. */
  readonly name: string
  readonly region: string
  readonly projectId: string
}

/**
 * The kubeconfig this cluster accepts, from the account's own key pair.
 *
 * @param credentials - the account's pair.
 * @param cluster - which cluster, and where it lives.
 * @returns the document, which the caller stores as this cluster's credential.
 */
export async function clusterKubeconfig(
  credentials: CloudCredentials,
  cluster: ClusterTarget,
): Promise<string> {
  const response = await signedRequest({
    credentials,
    method: 'POST',
    url: `https://cce.${cluster.region}.myhuaweicloud.com/api/v3/projects/${cluster.projectId}`
      + `/clusters/${encodeURIComponent(cluster.name)}/clustercert`,
    // A duration is required by the schema. A week is long enough to read a log
    // and short enough that a stored certificate is not a standing key; the next
    // entry renews it.
    body: JSON.stringify({ duration: CERT_DAYS }),
  })
  if (!response.ok) {
    const detail = typeof response.body === 'object' && response.body !== null
      ? JSON.stringify(response.body)
      : String(response.body)
    if (response.status === 404) {
      throw new ToolRefusal(
        'UNKNOWN_RESOURCE',
        `the cluster API does not know \`${cluster.name}\` in \`${cluster.region}\`. List the clusters again so `
        + 'the enumeration files the one you mean.',
      )
    }
    if (response.status === 403) {
      throw new ToolRefusal(
        'FORBIDDEN',
        `the cluster API answered 403 for \`${cluster.name}\`: ${detail.slice(0, 400)} Check that the key pair `
        + 'may read this cluster, and that the account holds the project the cluster lives in.',
      )
    }
    throw new ToolRefusal('NO_PROTOCOL', `the cluster API answered ${response.status}: ${detail.slice(0, 400)}`)
  }
  if (typeof response.body !== 'object' || response.body === null) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `the cluster API answered something that is not a kubeconfig, so \`${cluster.name}\` cannot be entered.`,
    )
  }
  return JSON.stringify(response.body)
}

/**
 * The credential one cluster needs, issued by the cloud from the account's key
 * pair.
 *
 * **This is a resource's credential, obtained the way that resource's system
 * issues one.** A database's password is typed by a person because the person
 * set it; a cluster's kubeconfig is issued by the cloud because the cloud is
 * what holds it. Both are then filed under the resource's scope and read by the
 * edge that enters it, so nothing downstream knows which door they came in by.
 *
 * @param credentials - the account's pair.
 * @param cluster - which cluster, and where it lives.
 * @returns the document, for the framework to file.
 */
export async function clusterIssue(
  credentials: CloudCredentials,
  cluster: ClusterTarget,
): Promise<{ readonly kubeconfig: string }> {
  return { kubeconfig: await clusterKubeconfig(credentials, cluster) }
}


/**
 * The resource kinds this connector files what a cloud lists as.
 *
 * **A resource kind is unique across every connector**, so a name has to say
 * where the resource belongs rather than leaving that to be inferred from which
 * target listed it — the rule Terraform and Kubernetes both follow, where a type
 * carries its provider or group in its name. A Kubernetes target files its own
 * pods as `pod`; the clusters this account owns and the pods inside them carry
 * the provider's prefix, so neither name can be produced by two connectors.
 */
export const CLUSTER_KIND = 'huaweicloud-cce'

/** A pod inside a cluster this connector enters. See {@link CLUSTER_KIND}. */
export const CLUSTER_POD_KIND = 'huaweicloud-cce-pod'

/**
 * The pods one namespace holds, in a cluster this account reaches.
 *
 * @param kubeconfig - the cluster's stored credential.
 * @param namespace - which namespace.
 * @param labelSelector - a selector to narrow it.
 * @returns the pods, as roster entries under {@link CLUSTER_POD_KIND}.
 */
export async function clusterPods(
  kubeconfig: string,
  namespace: string,
  labelSelector?: string,
): Promise<ResourceRecord[]> {
  return await listPods(configurationFor(clientOf(kubeconfig)), namespace, labelSelector, CLUSTER_POD_KIND)
}

/**
 * A channel into one cluster, offering the operations Kubernetes has.
 *
 * ## What a channel into a cluster is for
 *
 * The person operates the cloud account, and a cluster in it is one of its
 * resources — so entering the cluster is the same move as opening a database:
 * `targets_connect` names it, and what comes back answers the operations that
 * resource offers. For a database those are SQL statements; for a cluster they
 * are reading pods, reading a log, reading an object.
 *
 * ## Why the operations are the Kubernetes package's
 *
 * They are facts about Kubernetes, not about how the credential was obtained.
 * The package that speaks them owns them, and this only supplies a client bound
 * to a kubeconfig the cloud issued — so a second copy of "list the pods" does
 * not exist to drift away from the first.
 *
 * A port-forward is not offered here: it needs a pod and a port, and a channel
 * into the cluster is opened before either is named. Once `list_pods` answers,
 * the pod is a roster entry and its own channel is opened by naming it.
 *
 * @param kubeconfig - the cluster's stored credential.
 * @param server - the address the kubeconfig names, handed back so the caller
 *   can report where the channel leads.
 */
export async function clusterChannel(
  kubeconfig: string,
  server: string,
): Promise<ConnectorChannel<unknown>> {
  const config = configurationFor(clientOf(kubeconfig))
  return {
    ops: [
      { name: 'list_pods', description: 'List the pods in one namespace.',
        readOnly: true, runsOn: 'channel',
        args: { type: 'object', additionalProperties: false, properties: {
          namespace: { type: 'string', required: true },
          labelSelector: { type: 'string' },
        } },
        output: { type: 'json' } },
      { name: 'logs', description: 'Read a pod container\'s recent log output.',
        readOnly: true, runsOn: 'channel',
        args: { type: 'object', additionalProperties: false, properties: {
          namespace: { type: 'string', required: true },
          pod: { type: 'string', required: true },
          container: { type: 'string' },
          tailLines: { type: 'integer', enum: [50, 100, 500] },
        } },
        output: { type: 'json' } },
      { name: 'get', description: 'Read one object, named by a manifest that identifies it.',
        readOnly: true, runsOn: 'channel',
        args: { type: 'object', additionalProperties: false, properties: {
          manifest: { type: 'string', required: true },
        } },
        output: { type: 'json' } },
      { name: 'apply', description: 'Apply one manifest, creating or updating it.',
        readOnly: false, runsOn: 'channel',
        args: { type: 'object', additionalProperties: false, properties: {
          manifest: { type: 'string', required: true },
        } },
        output: { type: 'json' } },
      { name: 'delete', description: 'Delete one object, named by a manifest that identifies it.',
        readOnly: false, runsOn: 'channel',
        args: { type: 'object', additionalProperties: false, properties: {
          manifest: { type: 'string', required: true },
        } },
        output: { type: 'json' } },
    ],
    // No stream: every operation above is an API call the configuration signs
    // and sends. The address is carried so the refusal messages can name where
    // the channel points.
    credential: 'none',
    run: async (_auth, op, args) => {
      try {
        return await runClusterOperation(config, op, args)
      } catch (error) {
        if (error instanceof ToolRefusal) throw error
        throw new ToolRefusal(
          'NO_TRANSPORT',
          `the cluster at ${server} did not answer \`${op}\`: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    close: async () => { /* nothing is held open: each operation signs its own request */ },
  }
}

/**
 * A port-forward into one pod of a cluster this account reaches.
 *
 * The channel is the one the Kubernetes connector builds: a forward has nowhere
 * to forward on, so it ends a route and takes no `next`. What differs is only
 * where the client came from — a kubeconfig the cloud issued rather than one a
 * person pasted.
 *
 * @param kubeconfig - the cluster's stored credential.
 * @param ref - the pod and port to forward to.
 * @param upstream - the stream to open inside, when a route provided one.
 */
export async function clusterPortForward(
  kubeconfig: string,
  ref: ResourceRef,
  upstream?: Duplex,
): Promise<ConnectorChannel<unknown>> {
  return await openPortForward(clientOf(kubeconfig), ref, upstream)
}

/** The address an API server URL names, or nothing when it cannot be parsed. */
export function kubeAddress(server: string): ResourceRef['endpoint'] | undefined {
  try {
    const url = new URL(server)
    return { host: url.hostname, port: url.port === '' ? DEFAULT_KUBE_PORT : Number(url.port) }
  } catch {
    return undefined
  }
}
