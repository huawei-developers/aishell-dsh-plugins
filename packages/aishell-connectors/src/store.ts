/**
 * Where configured targets are kept between restarts.
 *
 * ## One file, replaced whole per write
 *
 * The index is a cache of what a person configured, read on every list, and
 * small. A second file for routes would be a second thing to keep in step for no
 * gain, so routes live here too, and `endpoint` is cached beside them because a
 * hop's default address has to survive a restart.
 *
 * ## Why an unreadable index is an empty one
 *
 * This is the only store here that degrades rather than failing loudly. The
 * credential store must not — a missing credential is a fact, not a corruption —
 * and a job registry must not. The index differs because a truncated write or a
 * hand edit is how it goes wrong, and a reader that threw would leave the plugin
 * unable to list anything: a person would see a broken page for a file they can
 * fix. A reader that dropped the whole array on one bad entry would lose targets
 * that are still readable in the file, so the parse is tolerant and skips only
 * what it cannot parse.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/store
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ProbeResult, ResourceRecord, TargetRecord } from './types.ts'
import type { TargetStore } from './service.ts'

/** One target's row, as the index holds it. */
interface IndexEntry extends TargetRecord {
  readonly resources: readonly ResourceRecord[]
}

/** One entry, read defensively: anything missing reads as absent, not as a crash. */
function asEntry(value: unknown): IndexEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.label !== 'string' || typeof raw.kind !== 'string') return undefined
  const resources = Array.isArray(raw.resources) ? raw.resources.filter(isResource) : []
  const route = Array.isArray(raw.route) ? raw.route.filter(isHop) : []
  const serviceRoute = Array.isArray(raw.serviceRoute) ? raw.serviceRoute.filter(isHop) : []
  return {
    label: raw.label,
    kind: raw.kind,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(isIdentity(raw.identity) ? { identity: raw.identity } : {}),
    // The last probe answer is index state, and it must survive a restart: the
    // row shows "checked 3 minutes ago" from it, and a reload that dropped it
    // would report a tested credential as never tested.
    ...(isProbe(raw.probe) ? { probe: raw.probe } : {}),
    // **Carried through untouched.** The framework never reads a key from this,
    // so it has nothing to validate beyond "it is JSON a store can hold" — and a
    // connector that stored something unserializable would have failed at the
    // write, not here.
    ...(raw.config === undefined ? {} : { config: raw.config }),
    ...(route.length === 0 ? {} : { route }),
    ...(serviceRoute.length === 0 ? {} : { serviceRoute }),
    resources,
  }
}

/** A stored probe answer, read defensively. */
function isProbe(value: unknown): value is ProbeResult {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as { outcome?: unknown; checkedAt?: unknown; identity?: unknown }
  if (typeof raw.checkedAt !== 'number') return false
  if (raw.outcome === 'verified') {
    // A verified answer may carry the name it learned, and a name that is not a
    // string is not one the row can draw — so it is dropped rather than kept as
    // something the UI would have to guard against.
    if (raw.identity === undefined) return true
    return isNameOnly(raw.identity)
  }
  return raw.outcome === 'rejected' || raw.outcome === 'unknown'
}

/** Whether a value is `{ name: string }` — what a probe may report. */
function isNameOnly(value: unknown): value is { readonly name: string } {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as { name?: unknown }
  return typeof raw.name === 'string' && raw.name !== ''
}

/** Whether a value is a credential identity, read defensively. */
function isIdentity(value: unknown): value is { readonly id: string; readonly name?: string } {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as { id?: unknown; name?: unknown }
  if (typeof raw.id !== 'string' || raw.id === '') return false
  return raw.name === undefined || typeof raw.name === 'string'
}

function isResource(value: unknown): value is ResourceRecord {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as Record<string, unknown>
  return typeof raw.kind === 'string' && typeof raw.id === 'string'
}

function isHop(value: unknown): value is TargetRecord['route'] extends readonly (infer H)[] ? H : never {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as Record<string, unknown>
  const resource = raw.resource
  return typeof resource === 'object' && resource !== null && isResource(resource)
}

/**
 * The index, as a `TargetStore`.
 *
 * Synchronous per call with no cache, like the credential store: the cost is one
 * small file read on a list, and the alternative — a cache that has to be kept in
 * step with the file — is the state that goes stale.
 */
export class FileTargetStore implements TargetStore {
  private readonly filePath: string
  /** Parsed lazily so a corrupt file is only diagnosed when something asks. */
  private entries: IndexEntry[] | undefined

  constructor(home: string) {
    this.filePath = join(home, 'targets', 'index.json')
  }

  get path(): string {
    return this.filePath
  }

  private read(): IndexEntry[] {
    if (this.entries !== undefined) return this.entries
    let text: string
    try {
      text = readFileSync(this.filePath, 'utf8')
    } catch {
      // No file is a normal beginning: an AI Shell that has not been set up.
      this.entries = []
      return this.entries
    }
    try {
      const parsed: unknown = JSON.parse(text)
      this.entries = Array.isArray(parsed)
        ? parsed.flatMap(entry => { const one = asEntry(entry); return one === undefined ? [] : [one] })
        : []
    } catch {
      // An unreadable index reads as empty rather than throwing: a person with a
      // hand-edited file should see an empty list they can repopulate, not a
      // plugin that cannot answer at all.
      this.entries = []
    }
    return this.entries
  }

  /** Replace the whole array: one write, so a failure leaves the old file intact. */
  private write(entries: readonly IndexEntry[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const staging = `${this.filePath}.tmp`
    writeFileSync(staging, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
    // Rename over the target: the replacement is atomic, so a reader never sees a
    // half-written array.
    renameSync(staging, this.filePath)
    this.entries = [...entries]
  }

  all(): readonly TargetRecord[] {
    return this.read().map(({ resources: _resources, ...record }) => record)
  }

  get(label: string): TargetRecord | undefined {
    const entry = this.read().find(e => e.label === label)
    if (entry === undefined) return undefined
    const { resources: _resources, ...record } = entry
    return record
  }

  put(record: TargetRecord): void {
    const entries = [...this.read()]
    const at = entries.findIndex(e => e.label === record.label)
    const resources = at >= 0 ? entries[at]!.resources : []
    const next: IndexEntry = { ...record, resources }
    if (at >= 0) entries[at] = next
    else entries.push(next)
    this.write(entries)
  }

  remove(label: string): void {
    this.write(this.read().filter(e => e.label !== label))
  }

  roster(label: string): readonly ResourceRecord[] {
    return this.read().find(e => e.label === label)?.resources ?? []
  }

  /**
   * Merge one record, on `(kind, namespace, id)`.
   *
   * **The two writers file different halves.** An enumeration reports what the
   * system knows — an address, sometimes a protocol. A route files what a person
   * said about a hop — its protocol, and an address that overrides the cached
   * one. Neither has the other's fields, so a record that replaced the entry
   * would let each erase the other's work: an enumeration afterwards drops the
   * protocol a route filed, and the credential form it makes reachable closes.
   *
   * So an arriving record wins every field it carries, and a field it omits is
   * kept from the entry already there. Nothing is merged field by field: an
   * arriving `endpoint` or `protocol` is newer than the stored one by definition,
   * or the caller would have omitted it.
   */
  file(label: string, record: ResourceRecord): void {
    const entries = [...this.read()]
    const at = entries.findIndex(e => e.label === label)
    if (at < 0) return
    const entry = entries[at]!
    const key = (r: ResourceRecord) => `${r.kind}/${r.namespace ?? ''}/${r.id}`
    const resources = [...entry.resources]
    const existing = resources.findIndex(r => key(r) === key(record))
    const previous = existing >= 0 ? resources[existing] : undefined
    // **`namespace` is not inherited, because it is part of the key.** It was
    // read to find `previous`, so a record that omits it names a different entry
    // and `previous` is another resource. The other two are fields the key does
    // not carry, which is what lets one write fill in what the other left out.
    //
    // `exactOptionalPropertyTypes` separates "absent" from "present and
    // undefined", so each is spread only when it has a value.
    const protocol = record.protocol ?? previous?.protocol
    const endpoint = record.endpoint ?? previous?.endpoint
    // **A fact the enumeration learned, kept the same way `protocol` and
    // `endpoint` are.** A pod's container name comes with the pod object, so a
    // record that carried it must not lose it to a later write that omits it —
    // the exec that needs it would otherwise fall back to the pod name, which the
    // API server refuses.
    const container = record.container ?? previous?.container
    // **Facts merge rather than replace.** Two writers can each know a different
    // half — an enumeration files what the system reported, and a later write may
    // carry only what that call needed. Replacing the map would let the narrower
    // writer erase the wider one's answer, which is the same fault the fields
    // above are merged to avoid. A key the arriving record states wins.
    const facts = record.facts === undefined && previous?.facts === undefined
      ? undefined
      : { ...previous?.facts, ...record.facts }
    const merged: ResourceRecord = {
      kind: record.kind,
      id: record.id,
      ...(record.namespace === undefined ? {} : { namespace: record.namespace }),
      ...(protocol === undefined ? {} : { protocol }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(container === undefined ? {} : { container }),
      ...(facts === undefined ? {} : { facts }),
    }
    if (existing >= 0) resources[existing] = merged
    else resources.push(merged)
    entries[at] = { ...entry, resources }
    this.write(entries)
  }

  removeResource(label: string, kind: string, id: string, namespace?: string): void {
    const entries = [...this.read()]
    const at = entries.findIndex(e => e.label === label)
    if (at < 0) return
    const entry = entries[at]!
    entries[at] = {
      ...entry,
      resources: entry.resources.filter(r => !(r.kind === kind && r.id === id && r.namespace === namespace)),
    }
    this.write(entries)
  }
}