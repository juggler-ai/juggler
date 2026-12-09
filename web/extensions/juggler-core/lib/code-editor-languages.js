//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The vendored CodeMirror, and which of its grammars each language id loads.
 *
 * Nothing is fetched until an editor opens: the core on the first, and a
 * grammar on the first file in that language. The ids are the ones
 * `sdk/lib/languages.js` resolves a path to, so the editor colours a file in the
 * language the viewer did. `unit:code-editor-languages` fails when that table
 * names a language that is neither here nor in {@link PLAIN_LANGUAGES}, and
 * loads every grammar here to prove it links.
 *
 * Each import below is a literal path, one per file, because the SDK boundary
 * lint declares every crossing into `web/js/vendor/` by name.
 * @module lib/code-editor-languages
 */

/** @typedef {any} CodeMirror The vendored core module (`codemirror.mjs`); it carries no types. */
/** @typedef {any} Extension A CodeMirror extension. */

/** @type {Promise<CodeMirror>|null} */
let core = null;

/**
 * The CodeMirror core, loaded once.
 * @returns {Promise<CodeMirror>} The module.
 */
export function loadCodeMirror() {
  core ??= import('../../../js/vendor/codemirror/codemirror.mjs');
  return core;
}

/** @type {Promise<any>|null} */
let legacy = null;

/**
 * A stream-parser mode from `legacy-modes.mjs`, as a language extension.
 * @param {CodeMirror} cm - The core.
 * @param {string} name - The mode's export name.
 * @returns {Promise<Extension>} The language.
 */
async function legacyMode(cm, name) {
  legacy ??= import('../../../js/vendor/codemirror/legacy-modes.mjs');
  return cm.StreamLanguage.define((await legacy)[name]);
}

/**
 * Language id → the grammar it loads, as an extension for the given core.
 * @type {Record<string, (cm: CodeMirror) => Promise<Extension>>}
 */
export const CODE_EDITOR_LANGUAGES = {
  javascript: async () => (await import('../../../js/vendor/codemirror/lang-javascript.mjs')).javascript({ jsx: true }),
  typescript: async () => (await import('../../../js/vendor/codemirror/lang-javascript.mjs')).javascript({ jsx: true, typescript: true }),
  python: async () => (await import('../../../js/vendor/codemirror/lang-python.mjs')).python(),
  go: async () => (await import('../../../js/vendor/codemirror/lang-go.mjs')).go(),
  rust: async () => (await import('../../../js/vendor/codemirror/lang-rust.mjs')).rust(),
  java: async () => (await import('../../../js/vendor/codemirror/lang-java.mjs')).java(),
  c: async () => (await import('../../../js/vendor/codemirror/lang-cpp.mjs')).cpp(),
  cpp: async () => (await import('../../../js/vendor/codemirror/lang-cpp.mjs')).cpp(),
  php: async () => (await import('../../../js/vendor/codemirror/lang-php.mjs')).php(),
  json: async () => (await import('../../../js/vendor/codemirror/lang-json.mjs')).json(),
  yaml: async () => (await import('../../../js/vendor/codemirror/lang-yaml.mjs')).yaml(),
  xml: async () => (await import('../../../js/vendor/codemirror/lang-xml.mjs')).xml(),
  html: async () => (await import('../../../js/vendor/codemirror/lang-html.mjs')).html(),
  css: async () => (await import('../../../js/vendor/codemirror/lang-css.mjs')).css(),
  scss: async () => (await import('../../../js/vendor/codemirror/lang-sass.mjs')).sass({ indented: false }),
  sass: async () => (await import('../../../js/vendor/codemirror/lang-sass.mjs')).sass({ indented: true }),
  markdown: async () => (await import('../../../js/vendor/codemirror/lang-markdown.mjs')).markdown(),
  sql: async () => (await import('../../../js/vendor/codemirror/lang-sql.mjs')).sql(),
  bash: (cm) => legacyMode(cm, 'shell'),
  toml: (cm) => legacyMode(cm, 'toml'),
  ruby: (cm) => legacyMode(cm, 'ruby'),
  swift: (cm) => legacyMode(cm, 'swift'),
  kotlin: (cm) => legacyMode(cm, 'kotlin'),
  csharp: (cm) => legacyMode(cm, 'csharp'),
  groovy: (cm) => legacyMode(cm, 'groovy'),
  ini: (cm) => legacyMode(cm, 'properties'),
  properties: (cm) => legacyMode(cm, 'properties'),
  cmake: (cm) => legacyMode(cm, 'cmake'),
  docker: (cm) => legacyMode(cm, 'dockerFile'),
  diff: (cm) => legacyMode(cm, 'diff'),
};

/**
 * Language ids the editor deliberately shows uncoloured: `text` is no language,
 * and CodeMirror has no Makefile mode.
 */
export const PLAIN_LANGUAGES = new Set(['text', 'makefile']);

/**
 * The grammar for a language id, or none for plain text. A grammar that fails
 * to load leaves the file editable, uncoloured.
 * @param {CodeMirror} cm - The core.
 * @param {string} language - A language id from `sdk/lib/languages.js`.
 * @returns {Promise<Extension[]>} The language extension, or nothing.
 */
export async function languageExtension(cm, language) {
  const load = CODE_EDITOR_LANGUAGES[language];
  if (!load) return [];
  try {
    return [await load(cm)];
  } catch (err) {
    console.error(`[CodeEditor] Couldn't load the ${language} grammar:`, err);
    return [];
  }
}
