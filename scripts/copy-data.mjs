#!/usr/bin/env node
/**
 * Copy a package's shipped data files into its built output.
 *
 * ## Why this is not a bare `cp`
 *
 * A package's data lives in `src/data/` and is read at run time from `lib/data/`
 * — the bundle is flat, so every `import.meta.url` in it points at one file and
 * a path relative to an individual module would resolve outside the package.
 * The copy is therefore a build step, and a build step that fails silently
 * produces a `lib/` that looks complete and is not: the package would build
 * clean and fail at the first call that reads its data.
 *
 * So the copy checks first and names what is missing.
 *
 * ## Usage
 *
 * ```sh
 * node ../../scripts/copy-data.mjs <package-dir-name> [more names…]
 * ```
 *
 * Every file under `<package>/src/data` is copied, because what a package ships
 * is its own business; the check is that the directory exists and is not empty.
 *
 * @module scripts/copy-data
 */

import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root, derived from this file so the script runs from anywhere. */
const ROOT = fileURLToPath(new URL('..', import.meta.url))

const names = process.argv.slice(2)
if (names.length === 0) {
  console.error('copy-data: name at least one package under packages/')
  process.exit(1)
}

let failed = false
for (const name of names) {
  const pkg = join(ROOT, 'packages', name)
  const source = join(pkg, 'src', 'data')
  const dest = join(pkg, 'lib', 'data')

  if (!existsSync(source)) {
    console.error(`${name}: no src/data directory — nothing to copy, and a package that ships no data should not call this`)
    failed = true
    continue
  }
  const entries = readdirSync(source)
  if (entries.length === 0) {
    console.error(`${name}: src/data is empty — the data this package reads at run time is missing`)
    failed = true
    continue
  }

  // Replace rather than merge: a file removed from the source must not survive
  // in a stale lib/data from an earlier build.
  rmSync(dest, { recursive: true, force: true })
  cpSync(source, dest, { recursive: true })
  console.log(`${name}: copied ${entries.length} data file(s) to lib/data`)
}

if (failed) process.exit(1)