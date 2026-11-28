import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { sandpiper: 'src/index.ts' },
  outDir: 'bin',
  format: 'esm',
  platform: 'node',
  minify: true,
  deps: { onlyBundle: false },
  outputOptions: { codeSplitting: false },
})
