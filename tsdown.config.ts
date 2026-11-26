import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { sandpiper: 'src/index.ts' },
  outDir: 'bin',
  format: 'esm',
  platform: 'node',
  // The published artifact is one self-contained file, so every dependency is inlined on
  // purpose (they live in devDependencies) and dynamic imports must not become extra chunks.
  deps: { onlyBundle: false },
  outputOptions: { codeSplitting: false },
})
