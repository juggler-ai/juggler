//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * File pin edit mode — what a save writes, and what it must never write over.
 *
 * Against the REAL backend filesystem, like `unit:file-pin`: every claim here is
 * about the bytes on disk. Files go under the shared fixture with a
 * `_filepinedit_` prefix, since pool lanes share one directory. The pin is
 * mounted with a hand-built PinContext, so a test fires the file-change service
 * itself and decides whether the pin hears of a write at all.
 * @module _tests/file-pin-edit-test
 */

import FilePin from '../pins/file-pin.js';
import { loadCodeMirror } from '../lib/code-editor-languages.js';
import { fileHash, readFile, writeFile } from '../../../js/services/ops-api.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { underPseudoLocale } from '../../../js-tests/utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../../sdk/lib/i18n.js';

/** juggler-core's English for edit mode, standing in for its catalogue. */
const EDIT_TEXT = [
  'Edit', 'Save', 'Done', 'Refresh', 'Loading…',
  'This file changed on disk while you were editing it.', 'Reload', 'Overwrite',
  'Your unsaved changes to this file were restored.', 'Discard them',
  'This file no longer exists. Save to create it again.',
];

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * @typedef {object} MountedPin
 * @property {HTMLElement} body - The container the pin filled.
 * @property {any} controller - What mount returned.
 * @property {(path: string) => void} fireChange - Tell the pin its file changed.
 * @property {(id: string) => any} action - The pin's action with this id, if it offers one.
 * @property {() => void} teardown - Tear the pin down and abort its signal.
 */

/**
 * Run File pin edit tests.
 * @param {{fixtureDir: string}} ctx - Test context with fixtureDir.
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests(ctx) {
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

  const pin = new FilePin();
  const cm = await loadCodeMirror();

  /**
   * The host's kept copies of unsaved work, as the pin's `editRecovery`
   * service keeps them, but in memory and written at once rather than once
   * the typing settles.
   * @type {Map<string, {path: string, text: string, saved: string, hash: string}>}
   */
  const kept = new Map();
  const editRecovery = {
    save: (/** @type {string} */ path, /** @type {() => any} */ read) => { kept.set(path, { path, ...read() }); },
    discard: async (/** @type {string} */ path) => { kept.delete(path); },
    load: async (/** @type {string} */ path) => kept.get(path) ?? null,
  };

  /**
   * @param {string} name - File name, unique to its test.
   * @param {string} content - Its exact bytes (as UTF-8).
   * @returns {Promise<string>} The absolute path.
   */
  async function writeFixture(name, content) {
    const path = `${ctx.fixtureDir}/_filepinedit_${name}`;
    await writeFile({ path, content });
    return path;
  }

  /**
   * @param {string} path - A file.
   * @returns {Promise<string>} Its text as the read op gives it.
   */
  async function onDisk(path) {
    return (await readFile({ path, raw: true, maxLines: 0 })).content;
  }

  /**
   * @param {string} text - Bytes, as UTF-8.
   * @returns {Promise<string>} Their SHA-256, hex.
   */
  async function sha256(text) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * @param {Record<string, any>} config - The pin's config.
   * @param {unknown} [viewState] - What an earlier mount's saveViewState gave.
   * @returns {MountedPin} The pin.
   */
  function mount(config, viewState) {
    const body = document.createElement('div');
    body.style.cssText = 'position:fixed;left:-10000px;top:0;width:600px;height:400px';
    document.body.appendChild(body);
    const abort = new AbortController();
    /** @type {((changes: any[]) => void)[]} */
    const listeners = [];
    const controller = /** @type {any} */ (pin.mount(body, {
      pin: { id: 'pin_edit_test', type: 'file', config },
      active: { project: { path: ctx.fixtureDir, displayName: 'fixture' }, conversation: null, thread: null },
      services: /** @type {any} */ ({
        editRecovery,
        files: {
          onChange: (/** @type {any} */ listener) => {
            listeners.push(listener);
            return () => listeners.splice(listeners.indexOf(listener), 1);
          },
        },
      }),
      signal: abort.signal,
      visibility: { isVisible: () => true, onChange: () => () => {} },
      updateConfig: async () => {},
      actionsChanged: () => {},
      viewState,
    }));
    return {
      body,
      controller,
      fireChange: (path) => { for (const listener of [...listeners]) listener([{ path, event: 'write' }]); },
      action: (id) => controller.getActions?.().find((/** @type {any} */ a) => a.id === id),
      teardown: () => {
        try {
          controller?.teardown?.();
        } finally {
          abort.abort();
          body.remove();
        }
      },
    };
  }

  /**
   * Mount a file and open it for editing.
   * @param {string} path - The file.
   * @returns {Promise<MountedPin>} The pin, in edit mode.
   */
  async function editing(path) {
    const mounted = mount({ path });
    const edit = await waitFor(() => mounted.action('edit'), () => 'the pin to offer Edit');
    await edit.run();
    await waitFor(() => mounted.body.querySelector('.cm-editor'), () => 'the editor to open');
    return mounted;
  }

  /**
   * @param {MountedPin} mounted - A pin in edit mode.
   * @returns {any} Its CodeMirror view.
   */
  function viewOf(mounted) {
    return cm.EditorView.findFromDOM(mounted.body.querySelector('.cm-editor'));
  }

  /**
   * Type at the end of the document, as a keystroke would.
   * @param {MountedPin} mounted - A pin in edit mode.
   * @param {string} text - What to add.
   */
  function type(mounted, text) {
    const view = viewOf(mounted);
    view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: 'input.type' });
  }

  /**
   * @param {MountedPin} mounted - A pin in edit mode.
   * @returns {HTMLElement|null} The conflict/error bar, when it shows.
   */
  function bar(mounted) {
    const el = /** @type {HTMLElement|null} */ (mounted.body.querySelector('.file-pin-editor__bar'));
    return el && !el.hidden ? el : null;
  }

  await test('a text file offers Edit, which opens it in the editor with Save and Done', async () => {
    const path = await writeFixture('offer.txt', 'hello\n');
    const mounted = await editing(path);
    try {
      assert(viewOf(mounted).state.doc.toString() === 'hello\n', 'the editor holds the file');
      assert(mounted.action('save')?.disabled === true, 'Save is offered, greyed while nothing has changed');
      assert(!!mounted.action('done'), 'Done is offered');
      assert(!mounted.action('edit'), 'Edit is not offered while editing');
      type(mounted, 'more\n');
      assert(mounted.action('save')?.disabled === false, 'a change enables Save');
    } finally {
      mounted.teardown();
    }
  });

  await test('Save writes the document, keeping the file\'s CRLF endings', async () => {
    const path = await writeFixture('crlf.txt', 'one\r\ntwo\r\n');
    const mounted = await editing(path);
    try {
      type(mounted, 'three\n');
      await mounted.action('save').run();
      assert(bar(mounted) === null, `no bar after a clean save (says "${bar(mounted)?.textContent}")`);
      const hash = (await fileHash({ path })).contentHash;
      assert(hash === await sha256('one\r\ntwo\r\nthree\r\n'), 'the bytes on disk are the document with CRLF endings');
      assert(mounted.action('save')?.disabled === true, 'Save greys again once saved');
    } finally {
      mounted.teardown();
    }
  });

  await test('reading the file again after the pin\'s own save changes nothing', async () => {
    const path = await writeFixture('echo.txt', 'a\n');
    const mounted = await editing(path);
    try {
      type(mounted, 'b\n');
      await mounted.action('save').run();
      type(mounted, 'c\n');
      // The read a change event schedules, run now and awaited: the same
      // reconciliation, with nothing left to wait for afterwards.
      await mounted.action('refresh').run();
      assert(bar(mounted) === null, 'no conflict for the pin\'s own write');
      assert(viewOf(mounted).state.doc.toString() === 'a\nb\nc\n', 'the unsaved typing is kept');
    } finally {
      mounted.teardown();
    }
  });

  await test('a clean editor follows the file when it changes on disk', async () => {
    const path = await writeFixture('follow.txt', 'before\n');
    const mounted = await editing(path);
    try {
      await writeFile({ path, content: 'after\n' });
      mounted.fireChange(path);
      await waitFor(() => viewOf(mounted).state.doc.toString() === 'after\n', () => 'the editor to take the new text');
      assert(bar(mounted) === null, 'no bar for a clean reload');
    } finally {
      mounted.teardown();
    }
  });

  await test('a change on disk under unsaved work is offered, never written over', async () => {
    const path = await writeFixture('conflict.txt', 'base\n');
    const mounted = await editing(path);
    try {
      type(mounted, 'mine\n');
      await writeFile({ path, content: 'theirs\n' });
      mounted.fireChange(path);
      await waitFor(() => bar(mounted), () => 'the changed-on-disk bar');
      assert(viewOf(mounted).state.doc.toString() === 'base\nmine\n', 'the unsaved work is kept');
      assert(await onDisk(path) === 'theirs\n', 'the other write is kept');
      const overwrite = [...(bar(mounted)?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Overwrite');
      assert(!!overwrite, 'the bar offers Overwrite');
      overwrite?.click();
      await waitFor(() => bar(mounted) === null, () => `the bar to go once the work is saved (it says "${bar(mounted)?.textContent}")`);
      assert(await onDisk(path) === 'base\nmine\n', 'Overwrite wrote the work');
    } finally {
      mounted.teardown();
    }
  });

  await test('Save is refused when the file changed unheard, and the disk keeps the other write', async () => {
    const path = await writeFixture('stale.txt', 'base\n');
    const mounted = await editing(path);
    try {
      type(mounted, 'mine\n');
      // Written with no change event, as a watcher that misses one would leave it.
      await writeFile({ path, content: 'theirs\n' });
      await mounted.action('save').run();
      assert(await onDisk(path) === 'theirs\n', 'the save did not land');
      assert(!!bar(mounted), 'the refusal shows the changed-on-disk bar');
      const reload = [...(bar(mounted)?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Reload');
      reload?.click();
      await waitFor(() => viewOf(mounted).state.doc.toString() === 'theirs\n', () => 'Reload to take the file');
    } finally {
      mounted.teardown();
    }
  });

  await test('unsaved work survives the pin being put away, and is reported unsaved', async () => {
    const path = await writeFixture('resume.txt', 'base\n');
    const first = await editing(path);
    /** @type {any} */
    let state;
    try {
      type(first, 'kept\n');
      state = first.controller.saveViewState();
    } finally {
      first.teardown();
    }
    assert(pin.hasUnsavedChanges(state) === true, 'the put-away state says it holds unsaved work');
    const second = mount({ path }, state);
    try {
      await waitFor(() => second.body.querySelector('.cm-editor'), () => 'the pin to reopen in the editor');
      assert(viewOf(second).state.doc.toString() === 'base\nkept\n', 'the work is back');
      assert(second.action('save')?.disabled === false, 'and still unsaved');
      assert(await onDisk(path) === 'base\n', 'nothing was written by putting it away');
    } finally {
      second.teardown();
    }
    assert(pin.hasUnsavedChanges(undefined) === false, 'a pin with no state holds no unsaved work');
  });

  await test('Done asks before discarding unsaved work', async () => {
    const path = await writeFixture('done.txt', 'base\n');
    const mounted = await editing(path);
    const win = /** @type {any} */ (window);
    const realConfirm = win.showConfirm;
    let asked = 0;
    let answer = false;
    win.showConfirm = async () => { asked++; return answer; };
    try {
      type(mounted, 'unsaved\n');
      await mounted.action('done').run();
      assert(asked === 1, 'Done asked');
      assert(!!mounted.body.querySelector('.cm-editor'), 'declining keeps the editor');
      answer = true;
      await mounted.action('done').run();
      await waitFor(() => !mounted.body.querySelector('.cm-editor') && mounted.action('edit'), () => 'the viewer to come back');
      assert(await onDisk(path) === 'base\n', 'discarding wrote nothing');
    } finally {
      win.showConfirm = realConfirm;
      mounted.teardown();
    }
  });

  await test('the host keeps a copy of unsaved work, and forgets it once saved or discarded', async () => {
    const path = await writeFixture('kept.txt', 'base\n');
    const mounted = await editing(path);
    const win = /** @type {any} */ (window);
    const realConfirm = win.showConfirm;
    win.showConfirm = async () => true;
    try {
      assert(!kept.has(path), 'no copy while nothing has changed');
      type(mounted, 'one\n');
      assert(kept.get(path)?.text === 'base\none\n', 'a change is kept');
      assert(kept.get(path)?.saved === 'base\n', 'with the text it is measured against');
      await mounted.action('save').run();
      assert(!kept.has(path), 'saving forgets the copy');
      type(mounted, 'two\n');
      assert(kept.has(path), 'new work is kept again');
      mounted.teardown();
      assert(kept.has(path), 'putting the pin away without asking keeps the copy');
      // The next mount finds the copy and opens on it, without being asked.
      const again = mount({ path });
      try {
        await waitFor(() => again.body.querySelector('.cm-editor') && bar(again), () => 'the editor to reopen on the kept copy');
        type(again, 'three\n');
        await again.action('done').run();
        await waitFor(() => again.action('edit'), () => 'the viewer to come back after Done');
        assert(!kept.has(path), 'discarding with Done forgets the copy');
      } finally {
        again.teardown();
      }
    } finally {
      win.showConfirm = realConfirm;
      mounted.teardown();
      kept.delete(path);
    }
  });

  await test('a pin mounted with no state of its own reopens the kept copy, which Discard lets go', async () => {
    const path = await writeFixture('restore.txt', 'base\n');
    kept.set(path, { path, text: 'base\nlost\n', saved: 'base\n', hash: await sha256('base\n') });
    const mounted = mount({ path });
    try {
      await waitFor(() => mounted.body.querySelector('.cm-editor'), () => 'the pin to reopen in the editor');
      assert(viewOf(mounted).state.doc.toString() === 'base\nlost\n', 'the kept work is back');
      assert(mounted.action('save')?.disabled === false, 'and unsaved');
      assert(pin.hasUnsavedChanges(mounted.controller.saveViewState()) === true, 'the pin reports it unsaved');
      const shown = await waitFor(() => bar(mounted), () => 'the restored bar');
      const discard = [...(shown?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Discard them');
      assert(!!discard, 'the bar offers to discard it');
      discard?.click();
      await waitFor(() => viewOf(mounted).state.doc.toString() === 'base\n', () => 'Discard to take the file');
      assert(!kept.has(path), 'and to forget the copy');
      assert(await onDisk(path) === 'base\n', 'nothing was written');
    } finally {
      mounted.teardown();
      kept.delete(path);
    }
  });

  await test('work being reopened is still reported, and handed on, before the editor exists', async () => {
    const path = await writeFixture('race.txt', 'base\n');
    const state = { edit: { text: 'base\nwork\n', saved: 'base\n', hash: await sha256('base\n'), dirty: true } };
    const mounted = mount({ path }, state);
    try {
      // Put away again at once, before the reopen's read has come back.
      const handed = mounted.controller.saveViewState();
      assert(pin.hasUnsavedChanges(handed) === true, `the state handed on while reopening still holds the work (got ${JSON.stringify(handed)})`);
    } finally {
      mounted.teardown();
      kept.delete(path);
    }
  });

  await test('work on a file that went away while put away reopens, and Save creates the file again', async () => {
    const path = `${ctx.fixtureDir}/_filepinedit_gone-${Date.now()}.txt`;
    const state = { edit: { text: 'work\n', saved: 'base\n', hash: await sha256('base\n'), dirty: true } };
    const mounted = mount({ path }, state);
    try {
      await waitFor(() => mounted.body.querySelector('.cm-editor'), () => 'the editor to reopen over the missing file');
      assert(viewOf(mounted).state.doc.toString() === 'work\n', 'the work is back');
      assert(pin.hasUnsavedChanges(mounted.controller.saveViewState()) === true, 'and still reported unsaved');
      assert(/no longer exists/.test(bar(mounted)?.textContent || ''), `the bar says the file is gone (it says "${bar(mounted)?.textContent}")`);
      await mounted.action('save').run();
      assert(await onDisk(path) === 'work\n', 'Save wrote the file again');
    } finally {
      mounted.teardown();
      kept.delete(path);
    }
  });

  await test('en-XA: the edit toolbar and the changed-on-disk bar are translated', async () => {
    await underPseudoLocale('file-pin-edit-test', async () => {
      const path = await writeFixture('pseudo.txt', 'base\n');
      const mounted = await editing(path);
      try {
        type(mounted, 'mine\n');
        await writeFile({ path, content: 'theirs\n' });
        mounted.fireChange(path);
        const shown = /** @type {HTMLElement} */ (await waitFor(() => bar(mounted), () => 'the changed-on-disk bar'));
        /** @type {Record<string, string>} */
        const words = {
          save: String(mounted.action('save')?.label),
          done: String(mounted.action('done')?.label),
          bar: String(shown.querySelector('.file-pin-editor__bar-text')?.textContent),
        };
        for (const button of shown.querySelectorAll('button')) words[`button ${button.textContent}`] = String(button.textContent);
        const raw = Object.entries(words).filter(([, s]) => !isPseudoLocalized(s));
        assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
      } finally {
        mounted.teardown();
      }
    }, { '@juggler/core': EDIT_TEXT });
  });

  return { passed, failed, errors };
}
