/**
 * The credential store this plugin keeps its sandbox key in.
 *
 * The key is a secret the sandbox gateway issued to a signed-in person, and it
 * is stored where every other secret in this distribution lives. The request
 * that obtains it authenticates with the OIDC bearer token, so nothing here
 * reads an AK/SK pair.
 *
 * @module @huaweidevtools/aishell-dsh-e2b/credentials
 */

import { createCredentialsStore, type CredentialsStore } from '@huaweidevtools/aishell-dsh-credentials-store'

/**
 * Open a credential store.
 *
 * Takes no options: the service name is fixed in the store package, because a
 * per-plugin choice of namespace is how a writer and a reader end up looking at
 * different stores.
 */
export function openCredentialStore(): CredentialsStore {
  return createCredentialsStore()
}
