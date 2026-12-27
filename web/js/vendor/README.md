# Vendored third-party code

Everything in this directory is third-party code copied into the repository
rather than fetched at build time, so a clone builds and runs offline and the
exact bytes we ship are reviewable in git.

The whole tree is excluded from linting (`Makefile` `lint-js`) and from
`tooling/jsconfig.json`'s `include`, so files normally land here byte-for-byte.
Never reformat or patch a vendored file's logic; to update one, re-download the
release and replace it wholesale, then update its row below.

**The one sanctioned edit is a leading `// @ts-nocheck` line** (see `yjs.mjs` and
`pdf.min.mjs`). `exclude` only keeps a file out of the *initial* program — a
bundle that our own code `import`s is pulled back in and type-checked, and a
minified bundle produces thousands of errors. The banner is a comment, changes
no behaviour, and must be re-added after every upgrade.

`web/embed.go` embeds `js/*`, so every file here is compiled into the binary and
adds to its size.

| File | Project | Version | Source | Licence | Vendored |
|---|---|---|---|---|---|
| `pdf.min.mjs` | [Mozilla PDF.js](https://github.com/mozilla/pdf.js) | 6.4.299 | `pdfjs-dist` npm tarball, `package/build/` | Apache-2.0 | 2026-10-26 |
| `pdf.worker.min.mjs` | Mozilla PDF.js | 6.4.299 | `pdfjs-dist` npm tarball, `package/build/` | Apache-2.0 | 2026-10-26 |
| `pdf-standard-fonts/` | Mozilla PDF.js | 6.4.299 | `pdfjs-dist` npm tarball, `package/standard_fonts/` | Apache-2.0 (fonts: Liberation + Foxit, see the `LICENSE_*` files alongside) | 2026-10-26 |
| `marked.min.js` | [marked](https://github.com/markedjs/marked) | 18.1.1 | jsDelivr (`npm/marked@18.1.1/lib/marked.umd.js`) | MIT | 2026-10-26 |
| `yjs.mjs` | [Yjs](https://github.com/yjs/yjs) | 13.6.33 (bundled with `lib0` 0.2.119) | `yjs` npm package, `src/index.js` bundled by esbuild (see Yjs notes) | MIT | 2026-10-26 |
| `y-generic-sync.js` | Yjs sync protocol helper | — | bundled alongside `yjs.mjs` | MIT | before this file existed |
| `prism-core.js` | [Prism](https://github.com/PrismJS/prism) | 1.30.0 | jsDelivr (`npm/prismjs@1.30.0/prism.min.js`, minified by jsDelivr with Terser 5.39.0) | MIT | 2026-10-26 |
| `prism-{markup,css,javascript,typescript,python,go,bash,json,markdown}.js` | Prism | 1.30.0 | jsDelivr (`npm/prismjs@1.30.0/components/prism-<lang>.min.js`) | MIT | before this file existed; unchanged by 1.30.0 |
| `prism-{markup-templating,scss,sass,c,cpp,csharp,java,kotlin,ruby,rust,swift,php,yaml,toml,sql,diff,ini,docker,makefile,cmake,properties,groovy}.js` | Prism | 1.30.0 | jsDelivr (`npm/prismjs@1.30.0/components/prism-<lang>.min.js`) | MIT | 2026-09-09; unchanged by 1.30.0 |
| `xterm/` | [xterm.js](https://github.com/xtermjs/xterm.js) | `@xterm/xterm` 6.0.0; addons fit 0.11.0, web-links 0.12.0, unicode11 0.9.0 | npm tarballs: `package/lib/*.mjs`, `package/css/xterm.css` (see xterm.js notes) | MIT (`xterm/LICENSE`) | 2026-12-17 |
| `codemirror/` | [CodeMirror 6](https://codemirror.net) | view 6.44.3, state 6.7.6 (every package pinned in `tooling/vendor-codemirror/package.json`) | npm packages bundled by esbuild (see CodeMirror notes) | MIT (`codemirror/LICENSE`) | 2026-12-20 |
| `noble/` | [@noble/curves](https://github.com/paulmillr/noble-curves) + [@noble/hashes](https://github.com/paulmillr/noble-hashes) | curves 2.5.2, hashes 2.5.1 (pinned in `tooling/vendor-noble/package.json`) | npm packages bundled by esbuild (see noble notes) | MIT (`noble/LICENSE`) | 2026-12-26 |
| `temml/` | [Temml](https://github.com/ronkok/Temml) | 0.14.1 | `temml` npm tarball: `package/dist/{temml.min.js,Temml-Local.css,Temml.woff2}`, `package/LICENSE` (see Temml notes) | MIT (`temml/LICENSE`) | 2026-12-20 |

The rows marked "before this file existed" were backfilled from the version
banners inside the files themselves; treat their vendored dates as unknown.

## Prism notes

**`prism-core.js` is not `components/prism-core.js`** — it is the whole default
`prism.js` bundle, so it already carries markup, css, **clike** and javascript.
That is why no `prism-clike.js` is vendored even though c, cpp, csharp, java,
kotlin, ruby and groovy all depend on it.

Every grammar file is upstream's own pre-minified
`components/*.min.js`, so they are byte-for-byte what npm ships; the local names
drop `.min` to match the files vendored before them. A grammar that extends
another must be loaded after it, which is why the script tags list
`markup-templating` before `php`, `scss`/`sass` after css, and `cpp` after `c`.

`web/index.html` and `web/js-tests/headless-test.html` must load the **same**
set: the browser tests run against the harness page, so a grammar missing there
fails only in tests, and one missing from `index.html` fails only in the app.
`unit:language-coverage` fails when a language `web/sdk/lib/languages.js` can
resolve has no grammar loaded — a missing grammar otherwise degrades silently to
uncoloured plain text, which nothing else would notice.

## noble notes

The pairing page's SPAKE2+ prover (`web/machine/spake2plus.js`): P-256 point
arithmetic and SHA-256, HMAC, HKDF and PBKDF2. They are in JavaScript because a
pairing page reached over plain HTTP is not a secure context and has no
`crypto.subtle`. Both libraries are audited, dependency-free, and MIT. The
recipe is committed in `tooling/vendor-noble/`:

```bash
cd tooling/vendor-noble && npm ci && npm run build
```

`noble.js` is the entry. It builds the P-256 point type with `weierstrass()`
rather than importing `nist.js`'s `p256`, so no ECDSA or other curves are
bundled. `build.mjs` replaces `noble/` wholesale, banner included, and checks
that the bundle exports every name the entry does. Both packages carry the same
MIT text, so one `LICENSE` is shipped; the build fails if that stops being
true.

## Temml notes

LaTeX math in rendered Markdown (`web/sdk/lib/markdown-math.js`). Temml turns
TeX into MathML and leaves the drawing to the engine, so it needs no font set
of its own: `Temml-Local.css` names the platforms' installed math fonts
(Cambria Math on Windows, STIX Two on macOS, Noto Sans Math where present), and
`Temml.woff2` is the 9 KB script-capitals face that CSS adds to them. KaTeX was
the alternative; it draws with HTML and ships about 260 KB of fonts, and
renders more uniformly across engines at roughly three times the size.

**Nothing loads it up front.** No page has a script tag for it: the first
rendered message that holds math injects `temml.min.js` (a classic script that
sets the global `temml`) and links the CSS, both resolved against
`markdown-math.js`'s own URL. A conversation with no math never fetches it.

It is always called with `trust: false`, which refuses `\includegraphics`,
`\class`, `\id`, `\style` and `\data` (Temml has no `\href` or `\url`), and its
output is still filtered against a MathML allowlist before it reaches the page:
that drops the `id` a `\label` sets, which would otherwise let a message name an
element of the app's. WebKit
draws a few constructs imperfectly (`\left( … \right)` alignment, no line
breaking of long equations); see temml.org's administration page before
blaming the renderer.

## Yjs notes

Upstream ships no browser bundle, so `yjs.mjs` is built: install `yjs@<version>`
and `esbuild` in an empty scratch directory, then

```bash
npx esbuild node_modules/yjs/src/index.js --bundle --format=esm --outfile=yjs.mjs
```

and prepend `// @ts-nocheck - Bundled Yjs library with all dependencies`. The
`lib0` it bundles is whatever that `yjs` resolves to, which the version column
records. Keep `tooling/package.json`'s `yjs` (the type declarations `tsc` checks
against) on the same version.

## CodeMirror notes

The file pin's editor. Upstream ships only npm packages, so `codemirror/` is
built, and the recipe is committed in `tooling/vendor-codemirror/`: its
`package.json` pins every package, `core.js` and `legacy-modes.js` are the
entries, and `build.mjs` writes the directory.

```bash
cd tooling/vendor-codemirror && npm ci && npm run build
```

It replaces `codemirror/` wholesale, banners included. To upgrade, bump the
versions in that `package.json`, run `npm install` there, then build; update
the row above.

**One core, one file per grammar.** `codemirror.mjs` carries every package more
than one grammar imports (`@codemirror/state`, `view`, `language`, `commands`,
`search`, `autocomplete`, `@lezer/common`, `lr`, `highlight`). Each
`lang-<name>.mjs` leaves those, and any other grammar it embeds (HTML takes
JavaScript and CSS), as imports of its sibling file. A grammar is therefore
fetched only when a file in it is edited, and nothing is bundled twice: a
second copy of `@codemirror/state` or `@lezer/common` would break CodeMirror's
`instanceof` and facet identity. `build.mjs` fails if an `export *` clash
dropped a name from the core, and imports every output under Node to prove each
one links.

`legacy-modes.mjs` holds the stream-parser modes for the languages with no
Lezer grammar (shell, TOML, Ruby, Swift, Kotlin, C#, Groovy, properties/INI,
CMake, Dockerfile, diff). Which language id loads which file is
`web/extensions/juggler-core/lib/code-editor-languages.js`.

Nothing here uses `eval` or `new Function`, and no worker, so it runs under the
main page's CSP unchanged.

## xterm.js notes

The Terminal pin's emulator (`web/extensions/juggler-core/pins/terminal-pin.js`).
Since 6.0 the package and every addon ship a self-contained ESM build
(`lib/*.mjs`, no imports), so nothing is bundled: each `.mjs` is copied from its
npm tarball with the `// @ts-nocheck` banner added, and `xterm.css` from
`package/css/`. `LICENSE` is the main package's; each addon's is the same MIT
text under the same authors, differing only in its copyright year.

**Only the DOM renderer is used.** v6 removed the canvas renderer, and the
WebGL addon has open rendering bugs in WKWebView and WebKitGTK (xterm.js
#5816, #5847), the WebViews two of our three platforms draw with; it is
deliberately not vendored. Each `.mjs` ends in a `sourceMappingURL` comment
for a map we do not vendor, so the inspector logs a 404 per file.

## marked notes

**Upstream has no `marked.min.js` any more.** It was a root-level file up to
15.x; from 16.x the only minified browser build is `lib/marked.umd.js`, which is
what the local `marked.min.js` now holds. The local name is kept so the
`<script>` tags in `web/index.html` and `web/js-tests/headless-test.html` do not
have to change.

The build carries a `//# sourceMappingURL=marked.umd.js.map` line and we do not
vendor the 167 KB map, so opening the inspector logs one 404 for it. The comment
is left in place because vendored files land byte-for-byte.

## PDF.js notes

**Only `build/` is vendored, not `legacy/build/`.** The `legacy` build exists for
runtimes without `DOMMatrix` / `Path2D` / `ImageData`, and it polyfills them by
`require`-ing the **native** `@napi-rs/canvas` package — which cannot be
vendored as plain JS. A spike confirmed both builds throw
`ReferenceError: DOMMatrix is not defined` under Node without that native
module. A browser realm provides all three, so the vendored `build/` is the
right one for both the viewer and the engine WebView; the viewer
(`web/extensions/juggler-core/viewers/pdf-file-viewer.js`) degrades to a warning
rather than throwing if it ever runs somewhere the library will not load.

**WebKit needs a workaround for text extraction.** PDF.js's `getTextContent()`
consumes its own `streamTextContent()` result with
`for await (const chunk of stream)`, and WebKit does not support async iteration
of a `ReadableStream` — so `getTextContent()` throws
`undefined is not a function` there, which matters because Juggler's WebView is
WebKit. The viewer therefore calls `streamTextContent().getReader()` and pulls
chunks itself: same public API, no unsupported syntax. `unit:pdf-viewer` asserts
real text comes back, so removing the workaround fails the suite rather than
silently regressing the model to seeing nothing.

**`cmaps/` is deliberately not vendored** (~1.2 MB, needed only for CJK
character maps). Add it if a CJK PDF turns up rendering blank glyphs.

`standard_fonts/` **is** vendored: plenty of PDFs omit the base-14 fonts, and
without it those documents render with fallback metrics.
