import { defineConfig } from 'tsdown'

/**
 * Embed the OAR implementation in each published provider entry. OAR's root
 * entry is shared by both entries, so tsdown bundles it once per output; the
 * two outputs stay independent because one dynamic-import bundle cannot carry
 * multiple entry points.
 */
const entries = ['lib/types/index.js', 'lib/types/execution.js']

export default defineConfig(({ env }) => env?.DSH_BUILD_FACE === 'client'
  ? []
  : entries.map(entry => ({
    entry: [entry],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/^@botiverse\/oar(?:\/|$)/] },
    outputOptions: { inlineDynamicImports: true },
  })))
