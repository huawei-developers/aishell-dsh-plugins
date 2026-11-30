/**
 * Operations targets: external systems an agent reaches through a route.
 *
 * ## What this plugin answers
 *
 * Two questions, and nothing else: **what exists** (targets and the resources
 * inside them) and **how to reach it** (routes, edges, transports). The model's
 * tools are `targets_list`, `targets_run`, `targets_connect`, `targets_exec`,
 * `targets_close` and `targets_route`, plus the credential-form tools.
 *
 * ## What it is not
 *
 * It knows no system. Every kind of target comes from a connector package mounted
 * beside it, which reaches this one through the Cordis service merge; this package
 * never names a provider. That is why adding a kind of system changes nothing
 * here.
 *
 * ## What ships
 *
 * The contract a provider implements, the refusals every call can produce, the
 * fallback transport, the service that owns identity and lifetime, the tools the
 * model calls, and the file-backed index a person's configuration lives in.
 *
 * @module @huaweidevtools/aishell-dsh-connectors
 */

export const name = 'aishell-connectors'
export const inject = ['tools', 'jobs', 'connection']

export type {
  AuthDescription,
  CredentialIdentity,
  BackgroundHooks,
  Connector,
  ConnectorChannel,
  ConnectorRole,
  ConnectorSummary,
  CredentialState,
  DiscoveredAuth,
  Endpoint,
  Enrollment,
  Identification,
  JobWriter,
  RunContext,
  LocalizedText,
  OpSpec,
  ParseResult,
  Permission,
  ProbeResult,
  ResourceRecord,
  ResourceRef,
  RouteHop,
  TargetRecord,
} from './types.ts'

export { ToolRefusal, isToolRefusal, type ToolRefusalCode } from './refusal.ts'
export { isPermission, permitsWrite } from './types.ts'
export { currentScope, withScope, type CallScope } from './call.ts'
export { directConnector } from './direct.ts'
export {
  hopProtocol,
  resolveTransport,
  rolesOf,
  summarize,
  type MountedConnector,
  type TransportLookup,
} from './resolve.ts'
export { closeWalked, connectorNeedsCredential, walkRoute, type RosterEntry, type WalkDeps, type WalkedRoute } from './walk.ts'
export { identifyStream, IDENTIFY_TIMEOUT_MS, type IdentifyCandidate } from './identify.ts'
export {
  closeStack,
  HandleRegistry,
  HANDLE_TTL_MS,
  SWEEP_INTERVAL_MS,
  type CloseReport,
  type Handle,
} from './registry.ts'
export { registerTargetTools, type ToolDeps } from './tools.ts'
export { backgroundSpec, type BackgroundWork } from './jobs.ts'
export { FileTargetStore } from './store.ts'
export {
  ConnectorsService,
  type Connection,
  type CredentialScope,
  type RemovedHop,
  type ResourceRemoval,
  type ServiceDeps,
  type ServiceFailureCode,
  type ServiceOutcome,
  type TargetStore,
  type TargetSummary,
} from './service.ts'

export { apply, Config, credentialKey } from './plugin.ts'
export { API_PATH, apiRoute } from './api-route.ts'
export { endpointsFor, dispatch, type RpcAnswer } from './rpc.ts'
export { Recorder, type CloseReason, type HandleId, type OpResult, type SessionKey } from './record.ts'
export { liveLocks, withTargetLock } from './locks.ts'
