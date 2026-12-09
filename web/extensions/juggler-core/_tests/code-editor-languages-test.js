//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Drift guard between the language tables and the editor's grammars.
 *
 * A language the app resolves a file to, with no grammar in the editor, opens
 * uncoloured and says nothing — the twin of what `unit:language-coverage` guards
 * for the viewer. Naming a language in `sdk/lib/languages.js` without giving it
 * a CodeMirror grammar in `lib/code-editor-languages.js`, or declaring it plain
 * in {@link PLAIN_LANGUAGES}, fails here. Every grammar is also loaded, so a
 * vendored file that does not link against the core fails here rather than in a
 * user's editor.
 * @module _tests/code-editor-languages-test
 */

import { CODE_EDITOR_LANGUAGES, loadCodeMirror } from '../lib/code-editor-languages.js';
import { createCodeEditor } from '../lib/code-editor.js';
import { LANGUAGE_BY_EXT, LANGUAGE_BY_FILENAME } from '../../../sdk/lib/languages.js';
import { assert } from '../../../js-tests/utilities/test-helpers.js';

/**
 * Language ids the editor deliberately shows uncoloured: `text` is no language,
 * and CodeMirror has no Makefile mode.
 */
const PLAIN_LANGUAGES = new Set(['text', 'makefile']);

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test label.
   * @param {() => Promise<void>|void} fn - Test body.
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  /** Every language id the tables can resolve a file to. */
  const named = [...new Set([...Object.values(LANGUAGE_BY_EXT), ...Object.values(LANGUAGE_BY_FILENAME)])];

  await test('every language the tables name has a grammar or is declared plain', () => {
    const missing = named.filter((id) => !(id in CODE_EDITOR_LANGUAGES) && !PLAIN_LANGUAGES.has(id));
    assert(missing.length === 0, `no editor grammar for: ${missing.join(', ')}`);
  });

  await test('every grammar loads against the vendored core', async () => {
    const cm = await loadCodeMirror();
    /** @type {string[]} */
    const broken = [];
    for (const [id, load] of Object.entries(CODE_EDITOR_LANGUAGES)) {
      try {
        const extension = await load(cm);
        // One state per grammar proves it is an extension of THIS core: a
        // grammar linked against a second copy of @codemirror/state is refused
        // here as an unrecognized extension.
        cm.EditorState.create({ doc: 'x', extensions: [extension] });
      } catch (/** @type {any} */ e) {
        broken.push(`${id} (${e.message})`);
      }
    }
    assert(broken.length === 0, `grammars that would not load: ${broken.join(', ')}`);
  });

  await test('an editor colours its language with the classes the theme maps', async () => {
    const editor = await createCodeEditor({ text: 'const a = "b"; // c', language: 'javascript', label: 'sample.js' });
    document.body.appendChild(editor.element);
    try {
      for (const cls of ['tok-keyword', 'tok-string', 'tok-comment']) {
        assert(editor.element.querySelector(`.${cls}`) !== null, `expected a .${cls} span`);
      }
    } finally {
      editor.destroy();
      editor.element.remove();
    }
  });

  await test('dirty follows the document, not the history', async () => {
    const editor = await createCodeEditor({ text: 'one', language: 'text', label: 'x' });
    try {
      assert(!editor.isDirty(), 'a fresh editor is clean');
      editor.setText('two');
      assert(!editor.isDirty(), 'setText calls the new text saved');
      const resumed = await createCodeEditor({ text: 'mine', saved: 'disk', language: 'text', label: 'x' });
      assert(resumed.isDirty(), 'carried-over work that differs from the saved text is dirty');
      assert(resumed.getText() === 'mine', 'carried-over work is what the editor shows');
      resumed.markClean();
      assert(!resumed.isDirty(), 'markClean calls it saved');
      resumed.destroy();
    } finally {
      editor.destroy();
    }
  });

  return { passed, failed, errors };
}
