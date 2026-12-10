/**
 * `terraform_import`: what it refuses, and what it writes.
 *
 * ## The rules under test
 *
 * `import` adopts a resource that already exists into a configuration's state.
 * It changes no resource — that is `apply` — so it is a read, and a read-only
 * session runs it. What it does change is the record of what exists, and a
 * wrong address leaves that record disagreeing with reality, so the arguments
 * are checked before anything spawns.
 *
 * The cases below are driven against a real terraform binary and a throwaway
 * directory using `terraform_data`, the provider built into terraform itself.
 * No cloud account is touched: what is under test is this module's argument
 * handling and its reading of terraform's exit codes, not any provider.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyInBackground, terraformBinary } from '../src/terraform.ts'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/**
 * Whether this machine can run the cases below at all.
 *
 * The product itself refuses an operation when no binary is installed — that is
 * `NO_TRANSPORT`, and it is the behaviour an AIShell instance without terraform wants.
 * A test suite is a different question: it cannot assert what terraform does
 * without terraform, so it reports the absence instead of failing as though the
 * code were wrong.
 */
const binary = await terraformBinary().catch(() => undefined)
const hasTerraform = binary !== undefined

/** A directory holding one resource block terraform itself can manage. */
let dir = ''

/**
 * A local state: the module requires *a* state location, and which one is the
 * caller's.
 *
 * The URI is absolute, because a relative one would resolve against a working
 * directory two conversations do not share — the failure a shared store exists
 * to prevent. `beforeEach` puts it in the throwaway directory.
 */
let backend: { readonly kind: 'local'; readonly uri: string } = { kind: 'local', uri: '' }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aishell-tf-import-'))
  writeFileSync(join(dir, 'main.tf'), 'resource "terraform_data" "box" { input = "x" }\n')
  // The state lives beside the configuration here; the module accepts any
  // absolute path, and a test wants them cleaned up together.
  backend = { kind: 'local', uri: join(dir, 'terraform.tfstate') }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Run one command to completion and return the outcome, or the refusal. */
async function run(
  command: 'plan' | 'apply' | 'import',
  adopt?: { readonly address: string; readonly id: string },
): Promise<{ ok: true; value: string } | { ok: false; refusal: Error }> {
  const hooks = applyInBackground({
    binary: binary as string,
    dir,
    backend,
    env: { ...process.env },
    signal: new AbortController().signal,
    command,
    ...(adopt === undefined ? {} : { adopt }),
  })
  try {
    // The hooks answer whatever the command produced; an import's answer is its
    // log, which is a string, and a case that reads it says so at the call.
    return { ok: true, value: String(await hooks.done) }
  } catch (error) {
    return { ok: false, refusal: error as Error }
  }
}

describe.skipIf(!hasTerraform)('terraform_import — the arguments are checked before anything runs', () => {
  it('refuses without an address', async () => {
    const outcome = await run('import')

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.refusal).toBeInstanceOf(ToolRefusal)
    expect((outcome.refusal as ToolRefusal).code).toBe('UNKNOWN_OPERATION')
  })

  it('refuses an address the configuration does not declare', async () => {
    // The fix is the person's or the agent's to make: write the resource block
    // first. What must not happen is a claimed success that adopted nothing.
    const outcome = await run('import', { address: 'terraform_data.ghost', id: '1234' })

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    // The remedy is in the message terraform itself printed, which is what a
    // caller reads to learn it has to declare the block.
    expect(outcome.refusal.message).toContain('does not exist in the configuration')
  })
})

describe.skipIf(!hasTerraform)('terraform_import — what a successful one does', () => {
  it('adopts the resource, and a plan afterwards reads it as managed', async () => {
    const imported = await run('import', { address: 'terraform_data.box', id: 'abc123' })
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.value).toContain('Import successful')

    // The observable consequence: the resource is in the state, so a plan of the
    // very same configuration has nothing to create. An import that reported
    // success without writing the state would still plan a create here.
    const planned = await run('plan')
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.value).not.toMatch(/will be created/)
  })

  it('refuses a second import of the address it already manages', async () => {
    expect((await run('import', { address: 'terraform_data.box', id: 'abc123' })).ok).toBe(true)

    const again = await run('import', { address: 'terraform_data.box', id: 'abc123' })
    expect(again.ok).toBe(false)
    if (again.ok) return
    // Terraform's own diagnosis reaches the model, which is what tells it to
    // stop instead of retrying a call that cannot succeed.
    expect(again.refusal.message).toContain('already managed by Terraform')
  })
})