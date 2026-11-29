//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Native window titles — the string the macOS "Window" menu and the
 * Windows/Linux taskbar label each window with.
 *
 * The invariant these pin: the title carries the project's own directory name
 * and nothing above it. Those surfaces are narrow and truncate from the END, so
 * a full path clips down to a shared prefix ("~/code/jugg…") and sibling
 * projects become indistinguishable again — which is the whole reason the
 * window reports a title at all.
 * @module unit-tests/window-title-test
 */

import { windowTitleForProject, windowTitleForBoard } from '../../js/utils/window-title.js';
import { assert } from '../utilities/test-helpers.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale } from '../utilities/pseudo-locale.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run window-title tests.
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test name
   * @param {() => Promise<void>|void} fn - Test body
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

  await test('title is the app name plus the project directory', () => {
    assert(windowTitleForProject('/Users/me/code/juggler-pro') === 'Juggler - juggler-pro',
      'expected "Juggler - juggler-pro"');
  });

  await test('no path above the project leaks into the title', () => {
    const title = windowTitleForProject('/Users/me/code/juggler-pro');
    assert(!title.includes('/'), `path separator survived into "${title}"`);
    assert(!title.includes('me'), `parent directories survived into "${title}"`);
  });

  await test('siblings under one parent stay distinguishable', () => {
    // The reason the title is the leaf: these two differ only in their last
    // component, which is exactly what end-truncation would eat from a path.
    const a = windowTitleForProject('/Users/me/code/juggler');
    const b = windowTitleForProject('/Users/me/code/juggler-studio');
    assert(a !== b, `sibling projects both titled "${a}"`);
  });

  await test('native Windows paths split on backslashes', () => {
    // The desktop app reports the OS's own path, unnormalised.
    assert(windowTitleForProject('C:\\Users\\me\\code\\juggler') === 'Juggler - juggler',
      'backslash-separated path should yield its leaf');
  });

  await test('a trailing separator does not blank the name', () => {
    assert(windowTitleForProject('/Users/me/code/juggler/') === 'Juggler - juggler',
      'trailing slash should be ignored, not read as an empty leaf');
  });

  await test('a project-less window gets a meaningful placeholder', () => {
    // A freshly opened window sits at the picker with no project; its entry
    // must still read as something rather than a bare app name.
    assert(windowTitleForProject('') === 'Juggler - New Window',
      'expected the "New Window" placeholder');
  });

  await test('a window on another server names that server too', () => {
    // Two windows on the same project name, one here and one on a remote box,
    // must not read the same in the Window menu.
    const local = windowTitleForProject('/home/me/juggler');
    const remote = windowTitleForProject('/home/me/juggler', 'devbox:8080');
    assert(remote.includes('juggler') && remote.includes('devbox:8080'),
      `expected the project and the host in "${remote}"`);
    assert(remote !== local, 'a remote window must not be titled like a local one');
    const empty = windowTitleForProject('', 'devbox:8080');
    assert(empty.includes('devbox:8080'), `a project-less remote window still names its host: "${empty}"`);
  });

  await test('under en-XA the whole title is one translated message', async () => {
    // The directory name and host are data, so they are digits here.
    await underPseudoLocale('window-title-test', () => {
      for (const path of ['/7/8', '']) {
        for (const host of ['', '9:9']) {
          const title = windowTitleForProject(path, host);
          assert(isPseudoLocalized(title),
            `title for ${JSON.stringify(path)} on ${JSON.stringify(host)}: ${JSON.stringify(title)}`);
        }
      }
    });
  });

  // A board window is a window of its own in the Window menu and the window
  // switcher. Titled like the main window, the two read the same; titled by
  // the pin it is showing, each says what is in it.
  await test('a board window is titled by its pin, then its project', () => {
    assert(windowTitleForBoard('Git', '/Users/me/code/juggler') === 'Git — juggler',
      `expected "Git — juggler", got "${windowTitleForBoard('Git', '/Users/me/code/juggler')}"`);
    assert(windowTitleForBoard('index.html', 'C:\\code\\juggler\\') === 'index.html — juggler',
      'a file pin is named by its file, and the project by its leaf on any platform');
    assert(windowTitleForBoard('Git', '/Users/me/code/juggler') !== windowTitleForProject('/Users/me/code/juggler'),
      'and a board window never reads like the main window of the same project');
  });

  await test('a board window with nothing pinned is titled as a board', () => {
    assert(windowTitleForBoard('', '/Users/me/code/juggler') === 'Pinboard — juggler',
      `expected "Pinboard — juggler", got "${windowTitleForBoard('', '/Users/me/code/juggler')}"`);
    assert(windowTitleForBoard('', '') === 'Pinboard', 'and with no project either, as a board alone');
    assert(windowTitleForBoard('Git', '') === 'Git', 'a pin with no project is titled by the pin alone');
  });

  await test('a board window on another server names that server too', () => {
    const remote = windowTitleForBoard('Git', '/home/me/juggler', 'devbox:8080');
    assert(remote.includes('Git') && remote.includes('juggler') && remote.includes('devbox:8080'),
      `expected the pin, the project and the host in "${remote}"`);
  });

  await test('under en-XA a board window\'s title is one translated message', async () => {
    await underPseudoLocale('window-title-test', () => {
      for (const pin of ['', '6']) {
        for (const path of ['/7/8', '']) {
          for (const host of ['', '9:9']) {
            const title = windowTitleForBoard(pin, path, host);
            // A pin's own name with nothing around it is data, not a message.
            if (pin && !path && !host) continue;
            assert(isPseudoLocalized(title),
              `title for ${JSON.stringify(pin)} in ${JSON.stringify(path)} on ${JSON.stringify(host)}: ${JSON.stringify(title)}`);
          }
        }
      }
    });
  });

  return { passed, failed, errors };
}
