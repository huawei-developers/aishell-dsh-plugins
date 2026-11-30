/**
 * Build config for the aishell credentials plugin (host + client halves).
 *
 * Produces two artifacts:
 * 1. lib/index.js + lib/types/ — Node half (host plugin: volatile Config
 *    secret fields, transferred to the credential store on live updates).
 * 2. lib/client.js — Browser half: CJS closure-factory wrapped in
 *    `window.__ModuleLoader__.load({ id, factory: (require) => {...} })`,
 *    with platform modules as externals resolved by the shell's module table.
 *
 * Mirrors the output contract of `shared/tsdown.client.ts` in dsh-web, but
 * self-contained (no monorepo preset dependency).
 */
import { defineConfig } from 'tsdown'

const PLATFORM_EXTERNALS = [
  // Carried by the shell's main bundle (measured: its assets define `zod:`),
  // so a dynamic bundle may require it instead of shipping a second copy.
  'zod',
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

const isExternal = (s: string): boolean =>
  PLATFORM_EXTERNALS.some(p => s === p || s.startsWith(p + '/'))

const BANNER = `window.__ModuleLoader__.load({ id: "@huaweidevtools/aishell-dsh-client-credentials", factory: (require) => {`
const FOOTER = 'return module.exports; } });'
const INTRO = 'var module = { exports: {} }; var exports = module.exports;'

export default defineConfig([
  {
    name: 'node',
    entry: ['src/index.ts', 'src/typert.host.ts'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: true,
    clean: true,
  },
  {
    name: 'client',
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    sourcemap: true,
    external: isExternal,
    // **Bundle what the module table does not carry.** Measured: the shell's
    // table holds `react`, `zod` and its own loader; it does NOT hold
    // `@deepseek-ai/dsh-typert-protocol/remote-info`, so leaving that external
    // makes the bundle a `require()` that throws at import — which is exactly
    // what "missed the module table" reported. `zod` may stay external because
    // the table has it; everything else this bundle needs comes in.
    noExternal: [/.*/],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: BANNER,
      footer: FOOTER,
      intro: INTRO,
    },
  },
])
