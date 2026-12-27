// Builds web/js/vendor/noble/ from the versions pinned in package.json:
//
//   cd tooling/vendor-noble && npm ci && npm run build
//
// Output: noble.mjs, one minified ES module of what noble.js exports (the
// rest of both packages is tree-shaken away), and LICENSE. The build then
// imports the output under Node to prove it links and exports every name the
// entry does.

import { build } from 'esbuild';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../web/js/vendor/noble');

const BANNER = '// @ts-nocheck - Bundled @noble/curves and @noble/hashes, built by tooling/vendor-noble (see web/js/vendor/README.md)';

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

await build({
  entryPoints: [path.join(here, 'noble.js')],
  bundle: true,
  format: 'esm',
  minify: true,
  legalComments: 'none',
  target: 'es2022',
  banner: { js: BANNER },
  outfile: path.join(outDir, 'noble.mjs'),
  logLevel: 'warning',
});

const entry = await import(pathToFileURL(path.join(here, 'noble.js')).href);
const bundled = await import(pathToFileURL(path.join(outDir, 'noble.mjs')).href);
const missing = Object.keys(entry).filter((name) => !(name in bundled));
if (missing.length) throw new Error(`noble.mjs is missing exports: ${missing.join(', ')}`);

// Upstream's licence, shipped beside the code it covers: both packages carry
// the same MIT text, so one file covers the bundle while they still agree.
const [curvesLicense, hashesLicense] = await Promise.all(['curves', 'hashes'].map(
  (pkg) => readFile(path.join(here, `node_modules/@noble/${pkg}/LICENSE`), 'utf8')));
if (curvesLicense !== hashesLicense) {
  throw new Error('@noble/curves and @noble/hashes LICENSE files differ: ship both');
}
await writeFile(path.join(outDir, 'LICENSE'), curvesLicense);

for (const file of (await readdir(outDir)).sort()) {
  const { size } = await stat(path.join(outDir, file));
  console.log(`${file.padEnd(20)} ${(size / 1024).toFixed(1)} KB`);
}
