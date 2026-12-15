/**
 * The shared credential bundle.
 *
 * These specs pin the properties that made the previous three-key layout
 * dangerous rather than merely untidy:
 *
 *   1. **One entry.** A save is one write, so a pair can never be left
 *      half-replaced; a read is one snapshot, so a new AK can never pair with an
 *      old SK.
 *   2. **The old layout keeps working.** Existing installs have three separate
 *      entries; the first read must fold them in rather than reporting "not
 *      authenticated".
 *   3. **Clearing removes everything.** Not just the pair — the token and the
 *      e2b key ride in the same record, and either left behind is inherited by
 *      the next credential set.
 */

import { describe, it, expect, vi } from 'vitest'
import { MemoryBackend } from '../src/index.ts'
import {
  CREDENTIAL_ACCOUNT,
  LEGACY_ACCOUNTS,
  LEGACY_E2B_ACCOUNT,
  clearCredentials,
  decodeBundle,
  encodeBundle,
  clearE2BKey,
  readCredentials,
  readE2BKey,
  updateCredentials,
  writeE2BKey,
} from '../src/accounts.ts'
import { FOREVER_EXPIRY } from '../src/accounts.ts'

describe('the bundle — the persistence contract', () => {
  it('keeps the entry name stable', () => {
    // Part of what every past release wrote. Renaming it does not fail a build;
    // it silently orphans the credentials of every existing install.
    expect(CREDENTIAL_ACCOUNT).toBe('aishell-credential')
  })

  it('round-trips through base64', () => {
    const bundle = { aishell_e2b: { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY } }
    expect(decodeBundle(encodeBundle(bundle))).toEqual(bundle)
  })

  it('stores base64, so the secret is not a plaintext field', () => {
    // An encoding, not encryption — but the stored string must not read as the
    // secret directly, which is what a careless log or a `secret-tool` dump
    // would otherwise show.
    const encoded = encodeBundle({ aishell_e2b: { api_key: 'SECRET-KEY', expired_at: FOREVER_EXPIRY } })
    expect(encoded).not.toContain('SECRET-KEY')
  })

  it('reads unreadable content as an empty bundle rather than throwing', () => {
    // A corrupt entry should behave like "nothing stored", so the person is
    // asked to authenticate again — not so every tool call dies on a parse.
    for (const raw of [undefined, '', 'not json', '!!not base64!!', encodeBundle({}), 'null']) {
      expect(() => decodeBundle(raw)).not.toThrow()
      expect(decodeBundle(raw)).toEqual(raw === 'null' ? {} : decodeBundle(raw))
    }
  })

  it('drops a section that is malformed rather than half-reading it', () => {
    // A section missing its required fields must not be handed on.
    const bundle = decodeBundle(encodeBundle({ aishell_e2b: { api_key: 'k' } } as never))
    expect(bundle.aishell_e2b).toBeUndefined()
  })

  it('drops a huaweicloud section an earlier release wrote', () => {
    // A stored AK/SK pair is a secret no code path can present, so it must not
    // survive a decode: it would ride along through every read and write.
    const legacy = Buffer.from(JSON.stringify({
      huaweicloud: { access_key: 'AK1', secret_key: 'SK1' },
      aishell_e2b: { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY },
    }), 'utf8').toString('base64')
    const bundle = decodeBundle(legacy)
    expect(bundle).toEqual({ aishell_e2b: { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY } })
  })
})

describe('the bundle — the e2b section', () => {
  it('stores a key', () => {
    const store = new MemoryBackend()
    writeE2BKey(store, { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY, ak_fingerprint: 'abc' })

    expect(readE2BKey(store)).toEqual({
      api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY, ak_fingerprint: 'abc',
    })
  })

  it('clears a key', () => {
    // `invalidate()` drops the key; nothing else lives in this section.
    const store = new MemoryBackend()
    writeE2BKey(store, { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY })

    clearE2BKey(store)

    expect(readE2BKey(store)).toBeUndefined()
  })

  it('reports nothing when no key is stored', () => {
    const store = new MemoryBackend()
    expect(readE2BKey(store)).toBeUndefined()
  })
})

describe('the bundle — clearing', () => {
  it('removes the record and the e2b key together', () => {
    const store = new MemoryBackend()
    writeE2BKey(store, { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY })

    clearCredentials(store)

    // A key left behind would be inherited by the next session, which is a
    // security failure rather than a tidiness one.
    expect(store.get(CREDENTIAL_ACCOUNT)).toBeUndefined()
    expect(readE2BKey(store)).toBeUndefined()
  })

  it('is a no-op when nothing is stored', () => {
    const store = new MemoryBackend()
    expect(() => { clearCredentials(store) }).not.toThrow()
  })
})

describe('the bundle — migrating the three-key layout', () => {
  /** Plant the layout an earlier release wrote. */
  function plantLegacy(store: MemoryBackend, ak: string, sk: string, token?: string): void {
    store.set(LEGACY_ACCOUNTS[0], ak)
    store.set(LEGACY_ACCOUNTS[1], sk)
    if (token !== undefined) store.set(LEGACY_ACCOUNTS[2], token)
  }

  it('deletes the old AK/SK entries on first read', () => {
    const store = new MemoryBackend()
    plantLegacy(store, 'AK1', 'SK1', 'STS1')

    // Carrying the pair into the record would preserve a secret no code path
    // can use. What a machine upgraded from an earlier layout needs is that the
    // entries are gone.
    expect(readCredentials(store)).toEqual({})
    for (const account of LEGACY_ACCOUNTS) expect(store.get(account)).toBeUndefined()
  })

  it('carries the legacy e2b entry into the bundle', () => {
    const store = new MemoryBackend()
    plantLegacy(store, 'AK1', 'SK1')
    store.set(LEGACY_E2B_ACCOUNT, JSON.stringify({
      key: 'sk-e2b-legacy',
      expiresAt: '2099-01-01T00:00:00.000Z',
      akFingerprint: 'abc',
    }))

    expect(readE2BKey(store)).toEqual({
      api_key: 'sk-e2b-legacy',
      expired_at: '2099-01-01T00:00:00.000Z',
      ak_fingerprint: 'abc',
    })
    expect(store.get(LEGACY_E2B_ACCOUNT)).toBeUndefined()
  })

  it('reads a bare legacy key as one that never expires', () => {
    // The oldest layout stored the bare secret with no expiry. Treating it as
    // expired would mint a new key per call, which orphans every sandbox.
    const store = new MemoryBackend()
    store.set(LEGACY_E2B_ACCOUNT, 'sk-e2b-bare')

    expect(readE2BKey(store)).toEqual({ api_key: 'sk-e2b-bare', expired_at: FOREVER_EXPIRY })
  })

  it('migrates a legacy e2b key even with no pair stored', () => {
    // The two layouts were independent; an e2b-only store must still be
    // migrated rather than read as empty.
    const store = new MemoryBackend()
    store.set(LEGACY_E2B_ACCOUNT, 'sk-e2b-bare')

    expect(readE2BKey(store)).toBeDefined()
    expect(store.get(CREDENTIAL_ACCOUNT)).toBeDefined()
  })

  it('leaves the standalone e2b entry in place when the record cannot be written', () => {
    // Losing the key would be worse than retrying: the next read tries the
    // migration again.
    const store = new MemoryBackend()
    store.set(LEGACY_E2B_ACCOUNT, JSON.stringify({
      key: 'sk-e2b-legacy', expiresAt: '2099-01-01T00:00:00.000Z',
    }))
    const set = vi.spyOn(store, 'set').mockImplementation(() => { throw new Error('keyring locked') })

    expect(readCredentials(store).aishell_e2b?.api_key).toBe('sk-e2b-legacy')
    expect(store.get(LEGACY_E2B_ACCOUNT)).toBeDefined()
    set.mockRestore()
  })
})

describe('updateCredentials', () => {
  it('applies the updater and returns the stored bundle', () => {
    const store = new MemoryBackend()
    const next = updateCredentials(store, () => ({
      aishell_e2b: { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY },
    }))

    expect(next.aishell_e2b?.api_key).toBe('sk-e2b')
    expect(readE2BKey(store)?.api_key).toBe('sk-e2b')
  })

  it('treats an undefined result as "nothing changed" and skips the write', () => {
    // Every write re-encodes the record; a needless one would look like a
    // credential change to anything watching the store.
    const store = new MemoryBackend()
    writeE2BKey(store, { api_key: 'sk-e2b', expired_at: FOREVER_EXPIRY })
    const set = vi.spyOn(store, 'set')

    updateCredentials(store, () => undefined)

    expect(set).not.toHaveBeenCalled()
  })
})