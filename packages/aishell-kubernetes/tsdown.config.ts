import { defineConfig } from 'tsdown'

/** Build the Kubernetes connector: one host plugin, no browser half. */
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: true,
  clean: true,
  external: [/^@deepseek-ai\//, /^@huaweidevtools\//, /^@kubernetes\/client-node/, 'ws'],
})