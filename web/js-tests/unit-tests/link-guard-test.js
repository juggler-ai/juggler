//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Link-guard test.
 *
 * The guard must consume every click that would otherwise navigate the app's
 * window: plain, modified (a native window has no new tab or new window to put
 * a shift/meta/ctrl/alt click in) and middle. Anything it declines becomes a
 * same-window navigation onto a page the app cannot come back from.
 *
 * All cases use a same-origin relative href, so the action taken is the
 * OS-open op against a path no fixture provides — a no-op. External links are
 * never dispatched here: opening one would put a real browser window on
 * screen. Which href is which is pinned by unit-tests/external-link-test.js.
 * @module unit-tests/link-guard-test
 */

import { assert } from '../utilities/test-helpers.js';

/** A path no fixture provides, so the OS-open op is a no-op. */
const LINK_TARGET = 'no-such-file-link-guard-test.md';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests
 * @property {number} failed - Number of failed tests
 * @property {string[]} errors - Error messages for failed tests
 */

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const { installLinkGuard } = await import('../../js/services/link-guard.js');

  /**
   * @param {string} label
   * @param {() => void} fn
   */
  const run = (label, fn) => {
    try {
      fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const host = document.createElement('div');
  host.style.display = 'none';
  document.body.appendChild(host);
  const uninstall = installLinkGuard(document);

  /**
   * Dispatch an event at a fresh anchor and report whether the guard took it.
   * @param {string} href
   * @param {string} type - 'click' or 'auxclick'
   * @param {MouseEventInit} [init] - Extra event properties (modifier keys, button)
   * @returns {boolean} True when the guard called preventDefault.
   */
  const dispatch = (href, type, init) => {
    host.innerHTML = '';
    const anchor = document.createElement('a');
    anchor.setAttribute('href', href);
    anchor.textContent = 'notes';
    host.appendChild(anchor);
    const e = new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window, ...init
    });
    anchor.dispatchEvent(e);
    return e.defaultPrevented;
  };

  try {
    run('plain click on a project-file link is consumed', () => {
      assert(dispatch(LINK_TARGET, 'click'), 'plain click must not reach the browser default');
    });

    /** @type {Array<[string, MouseEventInit]>} */
    const modifiers = [
      ['shift', { shiftKey: true }],
      ['meta', { metaKey: true }],
      ['ctrl', { ctrlKey: true }],
      ['alt', { altKey: true }]
    ];
    for (const [label, init] of modifiers) {
      run(`${label}-click is consumed (no new window to open it in)`, () => {
        assert(dispatch(LINK_TARGET, 'click', init),
          `${label}-click would navigate the app's own window`);
      });
    }

    run('middle click is consumed', () => {
      assert(dispatch(LINK_TARGET, 'auxclick', { button: 1 }),
        'middle click would navigate the app\'s own window');
    });

    run('right click is left alone', () => {
      assert(!dispatch(LINK_TARGET, 'auxclick', { button: 2 }),
        'right click opens the context menu — the guard must not touch it');
    });

    run('in-page hash anchor is left alone', () => {
      assert(!dispatch('#section', 'click'), 'hash anchor must keep its default behaviour');
    });

    run('download link is left alone', () => {
      host.innerHTML = '';
      const anchor = document.createElement('a');
      anchor.setAttribute('href', LINK_TARGET);
      anchor.setAttribute('download', '');
      host.appendChild(anchor);
      // The guard listens on the document, so a listener on the window hears the
      // click after it: it reads the guard's verdict there, then cancels the
      // click itself. Left to the browser, the click would start a real
      // download, and WebView2 would open its downloads flyout in the pool's
      // hidden window, where it stays for the rest of the run.
      let leftAlone = false;
      /** @param {Event} ev */
      const verdict = (ev) => {
        leftAlone = !ev.defaultPrevented;
        ev.preventDefault();
      };
      window.addEventListener('click', verdict);
      try {
        anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      } finally {
        window.removeEventListener('click', verdict);
      }
      assert(leftAlone, 'a download link must be left to the browser');
    });
  } finally {
    uninstall();
  }

  // A plain click on a link the Pinboard shows goes there. The pinner here
  // takes every link, so no case below reaches the browser; which links the
  // Pinboard takes is the web-preview pin's to say (unit:web-preview-pin).
  const { isPlainClick } = await import('../../js/services/link-guard.js');
  /** @type {string[]} */
  const pinned = [];
  const uninstallPinning = installLinkGuard(document, {
    pinURL: (url) => {
      pinned.push(url);
      return true;
    },
  });
  try {
    run('a plain click on an external link is offered to the Pinboard', () => {
      assert(dispatch('http://localhost:5173/admin', 'click'), 'the click is consumed');
      assert(pinned.length === 1 && pinned[0] === 'http://localhost:5173/admin', `offered ${JSON.stringify(pinned)}`);
    });

    run('a project-file link is never offered to the Pinboard', () => {
      pinned.length = 0;
      dispatch(LINK_TARGET, 'click');
      assert(pinned.length === 0, `offered ${JSON.stringify(pinned)}`);
    });

    run('only a plain left click is plain', () => {
      assert(isPlainClick(new MouseEvent('click', { button: 0 })), 'a plain click');
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        assert(!isPlainClick(new MouseEvent('click', init)), `${JSON.stringify(init)} goes to the browser`);
      }
    });
  } finally {
    uninstallPinning();
    host.remove();
  }

  // Terminal output carries a dev server's address as text; it becomes a link
  // for the guard to route.
  const { decorateLoopbackLinks, findLoopbackURLs } = await import('../../js/utils/loopback-links.js');
  const { FILE_REFS_ATTR } = await import('../../js/utils/file-refs.js');

  run('a server address in output is found, and the sentence around it is not', () => {
    const text = '  ➜  Local:   http://localhost:5173/p/x/preview/s/5173/, and http://127.0.0.1:3000. Also [http://[::1]:8080/a?b=1] '
      + 'but not https://example.com:443/x, http://localhost/ or http://192.168.1.2:5173/';
    const urls = findLoopbackURLs(text).map((hit) => hit.url);
    const want = ['http://localhost:5173/p/x/preview/s/5173/', 'http://127.0.0.1:3000', 'http://[::1]:8080/a?b=1'];
    assert(JSON.stringify(urls) === JSON.stringify(want), `found ${JSON.stringify(urls)}`);
  });

  run('only opted-in text is linked, once, with its styling kept', () => {
    const scope = document.createElement('div');
    scope.innerHTML = `<pre ${FILE_REFS_ATTR}>ready: <span class="ansi">http://localhost:5173/</span> ok</pre>`
      + '<p>http://localhost:4000/</p>';
    decorateLoopbackLinks(scope);
    decorateLoopbackLinks(scope);
    const links = [...scope.querySelectorAll('a')];
    assert(links.length === 1, `${links.length} links: ${scope.innerHTML}`);
    assert(links[0]?.getAttribute('href') === 'http://localhost:5173/', `href ${links[0]?.getAttribute('href')}`);
    assert(links[0]?.parentElement?.classList.contains('ansi') === true, `the colour around it is kept: ${scope.innerHTML}`);
    assert(scope.querySelector('pre')?.textContent === 'ready: http://localhost:5173/ ok', 'the text is unchanged');
  });

  return { passed, failed, errors };
}
