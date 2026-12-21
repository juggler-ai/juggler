//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Web preview pin tests — what a config is, which URL a viewer frames, and how
 * the view moves between waiting for a server and showing its page.
 *
 * The preview route is the server's (cmd/juggler/server/preview_test.go); here
 * the server is a stand-in answering `open`, so what is asserted is the pin's
 * half: a viewer on the machine frames the port itself, one elsewhere frames
 * the route under its sandbox, one over the peer-to-peer link asks nothing,
 * and a port that does not answer yet is asked again only while the pin is in
 * sight. A path is never allowed to name another host.
 * @module _tests/web-preview-pin-test
 */

import WebPreviewPin, { PreviewView } from '../pins/web-preview-pin.js';
import descriptor from '../pins/web-preview-pin.meta.js';
import PreviewCommandType from '../commands/preview-command-type.js';
import { normalizePreviewConfig, parsePreviewArgs, previewConfigFromURL, previewMode, previewURL } from '../lib/web-preview.js';
import { previewClose, previewOpen } from 'juggler/ops';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { underPseudoLocale, shownStrings } from '../../../js-tests/utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../../sdk/lib/i18n.js';

/** juggler-core's English for this pin, standing in for its catalogue. */
const CORE_TEXT = [
  'Page', 'Back', 'Forward', 'More', 'Web preview', 'Web preview :{port}', 'Opening port {port}…', 'Retry', 'Dismiss', 'Page on port {port}', 'Reload', 'Width',
  'Open in browser', 'Copy URL', 'Full width', 'Desktop ({width}px)', 'Tablet ({width}px)', 'Phone ({width}px)',
  'This window reached Juggler over a peer-to-peer link, which can’t carry a web page. Open Juggler at its network address, or through a tunnel, to see the page on port {port}.',
  'Nothing is listening on port {port} yet. Start the server and the page will appear here.',
  'Couldn’t open port {port}: {error}',
  'This app is served from the root of its port. Its pages load here, but a single-page app can’t route by path. To fix that, start it with its base path set to {base}: for Vite, {flag}; for Next.js, the {setting} setting.',
];

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * A stand-in for the server's answers to opening a port: each call takes the
 * next one, and the last repeats.
 * @param {Array<{listening: boolean, keep?: boolean}|Error>} answers - What it says, in turn.
 * @returns {{open: (port: number, signal?: AbortSignal) => Promise<any>, calls: number[]}} The stand-in.
 */
function fakeServer(answers) {
  /** @type {number[]} */
  const calls = [];
  return {
    calls,
    open: async (port) => {
      const answer = answers[Math.min(calls.length, answers.length - 1)] ?? { listening: false };
      calls.push(port);
      if (answer instanceof Error) throw answer;
      return {
        listening: answer.listening,
        keep: Boolean(answer.keep),
        url: `/p/proj-1/preview/s3cret/${port}/`,
        prefix: '/p/proj-1/preview/s3cret',
      };
    },
  };
}

/**
 * Mount a view against stand-ins.
 * @param {object} options - What to stand in.
 * @param {Record<string, unknown>} [options.config] - The pin's config.
 * @param {string} [options.hostname] - Where the viewer loaded the app from.
 * @param {boolean} [options.peerLink] - Whether it came over the peer-to-peer link.
 * @param {ReturnType<typeof fakeServer>} options.server - The server stand-in.
 * @param {boolean} [options.visible] - Whether the pin starts in sight.
 * @returns {{view: PreviewView, container: HTMLElement, controller: AbortController,
 *   setVisible: (v: boolean) => void, configs: Record<string, unknown>[]}} The mount.
 */
function mount({ config = { port: 5173, path: '/' }, hostname = '192.168.1.20', peerLink = false, server, visible = true }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const controller = new AbortController();
  let inSight = visible;
  /** @type {Set<(v: boolean) => void>} */
  const listeners = new Set();
  /** @type {Record<string, unknown>[]} */
  const configs = [];
  const ctx = /** @type {any} */ ({
    pin: { id: 'pin-1', type: 'web-preview', config },
    active: { project: { path: '/proj', displayName: 'proj' }, conversation: null, thread: null },
    services: {},
    signal: controller.signal,
    visibility: {
      isVisible: () => inSight,
      onChange: (/** @type {(v: boolean) => void} */ fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    updateConfig: async (/** @type {Record<string, unknown>} */ next) => {
      configs.push(next);
    },
    actionsChanged: () => {},
  });
  const view = new PreviewView(container, ctx, {
    open: server.open,
    viewer: () => ({ hostname, peerLink, href: `http://${hostname}:8080/p/proj-1/` }),
    sleep: () => Promise.resolve(),
    openWindow: () => {},
    copy: async () => {},
  });
  controller.signal.addEventListener('abort', () => container.remove(), { once: true });
  return {
    view,
    container,
    controller,
    configs,
    setVisible: (v) => {
      inSight = v;
      for (const fn of [...listeners]) fn(v);
    },
  };
}

/**
 * Wait for the view to frame a page.
 * @param {HTMLElement} container - The pin's body.
 * @param {Parameters<typeof waitFor>[1]} what - What is awaited, for the failure.
 * @returns {Promise<HTMLIFrameElement>} The frame.
 */
async function frameIn(container, what) {
  return /** @type {HTMLIFrameElement} */ (await waitFor(() => container.querySelector('iframe'), what));
}

/**
 * Run the Web preview pin tests.
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests() {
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

  // --- config ----------------------------------------------------------------

  await test('a port is a port, however it is written, and nothing else is', () => {
    for (const port of [5173, '5173', ':5173', ' 5173 ']) {
      const config = normalizePreviewConfig({ port });
      assert(config?.port === 5173 && config.path === '/', `${JSON.stringify(port)} → ${JSON.stringify(config)}`);
    }
    for (const port of [0, 70000, 'abc', '', null, '51 73', -1, 1.5]) {
      assert(normalizePreviewConfig({ port }) === null, `${JSON.stringify(port)} is not a port`);
    }
    assert(normalizePreviewConfig(null) === null, 'no config is none');
  });

  await test('a path stays inside the app', () => {
    /** @type {Array<[unknown, string]>} */
    const cases = [
      [undefined, '/'],
      ['admin', '/admin'],
      ['/admin?tab=2#top', '/admin?tab=2#top'],
      ['//evil.example/x', '/evil.example/x'],
      ['\\\\evil.example/x', '/evil.example/x'],
      ['http://localhost:5173/a/b?c', '/a/b?c'],
      ['https://evil.example', '/'],
      ['javascript:alert(1)', '/'],
      ['data:text/html,hi', '/'],
    ];
    for (const [path, want] of cases) {
      const got = normalizePreviewConfig({ port: 1, path })?.path;
      assert(got === want, `${JSON.stringify(path)} → ${got}, wanted ${want}`);
    }
  });

  await test('a link to the machine is previewed; any other link, or this page, is not', () => {
    const own = 'http://127.0.0.1:8123';
    /** @type {Array<[string, string|null]>} */
    const cases = [
      ['http://localhost:5173/', '{"port":5173,"path":"/"}'],
      ['http://127.0.0.1:3000/admin?x=1#y', '{"port":3000,"path":"/admin?x=1#y"}'],
      ['http://[::1]:8080', '{"port":8080,"path":"/"}'],
      ['http://localhost/', '{"port":80,"path":"/"}'],
      ['http://127.0.0.1:8123/api/x', null],
      ['https://localhost:5173/', null],
      ['http://example.com:5173/', null],
      ['http://user:pw@localhost:5173/', null],
      ['not a url', null],
    ];
    for (const [url, want] of cases) {
      const got = previewConfigFromURL(url, own);
      assert((got ? JSON.stringify(got) : null) === want, `${url} → ${JSON.stringify(got)}, wanted ${want}`);
    }
    assert(WebPreviewPin.canPinSource({ kind: 'url', url: 'http://localhost:5173/' }), 'the pin takes the link');
    assert(!WebPreviewPin.canPinSource({ kind: 'file', path: '/tmp/x' }), 'and nothing else');
  });

  await test('the base a server printed in its address is its root, whichever session printed it', () => {
    for (const path of ['/p/proj-1/preview/s3cret/5173/admin', '/preview/0ld/5173/admin']) {
      const config = normalizePreviewConfig({ port: 5173, path });
      assert(config?.path === '/admin', `${path} → ${config?.path}`);
    }
    const root = normalizePreviewConfig({ port: 5173, path: '/p/proj-1/preview/s3cret/5173' });
    assert(root?.path === '/', `the bare base is the root: ${root?.path}`);
    const other = normalizePreviewConfig({ port: 5173, path: '/preview/s/3000/x' });
    assert(other?.path === '/preview/s/3000/x', `another port's base is a page of this app: ${other?.path}`);
  });

  // --- which URL --------------------------------------------------------------

  await test('a viewer on the machine frames the port, others the route, the peer link nothing', () => {
    for (const hostname of ['localhost', '127.0.0.1', '127.1.2.3', '[::1]', '::1']) {
      assert(previewMode({ hostname, peerLink: false }) === 'direct', `${hostname} is this machine`);
    }
    for (const hostname of ['192.168.1.20', 'mybox.local', 'abc.trycloudflare.com', 'localhost.evil.example']) {
      assert(previewMode({ hostname, peerLink: false }) === 'proxy', `${hostname} is elsewhere`);
    }
    assert(previewMode({ hostname: 'localhost', peerLink: true }) === 'unavailable', 'the peer link carries no page');
  });

  await test('the URL keeps the base path only where the app has one', () => {
    const config = { port: 5173, path: '/admin' };
    const status = { url: '/p/k/preview/s/5173/', prefix: '/p/k/preview/s', keep: false };
    assert(previewURL('direct', config, status) === 'http://localhost:5173/admin',
      `at the root: ${previewURL('direct', config, status)}`);
    const kept = { ...status, keep: true };
    assert(previewURL('direct', config, kept) === 'http://localhost:5173/p/k/preview/s/5173/admin',
      `below the prefix: ${previewURL('direct', config, kept)}`);
    assert(previewURL('proxy', config, status) === '/p/k/preview/s/5173/admin',
      `through the route: ${previewURL('proxy', config, status)}`);
  });

  // --- the view ---------------------------------------------------------------

  await test('a remote viewer waits for the server, then frames the route sandboxed', async () => {
    const server = fakeServer([{ listening: false }, { listening: false }, { listening: true }]);
    const { view, container, controller } = mount({ server });
    try {
      const frame = await frameIn(container, () => `no frame; state ${view.state}, ${server.calls.length} calls`);
      assert(server.calls.length === 3, `asked ${server.calls.length} times`);
      assert(frame.getAttribute('src') === '/p/proj-1/preview/s3cret/5173/', `src ${frame.getAttribute('src')}`);
      const sandbox = frame.getAttribute('sandbox') || '';
      assert(sandbox.includes('allow-scripts') && !sandbox.includes('allow-same-origin'),
        `a page on Juggler's origin never shares it: ${sandbox}`);
      assert(frame.getAttribute('referrerpolicy') === 'no-referrer', 'no referrer');
      assert(!(/** @type {HTMLElement} */ (container.querySelector('.web-preview__hint'))).hidden,
        'an app at the root of its port is told about its base path');
    } finally {
      controller.abort();
    }
  });

  await test('a viewer on the machine frames the port itself, with no base-path advice', async () => {
    const server = fakeServer([{ listening: true, keep: true }]);
    const { container, controller } = mount({ server, hostname: '127.0.0.1', config: { port: 3000, path: '/x' } });
    try {
      const frame = await frameIn(container, 'a frame');
      assert(frame.getAttribute('src') === 'http://localhost:3000/p/proj-1/preview/s3cret/3000/x', `src ${frame.getAttribute('src')}`);
      assert((/** @type {HTMLElement} */ (container.querySelector('.web-preview__hint'))).hidden === true, 'no advice needed');
    } finally {
      controller.abort();
    }
  });

  await test('over the peer link nothing is asked, and the pin says why', async () => {
    const server = fakeServer([{ listening: true }]);
    const { view, container, controller } = mount({ server, peerLink: true });
    try {
      assert(view.state === 'unavailable', `state ${view.state}`);
      assert(server.calls.length === 0, 'the port is not opened');
      assert(!container.querySelector('iframe'), 'no frame');
      assert(/peer-to-peer/.test(container.textContent || ''), `says why: ${container.textContent}`);
      const reload = view.actions().find((a) => a.id === 'reload');
      assert(reload?.disabled === true, 'nothing to reload');
    } finally {
      controller.abort();
    }
  });

  await test('a pin out of sight stops asking until it is seen', async () => {
    const server = fakeServer([{ listening: false }, { listening: true }]);
    const { view, container, controller, setVisible } = mount({ server, visible: false });
    try {
      await waitFor(() => view.state === 'waiting', () => `state ${view.state}`);
      // Give a running loop every chance to ask again before checking it did not.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      assert(server.calls.length === 1, `asked ${server.calls.length} times while hidden`);
      setVisible(true);
      await frameIn(container, () => `no frame once seen; ${server.calls.length} calls`);
      assert(server.calls.length === 2, `asked ${server.calls.length} times`);
    } finally {
      controller.abort();
    }
  });

  await test('a refusal says so, and Retry asks again', async () => {
    const server = fakeServer([new Error('HTTP 500'), { listening: true }]);
    const { view, container, controller } = mount({ server });
    try {
      await waitFor(() => view.state === 'error', () => `state ${view.state}`);
      assert(/HTTP 500/.test(container.textContent || ''), `the reason: ${container.textContent}`);
      const retry = /** @type {HTMLButtonElement|null} */ (container.querySelector('.web-preview__message button'));
      assert(retry !== null, 'a Retry button');
      retry?.click();
      await frameIn(container, () => `state ${view.state}`);
    } finally {
      controller.abort();
    }
  });

  await test('teardown blanks the page and stops asking', async () => {
    const server = fakeServer([{ listening: false }]);
    const { view, controller } = mount({ server, visible: false });
    await waitFor(() => view.state === 'waiting', () => `state ${view.state}`);
    controller.abort();
    // Seen again after teardown: nothing is left to ask.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert(server.calls.length === 1, `asked ${server.calls.length} times after teardown`);
    assert(view.attempt === null, 'no attempt left running');

    const live = fakeServer([{ listening: true }]);
    const shown = mount({ server: live });
    const frame = await frameIn(shown.container, 'a frame');
    shown.controller.abort();
    assert(frame.getAttribute('src') === 'about:blank', `page left loaded: ${frame.getAttribute('src')}`);
  });

  await test('a typed path is written in place and shown', async () => {
    const server = fakeServer([{ listening: true }]);
    const { view, container, controller, configs } = mount({ server });
    try {
      await frameIn(container, 'a frame');
      await view.go('//elsewhere.example/settings');
      assert(configs.length === 1 && configs[0]?.path === '/elsewhere.example/settings',
        `stored ${JSON.stringify(configs)}`);
      const frame = await frameIn(container, 'a frame again');
      assert(frame.getAttribute('src') === '/p/proj-1/preview/s3cret/5173/elsewhere.example/settings', `src ${frame.getAttribute('src')}`);
    } finally {
      controller.abort();
    }
  });

  // --- following the page ---------------------------------------------------

  await test('through the server, the pin follows the page and goes back and forward', async () => {
    // The real route, previewing this test server's own port: what is asserted
    // is that the script the route puts in the page and the pin understand
    // each other, which no stand-in on either side can show.
    const port = Number(globalThis.location.port);
    // Beside this module, under the server's versioned asset path.
    const page = new URL('../../../js-tests/fixtures/preview-nav.html', import.meta.url).pathname;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const controller = new AbortController();
    /** @type {Record<string, unknown>[]} */
    const configs = [];
    const view = new PreviewView(container, /** @type {any} */ ({
      pin: { id: 'pin-nav', type: 'web-preview', config: { port, path: `${page}?go` } },
      active: { project: { path: '/proj', displayName: 'proj' }, conversation: null, thread: null },
      services: {},
      signal: controller.signal,
      updateConfig: async (/** @type {Record<string, unknown>} */ next) => { configs.push(next); },
      actionsChanged: () => {},
    }), {
      // Any address but loopback's: the page comes through the server.
      viewer: () => ({ hostname: '192.0.2.1', peerLink: false, href: globalThis.location.href }),
    });
    try {
      await waitFor(() => view.pathInput.value === `${page}?next`,
        () => `the page moved itself to ?next; the bar says ${view.pathInput.value}, state ${view.state} ${view.error}`);
      /**
       * @param {string} id - The action.
       * @returns {boolean|undefined} Whether it is greyed.
       */
      const greyed = (id) => view.actions().find((a) => a.id === id)?.disabled;
      assert(greyed('back') === false && greyed('forward') === true, 'one page to go back to, none forward');
      assert(configs.at(-1)?.path === `${page}?next`, `where it got to is kept: ${JSON.stringify(configs.at(-1))}`);

      view.back();
      await waitFor(() => view.pathInput.value === `${page}?start`, () => `went back; the bar says ${view.pathInput.value}`);
      assert(greyed('back') === true && greyed('forward') === false, 'back at the start, with somewhere to go forward to');

      view.forward();
      await waitFor(() => view.pathInput.value === `${page}?next`, () => `went forward; the bar says ${view.pathInput.value}`);
      assert(greyed('forward') === true, 'nothing further forward');
    } finally {
      controller.abort();
      container.remove();
      await previewClose(port).catch(() => {});
    }
  });

  await test('through the server, a root app\'s URLs stay below the preview, in its markup and from its scripts', async () => {
    // The real route again, previewing this test server's own port, which
    // serves its root: an app the route must keep below the mount. The page
    // is sandboxed by the route's own CSP, so it reports what it found.
    const port = Number(globalThis.location.port);
    const page = new URL('../../../js-tests/fixtures/preview-urls.html', import.meta.url).pathname;
    const frame = document.createElement('iframe');
    /** @type {any} */
    let heard = null;
    /** @param {MessageEvent} event - A message to this window. */
    const listen = (event) => {
      if (event.source === frame.contentWindow && event.data?.type === 'preview-urls') heard = event.data;
    };
    globalThis.addEventListener('message', listen);
    try {
      const status = await previewOpen(port);
      assert(status.listening && !status.keep, `this server is a root app: ${JSON.stringify(status)}`);
      const mount = new URL(status.url, globalThis.location.href).pathname.replace(/\/$/, '');
      frame.src = `${mount}${page}?root=${encodeURIComponent(page)}`;
      document.body.appendChild(frame);
      await waitFor(() => heard, () => 'the page reported what became of its URLs');
      assert(!heard.error, `the page's script ran: ${heard.error}`);
      const out = heard.out;
      assert(out.static === `${mount}/about`, `the page's link, rewritten by the route: ${out.static}`);
      assert(out.shimGone, 'the shim takes its own element out of the app\'s page');
      assert(out.property === `${mount}/set-by-property`, `a property a script set: ${out.property}`);
      assert(out.attribute === `${mount}/set-by-attribute.png`, `an attribute a script set: ${out.attribute}`);
      assert(JSON.stringify(out.untouched) === JSON.stringify(['relative', 'https://example.com/x', '#top']),
        `a relative URL, another site and a fragment are left alone: ${JSON.stringify(out.untouched)}`);
      assert(out.inserted === `${mount}/inserted`, `markup a script inserted: ${out.inserted}`);
      assert(out.fetched === `${mount}${page}`, `a fetch of a path from the app's root: ${out.fetched}`);
    } finally {
      globalThis.removeEventListener('message', listen);
      frame.remove();
      await previewClose(port).catch(() => {});
    }
  });

  // --- the agent's requests -------------------------------------------------

  await test('the agent names a port, and asking again with a page goes there', () => {
    const normalize = /** @type {NonNullable<typeof descriptor.normalize>} */ (descriptor.normalize);
    const identity = /** @type {NonNullable<typeof descriptor.identity>} */ (descriptor.identity);
    const revisit = /** @type {NonNullable<typeof descriptor.revisit>} */ (descriptor.revisit);
    const bare = /** @type {Record<string, unknown>} */ (normalize({ port: '5173' }));
    assert(JSON.stringify(bare) === '{"port":5173}', `bare ${JSON.stringify(bare)}`);
    assert(normalize({ port: 'nope' }) === null, 'no port, no pin');
    const paged = /** @type {Record<string, unknown>} */ (normalize({ port: 5173, path: 'admin' }));
    assert(identity(bare) === identity(paged), 'one pin per port');
    const stored = { port: 5173, path: '/' };
    assert(revisit(stored, bare) === null, 'the port alone only reveals it');
    assert(JSON.stringify(revisit(stored, paged)) === '{"port":5173,"path":"/admin"}', 'a page is gone to');
    assert(revisit({ port: 5173, path: '/admin' }, paged) === null, 'the page it is on is left alone');
  });

  // --- en-XA ----------------------------------------------------------------

  await test('every state is in the reader\'s language', async () => {
    await underPseudoLocale('web-preview-pin-test', async () => {
      /** @type {Record<string, string>} */
      const shown = {};
      /**
       * Gather what a view shows, its toolbar included. The host and port it
       * names are data; so are the base path, flag and setting the hint fills
       * in, which are read without them. The tick marking the current width is
       * a glyph, not a word.
       * @param {string} where - The state's name.
       * @param {ReturnType<typeof mount>} mounted - The mounted view.
       */
      const collect = (where, mounted) => {
        shownStrings(mounted.container, '.web-preview__origin, .web-preview__hint')
          .forEach((s, i) => { shown[`${where} ${i}`] = s; });
        const hint = /** @type {HTMLElement|null} */ (mounted.container.querySelector('.web-preview__hint'));
        if (hint && !hint.hidden) {
          const words = /** @type {HTMLElement} */ (hint.cloneNode(true));
          for (const value of words.querySelectorAll('code')) value.textContent = '{value}';
          shownStrings(words).forEach((s, i) => { shown[`${where} hint ${i}`] = s; });
        }
        mounted.view.actions().forEach((action) => {
          shown[`${where} action ${action.id}`] = action.label;
          (action.menu || []).forEach((item) => { shown[`${where} ${item.id}`] = item.label.replace(/^✓ /, ''); });
        });
      };

      const waiting = mount({ server: fakeServer([{ listening: false }]), visible: false });
      await waitFor(() => waiting.view.state === 'waiting', () => `state ${waiting.view.state}`);
      collect('waiting', waiting);
      waiting.controller.abort();

      const showing = mount({ server: fakeServer([{ listening: true }]) });
      await frameIn(showing.container, 'a frame');
      collect('showing', showing);
      showing.controller.abort();

      const refused = mount({ server: fakeServer([new Error('7')]) });
      await waitFor(() => refused.view.state === 'error', () => `state ${refused.view.state}`);
      collect('error', refused);
      refused.controller.abort();

      const peer = mount({ server: fakeServer([{ listening: true }]), peerLink: true });
      collect('peer link', peer);
      peer.controller.abort();

      shown['tab title'] = String(new WebPreviewPin().describe({ port: 5173, path: '/' }).title);

      const raw = Object.entries(shown).filter(([, s]) => s && !isPseudoLocalized(s));
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    }, { '@juggler/core': CORE_TEXT });
  });

  // --- /preview -------------------------------------------------------------

  await test('/preview takes a port and a page, or a link to the machine', () => {
    const own = 'http://127.0.0.1:8080';
    /**
     * @param {string} line - What was typed after /preview.
     * @returns {string} The config it asks for, as JSON.
     */
    const parsed = (line) => JSON.stringify(parsePreviewArgs(line.split(' '), own));
    assert(parsed('5173') === '{"port":5173,"path":"/"}', `port ${parsed('5173')}`);
    assert(parsed(':3000 about') === '{"port":3000,"path":"/about"}', `page ${parsed(':3000 about')}`);
    assert(parsed('http://localhost:5173/a?b=1') === '{"port":5173,"path":"/a?b=1"}', `link ${parsed('http://localhost:5173/a?b=1')}`);
    assert(parsed('localhost:4000/x') === '{"port":4000,"path":"/x"}', `bare host ${parsed('localhost:4000/x')}`);
    assert(parsePreviewArgs([], own) === null, 'nothing named, nothing pinned');
    assert(parsePreviewArgs(['dev'], own) === null, 'a word is not a port');
    assert(parsePreviewArgs(['70000'], own) === null, 'nor is a number out of range');
    assert(parsePreviewArgs(['https://example.com'], own) === null, 'nor a link off the machine');
    assert(parsePreviewArgs(['http://127.0.0.1:8080/'], own) === null, "nor Juggler's own page");
  });

  await test('/preview asks the host for the pin, and says how when it cannot', async () => {
    const command = new PreviewCommandType(/** @type {any} */ ({}));
    const asked = await command.execute(['5173', '/admin']);
    assert(JSON.stringify(asked.sideEffects) === '[{"type":"openPin","data":{"type":"web-preview","config":{"port":5173,"path":"/admin"}}}]',
      `side effects ${JSON.stringify(asked.sideEffects)}`);
    const refused = await command.execute([]);
    assert(refused.error === true && !refused.sideEffects && Boolean(refused.message?.includes('/preview 5173')),
      `refusal ${JSON.stringify(refused)}`);
  });

  return { passed, failed, errors };
}
