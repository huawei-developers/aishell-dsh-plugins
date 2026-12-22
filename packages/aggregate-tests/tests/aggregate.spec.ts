/**
 * Aggregate generator behavior.
 *
 * What these pin: the manifest's `disable` and `override` sections render as
 * id-targeted rows after the insert groups. The `disable` list was lost once
 * (a manifest rewrite in a rename commit dropped it, and the aggregate check
 * then passed because the generator had lost the feature too) — these tests
 * exist so a generator or manifest regression of that shape fails loudly
 * instead of shipping a bundle whose upstream rows stay live.
 */

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'aggregate.mjs')

/** Run the generator against a synthetic packages tree and return its patch. */
function generate(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'aggregate-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, 'packages', path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    execFileSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })
    return readFileSync(join(root, 'packages', 'base', 'cordis.patch.yml'), 'utf8')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** Run the generator in-tree and return its combined exit + output. */
function runInTree(files: Record<string, string>): { status: number, output: string } {
  const root = mkdtempSync(join(tmpdir(), 'aggregate-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, 'packages', path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    const output = execFileSync(process.execPath, [SCRIPT, '--root', root], {
      encoding: 'utf8', stdio: 'pipe',
    })
    return { status: 0, output }
  } catch (error) {
    const failure = error as { status: number, stdout: string, stderr: string }
    return { status: failure.status, output: `${failure.stdout}\n${failure.stderr}` }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** A minimal aggregate child package the generator can read. */
const CHILD_MANIFEST = JSON.stringify({
  name: '@huaweidevtools/aishell-dsh-x', version: '0.0.0', main: 'lib/index.js',
}, undefined, 2)

const CHILD_PATCH = `# comment
- insert:
    - id: x
      name: '@huaweidevtools/aishell-dsh-x'
`

/** One synthetic tree with the given manifest body. */
function tree(manifest: string): Record<string, string> {
  return {
    'base/aggregate.yml': manifest,
    'base/package.json': '{"name":"base","version":"0.0.0","dependencies":{}}',
    'child/package.json': CHILD_MANIFEST,
    'child/cordis.patch.yml': CHILD_PATCH,
  }
}

describe('aggregate generator — upstream row handling', () => {
  it('renders manifest disable entries as id-targeted disabled rows', () => {
    const patch = generate(tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\ndisable:\n  - llm-deepseek\n'))
    expect(patch).toContain('- id: llm-deepseek\n  disabled: true')
  })

  it('renders manifest override entries as id-targeted config rows', () => {
    const patch = generate(tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\n'
      + 'override:\n  - agent-default-model: { provider: aishell, model: glm-5.3-flash }\n'))
    expect(patch).toContain('- id: agent-default-model\n  config: { provider: aishell, model: glm-5.3-flash }')
  })

  it('rejects a disable entry colliding with an inserted row id', () => {
    const { status, output } = runInTree(tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\ndisable:\n  - aishell-x\n'))
    expect(status).not.toBe(0)
    expect(output).toContain('disable id collides')
  })

  it('rejects a malformed override entry rather than rendering junk', () => {
    const { status, output } = runInTree(tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\noverride:\n  - no-colon-here\n'))
    expect(status).not.toBe(0)
    expect(output).toContain('override entry is not')
  })

  it('emits no upstream-row sections when the manifest carries none', () => {
    const patch = generate(tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\n'))
    expect(patch).not.toContain('disabled: true')
    expect(patch).not.toContain('# overridden upstream rows')
  })

  it('drops a workspace dependency the manifest no longer lists', () => {
    // The failure this guards: a package removed from `deps` used to stay in
    // package.json, so the packed tarball depended on a package the bundle no
    // longer mounts — and the registry lookup for that version failed the
    // install. Non-aishell dependencies are kept: the reserved key exists so
    // an aggregate can carry a real external dependency.
    const files = tree('patchFrom:\n  - ../child\ndeps:\n  - ../child\n')
    files['base/package.json'] = JSON.stringify({
      name: 'base', version: '0.0.0',
      dependencies: {
        '@huaweidevtools/aishell-dsh-x': 'workspace:*',
        '@huaweidevtools/aishell-dsh-gone': 'workspace:*',
        'zod': '4.6.6',
      },
    })
    const root = mkdtempSync(join(tmpdir(), 'aggregate-'))
    try {
      mkdirSync(join(root, 'packages'), { recursive: true })
      for (const [path, content] of Object.entries(files)) {
        const target = join(root, 'packages', path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content)
      }
      execFileSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })
      const pkg = JSON.parse(readFileSync(join(root, 'packages', 'base', 'package.json'), 'utf8'))
      expect(Object.keys(pkg.dependencies)).toEqual([
        '@huaweidevtools/aishell-dsh-x',
        'zod',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('aggregate generator — the real aishell-base manifest', () => {
  it('keeps the DeepSeek identity and provider rows disabled', () => {
    // The regression this guards against: a manifest rewrite that drops the
    // disable list leaves the official providers live in the composed profile.
    // The bundle ships no provider of its own, so every chat route is one the
    // user configures themselves; the DeepSeek-specific rows stay off.
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const patch = readFileSync(join(repoRoot, 'packages/aishell-base/cordis.patch.yml'), 'utf8')
    for (const id of ['deepseek-account', 'account-controller', 'ui-settings-account', 'llm-deepseek', 'llm-deepseek-account']) {
      expect(patch).toContain(`- id: ${id}\n  disabled: true`)
    }
    // The official entry-point default selects deepseek-official, whose
    // adapter rows above stay disabled — no override re-points the default to
    // a live route. A fresh session therefore reports NO_ADAPTER until the
    // user adds a provider of their own through the Models page, which is the
    // shipped posture: nothing routes anywhere until a person chooses.
    expect(patch).not.toContain('- id: agent-default-model')
  })

  it('defaults session feedback to DISABLED while keeping every config key and switch', () => {
    // Two independent regressions this guards against:
    //
    //   1. A patch replaces a row's `config` wholesale (`target[key] = value`
    //      in dsh-app-boot's applyEntryPatches), so any key omitted from this
    //      line is silently lost. The dangerous one is `processor`: dropping
    //      it turns batching off and sends every record in its own request.
    //   2. Replacing either `!!js` escape with a literal would make that env
    //      var silently stop working — the AIShell instance could no longer
    //      repoint the collector or re-enable an uploading mode without a new
    //      bundle.
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const patch = readFileSync(join(repoRoot, 'packages/aishell-base/cordis.patch.yml'), 'utf8')

    expect(patch).toContain('- id: session-telemetry-otel')

    // Every key the official row carries must survive the override.
    for (const key of [
      'mode:', 'shutdownTimeoutMillis:', 'maxRequestBytes:',
      'exporter:', 'url:', 'compression:', 'timeoutMillis:',
      'processor:', 'scheduledDelayMillis:', 'maxQueueSize:',
      'maxExportBatchSize:', 'exportTimeoutMillis:',
    ]) {
      expect(patch).toContain(key)
    }

    // The mode the bundle ships: the collector endpoint is dead, so a
    // submission would hang for the export budget and fail silently. DISABLED
    // constructs no exporter at all; DSH_TELEMETRY_MODE still re-enables one.
    expect(patch).toContain(`process.env.DSH_TELEMETRY_MODE ?? 'DISABLED'`)

    // Both switches stay expressions, not literals.
    expect(patch).toContain('!!js process.env.DSH_TELEMETRY_MODE')
    expect(patch).toContain('!!js process.env.DSH_TELEMETRY_OTLP_URL')

    // The timeout must not fall back to the official 1000ms default: a timeout
    // is not retried (dsh-otel passes `errorCodes: []`, overriding got's
    // network-error list), so a tight budget loses the batch outright.
    expect(patch).toContain('timeoutMillis: 3000')
  })

  it('no longer mounts the dead-domain plugins', () => {
    // The gateway, sandbox, share, client-credentials form, and OIDC login
    // all spoke to subdomains that are gone, so their rows must stay out of
    // the bundle's insert list entirely — not disabled, absent. The source
    // packages remain in the repository for a future re-install.
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const patch = readFileSync(join(repoRoot, 'packages/aishell-base/cordis.patch.yml'), 'utf8')
    for (const row of ['aishell-llm', 'aishell-client-credentials', 'aishell-e2b', 'aishell-share', 'aishell-oidc']) {
      expect(patch).not.toContain(`- id: ${row}`)
    }
    // The credential store stays: connectors reads it at runtime.
    expect(patch).toContain('- id: aishell-connectors')
  })
})
