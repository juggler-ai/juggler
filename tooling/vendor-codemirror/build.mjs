// Builds web/js/vendor/codemirror/ from the versions pinned in package.json:
//
//   cd tooling/vendor-codemirror && npm ci && npm run build
//
// Output, all minified ES modules with fixed names:
//   codemirror.mjs     the shared core (core.js)
//   lang-<name>.mjs    one per @codemirror/lang-<name> package
//   legacy-modes.mjs   the stream-parser modes (legacy-modes.js)
//
// Every package the core carries, and every other lang-* package, is left
// external and rewritten to the sibling file, so a grammar is never bundled
// twice and every grammar shares the core's one copy of @codemirror/state and
// @lezer/common. The build then checks, in Node, that the core exports every
// name its packages do (an `export *` clash drops a name silently) and that
// every output links.

import { build } from 'esbuild';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../web/js/vendor/codemirror');

const CORE_PACKAGES = [
  '@codemirror/state', '@codemirror/view', '@codemirror/language',
  '@codemirror/commands', '@codemirror/search', '@codemirror/autocomplete',
  '@lezer/common', '@lezer/lr', '@lezer/highlight',
];

const LANGS = [
  'cpp', 'css', 'go', 'html', 'java', 'javascript', 'json', 'markdown',
  'php', 'python', 'rust', 'sass', 'sql', 'xml', 'yaml',
];

const BANNER = '// @ts-nocheck - Bundled CodeMirror 6, built by tooling/vendor-codemirror (see web/js/vendor/README.md)';

/**
 * Resolve the shared packages, and every lang-* other than the one being
 * built, to their sibling output files.
 * @param {string} self - The lang-* package being built, or 'core' for the core itself, which bundles the shared packages.
 * @returns {import('esbuild').Plugin} The plugin.
 */
function siblings(self) {
  return {
    name: 'codemirror-siblings',
    setup(b) {
      b.onResolve({ filter: /^@(codemirror|lezer)\// }, (args) => {
        if (self === 'core') return undefined;
        if (CORE_PACKAGES.includes(args.path)) return { path: './codemirror.mjs', external: true };
        const lang = /^@codemirror\/lang-([a-z]+)$/.exec(args.path);
        if (lang && args.path !== self) return { path: `./lang-${lang[1]}.mjs`, external: true };
        return undefined;
      });
    },
  };
}

/**
 * @param {string} entry - Entry file, or stdin contents when `contents` is set.
 * @param {string} outfile - Output file name inside outDir.
 * @param {string} self - As for {@link siblings}; '' for neither.
 * @param {string} [contents] - Entry source, for a generated entry.
 */
async function bundle(entry, outfile, self, contents) {
  await build({
    ...(contents === undefined
      ? { entryPoints: [path.join(here, entry)] }
      : { stdin: { contents, resolveDir: here, sourcefile: entry } }),
    bundle: true,
    format: 'esm',
    minify: true,
    legalComments: 'none',
    target: 'es2022',
    banner: { js: BANNER },
    outfile: path.join(outDir, outfile),
    plugins: [siblings(self)],
    logLevel: 'warning',
  });
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

await bundle('core.js', 'codemirror.mjs', 'core');
await bundle('legacy-modes.js', 'legacy-modes.mjs', '');
for (const lang of LANGS) {
  const pkg = `@codemirror/lang-${lang}`;
  await bundle(`lang-${lang}.js`, `lang-${lang}.mjs`, pkg, `export * from '${pkg}';\n`);
}

// The core must export every name its packages export: two `export *` that
// clash drop the name with no error, and a grammar importing it would then fail
// to link only in the browser.
const core = await import(pathToFileURL(path.join(outDir, 'codemirror.mjs')).href);
const missing = [];
for (const pkg of CORE_PACKAGES) {
  for (const name of Object.keys(await import(pkg))) {
    if (name !== 'default' && !(name in core)) missing.push(`${pkg}: ${name}`);
  }
}
if (missing.length) throw new Error(`codemirror.mjs is missing exports:\n  ${missing.join('\n  ')}`);

// And every output must link against its siblings.
for (const file of (await readdir(outDir)).sort()) {
  await import(pathToFileURL(path.join(outDir, file)).href);
}

// Upstream's licence, shipped beside the code it covers.
await writeFile(path.join(outDir, 'LICENSE'),
  await readFile(path.join(here, 'node_modules/@codemirror/view/LICENSE'), 'utf8'));

for (const file of (await readdir(outDir)).sort()) {
  const size = (await readFile(path.join(outDir, file))).length;
  console.log(`${String(size).padStart(9)}  ${file}`);
}
