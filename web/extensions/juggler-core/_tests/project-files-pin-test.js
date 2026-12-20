//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Project files pin tests — the pinboard's tree of what is on disk.
 *
 * Against the REAL backend filesystem, for the same reason the File pin's tests
 * are: the pin's whole claim is that it shows the project as it is now, and a
 * faked read layer would assert that it shows whatever the fake said.
 *
 * Each test builds its own directory under the shared fixture and points the pin
 * at it as the project root, so the rows are exactly the ones the test made and
 * an assertion can name all of them. Sibling pool lanes share one fixture
 * directory and unit suites get no reset, hence the random base.
 *
 * The pin is mounted with a hand-built PinContext rather than through the board,
 * so a test can hold the file-change service and decide what the pin is told —
 * which is the only way to prove it re-reads one directory and not another.
 * @module _tests/project-files-pin-test
 */

import ProjectFilesPin from '../pins/project-files-pin.js';
import FilePin from '../pins/file-pin.js';
import { comparablePath } from '../lib/file-pin-config.js';
import pinboardItemRegistry from '../../../js/registries/pinboard-item-registry.js';
import pinboardStore from '../../../js/services/pinboard-store.js';
import pinboardView from '../../../js/services/pinboard-view.js';
import { writeFile, mkdir } from '../../../js/services/ops-api.js';
import { clientOp } from '../../../js/services/api.js';
import { describePin } from '../../../js/components/pinboard-content.js';
import { isMac } from '../../../js/services/key-shortcut-manager.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { underPseudoLocale, shownStrings } from '../../../js-tests/utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../../sdk/lib/i18n.js';
import { gitClient, __scriptGitClients } from '../lib/git-client.js';

/** @type {any} A client for services that script no git: no status, ever. */
const NO_GIT = { status: () => null, error: () => '', onChange: () => () => {}, refresh: async () => {} };

// The browser is handed the scripted client a case's services carry as `git`.
__scriptGitClients((services, signal) => services.git ?? (services.topics ? gitClient(services, signal) : NO_GIT));

/** The English messages the en-XA case draws, served as juggler-core's. */
const CORE_TEXT = [
  'No project', 'Project files', "The project's files appear here.", 'Reading…', 'Empty',
  "Couldn't read this folder. {error}", "Couldn't open that file. {error}", 'Refresh',
  'Filter', 'Filter files by name', 'Hide hidden and ignored files', 'Close every folder',
  'Show the preview pane (Space)', 'Resize the preview', 'Name', 'Size', 'Modified',
  '{count, plural, one {{count} item} other {{count} items}}', 'Folder', 'Files',
  'Select a file to see it here. Double-click or press Return to pin it as a tab.',
  'Pin', 'Pin this folder as a tab of its own', 'Pin this file as a tab of its own (Return)',
];

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * A mounted pin, with the levers a test needs.
 * @typedef {object} MountedPin
 * @property {HTMLElement} body - The container the pin filled.
 * @property {HTMLElement|null} list - The tree itself.
 * @property {any} controller - What mount returned.
 * @property {Record<string, any>[]} writes - Every config the pin persisted, in order.
 * @property {any[]} writeOptions - The options each was written with, in the same order.
 * @property {() => Record<string, any>|null} saved - The most recent one.
 * @property {(changes: {path: string, event: string}[]) => void} fireChange - Deliver a file change.
 * @property {() => number} watchers - How many file-change listeners are live.
 * @property {() => void} teardown - Tear the pin down and abort its signal.
 */

/**
 * Run Project files pin tests.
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

  const pin = new ProjectFilesPin();

  /**
   * Spell a path the way the platform under test spells one.
   *
   * The pin gives every row the root's own separator, so that a child is never
   * spelled differently from the parent it is compared against and handed to the
   * OS with. A project root arrives from the backend native — backslashed on
   * Windows — so a fixture root joined with forward slashes is a root the pin is
   * never given in earnest, and its rows would come back in a spelling this
   * suite then had to know about. Every path here is built the one way instead.
   * @param {string} path - A forward-slashed path under the fixture.
   * @returns {string} The same path, separated as the fixture root is.
   */
  const native = (path) => (ctx.fixtureDir.includes('\\') ? path.replace(/\//g, '\\') : path);

  const base = native(`${ctx.fixtureDir}/_projfiles_${Math.random().toString(36).slice(2, 10)}`);
  // `mkdir` makes one directory, not a path, so the base has to exist before
  // anything is created under it.
  await mkdir({ path: base });

  /**
   * Build a directory tree under this suite's base and hand back its root, ready
   * to be handed to a pin as the project.
   * @param {string} name - A name unique to the test asking.
   * @param {string[]} dirs - Directories to create, relative to the root.
   * @param {string[]} files - Files to create, relative to the root.
   * @returns {Promise<string>} The absolute root.
   */
  async function makeTree(name, dirs, files) {
    const root = native(`${base}/${name}`);
    await mkdir({ path: root });
    for (const dir of dirs) await mkdir({ path: native(`${root}/${dir}`) });
    for (const file of files) await writeFile({ path: native(`${root}/${file}`), content: `${file}\n` });
    return root;
  }

  /**
   * Mount the pin on a root, with a file-change service the test drives.
   * @param {string} root - The project root to show.
   * @param {Record<string, any>} [config] - The stored config to mount against.
   * @param {{viewState?: unknown, git?: any, ops?: any}} [extra] - The view state
   *   the board kept, and a git service and client ops to hand the pin.
   * @returns {MountedPin} The mounted pin and its levers.
   */
  function mount(root, config = {}, extra = {}) {
    const body = document.createElement('div');
    body.style.cssText = 'position:fixed;left:-10000px;top:0;width:400px;height:300px';
    document.body.appendChild(body);

    const abort = new AbortController();
    /** @type {((changes: any[]) => void)[]} */
    const listeners = [];
    /** @type {Record<string, any>[]} */
    const writes = [];
    /** @type {any[]} */
    const writeOptions = [];

    const controller = /** @type {any} */ (pin.mount(body, /** @type {any} */ ({
      pin: { id: 'pin_test', type: 'project-files', config: pin.normalizeConfig(config) },
      active: {
        project: { path: root, displayName: 'fixture' },
        conversation: null,
        thread: null,
      },
      services: {
        files: {
          onChange: (/** @type {any} */ listener) => {
            listeners.push(listener);
            return () => {
              const at = listeners.indexOf(listener);
              if (at >= 0) listeners.splice(at, 1);
            };
          },
        },
        ...(extra.git ? { git: extra.git } : {}),
        ...(extra.ops ? { ops: extra.ops } : {}),
      },
      signal: abort.signal,
      viewState: extra.viewState,
      updateConfig: async (/** @type {Record<string, any>} */ next, /** @type {any} */ options) => {
        writes.push(next);
        writeOptions.push(options);
      },
    })));

    return {
      body,
      list: body.querySelector('.file-browser__list'),
      controller,
      writes,
      writeOptions,
      saved: () => writes[writes.length - 1] || null,
      fireChange: (changes) => { for (const listener of [...listeners]) listener(changes); },
      watchers: () => listeners.length,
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
   * The item rows on screen, in order, as the things a test asserts about.
   * @param {HTMLElement} body - The pin's body.
   * @returns {{name: string, path: string, level: string, isDir: boolean, expanded: string|null}[]} The rows.
   */
  function rowsOf(body) {
    return [...body.querySelectorAll('.file-browser__row')].map((el) => {
      const row = /** @type {HTMLElement} */ (el);
      return {
        name: row.querySelector('.file-browser__name')?.textContent || '',
        path: row.dataset.filePath || '',
        level: row.getAttribute('aria-level') || '',
        isDir: row.dataset.dir === '1',
        expanded: row.getAttribute('aria-expanded'),
      };
    });
  }

  /**
   * @param {HTMLElement} body - The pin's body.
   * @returns {string[]} Just the names, for the common assertion.
   */
  const namesOf = (body) => rowsOf(body).map((row) => row.name);

  /**
   * Wait for the pin to reach a state. Every read is a real round-trip and the
   * watcher path is debounced, so there is nothing to await on directly.
   * @param {() => boolean} check - What the test is waiting for.
   * @param {string} what - What to say when it never happened.
   * @param {HTMLElement} body - The pin's body, for the failure message.
   * @param {number} [timeout] - How long to give it.
   * @returns {Promise<void>} When it happened.
   */
  async function waitForPin(check, what, body, timeout = 5000) {
    await waitFor(check, () => `${what} — showed [${namesOf(body).join(', ')}]`, timeout);
  }

  /**
   * Wait for nothing to be reading.
   * @param {HTMLElement} body - The pin's body.
   * @returns {Promise<void>} When every read in flight has landed.
   */
  const settled = (body) => waitForPin(
    // Waiting for the absence of "Reading…" is not enough on its own: a read
    // that beats the grace period never says it is reading, so an empty list
    // and a finished one would look the same. The list, not the body: the
    // toolbar and the preview have words in them from the first frame.
    () => {
      const list = body.querySelector('.file-browser__list');
      const said = (list ? list.textContent : body.textContent) || '';
      return said.trim() !== '' && !body.querySelector('.file-browser__note.is-loading');
    },
    'the tree to finish reading',
    body
  );

  /**
   * @param {HTMLElement} list - The tree.
   * @param {string} key - The key to press.
   * @returns {void}
   */
  const press = (list, key) => {
    list.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  };

  /**
   * A board a test owns, so that pinning can be followed from the row all the way
   * to what the server is asked to store. Only the pinboard's own requests are
   * answered here — this suite's real directory reads, and the harness posting
   * its result, go to the real fetch.
   * @returns {{pins: any[], restore: () => void}} The board and how to give the
   *   app back the one it had.
   */
  function stubBoard() {
    const fetched = window.fetch;
    /** @type {any[]} */
    const pins = [];
    pinboardStore.reset();
    pinboardView.reset();
    pinboardItemRegistry.reset();
    pinboardItemRegistry.registerClass(/** @type {any} */ (FilePin), { extensionId: 'test' });

    window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ opts) => {
      const target = String(url);
      if (target.includes('/pinboard/operations')) {
        for (const op of JSON.parse(opts.body).operations) {
          if (op.op === 'add' && !pins.some((p) => p.id === op.id)) {
            pins.push({ id: op.id, type: op.type, config: op.config || {} });
          }
        }
        return { ok: true, json: async () => ({ pins }) };
      }
      if (target.includes('/session/pinboard')) return { ok: true, json: async () => ({ pins }) };
      return fetched(url, opts);
    });

    return {
      pins,
      restore: () => {
        window.fetch = fetched;
        pinboardStore.reset();
        pinboardView.reset();
        pinboardItemRegistry.reset();
      },
    };
  }

  // ========================================================================
  // What it draws, without touching the disk
  // ========================================================================

  await test('the toolbar is handed the root', () => {
    const described = pin.describe({}, /** @type {any} */ ({ project: { path: '/proj' } }));
    // Handing the host the path is what buys the open/copy/reveal controls on
    // the root folder, so this is the whole reason the pin offers none itself.
    assert(described.path === '/proj', `the toolbar is handed the root, got "${described.path}"`);
  });

  await test('a tree needs a project to be a tree of', () => {
    assert(pin.canAdd(/** @type {any} */ ({ project: { path: '/proj' } })) === true,
      'an open project is all it asks for');
    assert(typeof pin.canAdd(/** @type {any} */ ({ project: { path: '' } })) === 'string',
      'without one the add picker must say why rather than offer a dead row');
  });

  await test('no project is a sentence, not a blank card', () => {
    const mounted = mount('');
    try {
      assert(!!mounted.body.querySelector('.pin-empty'),
        'a card that renders nothing is indistinguishable from one that is broken');
    } finally {
      mounted.teardown();
    }
  });

  // ========================================================================
  // Reading the tree
  // ========================================================================

  await test('the root is read on mount, folders first', async () => {
    const root = await makeTree('top', ['zed'], ['apple.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      const rows = rowsOf(mounted.body);
      // 'zed' sorts after 'apple.txt' by name, so this ordering can only come
      // from folders being put first rather than from the op's own order.
      assert(rows.map((r) => r.name).join(',') === 'zed,apple.txt',
        `expected the folder first, got [${rows.map((r) => r.name).join(', ')}] — the list said "${mounted.list?.textContent}"`);
      const [folder, file] = rows;
      if (!folder || !file) throw new Error('expected two rows');
      assert(folder.isDir && !file.isDir, 'the folder knows it is one and the file knows it is not');
      assert(folder.expanded === 'false', 'a folder starts closed');
      assert(file.expanded === null, 'a file is not a thing that can be expanded');
      assert(rows.every((r) => r.level === '1'), 'everything in the root is at the first level');
      assert(folder.path === native(`${root}/zed`), `rows carry the absolute path, got "${folder.path}"`);
    } finally {
      mounted.teardown();
    }
  });

  await test('a folder is read when it is opened, and not before', async () => {
    const root = await makeTree('lazy', ['zed'], ['apple.txt', 'zed/inner.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      assert(!namesOf(mounted.body).includes('inner.txt'),
        'the whole point of the pin is that it has not read the folder yet');

      const folder = /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row'));
      folder.click();
      await waitForPin(() => namesOf(mounted.body).includes('inner.txt'),
        'the opened folder to show its contents', mounted.body);

      const rows = rowsOf(mounted.body);
      assert(rows.map((r) => r.name).join(',') === 'zed,inner.txt,apple.txt',
        `children belong under their own folder, got [${rows.map((r) => r.name).join(', ')}]`);
      const [folderRow, child] = rows;
      if (!folderRow || !child) throw new Error('expected the folder and its child');
      assert(child.level === '2', `a child is a level down, got "${child.level}"`);
      assert(folderRow.expanded === 'true', 'an open folder says so');

      folder.click();
      assert(!namesOf(mounted.body).includes('inner.txt'), 'closing takes the children away again');
      assert(rowsOf(mounted.body)[0]?.expanded === 'false', 'and the folder says it is closed');
    } finally {
      mounted.teardown();
    }
  });

  await test('opening a folder does not flash a loading line', async () => {
    const root = await makeTree('noflash', ['zed'], ['zed/inner.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row')).click();
      // Checked synchronously, on the click itself: a local directory comes
      // back in about a millisecond, so a row announcing the read appears and
      // vanishes inside one frame — seen as a flicker, and it moves every row
      // beneath it twice on the way.
      assert(!mounted.body.querySelector('.file-browser__note.is-loading'),
        `a folder opening has no children yet, and says nothing, got "${mounted.body.textContent}"`);
      await waitForPin(() => namesOf(mounted.body).includes('inner.txt'),
        'the children to arrive anyway', mounted.body);
    } finally {
      mounted.teardown();
    }
  });

  await test('an empty folder says it is empty rather than looking unread', async () => {
    const root = await makeTree('hollow', ['void'], []);
    const mounted = mount(root);
    // Every op this lane's page answers from here on. Observed rather than
    // buffered: the page's resource buffer has long since filled by this suite.
    // A frame has its own timeline, so a sibling lane's reads are not counted.
    let opsReplies = 0;
    const replies = new window.PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (entry.name.includes('/ops/call')) opsReplies++;
    });
    try {
      await settled(mounted.body);
      replies.observe({ type: 'resource' });
      /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row')).click();
      // Which half never happened: the click opening the row, or the listing
      // coming back. A read still out past the grace period draws a spinner;
      // one that came back empty draws "Empty"; neither means it was never asked.
      await waitFor(() => (mounted.body.textContent || '').includes('Empty'), () => {
        const notes = [...mounted.body.querySelectorAll('.file-browser__note')].map((n) => n.textContent);
        return `the empty folder to say so — the row's aria-expanded=${rowsOf(mounted.body)[0]?.expanded ?? '(no row)'}, ` +
          `notes [${notes.join(', ')}], ${opsReplies} op repl${opsReplies === 1 ? 'y' : 'ies'} since the click ` +
          `(the listing is one), showed [${namesOf(mounted.body).join(', ')}]`;
      });
      assert(rowsOf(mounted.body).length === 1, 'and to add no rows of its own');
    } finally {
      replies.disconnect();
      mounted.teardown();
    }
  });

  await test('a folder that cannot be read says why, in the op\'s own words', async () => {
    const mounted = mount(native(`${base}/never-made`));
    try {
      await waitForPin(() => (mounted.body.textContent || '').includes("Couldn't read this folder."),
        'the failure to be reported', mounted.body);
      const said = mounted.body.textContent || '';
      // The lead goes above the error text, never in place of it: which of the
      // many reasons this was is only in what came back.
      assert(said.trim().length > "Couldn't read this folder.".length + 3,
        `the underlying error must survive, got "${said.trim()}"`);
    } finally {
      mounted.teardown();
    }
  });

  // ========================================================================
  // Remembering where the reader got to
  // ========================================================================

  await test('a stored config is read as a stranger wrote it', () => {
    const normalized = pin.normalizeConfig({
      expanded: ['src/main', 'src/main', 'a\\b', './x/', '', 42, null, '../escape', '..'],
    });
    assert(JSON.stringify(normalized.expanded) === JSON.stringify(['a/b', 'src/main', 'x']),
      `duplicates, rubbish and paths climbing out of the project are all dropped, got ${JSON.stringify(normalized.expanded)}`);
    assert(JSON.stringify(pin.normalizeConfig({}).expanded) === '[]',
      'a config from before this pin remembered anything is an empty tree, not a broken one');
    assert(JSON.stringify(pin.normalizeConfig(/** @type {any} */ ({ expanded: 'src' })).expanded) === '[]',
      'and neither is something that is not a list');
  });

  await test('opening a folder is written down as it happens', async () => {
    const root = await makeTree('remember', ['zed'], ['zed/inner.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      assert(mounted.saved() === null, 'nothing is written for a tree nobody has touched');

      /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row')).click();
      // Written on the click rather than after a pause: switching tabs tears the
      // pin down, so any wait at all is a window where the last thing the reader
      // did is the one thing that does not come back.
      assert(JSON.stringify(mounted.saved()?.expanded) === '["zed"]',
        `the open folder is stored relative to the root, got ${JSON.stringify(mounted.saved())}`);
      // In place: the pin is already showing what it writes, and the board
      // rebuilding it on the echo would lose the reader's place every time.
      assert(mounted.writeOptions.at(-1)?.inPlace === true,
        `the write asks not to be rebuilt by its own echo, got ${JSON.stringify(mounted.writeOptions.at(-1))}`);

      /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row')).click();
      assert(JSON.stringify(mounted.saved()?.expanded) === '[]',
        `and closing it is written down too, got ${JSON.stringify(mounted.saved())}`);
    } finally {
      mounted.teardown();
    }
  });

  await test('a tree comes back open where it was left', async () => {
    const root = await makeTree('restore', ['zed', 'zed/deep'], ['zed/inner.txt', 'zed/deep/leaf.txt']);

    // Switching to another pinboard card and back tears this pin down and builds
    // it again, which is exactly what these two mounts are. A tree that came
    // back shut would be one the reader has to walk down again every time they
    // glance at another tab.
    const first = mount(root);
    try {
      await settled(first.body);
      /** @type {HTMLElement} */ (first.body.querySelector('.file-browser__row')).click();
      await waitForPin(() => namesOf(first.body).includes('deep'), 'the folder to open', first.body);
      const deep = [...first.body.querySelectorAll('.file-browser__row')]
        .find((row) => /** @type {HTMLElement} */ (row).dataset.filePath === native(`${root}/zed/deep`));
      /** @type {HTMLElement} */ (deep).click();
      await waitForPin(() => namesOf(first.body).includes('leaf.txt'), 'the inner folder to open', first.body);
      assert(JSON.stringify(first.saved()?.expanded) === '["zed","zed/deep"]',
        `both levels are remembered, got ${JSON.stringify(first.saved())}`);
    } finally {
      first.teardown();
    }

    const second = mount(root, /** @type {any} */ ({ expanded: ['zed', 'zed/deep'] }));
    try {
      await waitForPin(() => namesOf(second.body).includes('leaf.txt'),
        'the remembered tree to reopen all the way down', second.body);
      const rows = rowsOf(second.body);
      assert(rows.map((r) => r.name).join(',') === 'zed,deep,leaf.txt,inner.txt',
        `the tree returns as it was left, got [${rows.map((r) => r.name).join(', ')}]`);
      assert(rows[0]?.expanded === 'true' && rows[1]?.expanded === 'true',
        'and both folders say they are open');
    } finally {
      second.teardown();
    }
  });

  await test('a remembered folder that has gone is not fatal to the rest', async () => {
    const root = await makeTree('stale', ['here'], ['here/one.txt']);
    const mounted = mount(root, /** @type {any} */ ({ expanded: ['here', 'gone/for/good'] }));
    try {
      await waitForPin(() => namesOf(mounted.body).includes('one.txt'),
        'the folder that is still there to open', mounted.body);
      assert(namesOf(mounted.body).join(',') === 'here,one.txt',
        `a folder nobody can find contributes no rows, got [${namesOf(mounted.body).join(', ')}]`);
    } finally {
      mounted.teardown();
    }
  });

  // ========================================================================
  // Keeping up with the disk
  // ========================================================================

  await test('only the folder that changed is read again', async () => {
    const root = await makeTree('selective', ['a', 'b'], ['a/one.txt', 'b/two.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      for (const row of [...mounted.body.querySelectorAll('.file-browser__row')]) {
        /** @type {HTMLElement} */ (row).click();
      }
      await waitForPin(() => {
        const names = namesOf(mounted.body);
        return names.includes('one.txt') && names.includes('two.txt');
      }, 'both folders to open', mounted.body);

      // Both folders gain a file on disk, and the pin is told about one of them.
      // A pin that re-read the tree would show both, which is the failure this
      // is here to catch.
      await writeFile({ path: native(`${root}/a/added.txt`), content: 'a\n' });
      await writeFile({ path: native(`${root}/b/added.txt`), content: 'b\n' });
      mounted.fireChange([{ path: native(`${root}/a/added.txt`), event: 'create' }]);

      await waitForPin(() => namesOf(mounted.body).includes('added.txt'),
        'the changed folder to be read again', mounted.body);
      assert(namesOf(mounted.body).filter((n) => n === 'added.txt').length === 1,
        'the folder nobody mentioned must not have been read');
    } finally {
      mounted.teardown();
    }
  });

  await test('Refresh reads everything on screen again', async () => {
    const root = await makeTree('refresh', [], ['first.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      assert(namesOf(mounted.body).join(',') === 'first.txt', 'the tree starts with what was there');

      // No change event: this is exactly the case Refresh exists for, since the
      // watcher is rooted at the project and cannot see everything.
      await writeFile({ path: native(`${root}/second.txt`), content: 'two\n' });
      const actions = mounted.controller.getActions();
      assert(actions.length === 1 && actions[0].id === 'refresh',
        `the toolbar offers exactly Refresh, got ${JSON.stringify(actions.map((/** @type {any} */ a) => a.id))}`);
      actions[0].run();

      await waitForPin(() => namesOf(mounted.body).includes('second.txt'),
        'Refresh to pick up the new file', mounted.body);
    } finally {
      mounted.teardown();
    }
  });

  await test('tearing the pin down stops it listening', async () => {
    const root = await makeTree('teardown', [], ['only.txt']);
    const mounted = mount(root);
    await settled(mounted.body);
    assert(mounted.watchers() === 1, 'a mounted pin watches for changes');
    mounted.teardown();
    assert(mounted.watchers() === 0, 'and a torn-down one does not');
  });

  // ========================================================================
  // Acting on a row
  // ========================================================================

  await test('double-clicking a file pins it, and a folder is left to its own clicks', async () => {
    const root = await makeTree('dblclick', ['zed'], ['apple.txt']);
    const mounted = mount(root);
    const board = stubBoard();
    try {
      await settled(mounted.body);
      const rows = [...mounted.body.querySelectorAll('.file-browser__row')]
        .map((el) => /** @type {HTMLElement} */ (el));
      const folder = rows.find((row) => row.dataset.dir === '1');
      const file = rows.find((row) => row.dataset.dir !== '1');
      assert(!!folder && !!file, 'the fixture has one of each to double-click');

      /** @type {HTMLElement} */ (folder).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => { setTimeout(r, 0); });
      assert(board.pins.length === 0,
        `a folder's second click opens it again, it does not pin it — got ${JSON.stringify(board.pins)}`);

      /** @type {HTMLElement} */ (file).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await waitForPin(() => board.pins.length === 1, 'the file to reach the board', mounted.body);
      assert(board.pins[0].type === 'file',
        `a file double-clicked is a File pin, got "${board.pins[0].type}"`);
      // The row carries the native path; the pin is stored in the one spelling
      // pins use, so on Windows with forward slashes.
      assert(board.pins[0].config.path === comparablePath(native(`${root}/apple.txt`)),
        `the pin is of the row that was double-clicked, got "${board.pins[0].config.path}"`);
    } finally {
      board.restore();
      mounted.teardown();
    }
  });

  await test('every row is one the right-click menu can act on', async () => {
    const root = await makeTree('menu', ['dir'], ['file.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      // The app's shared menu finds a file by `data-file-path`, so a row that
      // has one is actionable however the reader got to it — folders included.
      assert(rowsOf(mounted.body).every((r) => r.path.startsWith(root)),
        'both a folder and a file carry their absolute path');
    } finally {
      mounted.teardown();
    }
  });

  await test('a click on a file shows it in the preview and pins nothing', async () => {
    const root = await makeTree('peek', [], ['look.txt']);
    const mounted = mount(root);
    const board = stubBoard();
    try {
      await settled(mounted.body);
      /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__row')).click();
      const preview = /** @type {HTMLElement} */ (mounted.body.querySelector('.file-browser__preview-body'));
      await waitForPin(() => (preview.textContent || '').includes('look.txt'),
        `the file's contents to be previewed — the preview said "${preview.textContent}"`, mounted.body);
      assert(mounted.body.querySelector('.file-browser__row')?.getAttribute('aria-selected') === 'true',
        'the row being previewed is the selected one');
      assert(board.pins.length === 0, `one click looks; it does not add a tab, got ${JSON.stringify(board.pins)}`);
    } finally {
      board.restore();
      mounted.teardown();
    }
  });

  await test('a row says what it is: a folder holds items, a file has a size', async () => {
    const root = await makeTree('detail', ['box'], ['box/one.txt', 'box/two.txt', 'note.md']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      const [folder, file] = [...mounted.body.querySelectorAll('.file-browser__row')];
      const folderSize = folder?.querySelector('.file-browser__size')?.textContent || '';
      const fileSize = file?.querySelector('.file-browser__size')?.textContent || '';
      assert(/\b2\b/.test(folderSize) && folderSize.includes('item'), `a folder counts what it holds, got "${folderSize}"`);
      assert(/\d/.test(fileSize) && fileSize.includes('B'), `a file gives its size, got "${fileSize}"`);
      assert(folder?.querySelector('.file-icon')?.getAttribute('data-kind') === 'dir'
        && file?.querySelector('.file-icon')?.getAttribute('data-kind') === 'doc',
      "each row has its kind's icon, so a folder is told from a file at a glance");
      assert(!!file?.querySelector('.file-browser__modified')?.textContent, 'and when it was last changed');
    } finally {
      mounted.teardown();
    }
  });

  await test('hidden files are shown dimmed, and the toggle hides them and is remembered', async () => {
    const root = await makeTree('dots', [], ['.secret', 'plain.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      const secret = [...mounted.body.querySelectorAll('.file-browser__row')]
        .find((row) => row.querySelector('.file-browser__name')?.textContent === '.secret');
      assert(!!secret && secret.classList.contains('is-hidden'), 'a dot-file is listed, and marked as hidden');

      /** @type {HTMLElement} */ (mounted.body.querySelector('[data-act="hidden"]')).click();
      assert(namesOf(mounted.body).join(',') === 'plain.txt', `hiding leaves the rest, got [${namesOf(mounted.body).join(', ')}]`);
      assert(mounted.saved()?.hideHidden === true, `and is written down, got ${JSON.stringify(mounted.saved())}`);
    } finally {
      mounted.teardown();
    }
  });

  await test('the filter finds a file in a folder nobody opened, and Escape gives the tree back', async () => {
    const root = await makeTree('needle', ['hay', 'hay/stack'], ['hay/stack/Needle-file.txt', 'other.txt']);
    const mounted = mount(root);
    try {
      await settled(mounted.body);
      const input = /** @type {HTMLInputElement} */ (mounted.body.querySelector('.file-browser__filter'));
      input.value = 'needle';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForPin(() => namesOf(mounted.body).join(',') === 'Needle-file.txt',
        'the match, whatever its case, and only the match', mounted.body);
      const where = mounted.body.querySelector('.file-browser__where')?.textContent || '';
      assert(where === 'hay/stack', `a match says where it is, got "${where}"`);

      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await waitForPin(() => namesOf(mounted.body).join(',') === 'hay,other.txt', 'the tree to come back', mounted.body);
    } finally {
      mounted.teardown();
    }
  });

  await test('where the reader was comes back through the view state', async () => {
    const root = await makeTree('viewstate', ['zed'], ['zed/inner.txt', 'apple.txt']);
    const first = mount(root, { expanded: ['zed'] });
    /** @type {any} */
    let saved = null;
    try {
      await waitForPin(() => namesOf(first.body).includes('inner.txt'), 'the folder to open', first.body);
      const inner = [...first.body.querySelectorAll('.file-browser__row')]
        .find((row) => row.querySelector('.file-browser__name')?.textContent === 'inner.txt');
      /** @type {HTMLElement} */ (inner).click();
      saved = first.controller.saveViewState();
      assert(saved?.preview === native(`${root}/zed/inner.txt`), `the selection is in the view state, got ${JSON.stringify(saved)}`);
    } finally {
      first.teardown();
    }

    const second = mount(root, { expanded: ['zed'] }, { viewState: saved });
    try {
      await waitForPin(() => {
        const selected = second.body.querySelector('.file-browser__row[aria-selected="true"]');
        return selected?.querySelector('.file-browser__name')?.textContent === 'inner.txt';
      }, 'the same row to be selected again once the tree is back', second.body);
      const preview = /** @type {HTMLElement} */ (second.body.querySelector('.file-browser__preview-body'));
      await waitForPin(() => (preview.textContent || '').includes('inner.txt'),
        'and the same file to be previewed', second.body);
    } finally {
      second.teardown();
    }
  });

  await test('git marks a changed file, and every folder above it', async () => {
    const root = await makeTree('gitmarks', ['zed', 'zed/deep', 'calm'], ['zed/deep/edited.txt', 'calm/same.txt']);
    /** @type {(() => void)[]} */
    const gitListeners = [];
    const git = {
      status: () => ({
        root,
        repos: [{ path: '', files: [{ path: 'zed/deep/edited.txt', index: '.', worktree: 'M' }] }],
      }),
      onChange: (/** @type {() => void} */ listener) => { gitListeners.push(listener); return () => {}; },
    };
    const mounted = mount(root, { expanded: ['zed', 'zed/deep'] }, { git });
    try {
      await waitForPin(() => namesOf(mounted.body).includes('edited.txt'), 'the changed file to be shown', mounted.body);
      /**
       * @param {string} name - A row's name.
       * @returns {string} What its git cell says.
       */
      const mark = (name) => [...mounted.body.querySelectorAll('.file-browser__row')]
        .find((row) => row.querySelector('.file-browser__name')?.textContent === name)
        ?.querySelector('.file-browser__git')?.textContent || '';
      assert(mark('edited.txt') === 'M', `the file says how it changed, got "${mark('edited.txt')}"`);
      assert(mark('zed') !== '' && mark('deep') !== '', 'each folder above it says something inside changed');
      assert(mark('calm') === '', `a folder with nothing changed says nothing, got "${mark('calm')}"`);
    } finally {
      mounted.teardown();
    }
  });

  // ========================================================================
  // Walking it with the keyboard
  // ========================================================================

  await test('the arrows walk the tree and open what they land on', async () => {
    const root = await makeTree('keys', ['zed'], ['apple.txt', 'zed/inner.txt']);
    const mounted = mount(root);
    const list = /** @type {HTMLElement} */ (mounted.list);
    try {
      await settled(mounted.body);

      /**
       * Which row the arrows are on. Read from the roving tabindex rather than
       * from focus: an extension suite cannot ask for a lane to itself, so an
       * assertion about the focused element is a flake waiting for a busy pool.
       * @returns {string} Its name.
       */
      const active = () => rowsOf(mounted.body).find((r) => {
        const el = [...mounted.body.querySelectorAll('.file-browser__row')]
          .find((node) => /** @type {HTMLElement} */ (node).dataset.filePath === r.path);
        return /** @type {HTMLElement} */ (el)?.tabIndex === 0;
      })?.name || '';

      assert(active() === 'zed', `the first row starts active, got "${active()}"`);

      press(list, 'ArrowDown');
      assert(active() === 'apple.txt', `down moves on, got "${active()}"`);
      press(list, 'ArrowDown');
      assert(active() === 'apple.txt', 'and stops at the end rather than wrapping');
      press(list, 'ArrowUp');
      assert(active() === 'zed', `up goes back, got "${active()}"`);

      press(list, 'ArrowRight');
      await waitForPin(() => namesOf(mounted.body).includes('inner.txt'),
        'right to open the folder', mounted.body);
      assert(active() === 'zed', 'opening a folder does not leave it');

      press(list, 'ArrowRight');
      assert(active() === 'inner.txt', `right again steps into it, got "${active()}"`);

      press(list, 'ArrowLeft');
      assert(active() === 'zed', `left from a child goes up to what holds it, got "${active()}"`);

      press(list, 'ArrowLeft');
      assert(!namesOf(mounted.body).includes('inner.txt'), 'and left again closes it');

      press(list, 'End');
      assert(active() === 'apple.txt', `End goes to the last row, got "${active()}"`);
      press(list, 'Home');
      assert(active() === 'zed', `Home goes back to the first, got "${active()}"`);
    } finally {
      mounted.teardown();
    }
  });

  await test('Move to Trash asks first, throws the file away, and moves the selection on', async () => {
    const root = await makeTree('bin', ['box'], ['a.txt', 'b.txt', 'box/in.txt']);
    /** @type {{tool: string, op: string, params: any}[]} */
    const calls = [];
    /** @type {string} */
    let refusal = '';
    // The real client entry: a test server's trash deletes outright, so what
    // the tree reads back afterwards is what is on disk.
    const ops = {
      client: (/** @type {string} */ tool, /** @type {string} */ op, /** @type {any} */ params, /** @type {any} */ options) => {
        calls.push({ tool, op, params });
        if (refusal) return Promise.reject(new Error(refusal));
        return clientOp(tool, op, params, options?.workspace || '', options?.signal);
      },
    };
    const mounted = mount(root, {}, { ops });
    const list = /** @type {HTMLElement} */ (mounted.list);
    const win = /** @type {any} */ (window);
    const realConfirm = win.showConfirm;
    const realAlert = win.showAlert;
    let answer = false;
    let asked = 0;
    win.showConfirm = async () => { asked++; return answer; };
    /** @type {string[]} */
    const alerts = [];
    win.showAlert = async (/** @type {string} */ message) => { alerts.push(message); };
    /**
     * @param {string} name - A row's name.
     * @returns {HTMLElement} Its row.
     */
    const rowOf = (name) => /** @type {HTMLElement} */ ([...mounted.body.querySelectorAll('.file-browser__row')]
      .find((el) => el.querySelector('.file-browser__name')?.textContent === name));
    const selected = () => mounted.body.querySelector('.file-browser__row[aria-selected="true"] .file-browser__name')?.textContent || '';
    try {
      await settled(mounted.body);
      assert(list.hasAttribute('data-file-trash') && typeof (/** @type {any} */ (list))._jugglerMoveToTrash === 'function',
        'the rows offer Move to Trash on the app\'s right-click menu');

      rowOf('a.txt').click();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      await waitForPin(() => asked === 1, 'Delete to ask first', mounted.body);
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      assert(calls.length === 0 && namesOf(mounted.body).includes('a.txt'), 'a "no" throws nothing away');

      answer = true;
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }));
      await waitForPin(() => !namesOf(mounted.body).includes('a.txt'), '⌘⌫ to take a.txt away', mounted.body);
      const call = calls[0];
      assert(calls.length === 1 && call?.tool === 'trash' && call?.op === 'trash' && call?.params.path === rowOf('b.txt').dataset.filePath?.replace(/b\.txt$/, 'a.txt'),
        `one trash call, for a.txt, got ${JSON.stringify(calls)}`);
      assert(selected() === 'b.txt', `the selection moves on to the next row, got "${selected()}"`);

      rowOf('box').click();
      await waitForPin(() => namesOf(mounted.body).includes('in.txt'), 'the folder to open', mounted.body);
      const bin = /** @type {HTMLElement|null} */ (mounted.body.querySelector('.file-browser__trash'));
      assert(!!bin, 'the preview offers Move to Trash');
      bin?.click();
      await waitForPin(() => !namesOf(mounted.body).includes('box') && !namesOf(mounted.body).includes('in.txt'),
        'the folder and what it held to go', mounted.body);
      assert(!(mounted.saved()?.expanded || []).includes('box'), 'a folder thrown away is no longer remembered open');

      // Read back from disk: the re-read after each trash must not bring them back.
      mounted.controller.getActions()[0].run();
      await settled(mounted.body);
      assert(JSON.stringify(namesOf(mounted.body)) === JSON.stringify(['b.txt']),
        `only b.txt is left on disk, got ${JSON.stringify(namesOf(mounted.body))}`);
      assert(alerts.length === 0, `a trash that worked warns of nothing, got ${JSON.stringify(alerts)}`);

      // A trash the OS refuses is a warning the user cannot miss, naming the
      // entry and saying why, and the entry stays.
      refusal = 'access denied';
      rowOf('b.txt').click();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      await waitForPin(() => alerts.length === 1, 'a refused trash to warn', mounted.body);
      const warning = alerts[0] || '';
      assert(warning.includes('b.txt') && warning.includes('access denied'),
        `the warning names the entry and the reason, got "${warning}"`);
      assert(namesOf(mounted.body).includes('b.txt'), 'a refused trash leaves the entry in the tree');
    } finally {
      win.showConfirm = realConfirm;
      win.showAlert = realAlert;
      mounted.teardown();
    }

    const bare = mount(root);
    try {
      await settled(bare.body);
      /** @type {HTMLElement} */ (bare.body.querySelector('.file-browser__row')).click();
      assert(!bare.body.querySelector('.file-browser__trash') && !bare.list?.hasAttribute('data-file-trash'),
        'a browser without the client\'s ops offers no Move to Trash');
    } finally {
      bare.teardown();
    }
  });

  await test('Rename asks for the new name, keeps the dialog open on a refusal, and carries the tree over', async () => {
    const root = await makeTree('rename', ['box', 'box/deep'], ['a.txt', 'b.txt', 'box/deep/in.txt']);
    /** @type {{tool: string, op: string, params: any}[]} */
    const calls = [];
    const ops = {
      client: (/** @type {string} */ tool, /** @type {string} */ op, /** @type {any} */ params, /** @type {any} */ options) => {
        calls.push({ tool, op, params });
        return clientOp(tool, op, params, options?.workspace || '', options?.signal);
      },
    };
    const mounted = mount(root, { expanded: ['box', 'box/deep'] }, { ops });
    const list = /** @type {HTMLElement} */ (mounted.list);
    /**
     * @param {string} name - A row's name.
     * @returns {HTMLElement} Its row.
     */
    const rowOf = (name) => /** @type {HTMLElement} */ ([...mounted.body.querySelectorAll('.file-browser__row')]
      .find((el) => el.querySelector('.file-browser__name')?.textContent === name));
    const selected = () => mounted.body.querySelector('.file-browser__row[aria-selected="true"] .file-browser__name')?.textContent || '';
    const dialog = () => /** @type {HTMLElement|null} */ (document.querySelector('modal-dialog.file-rename-dialog'));
    // By its class: the dialog's own template holds hidden inputs of its own.
    const field = () => /** @type {HTMLInputElement|null} */ (dialog()?.querySelector('.file-browser__rename-input') || null);
    /** @param {string} selector - A button of the open dialog, to click. */
    const press = (selector) => {
      const button = dialog()?.querySelector(selector);
      assert(button instanceof HTMLElement, `the dialog has ${selector}`);
      /** @type {HTMLElement} */ (button).click();
    };
    /** @param {string} value - What to type in the open dialog, before confirming it. */
    const answer = (value) => {
      const input = /** @type {HTMLInputElement} */ (field());
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      press('.file-rename-dialog__ok');
    };
    try {
      await settled(mounted.body);
      await waitForPin(() => namesOf(mounted.body).includes('in.txt'), 'the remembered folders to open', mounted.body);
      assert(list.hasAttribute('data-file-rename') && typeof (/** @type {any} */ (list))._jugglerRename === 'function',
        'the rows offer Rename on the app\'s right-click menu');

      rowOf('a.txt').click();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
      await waitFor(() => !!field(), 'F2 to ask for a new name');
      const input = /** @type {HTMLInputElement} */ (field());
      assert(input.value === 'a.txt' && input.selectionStart === 0 && input.selectionEnd === 1,
        `the old name is offered with its stem selected, got "${input.value}" [${input.selectionStart}, ${input.selectionEnd}]`);

      answer('b.txt');
      await waitFor(() => (dialog()?.querySelector('[role="alert"]')?.textContent || '').trim() !== '',
        'a taken name to be refused in the dialog');
      assert(!!dialog() && namesOf(mounted.body).includes('a.txt'), 'a refused name leaves the dialog open and the file where it was');

      answer('c.txt');
      await waitForPin(() => !dialog() && namesOf(mounted.body).includes('c.txt') && !namesOf(mounted.body).includes('a.txt'),
        'a.txt to become c.txt', mounted.body);
      const done = calls.filter((call) => call.tool === 'rename');
      const last = done[1];
      assert(done.length === 2 && last?.op === 'rename' && last?.params.name === 'c.txt'
        && last?.params.path === rowOf('b.txt').dataset.filePath?.replace(/b\.txt$/, 'a.txt'),
      `one rename call per answer, the last for a.txt, got ${JSON.stringify(done)}`);
      assert(selected() === 'c.txt', `the renamed file stays selected, got "${selected()}"`);

      rowOf('b.txt').click();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
      await waitFor(() => !!field(), 'F2 to ask again');
      press('.file-rename-dialog__cancel');
      await waitFor(() => !dialog(), 'Cancel to close the dialog');
      assert(calls.filter((call) => call.tool === 'rename').length === 2, 'Cancel renames nothing');

      rowOf('box').click();
      const button = /** @type {HTMLElement|null} */ (mounted.body.querySelector('.file-browser__rename'));
      assert(!!button, 'the preview offers Rename');
      // The click on a folder closes it; open it again so the rename has open folders to carry.
      rowOf('box').click();
      await waitForPin(() => namesOf(mounted.body).includes('in.txt'), 'the folder to open again', mounted.body);
      button?.click();
      await waitFor(() => !!field(), 'the button to ask for a new name');
      assert(field()?.value === 'box' && field()?.selectionEnd === 3, 'a folder\'s whole name is selected');
      answer('crate');
      // A refusal (on Windows, a handle still open inside the folder) keeps the
      // dialog open with the server's words: name them rather than time out.
      const refusal = () => (dialog()?.querySelector('[role="alert"]')?.textContent || '').trim();
      await waitFor(() => !dialog() || refusal() !== '', 'the folder rename to land or be refused');
      assert(!dialog(), `renaming the open folder was refused: "${refusal()}"`);
      await waitForPin(() => !dialog() && namesOf(mounted.body).includes('crate') && namesOf(mounted.body).includes('in.txt'),
        'box to become crate, still open', mounted.body);
      assert(JSON.stringify(mounted.saved()?.expanded) === JSON.stringify(['crate', 'crate/deep']),
        `the open folders are remembered under the new name, got ${JSON.stringify(mounted.saved()?.expanded)}`);

      // Read back from disk: what the tree shows is what is there.
      mounted.controller.getActions()[0].run();
      await settled(mounted.body);
      assert(JSON.stringify(namesOf(mounted.body)) === JSON.stringify(['crate', 'deep', 'in.txt', 'b.txt', 'c.txt']),
        `the disk holds the new names, got ${JSON.stringify(namesOf(mounted.body))}`);
    } finally {
      dialog()?.remove();
      mounted.teardown();
    }

    const bare = mount(root);
    try {
      await settled(bare.body);
      /** @type {HTMLElement} */ (bare.body.querySelector('.file-browser__row')).click();
      assert(!bare.body.querySelector('.file-browser__rename') && !bare.list?.hasAttribute('data-file-rename'),
        'a browser without the client\'s ops offers no Rename');
    } finally {
      bare.teardown();
    }
  });

  await test('a rename leaves the tree scrolled where it was', async () => {
    const files = Array.from({ length: 60 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
    const root = await makeTree('rename-scroll', [], files);
    const ops = {
      client: (/** @type {string} */ tool, /** @type {string} */ op, /** @type {any} */ params, /** @type {any} */ options) =>
        clientOp(tool, op, params, options?.workspace || '', options?.signal),
    };
    const mounted = mount(root, {}, { ops });
    const list = /** @type {HTMLElement} */ (mounted.list);
    const dialog = () => /** @type {HTMLElement|null} */ (document.querySelector('modal-dialog.file-rename-dialog'));
    const field = () => /** @type {HTMLInputElement|null} */ (dialog()?.querySelector('.file-browser__rename-input') || null);
    /**
     * @param {string} name - A row's name.
     * @returns {HTMLElement} Its row.
     */
    const rowOf = (name) => /** @type {HTMLElement} */ ([...mounted.body.querySelectorAll('.file-browser__row')]
      .find((el) => el.querySelector('.file-browser__name')?.textContent === name));
    /**
     * Rename a row in the middle of the scrolled tree to a name that sorts in
     * the same place, so nothing has any reason to move.
     * @param {string} from - The row's name.
     * @param {string} to - Its new name.
     * @param {(row: HTMLElement) => void} start - Opens the dialog.
     * @returns {Promise<{before: number, after: number}>} The scroll either side.
     */
    const renameAt = async (from, to, start) => {
      const row = rowOf(from);
      list.scrollTop = row.offsetTop - list.clientHeight / 2;
      start(row);
      await waitFor(() => !!field(), `the dialog for ${from}`);
      // Taken once the row is selected: selecting it may nudge it into view.
      const before = list.scrollTop;
      const input = /** @type {HTMLInputElement} */ (field());
      input.value = to;
      /** @type {HTMLElement} */ (dialog()?.querySelector('.file-rename-dialog__ok') || input).click();
      await waitForPin(() => !dialog() && namesOf(mounted.body).includes(to), `${from} to become ${to}`, mounted.body);
      await settled(mounted.body);
      return { before, after: list.scrollTop };
    };
    try {
      await settled(mounted.body);
      assert(list.scrollHeight > list.clientHeight * 2, `the list must scroll for this to mean anything (${list.scrollHeight}/${list.clientHeight})`);

      const keyed = await renameAt('f30.txt', 'f30x.txt', (row) => {
        row.click();
        list.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
      });
      assert(keyed.after === keyed.before, `F2: scrolled ${keyed.before} before, ${keyed.after} after`);

      const menu = await renameAt('f45.txt', 'f45x.txt', (row) => {
        // The right-click menu, on a row other than the one the keys are on.
        void (/** @type {any} */ (list))._jugglerRename(row.dataset.filePath);
      });
      assert(menu.after === menu.before, `the menu: scrolled ${menu.before} before, ${menu.after} after`);
    } finally {
      dialog()?.remove();
      mounted.teardown();
    }
  });

  await test('a key the tree uses is taken from the board, and one it does not is left alone', async () => {
    const root = await makeTree('claims', ['zed'], ['apple.txt']);
    const mounted = mount(root);
    const list = /** @type {HTMLElement} */ (mounted.list);
    try {
      await settled(mounted.body);

      const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      list.dispatchEvent(down);
      assert(down.defaultPrevented, 'the board must see that the tree handled it and stand down');

      const typed = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
      list.dispatchEvent(typed);
      assert(!typed.defaultPrevented, 'a key the tree has no use for is not swallowed');

      // The chord belongs to the board wherever focus is, so a modified arrow
      // must go straight past a tree that otherwise claims arrows.
      const chord = new KeyboardEvent('keydown', {
        key: 'ArrowRight', altKey: true, metaKey: true, bubbles: true, cancelable: true,
      });
      list.dispatchEvent(chord);
      assert(!chord.defaultPrevented, 'the board keeps its own way between tabs');
    } finally {
      mounted.teardown();
    }
  });

  // ========================================================================
  // en-XA
  // ========================================================================

  await test('en-XA: the add reason, tab, empty board, every note row, the open failure and Refresh are translated', async () => {
    // The tab's word is the manifest name, returned as given: the host's
    // describePin translates a title equal to it, scoped to the owner. The
    // registry is pinned here so the lookup cannot inherit the lane's.
    const registry = /** @type {any} */ (pinboardItemRegistry);
    registry.getType = (/** @type {string} */ id) => (id === 'project-files' ? pin : null);
    registry.getExtensionId = (/** @type {string} */ id) => (id === 'project-files' ? '@juggler/core' : null);

    /** @type {(() => void)[]} */
    const hanging = [];
    const realFetch = window.fetch;
    try {
      await underPseudoLocale('project-files-pin-test', async () => {
        /** @type {Record<string, string>} */
        const shown = {};
        const raw = /** @type {string} */ (pin.describe({}, /** @type {any} */ ({ project: { path: '/1' } })).title);
        assert(raw === 'Project files', `describe() returns the manifest name as given, got "${raw}"`);
        shown['add reason'] = String(pin.canAdd(/** @type {any} */ ({ project: { path: '' } })));
        shown['tab title'] = describePin(/** @type {any} */ ({ id: 'pin_1', type: 'project-files', config: {} }),
          /** @type {any} */ ({ project: { path: '/1' } })).title;

        const empty = mount('');
        try {
          shown['no project'] = String(empty.body.querySelector('.pin-empty')?.textContent);
        } finally {
          empty.teardown();
        }

        // Every read and the open are answered here: /1 holds three folders
        // and a file; /1/2 is empty, /1/3 fails, /1/4 never answers, and the
        // file will not open.
        window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
          if (!String(url).includes('/ops/call')) return realFetch(url, init);
          const { operation, params } = JSON.parse(init.body);
          const reply = (/** @type {any} */ body) => new window.Response(JSON.stringify(body),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
          if (operation === 'open') return reply({ success: false, error: '8' });
          if (params.path === '/1/4') {
            await new Promise((resolve) => { hanging.push(() => resolve(undefined)); });
            return reply({ success: true, data: { items: [] } });
          }
          if (params.path === '/1/3') return reply({ success: false, error: '9' });
          const items = params.path === '/1'
            ? [{ name: '2', isDir: true }, { name: '3', isDir: true }, { name: '4', isDir: true }, { name: '5', isDir: false }]
            : [];
          return reply({ success: true, data: { items } });
        });

        const mounted = mount('/1');
        try {
          const wait = (/** @type {() => boolean} */ check, /** @type {string} */ what) => waitFor(check,
            () => `${what}: "${mounted.body.textContent}"`);
          const rowOf = (/** @type {string} */ name) => /** @type {HTMLElement|undefined} */ (
            [...mounted.body.querySelectorAll('.file-browser__row')]
              .find((el) => el.querySelector('.file-browser__name')?.textContent === name));
          await wait(() => namesOf(mounted.body).length === 4, 'the root to be read');
          for (const name of ['2', '3', '4']) rowOf(name)?.click();
          // Waits until every note has spoken, however long the slow read
          // takes to cross the grace period.
          await wait(() => mounted.body.querySelectorAll('.file-browser__note').length === 3, 'three note rows');
          // ⌘-click (Ctrl-click off a Mac) hands a file to its application.
          /** @type {HTMLElement} */ (rowOf('5')).dispatchEvent(new MouseEvent('click', { bubbles: true, ...(isMac() ? { metaKey: true } : { ctrlKey: true }) }));
          await wait(() => !!mounted.body.querySelector('.file-browser__status'), 'the open failure');

          const notes = [...mounted.body.querySelectorAll('.file-browser__note')].map((el) => el.textContent || '');
          assert(notes.some((s) => s.includes('9')), `the read failure keeps the op's error, got ${JSON.stringify(notes)}`);
          const status = mounted.body.querySelector('.file-browser__status')?.textContent || '';
          assert(status.includes('8'), `the open failure keeps the op's error, got "${status}"`);
          // A row is data — a name, and its path as a tooltip — and so is the
          // previewed entry's name; the file buttons are the shared ones, whose
          // words are the core's and tested with them.
          shownStrings(mounted.body, '.file-browser__row, .file-browser__preview-name, .properties-panel-filepath-actions')
            .forEach((s, i) => { shown[`body ${i}`] = s; });
          const drawn = Object.values(shown);
          assert(mounted.body.querySelectorAll('.file-browser__note').length === 3, 'three notes are drawn');
          assert(drawn.length >= 15,
            `the toolbar, the headings, the notes, the status and the preview are all drawn, got ${JSON.stringify(shown)}`);
          shown['refresh action'] = String(mounted.controller.getActions()[0]?.label);
        } finally {
          hanging.forEach((go) => go());
          mounted.teardown();
        }

        const english = Object.entries(shown).filter(([, s]) => !isPseudoLocalized(s));
        assert(english.length === 0, `plain English under en-XA: ${JSON.stringify(english)}`);
      }, { '@juggler/core': CORE_TEXT });
    } finally {
      window.fetch = realFetch;
      hanging.forEach((go) => go());
      delete registry.getType;
      delete registry.getExtensionId;
    }
  });

  return { passed, failed, errors };
}
