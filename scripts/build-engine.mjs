import { build } from 'esbuild';

await build({ entryPoints: ['src/page-engine.ts'], bundle: true, platform: 'node', format: 'esm',
  packages: 'external', outfile: 'dist/page-engine.mjs', target: 'node22' });

// tsx adds module-scoped name helpers that are unavailable in the page.
await build({ entryPoints: ['src/page-functions.ts'], bundle: true, platform: 'browser', format: 'esm',
  keepNames: false, outfile: 'dist/page-functions.mjs', target: 'es2022' });
