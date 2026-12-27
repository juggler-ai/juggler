//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests: the machine server's sessions page (web/machine/), against a
 * stand-in control API.
 *
 * The page is the session switcher (components/session-switcher.js) in page
 * mode: the sessions this machine runs — what each is doing, and a way to
 * open, stop, retry or dismiss it — then its recent projects, then a folder
 * to open or make. In a browser, opening a session takes this tab to it (⌘ a
 * tab of its own); the session's way back is its header's server button.
 * @module unit-tests/machine-sessions-page-test
 */

import { assert, nextTask, waitFor } from '../utilities/test-helpers.js';
import { isMac } from '../../js/services/key-shortcut-manager.js';
import { mountSessionsPage, pageTitle, paintedTheme, relayFramerEvents, serverTitle } from '../../machine/sessions-view.js';
import { createControlApi, readPageConfig, ControlApiError, TOKEN_HEADER } from '../../machine/control-api.js';
import { desktopHost, olderAppNotice } from '../../machine/native-host.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale } from '../utilities/pseudo-locale.js';
import { workspaceTint } from '../../js/utils/workspace-colour.js';

const NOW = Date.parse('2026-10-14T12:00:00Z');

/**
 * A stand-in control API: serves `sessions` and `recentPaths`, records calls,
 * and answers an open from `onOpen`.
 * @param {any[]} sessions
 * @param {string[]} recentPaths
 * @param {Record<string, string>} [recentLinks] - Each recent's project link.
 * @returns {any} The stand-in, with its `calls` log.
 */
function stubApi(sessions, recentPaths = [], recentLinks = {}) {
  /** @type {Array<[string, ...any[]]>} */
  const calls = [];
  const api = {
    calls,
    sessions,
    /** @type {(project: string) => Promise<any>} */
    onOpen: async (project) => ({ id: 'new1', project, link: '/p/new1-0123abcd/', state: 'running', busy: false, startedAt: '' }),
    /** @type {() => Promise<any[]>} */
    listSessions: async () => { calls.push(['list']); return api.sessions; },
    recents: async () => { calls.push(['recents']); return { paths: recentPaths, links: recentLinks }; },
    /** @type {(project: string, options?: {wait?: boolean}) => Promise<any>} */
    openSession: async (project, options = {}) => {
      calls.push(options.wait ? ['open', project, true] : ['open', project]);
      return api.onOpen(project);
    },
    /** @type {(id: string) => Promise<void>} */
    stopSession: async (id) => { calls.push(['stop', id]); },
    /** @type {(parent: string, name: string) => Promise<string>} */
    onCreateFolder: async (parent, name) => `${parent}/${name}`,
    /** @type {(parent: string, name: string) => Promise<string>} */
    createFolder: async (parent, name) => { calls.push(['folder', parent, name]); return api.onCreateFolder(parent, name); },
  };
  return api;
}

/** A QR drawing as the server sends one (internal/qrsvg). */
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><g fill="currentColor"><rect x="0" y="0" width="7" height="1"/></g></svg>';

/**
 * The tunnel modes a build registered, as the machine server describes them.
 * @returns {any} A tunnel state with nothing running.
 */
const tunnelModes = () => ({
  modes: [
    { mode: 'p2p', available: true, title: 'Direct P2P', description: 'Peer to peer.', startLabel: 'Start Direct P2P' },
    { mode: 'cloudflared', available: true, title: 'Cloudflare Tunnel relay', description: 'Relayed.', startLabel: 'Start relay', relayNote: 'Traffic is relayed through Cloudflare.' },
    { mode: 'other', available: false, title: 'Other', description: 'Elsewhere.', unavailableHint: 'Install the other thing.' },
  ],
  running: null,
});

/**
 * Give a stand-in control API the machine's ways in — LAN access, tunnels, and
 * what opens at start — as the control API serves them, recording each call.
 * @param {any} api - From stubApi.
 * @returns {any} The same stand-in, with `lan`, `tunnel`, `launch` and `refuse`.
 */
function withExposure(api) {
  Object.assign(api, {
    lan: { enabled: false, urls: [] },
    tunnel: tunnelModes(),
    launch: { lanOnLaunch: false, wanOnLaunch: '' },
    server: { status: 'ok', pid: 4242, addr: '127.0.0.1:3939', appStarted: true },
    /** @type {string} - A call to refuse, as the server refuses one. */
    refuse: '',
    getStatus: async () => { api.calls.push(['getStatus']); return api.server; },
    getLAN: async () => { api.calls.push(['getLAN']); return api.lan; },
    getTunnel: async () => { api.calls.push(['getTunnel']); return api.tunnel; },
    getLaunch: async () => { api.calls.push(['getLaunch']); return api.launch; },
    /** @type {(enabled: boolean) => Promise<any>} */
    setLAN: async (enabled) => {
      api.calls.push(['setLAN', enabled]);
      if (api.refuse === 'setLAN') throw new ControlApiError(403, 'Only this machine can do that.', { key: 'Only this machine can do that.' });
      api.lan = enabled
        ? { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }, { url: 'http://10.0.0.7:3939/', interface: 'en1', qr: QR }] }
        : { enabled: false, urls: [] };
      return api.lan;
    },
    /** @type {(mode: string) => Promise<any>} */
    setTunnel: async (mode) => {
      api.calls.push(['setTunnel', mode]);
      api.tunnel = { ...api.tunnel, running: mode ? { mode, url: 'https://quiet-fox.trycloudflare.com/', relay: true, qr: QR } : null };
      return api.tunnel;
    },
    /** @type {(change: any) => Promise<any>} */
    setLaunch: async (change) => {
      api.calls.push(['setLaunch', change]);
      if (api.refuse === 'setLaunch') throw new ControlApiError(500, 'failed to write settings');
      api.launch = { ...api.launch, ...change };
      return api.launch;
    },
  });
  return api;
}

/**
 * Type a path into an action row's path field (Open folder… or New folder…,
 * in a browser) and press its button.
 * @param {Element} root
 * @param {'act:open'|'act:new'} key - The action row.
 * @param {string} path - As typed.
 */
function typePath(root, key, path) {
  clickRow(actionRow(root, key));
  const field = /** @type {HTMLInputElement|null} */ (actionRow(root, key).querySelector('.session-switcher-field input'));
  assert(!!field, `${key} shows no path field`);
  /** @type {HTMLInputElement} */ (field).value = path;
  /** @type {HTMLButtonElement} */ (actionRow(root, key).querySelector('.session-switcher-field [data-field-go]')).click();
}

/**
 * A stand-in for sending this tab to a page, and for opening one in a tab of
 * its own: records each address, and goes nowhere.
 * @returns {{went: string[], tabs: string[], navigate: (url: string) => void, openTab: (url: string) => void}}
 *   The logs and the stand-ins.
 */
function stubNavigate() {
  /** @type {string[]} */
  const went = [];
  /** @type {string[]} */
  const tabs = [];
  return { went, tabs, navigate: (url) => { went.push(url); }, openTab: (url) => { tabs.push(url); } };
}

/**
 * Mount the page into a fresh element.
 * @param {any} api
 * @param {object} [extra]
 * @returns {Promise<{root: HTMLElement, header: HTMLElement, page: any, dispose: () => void}>} The mounted
 *   page, and the header bar's slot it fills.
 */
async function mount(api, extra = {}) {
  const root = document.createElement('div');
  const header = document.createElement('div');
  document.body.append(header, root);
  const page = mountSessionsPage(root, {
    api,
    config: { token: 't', version: 'v1.2.3', host: 'studio' },
    now: () => NOW,
    pollMs: 0,
    header,
    openTab: () => {},
    ...extra,
  });
  await page.refresh();
  return {
    root,
    header,
    page,
    dispose() { page.dispose(); root.remove(); header.remove(); },
  };
}

/**
 * Open the header's server chooser.
 * @param {{header: HTMLElement}} m - From mount.
 * @returns {Promise<HTMLElement>} The chooser.
 */
async function openChooser(m) {
  const toggle = /** @type {HTMLButtonElement|null} */ (m.header.querySelector('button.ms-server-switch'));
  assert(!!toggle, 'the header has no Change server');
  if (toggle?.getAttribute('aria-expanded') !== 'true') toggle?.click();
  await nextTask();
  const pop = /** @type {HTMLElement|null} */ (document.querySelector('.ms-chooser'));
  assert(!!pop, 'Change server opened nothing');
  return /** @type {HTMLElement} */ (pop);
}

/**
 * @param {Element} root
 * @param {string} id
 * @returns {HTMLElement} The session's row.
 */
function row(root, id) {
  const el = /** @type {HTMLElement|null} */ (root.querySelector(`.session-switcher-row[data-key="s:${id}"]`));
  assert(!!el, `no row for session ${id}`);
  return /** @type {HTMLElement} */ (el);
}

/**
 * @param {Element} root
 * @param {string} path
 * @returns {HTMLElement} The recent project's row.
 */
function recentRow(root, path) {
  const el = /** @type {HTMLElement|null} */ (root.querySelector(`.session-switcher-row[data-key="r:${path}"]`));
  assert(!!el, `no row for recent project ${path}`);
  return /** @type {HTMLElement} */ (el);
}

/**
 * @param {Element} root
 * @param {string} key - act:open, act:new or act:path.
 * @returns {HTMLElement} The action's row.
 */
function actionRow(root, key) {
  const el = /** @type {HTMLElement|null} */ (root.querySelector(`.session-switcher-row[data-key="${key}"]`));
  assert(!!el, `no ${key} row`);
  return /** @type {HTMLElement} */ (el);
}

/**
 * Click a row, on its name, with the modifiers given.
 * @param {HTMLElement} el - The row.
 * @param {MouseEventInit} [mods]
 */
function clickRow(el, mods = {}) {
  const target = el.querySelector('.session-switcher-name, .session-switcher-action-name') || el;
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...mods }));
}

/**
 * @param {Element} root
 * @param {string} prefix - s:, r: or act:.
 * @returns {string[]} The keys of the rows that start with it, in order.
 */
function keys(root, prefix = '') {
  return [...root.querySelectorAll('.session-switcher-row')].map((r) => /** @type {HTMLElement} */ (r).dataset.key || '').filter((k) => k.startsWith(prefix));
}

/**
 * @param {Element} r - A row.
 * @returns {string[]} The parts of its status line.
 */
function parts(r) {
  return [...(r.querySelector('.session-switcher-sub')?.children || [])].map((c) => c.textContent || '');
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void> | void} fn
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sessions = [
    { id: 'aaa', project: '/work/alpha', link: '/p/alpha-0123abcd/', state: 'running', busy: false, startedAt: '', lastActive: new Date(NOW - 5 * 60_000).toISOString() },
    { id: 'bbb', project: '/work/beta', link: '/p/beta-0123abcd/', state: 'running', busy: true, startedAt: '' },
    { id: 'ccc', project: '/work/gamma', link: '/p/gamma-0123abcd/', state: 'restarting', busy: false, startedAt: '', restarts: 2, nextRestartAt: new Date(NOW + 4000).toISOString(), error: 'session child ended: exit status 2' },
    { id: 'ddd', project: '/work/delta', link: '/p/delta-0123abcd/', state: 'error', busy: false, startedAt: '', error: 'session child crashed 6 times in a row' },
  ];

  await test('lists every session with its project and what it is doing', async () => {
    const m = await mount(stubApi(sessions));
    try {
      const listed = keys(m.root, 's:').sort();
      assert(JSON.stringify(listed) === '["s:aaa","s:bbb","s:ccc","s:ddd"]', `session rows ${JSON.stringify(listed)}, want all 4`);
      const alpha = row(m.root, 'aaa');
      assert(alpha.querySelector('.session-switcher-name')?.textContent === 'alpha', `alpha is named ${JSON.stringify(alpha.querySelector('.session-switcher-name')?.textContent)}`);
      assert(JSON.stringify(parts(alpha)) === '["idle"]', `alpha says ${JSON.stringify(parts(alpha))}`);
      assert(parts(row(m.root, 'bbb')).includes('working'), `a busy session is not shown working: ${JSON.stringify(parts(row(m.root, 'bbb')))}`);
      const gamma = row(m.root, 'ccc').querySelector('.session-switcher-sub')?.textContent || '';
      assert(/restarting/.test(gamma) && /restarted 2 times/.test(gamma),
        `a restarting session should say it restarts and how often it has: ${gamma}`);
      assert(parts(row(m.root, 'ddd'))[0] === 'session child crashed 6 times in a row',
        `an errored session does not say why: ${JSON.stringify(parts(row(m.root, 'ddd')))}`);
    } finally {
      m.dispose();
    }
  });

  // The app's tab-circle language: a yellow count is conversations waiting on
  // the user and nothing else, a pulsing green dot is a turn working, a red !
  // a failed turn or a crashed session, and an idle session has no mark. A
  // session starting, stopping or restarting shows the spinner, never a colour.
  const attentive = [
    { id: 'w', project: '/work/waits-here', link: '/p/waits-here-0123abcd/', state: 'running', busy: true, startedAt: '', lastActive: new Date(NOW - 2 * 60_000).toISOString(),
      attention: { waiting: 2, working: 1, failed: 0, items: [] } },
    { id: 'f', project: '/work/failed', link: '/p/failed-0123abcd/', state: 'running', busy: false, startedAt: '', lastActive: new Date(NOW - 2 * 60_000).toISOString(),
      attention: { waiting: 0, working: 0, failed: 1, items: [] } },
    { id: 'i', project: '/work/idle', link: '/p/idle-0123abcd/', state: 'running', busy: false, startedAt: '', lastActive: new Date(NOW - 5 * 60_000).toISOString(),
      attention: { waiting: 0, working: 0, failed: 0, items: [] } },
    { id: 'b', project: '/work/old-child', link: '/p/old-child-0123abcd/', state: 'running', busy: true, startedAt: '' },
    { id: 's', project: '/work/starting', link: '/p/starting-0123abcd/', state: 'starting', busy: false, startedAt: '' },
    { id: 'r', project: '/work/restarting', link: '/p/restarting-0123abcd/', state: 'restarting', busy: false, startedAt: '' },
    { id: 'e', project: '/work/crashed', link: '/p/crashed-0123abcd/', state: 'error', busy: false, startedAt: '', error: 'crashed' },
  ];

  await test('a session row wears its project tile and the tab-circle status marks', async () => {
    const m = await mount(stubApi(attentive));
    try {
      /**
       * @param {string} id
       * @returns {string[]} The marks on its tile.
       */
      const marks = (id) => [...row(m.root, id).querySelectorAll('.session-switcher-tile-wrap .session-switcher-badge')].map((b) => `${b.className.replace('session-switcher-badge ', '')}:${b.textContent}`);
      const want = {
        w: ['session-switcher-badge-waiting:2', 'session-switcher-badge-working:'],
        f: ['session-switcher-badge-failed:!'],
        i: [],
        b: ['session-switcher-badge-working:'],
        s: [], r: [],
        e: ['session-switcher-badge-failed:!'],
      };
      for (const [id, expected] of Object.entries(want)) {
        assert(JSON.stringify(marks(id)) === JSON.stringify(expected), `${id}: marks ${JSON.stringify(marks(id))}, want ${JSON.stringify(expected)}`);
      }
      for (const id of ['s', 'r']) {
        assert(!!row(m.root, id).querySelector('.session-switcher-tile-wrap juggler-spinner'), `${id}: no spinner on a session in its lifecycle`);
      }
      for (const id of ['w', 'f', 'i', 'b', 'e']) {
        assert(!row(m.root, id).querySelector('juggler-spinner'), `${id}: a spinner on a settled session`);
      }

      const tile = /** @type {HTMLElement} */ (row(m.root, 'w').querySelector('.session-switcher-tile'));
      assert(tile.textContent === 'WH', `tile initials ${JSON.stringify(tile.textContent)}, want WH`);
      assert(tile.style.getPropertyValue('--session-switcher-tint') === workspaceTint('/p/waits-here-0123abcd/'),
        `tile tint ${tile.style.getPropertyValue('--session-switcher-tint')}, want the link's workspace tint`);

      /** @type {Record<string, string[]>} */
      const lines = {
        w: ['2 waiting', 'working'],
        f: ['1 failed', 'idle'],
        i: ['idle'],
        b: ['working'],
        s: ['Starting…'],
      };
      for (const [id, expected] of Object.entries(lines)) {
        assert(JSON.stringify(parts(row(m.root, id))) === JSON.stringify(expected), `${id} status ${JSON.stringify(parts(row(m.root, id)))}, want ${JSON.stringify(expected)}`);
      }
    } finally {
      m.dispose();
    }

    await underPseudoLocale('machine-sessions-attention', async () => {
      const p = await mount(stubApi(attentive));
      try {
        const line = row(p.root, 'w').querySelector('.session-switcher-sub')?.textContent || '';
        assert(isPseudoLocalized(line), `the status line was not translated: ${JSON.stringify(line)}`);
      } finally {
        p.dispose();
      }
    });
  });

  // A recent project whose session ended with conversations waiting on the
  // user says so, in the yellow of waiting; the others are as they were.
  await test('a recent project says how many conversations were waiting when it closed', async () => {
    const api = stubApi([], ['/work/left-waiting', '/work/quiet']);
    api.recents = async () => ({ paths: ['/work/left-waiting', '/work/quiet'], links: {}, waiting: { '/work/left-waiting': 2 } });
    const m = await mount(api);
    try {
      const line = recentRow(m.root, '/work/left-waiting').querySelector('.session-switcher-sub');
      assert(line?.textContent === '? 2 conversations were waiting on you when it closed', `waiting line ${JSON.stringify(line?.textContent)}`);
      assert(!!line?.classList.contains('session-switcher-tone-waiting'), 'the waiting line is not in the yellow of waiting');
      const quiet = recentRow(m.root, '/work/quiet').querySelector('.session-switcher-sub');
      assert(!quiet, `a project with nothing waiting has no line under its name, got ${JSON.stringify(quiet?.textContent)}`);
    } finally {
      m.dispose();
    }
    await underPseudoLocale('machine-sessions-recent-waiting', async () => {
      const p = await mount(api);
      try {
        const text = p.root.querySelector('.session-switcher-sub.session-switcher-tone-waiting')?.textContent || '';
        assert(isPseudoLocalized(text), `the waiting line was not translated: ${JSON.stringify(text)}`);
      } finally {
        p.dispose();
      }
    });
  });

  // The control API reads the server's events stream with the page's token in
  // a header (an EventSource could carry it only in the address), however the
  // network cuts it into chunks, and keeps every field of the recents.
  await test('the control API follows the events stream and keeps what the recents carry', async () => {
    const snapshot = { sessions: [{ id: 'aaa', project: '/work/alpha', link: '/p/alpha-0123abcd/', state: 'running', busy: false, startedAt: '' }],
      recents: { paths: ['/work/old'], links: { '/work/old': '/p/old-0123abcd/' }, waiting: { '/work/old': 1 } } };
    const wire = `: keep-alive\n\nevent: sessions\ndata: ${JSON.stringify(snapshot)}\n\nevent: sessions\ndata: ${JSON.stringify({ ...snapshot, sessions: [] })}\n\n`;
    const cut = wire.indexOf('"project"');
    const chunks = [wire.slice(0, 5), wire.slice(5, cut), wire.slice(cut)];
    /** @type {any} */
    let asked = null;
    const api = createControlApi({
      token: 'tok',
      fetchImpl: async (input, init) => {
        asked = { input, init };
        if (String(input).endsWith('/recents')) {
          return /** @type {any} */ ({ ok: true, status: 200, text: async () => JSON.stringify(snapshot.recents) });
        }
        const body = new window.ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
            controller.close();
          },
        });
        return new window.Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    /** @type {any[]} */
    const got = [];
    await api.events((snap) => { got.push(snap); }, new AbortController().signal);
    assert(String(asked?.input) === '/api/server/events', `asked ${asked?.input}`);
    assert(asked?.init?.headers?.[TOKEN_HEADER] === 'tok', 'the stream was not asked for with the token');
    assert(asked?.init?.credentials === 'same-origin', `the stream was asked for with credentials '${asked?.init?.credentials}', want 'same-origin' (a signing-in proxy's)`);
    assert(got.length === 2, `${got.length} snapshots, want 2`);
    assert(got[0].sessions[0]?.id === 'aaa' && got[1].sessions.length === 0, `snapshots ${JSON.stringify(got)}`);
    assert(got[0].recents.waiting['/work/old'] === 1, `the stream's recents lost their waiting counts: ${JSON.stringify(got[0].recents)}`);

    const recents = await api.recents();
    assert(recents.waiting?.['/work/old'] === 1, `recents() lost the waiting counts: ${JSON.stringify(recents)}`);
  });

  // Behind a reverse proxy that mounts the machine server under a path, the
  // page is handed that path (config.base), and every control-API call and the
  // events stream are addressed under it; with none, at the root.
  await test('the control API is addressed under the base the page was served at', async () => {
    for (const base of ['', '/juggler']) {
      /** @type {string[]} */
      const asked = [];
      const api = createControlApi({
        token: 'tok',
        base,
        fetchImpl: async (input) => {
          asked.push(String(input));
          if (String(input).endsWith('/events')) {
            return new window.Response(new window.ReadableStream({ start(c) { c.close(); } }), { status: 200 });
          }
          return /** @type {any} */ ({ ok: true, status: 200, text: async () => '[]' });
        },
      });
      await api.listSessions();
      await api.events(() => {}, new AbortController().signal);
      const want = [`${base}/api/server/sessions`, `${base}/api/server/events`];
      assert(JSON.stringify(asked) === JSON.stringify(want), `under ${JSON.stringify(base)} asked ${JSON.stringify(asked)}, want ${JSON.stringify(want)}`);
    }
  });

  // With the events stream open, what it pushes is drawn at once, and the
  // page's poll stops asking for the sessions; while it is down, the poll asks
  // as it always has, and the page reconnects. Disposing the page closes it.
  await test('the page follows the events stream, and polls the sessions only while it is down', async () => {
    const api = withExposure(stubApi(sessions));
    let failing = true;
    /** @type {((snap: any) => void)|null} */
    let push = null;
    /** @type {AbortSignal|null} */
    let followed = null;
    api.events = async (/** @type {(snap: any) => void} */ onSnapshot, /** @type {AbortSignal} */ signal) => {
      api.calls.push(['events']);
      if (failing) throw new ControlApiError(0, 'Failed to fetch');
      push = onSnapshot;
      followed = signal;
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
    /** @type {(() => void)|null} */
    let wake = null;
    const sleep = () => new Promise((resolve) => { wake = () => resolve(undefined); });
    const count = (/** @type {string} */ kind) => api.calls.filter((c) => c[0] === kind).length;
    // The poll runs only while the page is shown, and a lane's offscreen
    // document reads as hidden: this one reads as shown while the test runs.
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    const m = await mount(api, { pollMs: 1, sleep, config: { token: 't', version: 'v1.2.3', host: 'studio', local: true } });
    try {
      await waitFor(() => count('events') >= 1 && !!wake, { description: 'a first try at the stream, and a wait to retry' });
      const listed = count('list');
      await waitFor(() => count('list') >= listed + 2, { description: 'the poll asking for the sessions while the stream is down' });

      failing = false;
      /** @type {() => void} */ (/** @type {unknown} */ (wake))();
      await waitFor(() => !!push, { description: 'the page reconnecting to the stream' });
      /** @type {(snap: any) => void} */ (/** @type {unknown} */ (push))({ sessions: sessions.slice(0, 1), recents: { paths: [], links: {}, waiting: {} } });
      await waitFor(() => keys(m.root, 's:').length === 1, { description: 'the pushed snapshot drawn' });

      const asked = count('list');
      const ticks = count('getLAN');
      await waitFor(() => count('getLAN') >= ticks + 3, { description: 'three more polls' });
      assert(count('list') === asked, `the poll asked for the sessions ${count('list') - asked} times with the stream open`);
    } finally {
      m.dispose();
      // Back to the Document prototype's own hidden.
      delete (/** @type {any} */ (document)).hidden;
    }
    assert(/** @type {AbortSignal|null} */ (followed)?.aborted === true, 'disposing the page left the stream open');
  });

  // The page asks for the list as it mounts, and until the first answer it
  // shows the app's spinner — never "no sessions", which it does not know yet.
  await test('the list shows the app\'s spinner until the first answer, which the page asks for itself', async () => {
    const api = stubApi(sessions);
    /** @type {(() => void)|null} */
    let release = null;
    const gate = new Promise((resolve) => { release = () => resolve(undefined); });
    const listed = api.listSessions;
    let asked = 0;
    api.listSessions = async () => { asked++; await gate; return listed(); };
    const root = document.createElement('div');
    document.body.appendChild(root);
    // No refresh from here and no polling: only the page itself can ask.
    const page = mountSessionsPage(root, { api, config: { token: 't' }, now: () => NOW, pollMs: 0 });
    try {
      const loading = /** @type {HTMLElement|null} */ (root.querySelector('.ms-sessions-loading'));
      assert(!!loading?.querySelector('juggler-spinner'), `no spinner while the list loads: ${root.innerHTML}`);
      assert(loading?.getAttribute('aria-busy') === 'true', 'the list does not say it is loading');
      assert(!root.querySelector('.session-switcher-row'), 'offered rows before it knew what there is');
      assert(asked === 1, `the page asked for the list ${asked} times as it mounted, want 1`);
      /** @type {() => void} */ (/** @type {unknown} */ (release))();
      await waitFor(() => keys(root, 's:').length === 4, { description: 'the first list' });
      assert(!root.querySelector('.ms-sessions-loading'), 'the loading spinner outlived the first list');
      assert(!root.querySelector('[aria-busy="true"]'), 'the page still says it is loading');
    } finally {
      page.dispose();
      root.remove();
    }

    // A first answer that fails says so, and claims nothing about the list.
    const down = stubApi([]);
    down.listSessions = async () => { throw new ControlApiError(0, 'Failed to fetch'); };
    const m = await mount(down);
    try {
      assert(!!m.root.querySelector('.ms-unreachable'), 'no word that the server is unreachable');
      assert(!!m.root.querySelector('.ms-sessions-loading juggler-spinner') && !m.root.querySelector('.session-switcher-row'),
        'an unanswered list was shown as empty');
    } finally {
      m.dispose();
    }

    await underPseudoLocale('machine-sessions-loading', async () => {
      const slow = stubApi([]);
      slow.listSessions = () => new Promise(() => {});
      const r = document.createElement('div');
      document.body.appendChild(r);
      const p = mountSessionsPage(r, { api: slow, config: { token: 't' }, now: () => NOW, pollMs: 0 });
      try {
        const label = r.querySelector('.ms-sessions-loading juggler-spinner')?.getAttribute('aria-label') || '';
        assert(isPseudoLocalized(label), `the loading label was not translated: ${JSON.stringify(label)}`);
      } finally {
        p.dispose();
        r.remove();
      }
    });
  });

  // A running session's row opens it: in this tab in a browser, or with ⌘ (Ctrl)
  // in a tab of its own. Its × does only its own thing, and a session between
  // lives opens nothing.
  await test('clicking a running session\'s row opens it in this tab, ⌘ in a new one; its × does not', async () => {
    const api = stubApi(sessions);
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate, openTab: nav.openTab });
    try {
      clickRow(row(m.root, 'aaa'));
      assert(JSON.stringify(nav.went) === '["/p/alpha-0123abcd/"]', `a row click went to ${JSON.stringify(nav.went)}`);

      nav.went.length = 0;
      clickRow(row(m.root, 'aaa'), { metaKey: true });
      assert(JSON.stringify(nav.tabs) === '["/p/alpha-0123abcd/"]' && nav.went.length === 0,
        `a ⌘-click opened ${JSON.stringify(nav.tabs)} in a tab and went to ${JSON.stringify(nav.went)}`);

      /** @type {HTMLButtonElement} */ (row(m.root, 'bbb').querySelector('.session-switcher-stop')).click();
      await nextTask();
      clickRow(row(m.root, 'ccc'));
      await nextTask();
      assert(nav.went.length === 0 && nav.tabs.length === 1, `the × or a restarting row also went to ${JSON.stringify(nav.went)}`);
      assert(!api.calls.some((c) => c[0] === 'open'), `a restarting row opened ${JSON.stringify(api.calls)}`);
    } finally {
      m.dispose();
    }
  });

  await test('in a desktop window clicking a running session\'s row shows it in that window', async () => {
    const host = stubHost();
    const nav = stubNavigate();
    const m = await mount(stubApi(sessions), { host, navigate: nav.navigate, openTab: nav.openTab });
    try {
      clickRow(row(m.root, 'aaa'));
      /** @type {HTMLButtonElement} */ (row(m.root, 'aaa').querySelector('.session-switcher-stop')).click();
      await nextTask();
      assert(JSON.stringify(host.attached) === '["aaa"]', `attached ${JSON.stringify(host.attached)}`);
      assert(JSON.stringify(host.attachedLinks) === '["/p/alpha-0123abcd/"]', `attached at ${JSON.stringify(host.attachedLinks)}`);
      assert(nav.went.length === 0 && nav.tabs.length === 0, `a desktop window went to ${JSON.stringify([...nav.went, ...nav.tabs])}`);
    } finally {
      m.dispose();
    }
  });

  await test('over a rendezvous link a session is opened through the link', async () => {
    const w = /** @type {any} */ (window);
    const had = Object.prototype.hasOwnProperty.call(w, '__jugglerStudio');
    const previous = w.__jugglerStudio;
    w.__jugglerStudio = { pageURL: (/** @type {string} */ path) => `/c/abcdefghijklmnop#${path}` };
    const nav = stubNavigate();
    const m = await mount(stubApi(sessions), { navigate: nav.navigate, openTab: nav.openTab });
    try {
      clickRow(row(m.root, 'aaa'));
      clickRow(row(m.root, 'aaa'), { ctrlKey: true });
      assert(JSON.stringify(nav.went) === '["/c/abcdefghijklmnop#/p/alpha-0123abcd/"]', `went to ${JSON.stringify(nav.went)}`);
      assert(JSON.stringify(nav.tabs) === '["/c/abcdefghijklmnop#/p/alpha-0123abcd/"]', `opened a tab at ${JSON.stringify(nav.tabs)}`);
    } finally {
      m.dispose();
      if (had) w.__jugglerStudio = previous; else delete w.__jugglerStudio;
    }
  });

  // The page's filter narrows the rows as typed; ↵ goes to the lit row, ⌘↵
  // to it in a tab of its own.
  await test('the filter finds a session, and ↵ goes to it in this tab, ⌘↵ in a new one', async () => {
    const nav = stubNavigate();
    const m = await mount(stubApi(sessions, ['/work/zeta']), { navigate: nav.navigate, openTab: nav.openTab });
    try {
      const input = /** @type {HTMLInputElement|null} */ (m.root.querySelector('.session-switcher-input'));
      assert(!!input && input.checkVisibility(), 'the page has no filter shown');
      /** @type {HTMLInputElement} */ (input).value = 'alph';
      input?.dispatchEvent(new Event('input'));
      assert(JSON.stringify(keys(m.root, 's:').concat(keys(m.root, 'r:'))) === '["s:aaa"]', `the filter left ${JSON.stringify(keys(m.root))}`);
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      assert(JSON.stringify(nav.went) === '["/p/alpha-0123abcd/"]', `↵ went to ${JSON.stringify(nav.went)}`);
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      assert(JSON.stringify(nav.tabs) === '["/p/alpha-0123abcd/"]', `⌘↵ opened ${JSON.stringify(nav.tabs)}`);
      /** @type {HTMLInputElement} */ (input).value = 'nothing-like-it';
      input?.dispatchEvent(new Event('input'));
      assert((m.root.querySelector('.session-switcher-empty')?.textContent || '').includes('nothing-like-it'), 'a filter that matches nothing does not say so');
    } finally {
      m.dispose();
    }
  });

  // The footer's ↵ and ⌘↵ hold wherever focus is on the page, not only in the
  // filter: the lit row — the keys', which a passing pointer leaves alone —
  // opens on ↵, and ↑↓ move from it.
  await test('with the filter unfocused, ↑↓ move and ↵ opens the lit row, ⌘↵ in a new tab', async () => {
    const nav = stubNavigate();
    const m = await mount(stubApi(sessions), { navigate: nav.navigate, openTab: nav.openTab });
    /**
     * @param {string} key
     * @param {object} [init]
     * @returns {KeyboardEvent} The keydown, dispatched at the page's body.
     */
    const onBody = (key, init = {}) => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      document.body.dispatchEvent(e);
      return e;
    };
    const lit = () => /** @type {HTMLElement|null} */ (m.root.querySelector('.session-switcher-row[aria-selected="true"]'))?.dataset.key;
    try {
      /** @type {HTMLElement|null} */ (document.activeElement)?.blur?.();
      assert(lit() === 's:aaa', `the page opened with ${lit()} lit`);
      for (const x of [10, 40]) {
        row(m.root, 'bbb').dispatchEvent(new MouseEvent('mousemove', { bubbles: true, screenX: x, screenY: 50 }));
      }
      assert(lit() === 's:aaa', `a passing pointer lit ${lit()}`);
      const enter = onBody('Enter');
      assert(enter.defaultPrevented, '↵ was left to the page');
      assert(JSON.stringify(nav.went) === '["/p/alpha-0123abcd/"]', `↵ went to ${JSON.stringify(nav.went)}`);
      const busy = () => !!m.root.querySelector('.ms-launch-busy')?.checkVisibility();
      assert(busy() && !row(m.root, 'aaa').checkVisibility(), 'the page was not its spinner the moment ↵ went to the session');
      // Back brings the page out of the browser's cache as the list again.
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      assert(!busy() && lit() === 's:aaa', `the page came back from the cache with ${lit()} lit, spinner ${busy()}`);
      onBody('Enter', { metaKey: true });
      assert(!busy(), 'a session opened in a tab of its own turned this one to its spinner');
      assert(JSON.stringify(nav.tabs) === '["/p/alpha-0123abcd/"]', `⌘↵ opened ${JSON.stringify(nav.tabs)}`);
      const down = onBody('ArrowDown');
      assert(down.defaultPrevented && lit() !== 's:aaa', `↓ left ${lit()} lit`);
      onBody('ArrowUp');
      assert(lit() === 's:aaa', `↑ came back to ${lit()}`);

      const button = document.createElement('button');
      m.root.append(button);
      button.focus();
      const onButton = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      button.dispatchEvent(onButton);
      assert(!onButton.defaultPrevented && nav.went.length === 1, 'a button with focus keeps its own ↵');
      button.remove();
    } finally {
      m.dispose();
    }
  });

  // Stopping a session with a turn running asks first, on its own row, and
  // Keep stops nothing; an idle one stops at once.
  await test('stopping a busy session asks first, inline, and Keep stops nothing', async () => {
    const api = stubApi(sessions);
    const m = await mount(api);
    try {
      /** @type {HTMLButtonElement} */ (row(m.root, 'bbb').querySelector('.session-switcher-stop')).click();
      await nextTask();
      const ask = row(m.root, 'bbb').querySelector('.session-switcher-confirm');
      assert(!!ask && (ask.textContent || '').includes('A turn is running'), `asked ${JSON.stringify(ask?.textContent)}`);
      assert(!api.calls.some((c) => c[0] === 'stop'), 'stopped a busy session before the user said yes');
      /** @type {HTMLButtonElement} */ (row(m.root, 'bbb').querySelector('[data-confirm="no"]')).click();
      await nextTask();
      assert(!row(m.root, 'bbb').querySelector('.session-switcher-confirm'), 'Keep left the question up');
      assert(!api.calls.some((c) => c[0] === 'stop'), 'stopped a busy session the user kept');

      /** @type {HTMLButtonElement} */ (row(m.root, 'bbb').querySelector('.session-switcher-stop')).click();
      await nextTask();
      /** @type {HTMLButtonElement} */ (row(m.root, 'bbb').querySelector('[data-confirm="yes"]')).click();
      await waitFor(() => api.calls.some((c) => c[0] === 'stop' && c[1] === 'bbb'), { description: 'the stop asked for' });
      assert(api.calls.some((c) => c[0] === 'stop' && c[1] === 'bbb'), 'did not stop after a yes');

      /** @type {HTMLButtonElement} */ (row(m.root, 'aaa').querySelector('.session-switcher-stop')).click();
      assert(!row(m.root, 'aaa').querySelector('.session-switcher-confirm'), 'asked before stopping an idle session');
      await waitFor(() => api.calls.some((c) => c[0] === 'stop' && c[1] === 'aaa'), { description: 'the stop asked for' });
      assert(api.calls.some((c) => c[0] === 'stop' && c[1] === 'aaa'), 'did not stop an idle session');
    } finally {
      m.dispose();
    }
  });

  await test('an errored session can be retried or dismissed', async () => {
    const api = stubApi(sessions);
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      clickRow(row(m.root, 'ddd'));
      await waitFor(() => api.calls.some((c) => c[0] === 'open' && c[1] === '/work/delta'), { description: 'the retry asked for' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/delta'), 'a click did not retry the project');
      // The row says Starting… while the retry runs, and has its × back after.
      await waitFor(() => !!row(m.root, 'ddd').querySelector('.session-switcher-stop'), { description: 'the retry settled' });
      /** @type {HTMLButtonElement} */ (row(m.root, 'ddd').querySelector('.session-switcher-stop')).click();
      await waitFor(() => api.calls.some((c) => c[0] === 'stop' && c[1] === 'ddd'), { description: 'the dismiss asked for' });
      assert(api.calls.some((c) => c[0] === 'stop' && c[1] === 'ddd'), '× did not dismiss the session');
    } finally {
      m.dispose();
    }
  });

  // In a browser Open folder… is a path field; a filter that is a path (~ or /)
  // is a row that opens it too.
  await test('a typed path opens a session and takes this tab to it', async () => {
    const api = stubApi([], ['/work/zeta']);
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      typePath(m.root, 'act:open', '  ~/code/new-thing  ');
      await waitFor(() => nav.went.length > 0, { description: 'the typed path opened' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '~/code/new-thing'), `opened ${JSON.stringify(api.calls)}`);
      assert(JSON.stringify(nav.went) === '["/p/new1-0123abcd/"]', `the tab went to ${JSON.stringify(nav.went)}`);

      const input = /** @type {HTMLInputElement} */ (m.root.querySelector('.session-switcher-input'));
      input.value = '~/code/other';
      input.dispatchEvent(new Event('input'));
      clickRow(actionRow(m.root, 'act:path'));
      await waitFor(() => api.calls.some((c) => c[0] === 'open' && c[1] === '~/code/other'), { description: "the filter's path opened" });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '~/code/other'), `the filter's path opened ${JSON.stringify(api.calls)}`);
    } finally {
      m.dispose();
    }
  });

  await test('a refused open says why, and goes nowhere', async () => {
    const api = stubApi([]);
    api.onOpen = async () => { throw new ControlApiError(400, 'project some/rel: give an absolute path, or one starting with ~/'); };
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      typePath(m.root, 'act:open', 'some/rel');
      await waitFor(() => !!m.root.querySelector('.ms-launch-error')?.textContent, { description: 'why it did not open' });
      const err = m.root.querySelector('.ms-launch-error');
      assert(!!err && (err.textContent || '').includes('absolute path'), `error shown: ${err?.textContent}`);
      assert(nav.went.length === 0, `a refused open went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  // Starting a session spawns a server, which takes a second or two: the
  // page turns to a spinner naming the project the moment it is asked, and
  // comes back, saying why, if the open fails.
  for (const where of ['a browser tab', 'a desktop window']) {
    await test(`in ${where} an open turns the page to a spinner at once, and a failure brings it back`, async () => {
      const api = stubApi(sessions, ['/work/zeta']);
      /** @type {(err: Error) => void} */
      let refuse = () => {};
      api.onOpen = () => new Promise((_, reject) => { refuse = reject; });
      const m = await mount(api, where === 'a desktop window' ? { host: stubHost() } : { navigate: stubNavigate().navigate });
      try {
        const main = /** @type {HTMLElement} */ (m.root.querySelector('.ms-main'));
        clickRow(recentRow(m.root, '/work/zeta'));
        const busy = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-launch-busy'));
        assert(!!busy && busy.checkVisibility(), 'clicking Open showed no spinner before the server answered');
        assert(!!busy?.querySelector('juggler-spinner'), 'the opening panel has no spinner');
        assert((busy?.textContent || '').includes('zeta'), `the opening panel does not name the project: ${JSON.stringify(busy?.textContent)}`);
        assert(!main.checkVisibility(), 'the page is still shown behind the spinner');
        refuse(new ControlApiError(500, 'spawn failed: no binary'));
        await waitFor(() => main.checkVisibility(), { description: 'the page back after the open failed' });
        assert(!busy?.checkVisibility(), 'the spinner is still shown after the open failed');
        assert((m.root.querySelector('.ms-launch-error')?.textContent || '').includes('spawn failed'), 'the failure does not say why');
      } finally {
        m.dispose();
      }
    });
  }

  // The page is shaped by what there is to show. A desktop window on this
  // computer with nothing open and nothing recent is a first run: the
  // wordmark and a welcome head the page, over the switcher — with nothing to
  // filter, only its ways of opening a folder — and the machine's ways in.
  await test('a first run in a desktop window is welcomed, over every way in', async () => {
    const api = withExposure(stubApi([]));
    const host = stubHost('/work/picked');
    const m = await mount(api, { host, config: { token: 't', version: 'v1.2.3', host: 'studio', local: true } });
    try {
      const shown = (/** @type {string} */ sel) => !!m.root.querySelector(sel)?.checkVisibility();
      assert(shown('.ms-welcome'), 'a first run in a desktop window is not welcomed');
      assert(shown('.ms-welcome-logo'), 'the welcome has no wordmark');
      assert(!m.root.querySelector('.ms-welcome h2'), 'the welcome has a heading under the wordmark');
      assert(!m.root.querySelector('.ms-welcome button'), 'the welcome has buttons of its own');
      assert(JSON.stringify(keys(m.root)) === '["act:open","act:new"]', `a first run offers ${JSON.stringify(keys(m.root))}`);
      assert(shown('.session-switcher-row[data-key="act:open"]'), 'Open folder… is not shown');
      assert(!shown('.session-switcher-input'), 'a first run shows a filter with nothing to filter');
      assert(shown('.ms-exposure'), 'the machine\'s ways in are not shown');
      assert(shown('.ms-drop-hint'), 'the window does not say a folder can be dropped on it');

      api.onOpen = async () => { throw new ControlApiError(500, 'spawn failed: no binary'); };
      clickRow(actionRow(m.root, 'act:open'));
      await waitFor(() => shown('.ms-launch-error'), { description: 'why the picked folder did not open' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/picked'), `Open folder… opened ${JSON.stringify(api.calls)}`);
      assert((m.root.querySelector('.ms-launch-error')?.textContent || '').includes('spawn failed'), 'the failure does not say why');
      assert(shown('.ms-welcome'), 'the welcome did not come back after the open failed');
    } finally {
      m.dispose();
    }
  });

  // A browser tab is a more knowing visitor's, and has no folder chooser: a
  // line saying nothing is open yet, then the ways of opening a folder.
  await test('a first run in a browser tab gets a line of introduction and the path field, not the welcome', async () => {
    const m = await mount(stubApi([]));
    try {
      const shown = (/** @type {string} */ sel) => !!m.root.querySelector(sel)?.checkVisibility();
      assert(!shown('.ms-welcome'), 'a browser tab is given the desktop welcome');
      assert(!shown('.ms-drop-hint'), 'a browser tab offers to take a dropped folder');
      assert(shown('.ms-intro') && (m.root.querySelector('.ms-intro')?.textContent || '').includes('studio'),
        `no introduction naming the machine: ${JSON.stringify(m.root.querySelector('.ms-intro')?.textContent)}`);
      assert(shown('.session-switcher-row[data-key="act:open"]') && shown('.session-switcher-row[data-key="act:new"]'), 'the ways of opening a folder are not shown');
      assert(!shown('.session-switcher-input'), 'a first run shows a filter with nothing to filter');
      clickRow(actionRow(m.root, 'act:open'));
      assert(shown('.session-switcher-row[data-key="act:open"] .session-switcher-field input'), 'Open folder… gives no path field');
    } finally {
      m.dispose();
    }
  });

  // With recent projects but nothing open, the recents lead, under the filter,
  // in a window and a tab alike.
  for (const where of ['a browser tab', 'a desktop window']) {
    await test(`in ${where} with nothing open the recent projects lead, and the welcome is not shown`, async () => {
      const m = await mount(stubApi([], ['/work/zeta']), where === 'a desktop window' ? { host: stubHost() } : {});
      try {
        const shown = (/** @type {string} */ sel) => !!m.root.querySelector(sel)?.checkVisibility();
        assert(!shown('.ms-welcome') && !shown('.ms-intro'), 'a returning user is welcomed');
        assert(shown('.session-switcher-input'), 'no filter over the recent projects');
        const headings = [...m.root.querySelectorAll('.menu-header')].map((h) => h.textContent || '');
        assert(JSON.stringify(headings) === '["Recent"]', `the page reads ${JSON.stringify(headings)}`);
        assert(JSON.stringify(keys(m.root)) === '["r:/work/zeta","act:open","act:new"]', `the rows are ${JSON.stringify(keys(m.root))}`);
      } finally {
        m.dispose();
      }
    });
  }

  // A distribution's panels (sdk/lib/page-panels.js): each in a section of its
  // own under the welcome and over the switcher, hidden while the first list
  // loads, told the page's shape as it changes, and taken down with the page.
  // One that throws costs only itself.
  await test('a registered panel renders in its own section, and is told the page\'s shape', async () => {
    /** @type {Array<(panel: any) => void>} */
    const deliver = [];
    let stopped = false;
    /** @type {string[]} */
    const told = [];
    let unmounted = 0;
    /** @type {any} */
    let lent = null;
    const panels = (/** @type {(panel: any) => void} */ fn) => {
      deliver.push(fn);
      fn({ id: 'broken', mount: () => { throw new Error('this panel is broken'); } });
      fn({
        id: 'import',
        mount: (/** @type {HTMLElement} */ container, /** @type {any} */ context) => {
          lent = context;
          container.append(Object.assign(document.createElement('p'), { className: 'test-panel-body', textContent: 'Import from elsewhere' }));
          return { layout: (/** @type {string} */ state) => { told.push(state); }, unmount: () => { unmounted++; } };
        },
      });
      fn({ id: 'footnote', place: 'foot', mount: (/** @type {HTMLElement} */ c) => { c.textContent = 'at the foot'; } });
      return () => { stopped = true; };
    };
    // Until the first list arrives, the page has nothing to show a panel by.
    let release = () => {};
    const api = stubApi([]);
    const list = api.listSessions;
    api.listSessions = () => new Promise((resolve) => { release = () => resolve(list()); });
    const root = document.createElement('div');
    document.body.append(root);
    const page = mountSessionsPage(root, { api, config: { token: 't', version: 'v1.2.3', host: 'studio' }, now: () => NOW, pollMs: 0, panels });
    try {
      const section = /** @type {HTMLElement|null} */ (root.querySelector('section.ms-panel[data-panel="import"]'));
      assert(!!section, 'the panel has no section');
      assert(!root.querySelector('[data-panel="broken"]'), 'a panel whose mount threw has a section');
      assert(!section?.checkVisibility(), 'a panel is shown before the first list');
      assert(told.length === 0, `a loading page told the panel ${JSON.stringify(told)}`);
      assert(lent?.api === api && lent?.config?.token === 't' && lent?.host === null, 'the panel was not lent the page\'s api, config and host');
      assert(['get', 'set', 'watch'].every((k) => typeof lent?.prefs?.[k] === 'function'), 'the panel was not lent its prefs');
      assert(lent?.prefs?.get('never-set', 'fallback') === 'fallback', 'a pref never set does not read as its fallback');

      release();
      await waitFor(() => !!section?.checkVisibility(), { description: 'the panel shown once the list arrives' });
      assert(JSON.stringify(told) === '["first-run"]', `a first run told the panel ${JSON.stringify(told)}`);
      assert(section?.querySelector('.test-panel-body')?.textContent === 'Import from elsewhere', 'the panel did not build into its section');
      const parts = [...(section?.parentElement?.children || [])];
      const at = (/** @type {string} */ sel) => parts.findIndex((p) => p.matches(sel));
      assert(at('.ms-intro') < at('.ms-panel') && at('.ms-panel') < at('.ms-switcher'),
        `the panel is not between the introduction and the switcher: ${parts.map((p) => p.className).join(' | ')}`);
      assert(at('.ms-switcher') < at('[data-panel="footnote"]'),
        `a foot panel is not under the switcher: ${parts.map((p) => p.className).join(' | ')}`);

      // A panel's dialog: the app's chrome, named by its title, closed by its
      // close button or by close(), each telling onClose once.
      let closes = 0;
      const dialog = lent.dialog({ title: 'Bring them over', className: 'test-dialog', onClose: () => { closes++; } });
      const card = /** @type {HTMLElement|null} */ (document.querySelector('.ms-dialog.test-dialog'));
      assert(card?.getAttribute('role') === 'dialog' && card.getAttribute('aria-modal') === 'true', 'the panel\'s dialog is not a modal dialog');
      const titleId = card?.getAttribute('aria-labelledby') || '';
      assert(!!titleId && document.getElementById(titleId)?.textContent === 'Bring them over', 'the dialog is not named by its title');
      assert(!!dialog.body && card?.contains(dialog.body) && card.contains(dialog.footer), 'the dialog lent no body or footer in its card');
      /** @type {HTMLElement|null} */ (card?.querySelector('.ms-dialog-close'))?.click();
      assert(!document.querySelector('.ms-dialog') && dialog.closed && closes === 1, `the close button left the dialog up, or told onClose ${closes} times`);
      dialog.close();
      assert(closes === 1, 'closing a closed dialog told onClose again');
      const second = lent.dialog({ title: 'Again', onClose: () => { closes++; } });
      second.close();
      assert(!document.querySelector('.ms-dialog') && closes === 2, 'close() left the dialog up, or did not tell onClose');

      api.listSessions = list;
      api.sessions = [{ id: 's1', project: '/work/alpha', link: '/p/s1-0123abcd/', state: 'running', busy: false, startedAt: '' }];
      await page.refresh();
      assert(JSON.stringify(told) === '["first-run","listing"]', `a listing told the panel ${JSON.stringify(told)}`);
      assert(!!section?.checkVisibility(), 'a listing hides the panel');
      await page.refresh();
      assert(told.length === 2, `the panel was told the same shape twice: ${JSON.stringify(told)}`);

      // A panel registered after the page mounted joins it.
      deliver[0]({ id: 'late', mount: (/** @type {HTMLElement} */ c) => { c.textContent = 'late'; } });
      assert(root.querySelector('[data-panel="late"]')?.textContent === 'late', 'a panel registered after the page mounted is not shown');
    } finally {
      page.dispose();
      root.remove();
    }
    assert(stopped, 'the page went on watching for panels after it was taken down');
    assert(unmounted === 1, `the panel was unmounted ${unmounted} times`);
  });

  await test('a page framing another server mounts no panels', async () => {
    let asked = false;
    const m = await mount(stubApi([]), {
      host: stubHost(),
      framed: { server: 'http://10.0.0.9:3939', frameCtl: 'http://127.0.0.1:5555/c' },
      panels: () => { asked = true; return () => {}; },
    });
    try {
      assert(!asked && !m.root.querySelector('.ms-panel'), 'a page framing another server mounted panels');
    } finally {
      m.dispose();
    }
  });

  await test('a refusal the server sent a message for is read with it', async () => {
    const message = { key: 'project {path}: give an absolute path, or one starting with ~/', params: { path: 'some/rel' } };
    const api = createControlApi({
      token: 't',
      fetchImpl: async () => /** @type {any} */ ({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify({ error: 'project some/rel: give an absolute path, or one starting with ~/', message }),
      }),
    });
    /** @type {any} */
    let thrown = null;
    try {
      await api.openSession('some/rel');
    } catch (err) {
      thrown = err;
    }
    assert(thrown instanceof ControlApiError && thrown.status === 400, `threw ${thrown}`);
    assert(thrown.message === 'project some/rel: give an absolute path, or one starting with ~/', `message ${thrown.message}`);
    assert(thrown.serverMessage?.key === message.key, `serverMessage ${JSON.stringify(thrown.serverMessage)}`);
  });

  // The page shows a refusal in the viewer's language when the server sent a
  // message for it; the stand-in catalogue plays the part of the server's.
  await test('under en-XA a refused open says why in the pseudo-locale', async () => {
    const template = 'Stand-in refusal for {path}.';
    const api = stubApi([]);
    api.onOpen = async () => {
      // A path with no letters, so the parameter, which is data, cannot read as English.
      throw new ControlApiError(400, 'Stand-in refusal for 1/2.', { key: template, params: { path: '1/2' } });
    };
    await underPseudoLocale('machine-sessions-messages', async () => {
      const nav = stubNavigate();
      const m = await mount(api, { navigate: nav.navigate });
      try {
        typePath(m.root, 'act:open', '1/2');
        await waitFor(() => !!m.root.querySelector('.ms-launch-error')?.textContent, { description: 'why it did not open' });
        const shown = m.root.querySelector('.ms-launch-error')?.textContent || '';
        assert(isPseudoLocalized(shown), `the refusal was not translated: ${JSON.stringify(shown)}`);
        assert(shown.includes('1/2'), `the refusal lost its path: ${JSON.stringify(shown)}`);
      } finally {
        m.dispose();
      }
    }, { 'machine-sessions-stub': [template] });
  });

  /**
   * Give a stand-in control API a relaunch, which a quiet ask refuses while
   * `running` says work runs, and an events stream the test pushes snapshots
   * down (`push`).
   * @param {any} api - From stubApi.
   * @param {{conversations: number, tasks: number, named?: {name: string, project: string}[]}|null} running - The work running.
   * @param {{key: string, params?: Record<string, unknown>}|null} [prompt] - The question the refusal asks it in.
   * @returns {any} The same stand-in.
   */
  function withRelaunch(api, running, prompt = null) {
    api.relaunch = async (/** @type {{quiet?: boolean}} */ o = {}) => {
      api.calls.push(['relaunch', o.quiet === true]);
      if (o.quiet && running) {
        throw new ControlApiError(409, 'the Juggler server is in use, so it was not relaunched', null, { error: 'in use', running, prompt });
      }
    };
    api.push = null;
    api.events = async (/** @type {(snap: any) => void} */ onSnapshot, /** @type {AbortSignal} */ signal) => {
      api.push = onSnapshot;
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
    return api;
  }

  const local = { token: 't', version: 'v1.2.3', host: 'studio', local: true };
  const banner = (/** @type {Element} */ root) => root.querySelector('.ms-banner-slot')?.textContent || '';

  // A build installed in the server's place is said at the top of the page,
  // with Relaunch server; a server with work running says what a relaunch
  // stops, and relaunches only once the user agrees.
  await test('another build installed is said, and relaunched once the user agrees to what it stops', async () => {
    // The refusal carries the question in the server's words
    // (machineserver.BusyWork.Prompt), naming each task and its project.
    const api = withRelaunch(stubApi(sessions), { conversations: 1, tasks: 1, named: [{ name: 'dev server', project: '/work/web' }] }, {
      key: '{conversations, plural, one {A conversation is still working} other {# conversations are still working}} and {tasks, plural, one {a task is running} other {# tasks are running}}. Relaunching will stop them all.\n\n{list}',
      params: { conversations: 1, tasks: 1, list: '• dev server — web' },
    });
    const m = await mount(api, { config: local });
    try {
      await waitFor(() => !!api.push, { description: 'the events stream followed' });
      api.push({ sessions, recents: { paths: [], links: {}, waiting: {} }, installedBuild: 'v9.9.9' });
      await waitFor(() => banner(m.root).includes('v9.9.9'), { description: 'the build installed said' });
      const go = /** @type {HTMLButtonElement|null} */ (m.root.querySelector('.ms-relaunch-go'));
      assert(!!go, 'no Relaunch server on the banner');
      go?.click();
      await waitFor(() => !!m.root.querySelector('.ms-relaunch-anyway'), { description: 'what a relaunch stops, asked about' });
      assert(banner(m.root).includes('A conversation is still working') && banner(m.root).includes('• dev server — web'), `the ask says ${JSON.stringify(banner(m.root))}`);
      assert(JSON.stringify(api.calls.filter((c) => c[0] === 'relaunch')) === '[["relaunch",true]]', `relaunches asked ${JSON.stringify(api.calls)}`);
      /** @type {HTMLButtonElement} */ (m.root.querySelector('.ms-relaunch-anyway')).click();
      await waitFor(() => api.calls.some((c) => c[0] === 'relaunch' && c[1] === false), { description: 'the relaunch, whatever runs' });
      await waitFor(() => banner(m.root).includes('Relaunching'), { description: 'the page says the server is relaunching' });
    } finally {
      m.dispose();
    }
  });

  // A viewer off this machine is offered the relaunch as one on it is.
  await test('a viewer off this machine is offered the relaunch too', async () => {
    const api = withRelaunch(stubApi(sessions), null);
    const m = await mount(api);
    try {
      await waitFor(() => !!api.push, { description: 'the events stream followed' });
      api.push({ sessions, recents: { paths: [], links: {}, waiting: {} }, installedBuild: 'v9.9.9' });
      await waitFor(() => banner(m.root).includes('v9.9.9'), { description: 'the build installed said' });
      const go = /** @type {HTMLButtonElement|null} */ (m.root.querySelector('.ms-relaunch-go'));
      assert(!!go, 'a viewer off this machine was not offered Relaunch server');
      go?.click();
      await waitFor(() => api.calls.some((c) => c[0] === 'relaunch'), { description: 'the relaunch asked for' });
    } finally {
      m.dispose();
    }
  });

  const needing = {
    id: 'eee', project: '/work/epsilon', link: '/p/epsilon-0123abcd/', state: 'error', busy: false, startedAt: '', relaunchNeeded: true,
    error: 'Another build of Juggler is installed in place of the one this server runs. Relaunch the Juggler server to open sessions.',
    message: { key: 'Another build of Juggler is installed in place of the one this server runs. Relaunch the Juggler server to open sessions.' },
  };

  // A session that failed for the build installed is opened again only by a
  // relaunch, which its row offers instead of a retry that fails the same way.
  await test('a session that needs a relaunch offers it, not a retry', async () => {
    const api = withRelaunch(stubApi([needing]), null);
    const m = await mount(api, { config: local });
    try {
      assert(parts(row(m.root, 'eee')).some((p) => p.includes('to relaunch')), `the row says ${JSON.stringify(parts(row(m.root, 'eee')))}`);
      clickRow(row(m.root, 'eee'));
      await waitFor(() => api.calls.some((c) => c[0] === 'relaunch'), { description: 'the relaunch asked for' });
      assert(!api.calls.some((c) => c[0] === 'open'), `the project was opened again: ${JSON.stringify(api.calls)}`);
      await waitFor(() => banner(m.root).includes('Relaunching'), { description: 'the page says the server is relaunching' });
    } finally {
      m.dispose();
    }
  });

  // The server ends the stream saying it relaunches: the page says so, keeps
  // saying it while the server is down, and loads again once the server that
  // replaced it answers — which, minting a new token, refuses this page's.
  await test('a relaunching server is waited for, and the page loads again from the one that replaced it', async () => {
    const api = stubApi(sessions);
    let tries = 0;
    api.events = async (/** @type {(snap: any) => void} */ onSnapshot) => {
      tries++;
      if (tries === 1) {
        onSnapshot({ sessions, recents: { paths: [], links: {}, waiting: {} } });
        return 'relaunching';
      }
      if (tries === 2) throw new ControlApiError(0, 'Failed to fetch');
      throw new ControlApiError(401, 'Unauthorized');
    };
    /** @type {(() => void)|null} */
    let wake = null;
    const sleep = () => new Promise((resolve) => { wake = () => resolve(undefined); });
    let reloads = 0;
    const m = await mount(api, { sleep, reload: () => { reloads++; } });
    try {
      await waitFor(() => tries === 1 && !!wake, { description: 'the stream ended for the relaunch' });
      assert(banner(m.root).includes('Relaunching'), `the banner says ${JSON.stringify(banner(m.root))}`);
      /** @type {() => void} */ (/** @type {unknown} */ (wake))();
      await waitFor(() => tries === 2, { description: 'a try while the server is down' });
      await nextTask();
      assert(banner(m.root).includes('Relaunching') && !banner(m.root).includes('Can’t reach'), `while it is down the banner says ${JSON.stringify(banner(m.root))}`);
      assert(reloads === 0, 'the page loaded again before the new server answered');
      /** @type {() => void} */ (/** @type {unknown} */ (wake))();
      await waitFor(() => reloads === 1, { description: 'the page loaded again from the new server' });
    } finally {
      m.dispose();
    }
  });

  // A refused open's record says whether only a relaunch opens it.
  await test('a refused open says when only a relaunch opens it', async () => {
    const api = createControlApi({
      token: 't',
      fetchImpl: async () => /** @type {any} */ ({ ok: false, status: 502, statusText: 'Bad Gateway', text: async () => JSON.stringify(needing) }),
    });
    /** @type {any} */
    let thrown = null;
    try {
      await api.openSession('/work/epsilon');
    } catch (err) {
      thrown = err;
    }
    assert(thrown instanceof ControlApiError && thrown.relaunchNeeded, `threw ${thrown}, relaunchNeeded ${thrown?.relaunchNeeded}`);
    assert(thrown.serverMessage?.key === needing.message.key, `serverMessage ${JSON.stringify(thrown.serverMessage)}`);
  });

  await test('under en-XA the relaunch offer and its session speak the pseudo-locale', async () => {
    await underPseudoLocale('machine-sessions-relaunch', async () => {
      const api = withRelaunch(stubApi([needing]), null);
      const m = await mount(api, { config: local });
      try {
        await waitFor(() => !!api.push, { description: 'the events stream followed' });
        api.push({ sessions: [needing], recents: { paths: [], links: {}, waiting: {} }, installedBuild: '9.9' });
        await waitFor(() => banner(m.root).includes('9.9'), { description: 'the build installed said' });
        const notice = m.root.querySelector('.ms-relaunch-text')?.textContent || '';
        assert(isPseudoLocalized(notice), `the banner is not translated: ${JSON.stringify(notice)}`);
        const status = parts(row(m.root, 'eee'))[0] || '';
        assert(isPseudoLocalized(status), `the session's failure is not translated: ${JSON.stringify(status)}`);
      } finally {
        m.dispose();
      }
    });
  });

  await test('recent projects open a session', async () => {
    const api = stubApi(sessions, ['/work/zeta']);
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      clickRow(recentRow(m.root, '/work/zeta'));
      await waitFor(() => nav.went.length > 0, { description: 'the recent project opened' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/zeta'), 'a recent project did not open');
      assert(JSON.stringify(nav.went) === '["/p/new1-0123abcd/"]', `the tab went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  // Every session the page lists is under Open — running, restarting or
  // failed — so a recent project with one is not offered twice. It comes back
  // to Recent once its session is gone.
  await test('a project listed under Open is left out of Recent until its session goes', async () => {
    const api = stubApi(sessions, ['/work/alpha', '/work/gamma', '/work/delta', '/work/zeta', '/work/beta']);
    const m = await mount(api);
    try {
      const listed = keys(m.root, 'r:');
      assert(JSON.stringify(listed) === '["r:/work/zeta"]', `Recent lists ${JSON.stringify(listed)}, want only /work/zeta`);
      api.sessions = sessions.filter((s) => s.id !== 'aaa');
      await m.page.refresh();
      const after = keys(m.root, 'r:');
      assert(JSON.stringify(after) === '["r:/work/alpha","r:/work/zeta"]', `once alpha stopped Recent lists ${JSON.stringify(after)}`);
    } finally {
      m.dispose();
    }
  });

  // A click fires only when the press and the release land on the same
  // element, so a redraw that rebuilds a row between them swallows the
  // click: each poll, and the refresh when the window comes forward, would
  // cost a click. A redraw with the same sessions and recents keeps their rows.
  await test('a redraw with the same recents keeps their rows', async () => {
    const api = stubApi(sessions.slice(0, 1), ['/work/zeta', '/work/eta'], { '/work/zeta': '/p/zeta-0123abcd/' });
    const m = await mount(api);
    try {
      const rows = () => [...m.root.querySelectorAll('.session-switcher-row')];
      const before = rows();
      assert(before.length === 5, `${before.length} rows, want 5`);
      await m.page.refresh();
      const after = rows();
      assert(after.length === 5 && after.every((o, i) => o === before[i]), 'a redraw with nothing changed rebuilt the rows');
      api.sessions = [{ id: 'zzz', project: '/work/zeta', link: '/p/zzz-0123abcd/', state: 'running', busy: false, startedAt: '' }];
      await m.page.refresh();
      assert(JSON.stringify(keys(m.root, 'r:')) === '["r:/work/eta"]', `with zeta running Recent lists ${JSON.stringify(keys(m.root, 'r:'))}`);
    } finally {
      m.dispose();
    }
  });

  // The yellow notice's Reload button is drawn in the notice's own ink, not the
  // page's: the page's text colour is near-white in the dark theme, and on the
  // notice's yellow it cannot be read. Measured on the page's own stylesheets
  // and each theme's tokens, in a frame of its own.
  await test('the notice\'s button reads on the notice in both themes', async () => {
    /**
     * @param {string} css - A computed colour.
     * @returns {number[]} Its r, g, b, a.
     */
    const rgba = (css) => {
      const n = (css.match(/[\d.]+/g) || []).map(Number);
      return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1];
    };
    /**
     * @param {number[]} c - r, g, b.
     * @returns {number} Its relative luminance (WCAG).
     */
    const lum = (c) => {
      const [r, g, b] = c.slice(0, 3).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const theme of ['dark', 'light']) {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:absolute;left:-10000px;width:40rem;height:10rem;border:0';
      document.body.appendChild(frame);
      try {
        const doc = /** @type {Document} */ (frame.contentDocument);
        const win = /** @type {Window & typeof globalThis} */ (/** @type {unknown} */ (frame.contentWindow));
        const sheets = await Promise.all(['../../css/tokens/scale.css', `../../css/tokens/theme-${theme}.css`, '../../machine/sessions.css'].map(async (rel) => {
          const resp = await fetch(new URL(rel, import.meta.url));
          assert(resp.ok, `${rel}: ${resp.status}`);
          const sheet = new win.CSSStyleSheet();
          sheet.replaceSync(await resp.text());
          return sheet;
        }));
        doc.adoptedStyleSheets = sheets;
        doc.documentElement.dataset.theme = theme;
        doc.body.innerHTML = '<div class="ms-unreachable"><span>This page belongs to a Juggler server that has since restarted.</span>'
          + '<button class="btn btn-sm btn-secondary">Reload</button></div>';
        const notice = rgba(win.getComputedStyle(/** @type {Element} */ (doc.querySelector('.ms-unreachable'))).backgroundColor);
        const style = win.getComputedStyle(/** @type {Element} */ (doc.querySelector('button')));
        const own = rgba(style.backgroundColor);
        const behind = own[3] === 0 ? notice : own;
        const [hi, lo] = [lum(rgba(style.color)), lum(behind)].sort((a, b) => b - a);
        const ratio = (hi + 0.05) / (lo + 0.05);
        assert(ratio >= 4.5, `${theme}: the Reload button is ${style.color} on ${style.backgroundColor === 'rgba(0, 0, 0, 0)' ? 'the notice' : style.backgroundColor} — contrast ${ratio.toFixed(2)}, want at least 4.5`);
      } finally {
        frame.remove();
      }
    }
  });

  // In a browser New folder… is a path field: the folder is made at that path,
  // a bare name in the home folder, then opened.
  await test('a new folder is made, then opened in this tab', async () => {
    const api = stubApi([]);
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      typePath(m.root, 'act:new', ' /work/fresh ');
      await waitFor(() => nav.went.length > 0, { description: 'the new folder opened' });
      const asked = api.calls.filter((c) => c[0] === 'folder' || c[0] === 'open');
      assert(JSON.stringify(asked) === JSON.stringify([['folder', '/work', 'fresh'], ['open', '/work/fresh']]),
        `calls ${JSON.stringify(asked)}`);
      assert(JSON.stringify(nav.went) === '["/p/new1-0123abcd/"]', `the tab went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
    const home = stubApi([]);
    const n = await mount(home, { navigate: stubNavigate().navigate });
    try {
      typePath(n.root, 'act:new', 'scratch');
      await waitFor(() => home.calls.some((c) => c[0] === 'open'), { description: 'the bare name opened' });
      const bare = home.calls.filter((c) => c[0] === 'folder' || c[0] === 'open');
      assert(JSON.stringify(bare) === JSON.stringify([['folder', '~', 'scratch'], ['open', '~/scratch']]),
        `a bare name made ${JSON.stringify(bare)}`);
    } finally {
      n.dispose();
    }
  });

  await test('a refused new folder says why and opens nothing', async () => {
    const api = stubApi([]);
    api.onCreateFolder = async () => { throw new ControlApiError(409, 'there is already something called fresh in /work'); };
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate });
    try {
      typePath(m.root, 'act:new', '/work/fresh');
      await waitFor(() => !!m.root.querySelector('.ms-launch-error')?.textContent, { description: 'why it did not open' });
      const err = m.root.querySelector('.ms-launch-error');
      assert(!!err && !(/** @type {HTMLElement} */ (err)).hidden && (err.textContent || '').includes('already something called fresh'),
        `error shown: ${err?.textContent}`);
      assert(!api.calls.some((c) => c[0] === 'open'), 'a folder that was not made was opened');
      assert(nav.went.length === 0, `a refused folder went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  // The desktop app's folder chooser can make a folder itself, so New folder…
  // is the chooser, and what it picks opens in the window.
  await test('in a desktop window New folder… is the folder chooser, and opens in that window', async () => {
    const api = stubApi([]);
    const nav = stubNavigate();
    const host = stubHost('/picked/fresh');
    const m = await mount(api, { navigate: nav.navigate, host });
    try {
      clickRow(actionRow(m.root, 'act:new'));
      await waitFor(() => host.attached.length > 0, { description: 'the picked folder shown in the window' });
      assert(!m.root.querySelector('.session-switcher-field'), 'a desktop window asks for a typed path');
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/picked/fresh'), `calls ${JSON.stringify(api.calls)}`);
      assert(host.attached.length === 1 && host.attached[0] === 'new1', `attached ${JSON.stringify(host.attached)}`);
      assert(nav.went.length === 0, `a desktop window went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  await test('a server it cannot reach is said so, and the list is kept', async () => {
    const api = stubApi(sessions);
    const m = await mount(api);
    try {
      api.listSessions = async () => { throw new ControlApiError(0, 'Failed to fetch'); };
      await m.page.refresh();
      assert(!!m.root.querySelector('.ms-unreachable'), 'no word that the server is unreachable');
      assert(keys(m.root, 's:').length === 4, 'the last known list was dropped');
      api.listSessions = async () => sessions;
      await m.page.refresh();
      assert(!m.root.querySelector('.ms-unreachable'), 'the unreachable notice stayed after the server answered');
    } finally {
      m.dispose();
    }
  });

  /**
   * Mount the page as a viewer on this machine sees it.
   * @param {any} api
   * @returns {Promise<{root: HTMLElement, page: any, dispose: () => void}>} The mounted page.
   */
  const mountLocal = (api) => mount(api, { config: { token: 't', version: 'v1.2.3', host: 'studio', local: true } });

  /**
   * The button in scope with the given text.
   * @param {Element|null} scope
   * @param {string} label
   * @returns {HTMLButtonElement|undefined} The button.
   */
  const buttonIn = (scope, label) => /** @type {HTMLButtonElement|undefined} */ (
    [...(scope?.querySelectorAll('button') || [])].find((b) => b.textContent === label));

  // LAN access and tunnels are the machine's, so the sessions page is where
  // they are switched for the whole machine, as a session's Settings →
  // Connectivity switches them: the same rows, Start and Stop, addresses and
  // checkboxes, drawn by the same code.
  await test('on this machine the page switches LAN access, with a line for each address', async () => {
    const api = withExposure(stubApi([]));
    const m = await mountLocal(api);
    try {
      const section = m.root.querySelector('.ms-exposure');
      assert(!!section, 'no LAN and tunnel section on this machine');
      const start = buttonIn(section, 'Start LAN access');
      assert(!!start, 'no Start LAN access');
      assert(!section?.querySelector('.connectivity-address'), 'addresses shown while LAN access is off');
      assert((section?.textContent || '').includes('pairs once with a code') && (section?.textContent || '').includes('not encrypted'),
        'LAN access does not say that each device pairs, and that the network is not encrypted');
      /** @type {HTMLButtonElement} */ (start).click();
      await m.page.pending;
      assert(api.calls.some((c) => c[0] === 'setLAN' && c[1] === true), 'Start did not turn LAN access on');
      const lines = [...(section?.querySelectorAll('.connectivity-address') || [])];
      assert(lines.length === 2, `${lines.length} address lines, want one per address`);
      const link = /** @type {HTMLAnchorElement|null} */ (lines[0].querySelector('a.connectivity-address-link'));
      assert(link?.getAttribute('href') === 'http://192.168.1.4:3939/' && link.target === '_blank', `address link ${link?.getAttribute('href')}`);
      assert(lines[0].querySelector('.connectivity-qr svg')?.getAttribute('viewBox') === '0 0 21 21' && !!lines[0].querySelector('.copy-button'),
        'an address lacks its QR or copy button');
      const stop = buttonIn(section, 'Stop LAN access');
      assert(!!stop, 'no Stop once LAN access is on');
      /** @type {HTMLButtonElement} */ (stop).click();
      await m.page.pending;
      assert(api.calls.at(-1)?.[0] === 'setLAN' && api.calls.at(-1)?.[1] === false, 'Stop did not turn it off');
      assert(!section?.querySelector('.connectivity-address'), 'the addresses outlived LAN access');
    } finally {
      m.dispose();
    }
  });

  await test('on this machine each tunnel mode can be started, and the open one shows its link and Stop', async () => {
    const api = withExposure(stubApi([]));
    const m = await mountLocal(api);
    try {
      const section = m.root.querySelector('.ms-exposure');
      const text = section?.textContent || '';
      for (const want of ['Direct P2P', 'Cloudflare Tunnel relay', 'Install the other thing.']) {
        assert(text.includes(want), `the tunnel rows lack "${want}"`);
      }
      /** @type {HTMLButtonElement} */ (buttonIn(section, 'Start relay')).click();
      await m.page.pending;
      assert(api.calls.some((c) => c[0] === 'setTunnel' && c[1] === 'cloudflared'), 'Start relay did not open the relay');
      const address = section?.querySelector('.connectivity-address');
      assert(address?.querySelector('a')?.getAttribute('href') === 'https://quiet-fox.trycloudflare.com/', 'no link for the open tunnel');
      assert((section?.textContent || '').includes('Traffic is relayed through Cloudflare.'), 'no relay note');
      assert(!buttonIn(section, 'Start Direct P2P'), 'another mode offers Start while a tunnel is open');
      /** @type {HTMLButtonElement} */ (buttonIn(section, 'Stop Cloudflare Tunnel relay')).click();
      await m.page.pending;
      assert(api.calls.at(-1)?.[0] === 'setTunnel' && api.calls.at(-1)?.[1] === '', 'Stop did not close the tunnel');
      assert(!section?.querySelector('.connectivity-address'), 'the link outlived the tunnel');
    } finally {
      m.dispose();
    }
  });

  await test('on this machine what opens whenever Juggler starts is shown and saved, one tunnel at most', async () => {
    const api = withExposure(stubApi([]));
    api.launch = { lanOnLaunch: false, wanOnLaunch: 'cloudflared' };
    const m = await mountLocal(api);
    try {
      /** @type {(which: string) => HTMLInputElement|null} */
      const box = (which) => /** @type {HTMLInputElement|null} */ (m.root.querySelector(which === 'lan'
        ? '.ms-exposure .connectivity-launch input:not([data-mode])'
        : `.ms-exposure .connectivity-launch input[data-mode="${which}"]`));
      for (const [which, want] of /** @type {[string, boolean][]} */ ([['lan', false], ['p2p', false], ['cloudflared', true], ['other', false]])) {
        assert(box(which)?.checked === want, `${which} start-with-Juggler box is ${box(which)?.checked}, want ${want}`);
      }
      /** @type {HTMLInputElement} */ (box('lan')).click();
      await m.page.pending;
      assert(JSON.stringify(api.calls.at(-1)) === '["setLaunch",{"lanOnLaunch":true}]', `LAN box sent ${JSON.stringify(api.calls.at(-1))}`);
      /** @type {HTMLInputElement} */ (box('p2p')).click();
      await m.page.pending;
      assert(JSON.stringify(api.calls.at(-1)) === '["setLaunch",{"wanOnLaunch":"p2p"}]', `p2p box sent ${JSON.stringify(api.calls.at(-1))}`);
      assert(!!box('p2p')?.checked && !box('cloudflared')?.checked && !!box('lan')?.checked, 'the boxes do not show what was saved');

      // Saved from a session meanwhile: the next refresh shows it.
      api.launch = { lanOnLaunch: false, wanOnLaunch: '' };
      await m.page.refresh();
      assert(!box('lan')?.checked && !box('p2p')?.checked, 'a change saved elsewhere is not shown');

      api.refuse = 'setLaunch';
      /** @type {HTMLInputElement} */ (box('lan')).click();
      await m.page.pending;
      assert(!box('lan')?.checked, 'the box stayed ticked after the save failed');
      const err = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-exposure .connectivity-error:not([hidden])'));
      assert((err?.textContent || '').includes('could not be saved'), `no word that it was not saved: ${err?.textContent}`);
    } finally {
      m.dispose();
    }
  });

  await test('on this machine the page says whether the app or a terminal started the server', async () => {
    const api = withExposure(stubApi([]));
    api.server = { status: 'ok', pid: 4242, addr: '127.0.0.1:3939', appStarted: false };
    const m = await mountLocal(api);
    try {
      /** @returns {string} What the server's row says. */
      const said = () => m.root.querySelector('.ms-exposure .connectivity-server')?.textContent || '';
      assert(said().includes('from a terminal') && said().includes('4242') && said().includes('127.0.0.1:3939'),
        `a terminal's server: ${JSON.stringify(said())}`);
      api.server = { status: 'ok', pid: 77, addr: '127.0.0.1:3939', appStarted: true };
      await m.page.refresh();
      assert(said().includes('Juggler app') && !said().includes('terminal') && said().includes('77'),
        `the app's server: ${JSON.stringify(said())}`);
    } finally {
      m.dispose();
    }
  });

  await test('a refused switch says why, in the server\'s words', async () => {
    const api = withExposure(stubApi([]));
    api.refuse = 'setLAN';
    const m = await mountLocal(api);
    try {
      /** @type {HTMLButtonElement} */ (buttonIn(m.root.querySelector('.ms-exposure'), 'Start LAN access')).click();
      await m.page.pending;
      const err = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-exposure .connectivity-error:not([hidden])'));
      assert((err?.textContent || '').includes('could not be switched') && (err?.textContent || '').includes('Only this machine'),
        `the refusal: ${err?.textContent}`);
    } finally {
      m.dispose();
    }
  });

  await test('a viewer off this machine is offered no switches, and asks for none', async () => {
    const api = withExposure(stubApi([]));
    const m = await mount(api);
    try {
      assert(!m.root.querySelector('.ms-exposure'), 'switches offered to a viewer off this machine');
      assert(!api.calls.some((c) => ['getLAN', 'getTunnel', 'getLaunch', 'getStatus'].includes(c[0])), `asked for what it may not switch: ${JSON.stringify(api.calls)}`);
    } finally {
      m.dispose();
    }
  });

  /**
   * Give a stand-in control API pairing: minting a code, the paired devices,
   * and Tailscale, recording each call.
   * @param {any} api - From withExposure.
   * @returns {any} The same stand-in, with `devices`.
   */
  const withPairing = (api) => Object.assign(api, {
    devices: /** @type {any[]} */ ([]),
    mintPairing: async (/** @type {string} */ next) => {
      api.calls.push(['mintPairing', next]);
      return {
        code: 'K7QM2XPA', display: 'K7QM-2XPA', expiresAt: new Date(Date.now() + 600_000).toISOString(), next,
        path: '/pair#code=K7QM2XPA&next=%2F', links: [{ url: 'http://192.168.1.4:3939/pair#code=K7QM2XPA&next=%2F', qr: QR, via: 'lan' }],
      };
    },
    listDevices: async () => { api.calls.push(['listDevices']); return api.devices; },
    removeDevice: async (/** @type {string} */ id) => { api.calls.push(['removeDevice', id]); },
    getTailscale: async () => ({ installed: false, running: false, port: 3939, command: 'tailscale serve --bg 3939', owner: true }),
    forget: async () => { api.calls.push(['forget']); },
  });

  await test('a viewer on this machine pairs a phone with a code, and sees who can connect', async () => {
    const api = withPairing(withExposure(stubApi([])));
    api.lan = { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }] };
    const m = await mountLocal(api);
    try {
      const who = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-exposure [data-group="who"]'));
      assert(!!who && !who.hidden && (who.textContent || '').includes('No devices are paired yet.'), `who can connect: ${who?.textContent}`);
      const address = m.root.querySelector('.ms-exposure [data-row="lan"] .connectivity-address');
      assert(!address?.querySelector('.connectivity-qr-panel:not([hidden]) .connectivity-qr svg'), 'the address shows a QR no one asked for');
      buttonIn(m.root.querySelector('.ms-exposure [data-row="code"]'), 'Pair a device')?.click();
      await m.page.pending;
      assert(api.calls.some((c) => c[0] === 'mintPairing' && c[1] === '/'), `minted ${JSON.stringify(api.calls)}`);
      const slot = m.root.querySelector('.ms-exposure .connectivity-pair-slot');
      assert((slot?.textContent || '').includes('K7QM-2XPA'), `no code shown: ${slot?.textContent}`);
      api.devices = [{ id: 'd1', name: 'iPhone · Safari', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }];
      await m.page.refresh();
      assert((slot?.textContent || '').includes('Paired: iPhone · Safari'), `not shown as paired: ${slot?.textContent}`);
      assert(!!m.root.querySelector('.ms-exposure [data-group="who"] [data-device="d1"]'), 'the new device is not listed');
      buttonIn(slot, 'Done')?.click();
      const mints = api.calls.filter((c) => c[0] === 'mintPairing').length;
      const now = m.root.querySelector('.ms-exposure [data-row="lan"] .connectivity-address');
      buttonIn(now, 'QR code')?.click();
      await m.page.pending;
      assert(!!now?.querySelector('.connectivity-qr-panel:not([hidden]) .connectivity-qr svg'), `the QR code button shows no QR: ${now?.textContent}`);
      assert(api.calls.filter((c) => c[0] === 'mintPairing').length === mints, 'showing the QR made a pairing code');
    } finally {
      m.dispose();
    }
  });

  await test('a paired device off this machine sees its own row, and nothing it may not switch', async () => {
    const api = withPairing(withExposure(stubApi([])));
    const m = await mount(api, { config: { token: 't', version: 'v1.2.3', host: 'studio', you: { kind: 'device', id: 'd1', name: 'Jules’s iPhone' } } });
    try {
      const section = m.root.querySelector('.ms-exposure');
      const yours = /** @type {HTMLElement|null} */ (section?.querySelector('[data-group="you"]') || null);
      const title = yours?.querySelector('[data-row="you"] .connectivity-row-title');
      assert(!!yours && !yours.hidden && (title?.textContent || '') === 'Jules’s iPhone', `row says: ${yours?.textContent}`);
      for (const group of ['ways-in', 'who']) {
        const g = /** @type {HTMLElement|null} */ (section?.querySelector(`[data-group="${group}"]`) || null);
        assert(!g || g.hidden, `${group} shown to a device off this machine`);
      }
      assert(!api.calls.some((c) => ['getLAN', 'getTunnel', 'listDevices'].includes(c[0])), `asked for what is not its own: ${JSON.stringify(api.calls)}`);
      buttonIn(section?.querySelector('[data-row="code"]') || null, 'Pair a device')?.click();
      await m.page.pending;
      assert((section?.textContent || '').includes('K7QM-2XPA'), `no code: ${section?.textContent}`);
    } finally {
      m.dispose();
    }
  });

  // A device asking to connect is listed for the owner as the events stream
  // says, never with its number: it is let in on the number typed, a wrong
  // one is said to be refused (and stays said, though the stream drops the
  // request), and a request that has gone is taken off.
  await test('a device asking to connect is let in on the number its screen shows', async () => {
    const api = withPairing(withExposure(stubApi([])));
    /** @type {((snap: any) => void)|null} */
    let following = null;
    api.events = async (/** @type {(snap: any) => void} */ onSnapshot, /** @type {AbortSignal} */ signal) => {
      following = onSnapshot;
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
    const push = (/** @type {any} */ snap) => { /** @type {(snap: any) => void} */ (following)(snap); };
    /** @type {string[][]} */
    const answered = [];
    api.approvePairRequest = async (/** @type {string} */ id, /** @type {string} */ number) => {
      answered.push([id, number]);
      if (number !== '47') throw new ControlApiError(400, 'wrong-number', { key: 'That is not the number {name} shows, so its request was declined. It can ask again.', params: { name: 'PC-DOWNSTAIRS' } });
    };
    api.declinePairRequest = async (/** @type {string} */ id) => { answered.push([id, 'declined']); };
    const m = await mountLocal(api);
    try {
      const snap = (/** @type {any[]} */ pairRequests) => ({ sessions: [], recents: { paths: [], links: {}, waiting: {} }, pairRequests });
      await waitFor(() => !!following, { description: 'the events stream followed' });
      push(snap([{ id: 'r1', name: 'PC-DOWNSTAIRS', addr: '192.168.1.21', via: 'lan' }, { id: 'r2', name: 'Tablet', addr: '192.168.1.40', via: 'lan' }]));
      const cards = () => /** @type {HTMLElement[]} */ ([...m.root.querySelectorAll('.connectivity-request')]);
      await waitFor(() => cards().length === 2, { description: 'both requests listed' });
      const first = cards()[0];
      assert((first.textContent || '').includes('PC-DOWNSTAIRS wants to connect') && (first.textContent || '').includes('192.168.1.21'), `the card says ${first.textContent}`);
      assert(!(first.textContent || '').includes('47'), 'the card gives the number away');

      const input = /** @type {HTMLInputElement} */ (first.querySelector('input'));
      input.value = '12';
      /** @type {HTMLFormElement} */ (first.querySelector('form')).requestSubmit();
      await waitFor(() => !!first.querySelector('[role="alert"]:not([hidden])'), { description: 'the wrong number refused' });
      assert((first.textContent || '').includes('That is not the number PC-DOWNSTAIRS shows'), `the refusal reads ${first.textContent}`);
      push(snap([{ id: 'r2', name: 'Tablet', addr: '192.168.1.40', via: 'lan' }]));
      await nextTask();
      assert(first.isConnected, 'the refusal went with the request before it could be read');

      const second = cards()[1];
      /** @type {HTMLInputElement} */ (second.querySelector('input')).value = '47';
      /** @type {HTMLFormElement} */ (second.querySelector('form')).requestSubmit();
      await waitFor(() => !second.isConnected, { description: 'the card taken off once let in' });
      assert(JSON.stringify(answered) === '[["r1","12"],["r2","47"]]', `answered ${JSON.stringify(answered)}`);
      buttonIn(first, 'OK')?.click();
      assert(!first.isConnected, 'the refusal stays after OK');
      push(snap([]));
      await nextTask();
      assert(/** @type {HTMLElement} */ (m.root.querySelector('.connectivity-requests')).hidden, 'the requests section shows with none waiting');
    } finally {
      m.dispose();
    }
  });

  await test('the ways in speak the UI language', async () => {
    await underPseudoLocale('machine-sessions-exposure', async () => {
      const m = await mountLocal(withExposure(stubApi([])));
      try {
        const label = m.root.querySelector('.ms-exposure .connectivity-launch')?.textContent || '';
        assert(isPseudoLocalized(label), `the start-with-Juggler box was not translated: ${JSON.stringify(label)}`);
        assert(isPseudoLocalized(m.root.querySelector('.ms-exposure h2')?.textContent || ''), 'the section heading was not translated');
        const server = m.root.querySelector('.ms-exposure .connectivity-server')?.textContent || '';
        assert(isPseudoLocalized(server), `who started the server was not translated: ${JSON.stringify(server)}`);
      } finally {
        m.dispose();
      }
    });
  });

  await test('the control API sends its credential, to the control API only', async () => {
    /** @type {Array<{url: string, init: any}>} */
    const sent = [];
    const api = createControlApi({
      token: 'secret-1',
      fetchImpl: async (url, init) => {
        sent.push({ url: String(url), init });
        const answer = String(url).endsWith('/folders') ? { path: '/p/q' } : { paths: ['/x'], links: { '/x': '/p/x-0123abcd/' } };
        return /** @type {any} */ ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(answer) });
      },
    });
    const { paths, links } = await api.recents();
    assert(paths.length === 1 && paths[0] === '/x', `recents ${JSON.stringify(paths)}`);
    assert(links['/x'] === '/p/x-0123abcd/', `recent links ${JSON.stringify(links)}`);
    await api.openSession('/p');
    const made = await api.createFolder('/p', 'q');
    assert(made === '/p/q', `createFolder answered ${made}`);
    assert(sent.length === 3, `${sent.length} requests`);
    await api.getLAN();
    await api.setLAN(true);
    await api.getTunnel();
    await api.setTunnel('p2p');
    await api.getLaunch();
    await api.setLaunch({ wanOnLaunch: 'p2p' });
    await api.getStatus();
    const ways = sent.slice(3).map(({ url, init }) => `${init.method} ${url} ${init.body || ''}`);
    assert(JSON.stringify(ways) === JSON.stringify([
      'GET /api/server/lan ', 'PUT /api/server/lan {"enabled":true}',
      'GET /api/server/tunnel ', 'PUT /api/server/tunnel {"mode":"p2p"}',
      'GET /api/server/launch ', 'PUT /api/server/launch {"wanOnLaunch":"p2p"}',
      'GET /api/server/status ',
    ]), `the ways in were asked for as ${JSON.stringify(ways)}`);
    assert(sent[2].url === '/api/server/folders' && sent[2].init.method === 'POST', `folder request ${sent[2].init.method} ${sent[2].url}`);
    const folderBody = JSON.parse(sent[2].init.body);
    assert(folderBody.parent === '/p' && folderBody.name === 'q', `folder body ${sent[2].init.body}`);
    for (const { url, init } of sent) {
      assert(url.startsWith('/api/server/'), `request to ${url}`);
      assert(init.headers[TOKEN_HEADER] === 'secret-1', `request to ${url} without the credential`);
      // A reverse proxy that signs its users in (basic auth, a cookie) stands
      // between the page and the server: its credential must ride along, as it
      // did on the page load, or the proxy refuses the call.
      assert(init.credentials === 'same-origin', `request to ${url} sends credentials '${init.credentials}', want 'same-origin'`);
    }
    assert(JSON.parse(sent[1].init.body).project === '/p', 'open sent no project');
  });

  /**
   * A stand-in for the desktop app hosting the page: records what it is asked
   * to show in the window, and answers the folder chooser with `picked`.
   * @param {string|null} [picked]
   * @returns {any} The stand-in, with its `attached` log.
   */
  function stubHost(picked = null) {
    /** @type {string[]} */
    const attached = [];
    /** @type {string[]} */
    const attachedLinks = [];
    /** @type {string[]} */
    const attachedConversations = [];
    /** @type {string[]} */
    const closeAnswers = [];
    /** @type {string[]} */
    const opened = [];
    return {
      attached,
      attachedLinks,
      attachedConversations,
      closeAnswers,
      opened,
      /** @type {(id: string, project: string, link: string, conversation?: string) => Promise<void>} */
      attach: async (id, _project, link, conversation) => {
        attached.push(id);
        attachedLinks.push(link);
        if (conversation) attachedConversations.push(conversation);
      },
      /** @type {(url: string) => void} */
      openURL: (url) => { opened.push(url); },
      takesDroppedFolders: true,
      /** @type {((address: string) => Promise<void>)|undefined} */
      switchServer: undefined,
      /** @type {(() => Promise<Array<{name: string, url: string, version?: string}>>)|undefined} */
      discover: undefined,
      pickDirectory: async () => picked,
      /** @type {(token: string) => Promise<void>} */
      answerClose: async (token) => { closeAnswers.push(token); },
    };
  }

  // The desktop app announces a window close to the page and holds the close
  // until the page answers, quoting the announcement's token. This page has
  // nothing to save first, so it answers at once — and silence would cost
  // every close the host's whole deadline.
  await test('in a desktop window a close announcement is answered at once, with its token', async () => {
    const host = stubHost();
    const m = await mount(stubApi([]), { host });
    try {
      window.dispatchEvent(new CustomEvent('juggler:window-close-requested', { detail: { ackToken: '7' } }));
      assert(JSON.stringify(host.closeAnswers) === '["7"]', `answered ${JSON.stringify(host.closeAnswers)}, want ["7"]`);
    } finally {
      m.dispose();
    }
    window.dispatchEvent(new CustomEvent('juggler:window-close-requested', { detail: { ackToken: '8' } }));
    assert(JSON.stringify(host.closeAnswers) === '["7"]', `a disposed page still answers: ${JSON.stringify(host.closeAnswers)}`);
  });

  await test('in a desktop window a launched session opens in that window, not a tab', async () => {
    const api = stubApi([], ['/work/new']);
    const nav = stubNavigate();
    const host = stubHost();
    const m = await mount(api, { navigate: nav.navigate, host });
    try {
      clickRow(recentRow(m.root, '/work/new'));
      await waitFor(() => host.attached.length > 0, { description: 'the recent project shown in the window' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/new'), `opened ${JSON.stringify(api.calls)}`);
      assert(host.attached.length === 1 && host.attached[0] === 'new1', `attached ${JSON.stringify(host.attached)}`);
      assert(nav.went.length === 0, `a desktop window went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  // A native WebView drops a target=_blank click on a plain http address, so
  // in a desktop window an address card's link goes through the app, which
  // opens it in the system browser.
  await test('in a desktop window an address on its card opens in the system browser, through the app', async () => {
    const api = withExposure(stubApi([]));
    api.lan = { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }] };
    const host = stubHost();
    const m = await mount(api, { host, config: { token: 't', version: 'v1.2.3', host: 'studio', local: true } });
    let leftToTheWebView = true;
    /** @param {Event} e */
    const after = (e) => {
      leftToTheWebView = !e.defaultPrevented;
      e.preventDefault();
    };
    m.root.addEventListener('click', after);
    try {
      const link = /** @type {HTMLAnchorElement|null} */ (m.root.querySelector('.ms-exposure a.connectivity-address-link'));
      assert(!!link, 'no address link on the card');
      /** @type {HTMLAnchorElement} */ (link).click();
      assert(JSON.stringify(host.opened) === '["http://192.168.1.4:3939/"]', `the app was asked to open ${JSON.stringify(host.opened)}`);
      assert(!leftToTheWebView, 'the click was left to the WebView, which drops it');
    } finally {
      m.root.removeEventListener('click', after);
      m.dispose();
    }
  });

  await test('in a desktop window a session row shows the session in that window, ⌘-click too', async () => {
    const host = stubHost();
    const nav = stubNavigate();
    const m = await mount(stubApi(sessions), { host, navigate: nav.navigate, openTab: nav.openTab });
    try {
      clickRow(row(m.root, 'bbb'));
      clickRow(row(m.root, 'aaa'), { metaKey: true });
      await nextTask();
      assert(JSON.stringify(host.attached) === '["bbb","aaa"]', `attached ${JSON.stringify(host.attached)}`);
      assert(nav.tabs.length === 0 && nav.went.length === 0, `a desktop window opened ${JSON.stringify([...nav.went, ...nav.tabs])}`);
    } finally {
      m.dispose();
    }
  });

  await test('in a desktop window Open folder… opens the folder the native chooser picked', async () => {
    const api = stubApi([]);
    const host = stubHost('/picked/folder');
    const m = await mount(api, { host });
    try {
      clickRow(actionRow(m.root, 'act:open'));
      await waitFor(() => host.attached.length > 0, { description: 'the picked folder shown in the window' });
      assert(!m.root.querySelector('.session-switcher-field'), 'a desktop window asks for a typed path');
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/picked/folder'), `opened ${JSON.stringify(api.calls)}`);
      assert(host.attached[0] === 'new1', `attached ${JSON.stringify(host.attached)}`);
    } finally {
      m.dispose();
    }
    const plain = await mount(stubApi([]));
    try {
      clickRow(actionRow(plain.root, 'act:open'));
      assert(!!plain.root.querySelector('.session-switcher-row[data-key="act:open"] .session-switcher-field input'), 'a browser tab offers no path field');
    } finally {
      plain.dispose();
    }
  });

  await test('in a desktop window a dropped folder opens', async () => {
    const api = stubApi([]);
    const host = stubHost();
    const m = await mount(api, { host });
    try {
      window.dispatchEvent(new CustomEvent('juggler:folder-dropped', { detail: { path: '/dropped/here' } }));
      await nextTask();
      await nextTask();
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/dropped/here'), `opened ${JSON.stringify(api.calls)}`);
      assert(host.attached[0] === 'new1', `attached ${JSON.stringify(host.attached)}`);
    } finally {
      m.dispose();
    }
    window.dispatchEvent(new CustomEvent('juggler:folder-dropped', { detail: { path: '/after/dispose' } }));
    await nextTask();
    assert(!api.calls.some((c) => c[1] === '/after/dispose'), 'a page taken down still opened a dropped folder');
  });

  // The server a desktop window shows is chosen in its header, by the
  // server's name itself: after the page's title, where the window is is a
  // button, drawn as one that opens a menu, and it opens the chooser. On this
  // computer's own page the button reads This computer, as the chooser's own
  // row does, never the machine's host name. There is no other button for it,
  // and the body offers no other way to go to another computer. Where the
  // window cannot switch (a browser tab), the name is plain text.
  await test('the header\'s Change server chooses the server; the body has no Connect to another computer', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    host.discover = async () => ({ servers: [] });
    const m = await mount(withExposure(stubApi(sessions)), { host, config: { token: 't', version: 'v1.2.3', host: 'studio', local: true } });
    try {
      const headings = [...m.root.querySelectorAll('h2')].map((h) => h.firstChild?.textContent || '');
      assert(!headings.includes('Connect to another computer'), `the body still has ${JSON.stringify(headings)}`);
      assert(!m.root.querySelector('form.ms-connect, .ms-found'), 'the body still offers another computer\'s server');
      const toggle = /** @type {HTMLButtonElement|null} */ (m.header.querySelector('button.ms-server-switch'));
      assert(!!toggle, `the header has no Change server: ${m.header.innerHTML}`);
      assert(m.header.querySelectorAll('button').length === 1, `the header has more than the server's own button: ${m.header.innerHTML}`);
      const label = () => toggle?.querySelector('.ms-server-label')?.textContent || '';
      assert(label() === 'This computer', `this computer's page names itself ${JSON.stringify(label())}, not This computer`);
      assert(!!toggle?.querySelector('.ms-icon svg'), 'the button is not drawn as one that opens a menu');
      assert(!!toggle?.title, 'the button does not say what it does');
      const title = m.header.querySelector('h1');
      assert(!!title && !!(title.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING),
        'the server does not follow the page\'s title');
      assert(!m.header.querySelector('.ms-subtitle'), 'the server is named twice: as text, and on its button');
      assert(toggle?.getAttribute('aria-expanded') === 'false', 'Change server does not say it is closed');
      const pop = await openChooser(m);
      assert(toggle?.getAttribute('aria-expanded') === 'true', 'Change server does not say it is open');
      assert(pop.getAttribute('role') === 'dialog' && !!pop.getAttribute('aria-label'), 'the chooser is not a labelled dialog');
      assert(toggle?.getAttribute('aria-controls') === pop.id, 'Change server does not name the chooser it opens');
      await nextTask();
      assert(label() === 'This computer', `the chooser drawn, this computer's page names itself ${JSON.stringify(label())}`);
      pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert(!pop.isConnected && toggle?.getAttribute('aria-expanded') === 'false', 'Escape left the chooser open');
      await openChooser(m);
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      assert(!document.querySelector('.ms-chooser'), 'a click outside left the chooser open');
    } finally {
      m.dispose();
    }
    const plain = await mount(stubApi([]));
    try {
      assert(!plain.header.querySelector('.ms-server-switch, button'), 'a browser tab offers to switch a desktop window');
      assert((plain.header.querySelector('.ms-subtitle')?.textContent || '') === 'studio', 'a browser tab does not say which server it shows');
    } finally {
      plain.dispose();
    }
  });

  // The servers other computers announce on the network, which the app finds:
  // each is listed in the chooser with the address it answered at, and
  // choosing it hands the app that address — never one the page made up. The
  // list follows what the app finds on each refresh. On this computer's own
  // page, this computer is the server shown, so it is marked so and is no
  // choice.
  await test('Change server lists the servers found on the network, and switches to the one chosen', async () => {
    const host = stubHost();
    /** @type {string[]} */
    const asked = [];
    host.switchServer = async (/** @type {string} */ address) => {
      asked.push(address);
      if (address === 'http://192.168.1.10:3939') throw new ControlApiError(502, 'Could not reach it.');
    };
    /** @type {Array<{name: string, url: string, version?: string}>} */
    let found = [
      { name: 'devbox', url: 'http://192.168.1.9:3939', version: 'v1.0.0' },
      { name: 'Studio', url: 'http://192.168.1.10:3939' },
      { name: 'Near', url: 'http://[fe80::9%25en0]:3939' },
    ];
    host.discover = async () => ({ servers: found });
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      const list = /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found'));
      await waitFor(() => !!list && !list.hidden, { description: 'the servers found, in the chooser' });
      const rows = [...(list?.querySelectorAll('.ms-found-server') || [])];
      assert(JSON.stringify(rows.map((r) => r.getAttribute('data-url'))) === '["http://192.168.1.9:3939","http://192.168.1.10:3939","http://[fe80::9%25en0]:3939"]',
        `listed ${JSON.stringify(rows.map((r) => r.getAttribute('data-url')))}`);
      // Where a server is reads as its host and port: the scheme every found
      // server shares, and a zone's URL escape, are left out of the row and
      // kept in the address its tooltip gives in full.
      const where = (/** @type {Element} */ r) => r.querySelector('.ms-found-address');
      assert((rows[0].textContent || '').includes('devbox') && where(rows[0])?.textContent === '192.168.1.9:3939',
        `a row does not say which server and where: ${JSON.stringify(rows[0].textContent)}`);
      assert(where(rows[0])?.getAttribute('title') === 'http://192.168.1.9:3939', `the address's tooltip reads ${where(rows[0])?.getAttribute('title')}`);
      assert(where(rows[2])?.textContent === '[fe80::9%en0]:3939', `a link-local address reads ${JSON.stringify(where(rows[2])?.textContent)}`);
      assert(rows[0].querySelector('.ms-chooser-version')?.textContent === 'v1.0.0', 'a row does not say the version it answered with');
      assert(!rows[1].querySelector('.ms-chooser-version'), 'a server that answered with no version is given one');
      assert(!!pop.querySelector('form.ms-connect input.ms-connect-input'), 'the chooser has no address box');
      const hint = /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found-hint'));
      assert(!!hint && hint.hidden, 'with servers listed, the chooser still says how to find them');
      const here = /** @type {HTMLButtonElement|null} */ (pop.querySelector('.ms-chooser-local button'));
      assert(!!here && here.disabled && here.getAttribute('aria-current') === 'true',
        'on this computer\'s page, This computer is not marked as the server shown, or is offered as a choice');
      assert(!pop.querySelector('.ms-found [aria-current]'), 'a found server is marked as the one shown');

      /** @type {HTMLButtonElement} */ (rows[0].querySelector('button')).click();
      await nextTask();
      await nextTask();
      assert(JSON.stringify(asked) === '["http://192.168.1.9:3939"]', `asked the app for ${JSON.stringify(asked)}`);
      // The app is replacing the page: taking the chooser down would retract
      // its Back entry (history.back()), which cancels the app's navigation.
      assert(pop.isConnected && m.header.querySelector('.ms-server-switch')?.getAttribute('aria-expanded') === 'true',
        'a switch the app took closed the chooser under the navigation replacing the page');
      const again = await openChooser(m);
      /** @type {HTMLButtonElement} */ (again.querySelector('.ms-found-server[data-url="http://192.168.1.10:3939"] button')).click();
      await waitFor(() => (again.querySelector('.ms-connect-error')?.textContent || '') !== '', { description: 'the refusal' });
      assert((again.querySelector('.ms-connect-error')?.textContent || '').includes('Could not reach it.'), 'a refused switch is not shown');
      assert(again.isConnected, 'a refused switch closed the chooser, and its reason with it');

      found = [];
      await m.page.refresh();
      await waitFor(() => !!again.querySelector('.ms-found')?.hidden, { description: 'the list to go once nothing is found' });
      const none = /** @type {HTMLElement|null} */ (again.querySelector('.ms-found-hint'));
      assert(!!none && !none.hidden && !!none.textContent,
        `with nothing found, the chooser does not say how a computer is found: ${JSON.stringify(none?.textContent)}`);
    } finally {
      m.dispose();
    }
    assert(!document.querySelector('.ms-chooser'), 'a page taken down left its chooser open');
  });

  // On Linux a host firewall drops other computers' answers to this one's
  // queries without anything here seeing it, while this computer is still
  // found from theirs. When the app says it has heard no computer but this one
  // there, the chooser says which port to let in, with the commands to copy;
  // once a server is listed, it says nothing of it.
  await test('Change server says what the firewall must let in when the app hears no other computer', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {{servers: Array<{name: string, url: string}>, firewall?: boolean}} */
    let answer = { servers: [], firewall: true };
    host.discover = async () => answer;
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      const note = () => /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found-firewall'));
      await waitFor(() => !!note() && !note()?.hidden, { description: 'the firewall advice' });
      const text = note()?.textContent || '';
      assert(text.includes('If no other computer appears, this computer’s firewall may be blocking their answers: allow UDP port 5353. With ufw or firewalld, these do that:'),
        `the firewall advice reads ${JSON.stringify(text)}`);
      const commands = [...(note()?.querySelectorAll('code') || [])].map((c) => c.textContent);
      assert(JSON.stringify(commands) === JSON.stringify([
        'sudo ufw allow 5353/udp',
        'sudo firewall-cmd --permanent --add-service=mdns && sudo firewall-cmd --reload',
      ]), `the commands offered: ${JSON.stringify(commands)}`);
      assert(note()?.querySelectorAll('button').length === 2, 'a command has no copy button');

      answer = { servers: [{ name: 'devbox', url: 'http://192.168.1.9:3939' }] };
      await m.page.refresh();
      await waitFor(() => !!pop.querySelector('.ms-found-server'), { description: 'the server found' });
      assert(!!note()?.hidden, 'with a server listed, the chooser still blames the firewall');

      answer = { servers: [] };
      await m.page.refresh();
      await waitFor(() => !pop.querySelector('.ms-found-server'), { description: 'the list to empty' });
      assert(!!note()?.hidden, 'the chooser blames the firewall where the app did not');
    } finally {
      m.dispose();
    }
  });

  // macOS can keep this app off the local network — a Don't Allow answered
  // once, or a choice recorded for another build of it — and the chooser then
  // finds nothing however many computers are there. When the app says so, the
  // chooser says what is wrong in place of how a computer comes to be listed,
  // with a way to the setting and a Try again that asks the app at once; once
  // the app is let on, it says nothing of it.
  await test('Change server says when macOS blocks the app from the local network', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {string[]} */
    const opened = [];
    host.openURL = (url) => { opened.push(url); };
    let asks = 0;
    /** @type {{servers: Array<{name: string, url: string}>, localNetworkDenied?: boolean, localNetworkRemovable?: boolean}} */
    let answer = { servers: [], localNetworkDenied: true, localNetworkRemovable: true };
    host.discover = async () => { asks++; return answer; };
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      const note = () => /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found-blocked'));
      await waitFor(() => !!note() && !note()?.hidden, { description: 'the warning that macOS blocks the app' });
      const text = note()?.textContent || '';
      assert(text.includes('macOS is blocking Juggler from the local network') && text.includes('remove it from that list'),
        `the warning reads ${JSON.stringify(text)}`);
      assert(!!pop.querySelector('.ms-found-hint')?.hidden, 'the chooser says how a computer is found while macOS blocks the app');

      const settings = /** @type {HTMLElement|null} */ (note()?.querySelector('.ms-found-blocked-settings'));
      settings?.click();
      assert(JSON.stringify(opened) === JSON.stringify(['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork']),
        `the way to the setting opened ${JSON.stringify(opened)}`);

      const retry = /** @type {HTMLButtonElement|null} */ (note()?.querySelector('button.ms-found-blocked-retry'));
      const before = asks;
      answer = { servers: [{ name: 'devbox', url: 'http://192.168.1.9:3939' }] };
      retry?.click();
      assert(asks === before + 1, `Try again asked the app ${asks - before} times, want once at once`);
      await waitFor(() => !!pop.querySelector('.ms-found-server'), { description: 'the server found once the app is let on' });
      assert(!!note()?.hidden, 'with the app let on, the chooser still says macOS blocks it');
    } finally {
      m.dispose();
    }
  });

  // The app answers what it found seconds after the chooser opens, and again
  // on each poll: a click fires only when the press and the release land on
  // the same element, so an answer that rebuilt the rows between them would
  // swallow the click. An answer with the same servers keeps their rows.
  await test('an answer with the same servers keeps the chooser\'s rows', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    let answers = 0;
    /** @type {Array<{name: string, url: string, version?: string}>} */
    let found = [{ name: 'devbox', url: 'http://192.168.1.9:3939', version: 'v1.0.0' }];
    host.discover = async () => { answers++; return { servers: found }; };
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      await waitFor(() => !!pop.querySelector('.ms-found-server'), { description: 'the servers found, in the chooser' });
      const choices = () => [...pop.querySelectorAll('.ms-chooser-choice')];
      const before = choices();
      assert(before.length === 2, `${before.length} choices, want This computer and devbox`);
      const asked = answers;
      await m.page.refresh();
      await waitFor(() => answers > asked, { description: 'the app asked again' });
      await nextTask();
      const after = choices();
      assert(after.length === 2 && after.every((c, i) => c === before[i]), 'an answer with nothing changed rebuilt the chooser\'s rows');
      found = [...found, { name: 'Studio', url: 'http://192.168.1.10:3939' }];
      await m.page.refresh();
      await waitFor(() => choices().length === 3, { description: 'a newly found server, in the chooser' });
    } finally {
      m.dispose();
    }
  });

  await test('Change server switches to a typed address, trimmed, and says why one is refused', async () => {
    const host = stubHost();
    /** @type {string[]} */
    const asked = [];
    host.switchServer = async (/** @type {string} */ address) => {
      asked.push(address);
      if (address === 'ftp://x') throw new ControlApiError(400, 'That is not a server address. Enter one like http://devbox:3939.');
    };
    host.discover = async () => ({ servers: [] });
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      const form = /** @type {HTMLFormElement} */ (pop.querySelector('form.ms-connect'));
      const input = /** @type {HTMLInputElement} */ (form.querySelector('input.ms-connect-input'));
      input.value = 'ftp://x';
      form.requestSubmit();
      await waitFor(() => (pop.querySelector('.ms-connect-error')?.textContent || '') !== '', { description: 'the refusal' });
      assert((pop.querySelector('.ms-connect-error')?.textContent || '').includes('not a server address'), 'the refusal is not shown');
      assert(input.value === 'ftp://x', 'the refused address was cleared');

      input.value = '  devbox:3939 ';
      form.requestSubmit();
      await nextTask();
      assert(JSON.stringify(asked) === '["ftp://x","devbox:3939"]', `asked the app for ${JSON.stringify(asked)}`);
      assert(!(pop.querySelector('.ms-connect-error')?.textContent), 'a refusal outlived the next try');
    } finally {
      m.dispose();
    }
  });

  await test('Change server says it could not connect, not the browser\'s words, when the app cannot be reached', async () => {
    const host = stubHost();
    host.switchServer = async () => { throw new TypeError('Failed to fetch'); };
    host.discover = async () => ({ servers: [] });
    const m = await mount(stubApi([]), { host });
    try {
      const pop = await openChooser(m);
      const form = /** @type {HTMLFormElement} */ (pop.querySelector('form.ms-connect'));
      /** @type {HTMLInputElement} */ (form.querySelector('input.ms-connect-input')).value = 'devbox:3939';
      form.requestSubmit();
      await waitFor(() => (pop.querySelector('.ms-connect-error')?.textContent || '') !== '', { description: 'the failure' });
      const shown = pop.querySelector('.ms-connect-error')?.textContent || '';
      assert(shown === 'Could not connect to that server.', `an unreachable app is shown as ${JSON.stringify(shown)}`);
    } finally {
      m.dispose();
    }
  });

  // Looking for servers on the network can take the app seconds (each found
  // server is asked whether it still answers), and the sessions list never
  // waits for it: a refresh is done once the sessions are, and the servers
  // found are listed whenever the app answers.
  await test('the sessions page does not wait for the servers found on the network', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {(found: {servers: Array<{name: string, url: string}>}) => void} */
    let answer = () => {};
    host.discover = () => new Promise((resolve) => { answer = resolve; });
    const m = await mount(stubApi([]), { host });
    try {
      await m.page.refresh();
      const pop = await openChooser(m);
      const list = /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found'));
      assert(!!list?.hidden, 'servers are listed before the app has found any');
      answer({ servers: [{ name: 'devbox', url: 'http://192.168.1.9:3939' }] });
      await waitFor(() => !list?.hidden, { description: 'the servers found, once the app answers' });
    } finally {
      m.dispose();
    }
  });

  // A window on another computer's server shows this computer's page with
  // that server's page framed in it: the header is this page's, naming that
  // server, and the body is the frame alone. The frame is handed the control
  // address meant for it, never this page's own.
  await test('a framed page shows the other server in a frame, and This computer to switch back to', async () => {
    const api = withExposure(stubApi(sessions, ['/work/epsilon']));
    const host = stubHost();
    /** @type {string[]} */
    const asked = [];
    host.switchServer = async (/** @type {string} */ address) => { asked.push(address); };
    host.discover = async () => ({
      servers: [
        { name: 'Studio', url: 'http://192.168.1.10:3939' },
        { name: 'devbox', url: 'http://devbox.invalid:3939', version: 'v1.0.0' },
      ],
    });
    const framed = { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/fr4me/win/w1', theme: 'dark' };
    const config = { token: 't', version: 'v1.2.3', host: 'studio', local: true };
    const m = await mount(api, { host, config, framed });
    try {
      const frames = m.root.querySelectorAll('iframe');
      assert(frames.length === 1, `${frames.length} frames, want 1`);
      const src = new URL(frames[0].src);
      assert(frames[0].src === `http://devbox.invalid:3939/?embed=1&external=1&nativeCtl=${encodeURIComponent(framed.frameCtl)}&theme=dark`,
        `the frame shows ${frames[0].src}`);
      assert(JSON.stringify(src.searchParams.getAll('nativeCtl')) === JSON.stringify([framed.frameCtl]),
        `the frame is handed ${JSON.stringify(src.searchParams.getAll('nativeCtl'))}`);
      assert(!!frames[0].title, 'the frame has no title');
      assert(!m.root.querySelector('.session-switcher, .ms-switcher, .ms-sessions-loading, .ms-exposure, .ms-side'),
        `the body shows this computer's page too: ${m.root.innerHTML}`);
      await m.page.refresh();
      assert(!api.calls.some((c) => ['list', 'recents', 'getLAN', 'getTunnel', 'getStatus'].includes(c[0])),
        `this computer's server was asked ${JSON.stringify(api.calls)}`);
      assert(!!m.header.querySelector('h1')?.textContent, 'the header has no title');
      // Named as found, the server's name rather than its address.
      assert((m.header.querySelector('.ms-server-label')?.textContent || '') === 'devbox', `the header reads ${m.header.textContent}`);
      assert(!(m.header.textContent || '').includes('studio') && !m.header.querySelector('.ms-version'),
        'the header names this computer\'s server too');
      assert(pageTitle(config, framed) === 'Sessions on devbox.invalid · Juggler', `the window is titled ${pageTitle(config, framed)}`);

      const pop = await openChooser(m);
      await waitFor(() => pop.querySelectorAll('.ms-found-server').length === 2, { description: 'the servers found' });
      // The server shown heads the network's list, wherever its name sorts.
      const order = [...pop.querySelectorAll('.ms-found .ms-found-server')].map((r) => r.getAttribute('data-url'));
      assert(JSON.stringify(order) === '["http://devbox.invalid:3939","http://192.168.1.10:3939"]', `listed ${JSON.stringify(order)}`);
      const current = /** @type {HTMLButtonElement|null} */ (pop.querySelector('.ms-found-server[data-url="http://devbox.invalid:3939"] button'));
      assert(!!current?.disabled && current?.getAttribute('aria-current') === 'true', 'the server shown is not marked as current');
      assert(pop.querySelectorAll('[aria-current]').length === 1, 'more than one server is marked as current');
      const here = /** @type {HTMLButtonElement|null} */ (pop.querySelector('.ms-chooser-local button'));
      assert(!!here && !here.disabled && !here.getAttribute('aria-current'), 'This computer is not offered to switch back to');
      assert((here?.textContent || '').includes('This computer'), `the local choice reads ${here?.textContent}`);
      here?.click();
      await nextTask();
      await nextTask();
      assert(JSON.stringify(asked) === '[""]', `asked the app for ${JSON.stringify(asked)}`);
      assert(pop.isConnected, 'switching to This computer closed the chooser under the navigation replacing the page');

      // The window's close is still answered, with nothing to save first;
      // a folder dropped is this machine's and opens nothing on the other.
      window.dispatchEvent(new CustomEvent('juggler:window-close-requested', { detail: { ackToken: 'tok-framed' } }));
      window.dispatchEvent(new CustomEvent('juggler:folder-dropped', { detail: { path: '/dropped/framed' } }));
      await nextTask();
      assert(JSON.stringify(host.closeAnswers) === '["tok-framed"]', `answered ${JSON.stringify(host.closeAnswers)}`);
      assert(!api.calls.some((c) => c[1] === '/dropped/framed'), 'a dropped folder was opened in a framed window');
    } finally {
      m.dispose();
    }

    // A server shown that the app has not found is listed among the network's
    // all the same, marked current under the address the window is on; This
    // computer stands alone above it.
    const typed = stubHost();
    typed.switchServer = async () => {};
    typed.discover = async () => ({ servers: [] });
    const t2 = await mount(stubApi([]), { host: typed, framed: { server: 'http://10.1.2.3:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w2' } });
    try {
      const pop = await openChooser(t2);
      await nextTask();
      const current = pop.querySelector('.ms-found [aria-current="true"]');
      assert(pop.querySelectorAll('.ms-chooser-here li').length === 1, `the top section holds ${pop.querySelector('.ms-chooser-here')?.textContent}`);
      assert(!pop.querySelector('.ms-found')?.hasAttribute('hidden'), 'the network list is hidden while it holds the server shown');
      const where = current?.querySelector('.ms-found-address');
      assert(where?.textContent === '10.1.2.3:3939' && where?.getAttribute('title') === 'http://10.1.2.3:3939',
        `the current server reads ${current?.textContent}, titled ${where?.getAttribute('title')}`);
      assert((t2.header.querySelector('.ms-server-label')?.textContent || '') === '10.1.2.3', `the header reads ${t2.header.textContent}`);
    } finally {
      t2.dispose();
    }

    // A server not found that named itself to the app is shown by that name:
    // in the header, the window's title, the frame's, and its chooser row.
    const named = stubHost();
    named.switchServer = async () => {};
    named.discover = async () => ({ servers: [] });
    const namedFramed = { server: 'http://10.1.2.4:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w3', name: 'Mac' };
    const t3 = await mount(stubApi([]), { host: named, framed: namedFramed });
    try {
      assert((t3.header.querySelector('.ms-server-label')?.textContent || '') === 'Mac', `the header reads ${t3.header.textContent}`);
      assert(pageTitle(config, namedFramed) === 'Sessions on Mac · Juggler', `the window is titled ${pageTitle(config, namedFramed)}`);
      const frame = t3.root.querySelector('iframe');
      assert(frame?.title === 'Sessions on Mac', `the frame is titled ${frame?.title}`);
      const pop = await openChooser(t3);
      await nextTask();
      const current = pop.querySelector('.ms-found [aria-current="true"]');
      assert(current?.querySelector('.ms-recent-name')?.textContent === 'Mac', `the current server reads ${current?.textContent}`);
      assert((t3.header.querySelector('.ms-server-label')?.textContent || '') === 'Mac', `after an ask, the header reads ${t3.header.textContent}`);
    } finally {
      t3.dispose();
    }
  });

  // A server found at more than one address is the server a framed window is
  // on, whichever of them the window is on, and is listed once. The header
  // names it as found — the window's address says only where it is — and
  // keeps that name through an ask that misses it.
  await test('a framed page names its server as found, at any of its addresses, and lists it once', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {Array<{name: string, url: string, urls?: string[]}>} */
    let found = [{ name: 'devbox', url: 'http://192.168.1.9:3939', urls: ['http://192.168.1.9:3939', 'http://[fd00::9]:3939'] }];
    host.discover = async () => ({ servers: found });
    const m = await mount(stubApi([]), { host, framed: { server: 'http://[fd00::9]:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1' } });
    try {
      const label = () => m.header.querySelector('.ms-server-label')?.textContent || '';
      await m.page.refresh();
      await waitFor(() => label() === 'devbox', { description: 'the header naming the server as found' });
      const pop = await openChooser(m);
      await waitFor(() => pop.querySelectorAll('.ms-found-server').length === 1, { description: 'the server found' });
      assert(pop.querySelectorAll('[aria-current="true"]').length === 1, `the server is listed twice: ${pop.textContent}`);
      assert(pop.querySelector('.ms-found .ms-found-server button')?.getAttribute('aria-current') === 'true',
        'the server found at another of its addresses is not marked as current');
      const row = pop.querySelector('.ms-found .ms-found-server');

      // Not found this time, it stays where it was: the network list's first
      // row, under the name it was found by, never moved into This computer's.
      found = [];
      await m.page.refresh();
      await waitFor(() => pop.querySelector('.ms-found .ms-found-server') !== row, { description: 'the list redrawn, once the server is not found' });
      assert(pop.querySelectorAll('.ms-chooser-here li').length === 1, `the top section holds ${pop.querySelector('.ms-chooser-here')?.textContent}`);
      const first = pop.querySelector('.ms-found .ms-found-server');
      assert(first?.querySelector('button')?.getAttribute('aria-current') === 'true', 'the server shown, not found this time, is not listed first as current');
      const name = first?.querySelector('.ms-recent-name')?.textContent;
      assert(name === 'devbox', `the server shown, not found this time, is called ${name}`);
      assert(label() === 'devbox', `the header reads ${label()} once the server is not found`);
    } finally {
      m.dispose();
    }
  });

  // A framed server that pairs devices is framed on a ticket the app mints
  // for each load. One the app is not paired with is asked for a code in the
  // frame's place: a code it refuses says why, and one it takes loads the
  // page. The framed page asking to be loaded again gets a fresh ticket.
  await test('a framed server is loaded on a ticket, and asks for a code first when the app is not paired with it', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {Array<{ticket?: string, pair?: boolean}>} */
    const answers = [{ pair: true }, { ticket: 'tk-1' }, { ticket: 'tk-2' }];
    let asked = 0;
    host.frameTicket = async () => answers[asked++] || {};
    /** @type {string[]} */
    const codes = [];
    host.pairServer = async (/** @type {string} */ code) => {
      codes.push(code);
      if (code !== 'K7QM-2XPA') throw new ControlApiError(400, 'bad-code', { key: 'That code has expired or has been used. Ask for a new one.' });
    };
    const m = await mount(stubApi([]), { host, framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1', name: 'Mac' } });
    try {
      const frame = /** @type {HTMLIFrameElement} */ (m.root.querySelector('iframe'));
      const panel = /** @type {HTMLElement} */ (m.root.querySelector('.ms-frame-pair'));
      await waitFor(() => !panel.hidden, { description: 'the code asked for' });
      assert(frame.hidden && !frame.getAttribute('src'), `the frame shows ${frame.getAttribute('src')} while a code is asked for`);
      assert((panel.textContent || '').includes('Mac'), `the code is asked for as ${panel.textContent}`);
      const input = /** @type {HTMLInputElement} */ (panel.querySelector('input'));
      const form = /** @type {HTMLFormElement} */ (panel.querySelector('form'));
      input.value = 'WRONG';
      form.requestSubmit();
      const error = /** @type {HTMLElement} */ (panel.querySelector('[role="alert"]'));
      await waitFor(() => !error.hidden, { description: 'the refusal shown' });
      assert(error.textContent === 'That code has expired or has been used. Ask for a new one.', `the refusal reads ${error.textContent}`);
      input.value = ' K7QM-2XPA ';
      form.requestSubmit();
      await waitFor(() => !frame.hidden, { description: 'the page framed, once paired' });
      assert(JSON.stringify(codes) === '["WRONG","K7QM-2XPA"]', `the app was handed ${JSON.stringify(codes)}`);
      assert(panel.hidden, 'the code is still asked for once paired');
      assert(new URL(frame.src).searchParams.get('ticket') === 'tk-1', `the frame shows ${frame.src}`);

      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:reload-frame' }, source: frame.contentWindow, origin: 'http://elsewhere.invalid' }));
      await nextTask();
      assert(asked === 2, 'a page at another origin had the frame loaded again');
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:reload-frame' }, source: frame.contentWindow, origin: 'http://devbox.invalid:3939' }));
      await waitFor(() => new URL(frame.src).searchParams.get('ticket') === 'tk-2', { description: 'the frame loaded again on a fresh ticket' });
    } finally {
      m.dispose();
    }
  });

  // A framed server the app is not paired with is asked, at once, to let this
  // computer in: the panel names the server and shows the number to type
  // there, and how to on a computer with no screen; once let in, the page is
  // framed on a ticket. Turned away, it says so, and Ask again asks afresh.
  await test('an unpaired framed server is asked to let this computer in, by the number shown', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    const answers = [{ pair: true }, { ticket: 'tk-1' }];
    let asked = 0;
    host.frameTicket = async () => answers[asked++] || {};
    let requests = 0;
    host.pairRequest = async () => { requests++; return { number: '47', expiresAt: new Date(Date.now() + 300_000).toISOString() }; };
    /** @type {Array<(answer: {state: string}) => void>} */
    const waits = [];
    host.pairRequestWait = () => new Promise((resolve) => { waits.push(resolve); });
    host.pairRequestCancel = async () => {};
    host.pairServer = async () => {};
    const m = await mount(stubApi([]), { host, framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1', name: 'Mac' } });
    try {
      const frame = /** @type {HTMLIFrameElement} */ (m.root.querySelector('iframe'));
      const panel = /** @type {HTMLElement} */ (m.root.querySelector('.ms-frame-pair'));
      await waitFor(() => waits.length === 1, { description: 'the request sent, and its answer awaited' });
      const text = panel.textContent || '';
      assert(text.includes('Connect this computer to Mac'), `the panel is titled ${text}`);
      assert(panel.querySelector('.ms-frame-pair-number')?.textContent === '47', `the number shown: ${panel.querySelector('.ms-frame-pair-number')?.textContent}`);
      assert(text.includes('juggler server approve 47'), `says nothing of a computer with no screen: ${text}`);
      assert(!!panel.querySelector('form'), 'the code box went');
      assert(frame.hidden && !frame.getAttribute('src'), 'the frame loaded while asking');

      waits[0]({ state: 'pending' });
      await waitFor(() => waits.length === 2, { description: 'waiting again after a pending answer' });
      waits[1]({ state: 'declined' });
      await waitFor(() => (panel.textContent || '').includes('Mac turned this computer away.'), { description: 'the refusal said' });
      buttonIn(panel, 'Ask again')?.click();
      await waitFor(() => waits.length === 3, { description: 'a fresh request' });
      assert(requests === 2, `asked ${requests} times`);
      waits[2]({ state: 'approved' });
      await waitFor(() => !frame.hidden, { description: 'the page framed once let in' });
      assert(new URL(frame.src).searchParams.get('ticket') === 'tk-1', `the frame shows ${frame.src}`);
      assert(panel.hidden, 'the panel still shows once let in');
    } finally {
      m.dispose();
    }
  });

  // A framed server with a pairing password, which the app is not paired
  // with, is asked for the password first, and is not asked to let this
  // computer in until the user chooses to: a request would bother its owner
  // for nothing. A wrong password says why; the right one loads the page. The
  // code box stays under it.
  await test('an unpaired framed server with a pairing password asks for the password first', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    const answers = [{ pair: true, password: true }, { ticket: 'tk-1' }, { pair: true, password: true }];
    let asked = 0;
    host.frameTicket = async () => answers[asked++] || {};
    let requests = 0;
    host.pairRequest = async () => { requests++; return { number: '47' }; };
    host.pairRequestWait = () => new Promise(() => {});
    host.pairServer = async () => {};
    /** @type {string[]} */
    const tried = [];
    host.pairPassword = async (/** @type {string} */ password) => {
      tried.push(password);
      if (password !== 'right words') throw new ControlApiError(400, 'wrong-password', { key: 'That password is wrong. Check it, then try again.' });
    };
    const m = await mount(stubApi([]), { host, framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1', name: 'Mac' } });
    try {
      const frame = /** @type {HTMLIFrameElement} */ (m.root.querySelector('iframe'));
      const panel = /** @type {HTMLElement} */ (m.root.querySelector('.ms-frame-pair'));
      await waitFor(() => !!panel.querySelector('input[type="password"]'), { description: 'the password asked for' });
      assert((panel.textContent || '').includes('Enter the pairing password for Mac'), `the panel is titled ${panel.textContent}`);
      assert(requests === 0, 'the server was asked to let this computer in before the user chose to');
      assert(panel.querySelectorAll('form').length === 2, 'the code box is not under the password');
      const input = /** @type {HTMLInputElement} */ (panel.querySelector('input[type="password"]'));
      const form = /** @type {HTMLFormElement} */ (input.closest('form'));
      input.value = 'wrong words';
      form.requestSubmit();
      const error = /** @type {HTMLElement} */ (form.parentElement?.querySelector('[role="alert"]'));
      await waitFor(() => !error.hidden, { description: 'the wrong password said' });
      assert(error.textContent === 'That password is wrong. Check it, then try again.', `the refusal reads ${error.textContent}`);
      input.value = 'right words';
      form.requestSubmit();
      await waitFor(() => !frame.hidden, { description: 'the page framed, once paired' });
      assert(JSON.stringify(tried) === '["wrong words","right words"]', `the app was handed ${JSON.stringify(tried)}`);
      assert(new URL(frame.src).searchParams.get('ticket') === 'tk-1', `the frame shows ${frame.src}`);

      // Asked again (the credential was removed there), Ask to connect is
      // there to choose.
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:reload-frame' }, source: frame.contentWindow, origin: 'http://devbox.invalid:3939' }));
      await waitFor(() => !panel.hidden && !!panel.querySelector('input[type="password"]'), { description: 'the password asked for again' });
      buttonIn(panel, 'No password? Ask to connect')?.click();
      await waitFor(() => requests === 1, { description: 'the request sent once chosen' });
    } finally {
      m.dispose();
    }
  });

  // A server the app could not ask for a ticket — gone, or not the computer
  // it paired with — is said to be so, with Try again: never framed with no
  // ticket, which would only land on its pairing page.
  await test('a framed server the app cannot reach says so, and is never framed with no ticket', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    let asked = 0;
    host.frameTicket = async () => {
      if (asked++ === 0) throw new ControlApiError(502, 'unreachable', { key: 'Juggler could not reach {url} to pair with it.', params: { url: 'http://devbox.invalid:3939' } });
      return { ticket: 'tk-1' };
    };
    const m = await mount(stubApi([]), { host, framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1', name: 'Mac' } });
    try {
      const frame = /** @type {HTMLIFrameElement} */ (m.root.querySelector('iframe'));
      const panel = /** @type {HTMLElement} */ (m.root.querySelector('.ms-frame-pair'));
      await waitFor(() => !panel.hidden, { description: 'why it cannot be shown' });
      assert((panel.textContent || '').includes('Juggler could not reach http://devbox.invalid:3939'), `the panel says ${panel.textContent}`);
      assert(!frame.getAttribute('src'), `framed with no ticket: ${frame.getAttribute('src')}`);
      buttonIn(panel, 'Try again')?.click();
      await waitFor(() => !frame.hidden, { description: 'framed on trying again' });
      assert(new URL(frame.src).searchParams.get('ticket') === 'tk-1', `the frame shows ${frame.src}`);
    } finally {
      m.dispose();
    }
  });

  // The framed page wears this page's theme, as painted: a mode always, so
  // the other computer's own never decides it.
  await test('the framed page is handed the theme this page painted, and always a mode', async () => {
    const cases = [
      [{ theme: 'dark', themeSystem: '1' }, { theme: 'dark', mode: 'system' }],
      [{ theme: 'light', themeMode: 'system', themeSystem: '1' }, { theme: 'light', mode: 'system' }],
      [{ theme: 'light' }, { theme: 'light', mode: 'light' }],
      [{ theme: 'dark', themeMode: 'dark' }, { theme: 'dark', mode: 'dark' }],
    ];
    for (const [dataset, want] of cases) {
      const got = paintedTheme(dataset);
      assert(JSON.stringify(got) === JSON.stringify(want), `painted ${JSON.stringify(dataset)} hands ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
  });

  // The app's menu commands land in the window's top page. A framed window
  // passes on the ones the sessions page acts on to the framed page, at that
  // server's origin only; the framed page takes those alone, and only from
  // the page that frames it.
  await test('menu commands reach the framed page, and the framed page takes only those, only from its framer', async () => {
    const host = stubHost();
    host.switchServer = async () => {};
    /** @type {Array<[any, string]>} */
    const posted = [];
    const m = await mount(stubApi([]), {
      host,
      framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/fr4me/win/w1' },
      postToFrame: (/** @type {any} */ message, /** @type {string} */ origin) => { posted.push([message, origin]); },
    });
    try {
      window.dispatchEvent(new CustomEvent('juggler:open-project'));
      window.dispatchEvent(new CustomEvent('juggler:new-window'));
      window.dispatchEvent(new CustomEvent('juggler:open-about'));
      assert(JSON.stringify(posted) === JSON.stringify([[{ type: 'juggler:open-project', detail: null }, 'http://devbox.invalid:3939']]),
        `posted ${JSON.stringify(posted)}`);
    } finally {
      m.dispose();
    }
    window.dispatchEvent(new CustomEvent('juggler:open-project'));
    assert(posted.length === 1, 'a page taken down still passed a command on');

    const framer = document.createElement('iframe');
    document.body.appendChild(framer);
    const framerWin = /** @type {Window} */ (framer.contentWindow);
    /** @type {string[]} */
    const seen = [];
    const onOpen = () => { seen.push('open-project'); };
    const onClose = () => { seen.push('close'); };
    window.addEventListener('juggler:open-project', onOpen);
    window.addEventListener('juggler:window-close-requested', onClose);
    const stop = relayFramerEvents(window, framerWin);
    try {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:open-project', detail: null }, source: framerWin }));
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:open-project' }, source: window }));
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:window-close-requested', detail: { ackToken: 'x' } }, source: framerWin }));
      window.dispatchEvent(new MessageEvent('message', { data: 'juggler:open-project', source: framerWin }));
      assert(JSON.stringify(seen) === '["open-project"]', `the framed page took ${JSON.stringify(seen)}`);
      stop();
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'juggler:open-project' }, source: framerWin }));
      assert(seen.length === 1, 'a stopped relay still passed a command on');
    } finally {
      stop();
      window.removeEventListener('juggler:open-project', onOpen);
      window.removeEventListener('juggler:window-close-requested', onClose);
      framer.remove();
    }
  });

  // The menu's Open (open-project) on the sessions page runs Open folder…:
  // the folder chooser in the app, the path field in a browser.
  await test('the menu\'s Open runs Open folder…', async () => {
    const m = await mount(stubApi([]));
    try {
      window.dispatchEvent(new CustomEvent('juggler:open-project'));
      const input = m.root.querySelector('.session-switcher-row[data-key="act:open"] .session-switcher-field input');
      assert(!!input && document.activeElement === input, `focus is on ${document.activeElement?.tagName}.${document.activeElement?.className}`);
    } finally {
      m.dispose();
    }
    const api = stubApi([]);
    const d = await mount(api, { host: stubHost('/picked/by-menu') });
    try {
      window.dispatchEvent(new CustomEvent('juggler:open-project'));
      await waitFor(() => api.calls.some((c) => c[0] === 'open' && c[1] === '/picked/by-menu'), { description: "the menu's pick opened" });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/picked/by-menu'), `the menu's Open opened ${JSON.stringify(api.calls)}`);
    } finally {
      d.dispose();
    }
  });

  await test('under en-XA the server chooser and the frame speak the pseudo-locale', async () => {
    await underPseudoLocale('machine-sessions-chooser', async () => {
      const h = stubHost();
      h.switchServer = async () => {};
      h.discover = async () => ({ servers: [{ name: 'devbox', url: 'http://192.168.1.9:3939' }] });
      const p = await mount(stubApi([]), { host: h, framed: { server: 'http://devbox.invalid:3939', frameCtl: 'http://127.0.0.1:5555/x/win/w1' } });
      try {
        const pop = await openChooser(p);
        await waitFor(() => !!pop.querySelector('.ms-found-server'), { description: 'the servers found' });
        const input = /** @type {HTMLInputElement|null} */ (pop.querySelector('input.ms-connect-input'));
        // The button names the server by its host alone, which no locale
        // translates; what it does is its title, below.
        const texts = [
          pop.getAttribute('aria-label') || '',
          pop.querySelector('.ms-found')?.getAttribute('aria-label') || '',
          pop.querySelector('.ms-chooser-local .ms-recent-name')?.textContent || '',
          input?.placeholder || '',
          input?.getAttribute('aria-label') || '',
          pop.querySelector('form.ms-connect button')?.textContent || '',
          p.root.querySelector('iframe')?.title || '',
          p.header.querySelector('button.ms-server-switch')?.title || '',
        ];
        // The host is the server's own name, and the placeholder's example an
        // address, which no locale translates.
        assert(texts.every((x) => isPseudoLocalized(x.replace('devbox.invalid', '').replace('http://devbox:3939', ''))),
          `not translated: ${JSON.stringify(texts)}`);
      } finally {
        p.dispose();
      }

      // The firewall advice, and its copy buttons; the commands are commands.
      const f = stubHost();
      f.switchServer = async () => {};
      f.discover = async () => ({ servers: [], firewall: true });
      const q = await mount(stubApi([]), { host: f });
      try {
        const pop = await openChooser(q);
        const note = () => /** @type {HTMLElement|null} */ (pop.querySelector('.ms-found-firewall'));
        await waitFor(() => !!note() && !note()?.hidden, { description: 'the firewall advice' });
        const texts = [
          note()?.firstElementChild?.textContent || '',
          ...[...(note()?.querySelectorAll('button') || [])].map((b) => b.getAttribute('aria-label') || ''),
        ];
        assert(texts.length === 3 && texts.every((x) => isPseudoLocalized(x)), `not translated: ${JSON.stringify(texts)}`);
      } finally {
        q.dispose();
      }
    });
  });

  // The switcher sits in the main column, after the welcome and notices; the
  // machine's ways in are a column of their own.
  await test('the switcher sits in the main column, and the ways in are a column of their own', async () => {
    const m = await mount(withExposure(stubApi(sessions, ['/work/epsilon'])), {
      host: stubHost(),
      config: { token: 't', version: 'v1.2.3', host: 'studio', local: true },
    });
    try {
      const main = m.root.querySelector(':scope > .ms-main');
      const side = m.root.querySelector(':scope > .ms-side');
      assert(!!main && !!side, 'the page is not split into the sessions\' column and the ways in');
      const sw = main?.querySelector(':scope > .ms-switcher > .session-switcher.session-switcher--page');
      assert(!!sw, 'the main column holds no switcher in page mode');
      assert(!!sw?.querySelector('.session-switcher-row[data-key="s:aaa"]') && !!sw?.querySelector('.session-switcher-row[data-key="r:/work/epsilon"]'),
        'the switcher does not list the sessions and the recent projects');
      assert(!!side?.querySelector('.ms-exposure') && !side?.querySelector('.session-switcher'), 'the ways in are not in a column of their own');
    } finally {
      m.dispose();
    }
    // A viewer with no ways in to show has a single column.
    const plain = await mount(stubApi([]));
    try {
      assert(!plain.root.querySelector('.ms-side'), 'a page with no ways in still has a column for them');
    } finally {
      plain.dispose();
    }
  });

  // The server's name and version are the window's title, in the header bar
  // beside the wordmark, not a heading over the page.
  await test('the header bar names the server and its version', () => {
    const titled = serverTitle({ token: 't', version: 'v1.2.3', host: 'studio', local: false });
    assert(titled.querySelector('.ms-subtitle')?.textContent === 'studio', `the server is not named by its machine alone: ${titled.textContent}`);
    assert(titled.querySelector('.ms-version')?.textContent === 'v1.2.3', 'no version');
    const here = serverTitle({ token: 't', version: '', host: '', local: true });
    assert(here.querySelector('.ms-subtitle')?.textContent === 'This computer' && !here.querySelector('.ms-version'),
      `this machine's title reads ${here.textContent}`);
  });

  // A section hidden (the switcher, while a project opens) takes no room,
  // whatever display the section's own rule gives it: an author `display`
  // beats the user agent's `[hidden]` unless the stylesheet says otherwise.
  await test('a hidden section takes no room, whatever its own rule\'s display', async () => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:absolute;left:-10000px;width:40rem;height:20rem;border:0';
    document.body.appendChild(frame);
    try {
      const doc = /** @type {Document} */ (frame.contentDocument);
      const win = /** @type {Window & typeof globalThis} */ (/** @type {unknown} */ (frame.contentWindow));
      const resp = await fetch(new URL('../../machine/sessions.css', import.meta.url));
      assert(resp.ok, `sessions.css: ${resp.status}`);
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync(await resp.text());
      doc.adoptedStyleSheets = [sheet];
      doc.body.innerHTML = '<section class="ms-section ms-switcher" hidden></section>';
      const hiddenSection = /** @type {HTMLElement} */ (doc.querySelector('.ms-switcher'));
      assert(win.getComputedStyle(hiddenSection).display === 'none',
        `a hidden section is drawn (display ${win.getComputedStyle(hiddenSection).display})`);
    } finally {
      frame.remove();
    }
  });

  // A window on another computer's server: its folders are not this machine's,
  // so nothing here offers this machine's folders, and it cannot be pointed at
  // a third server; a session still opens in the window.
  await test('in a window on a server by URL nothing offers this machine\'s folders or another server', async () => {
    const api = stubApi(sessions, ['/work/alpha']);
    const host = stubHost();
    const remoteHost = { attach: host.attach, answerClose: host.answerClose };
    const m = await mount(api, { host: remoteHost });
    try {
      clickRow(actionRow(m.root, 'act:open'));
      assert(!!m.root.querySelector('.session-switcher-row[data-key="act:open"] .session-switcher-field input'), 'Open folder… offers this machine\'s folders');
      assert(!m.root.querySelector('form.ms-connect') && !m.header.querySelector('.ms-server-switch'),
        'a window on a server by URL offers to switch to another server');
      window.dispatchEvent(new CustomEvent('juggler:folder-dropped', { detail: { path: '/dropped/here' } }));
      await nextTask();
      assert(!api.calls.some((c) => c[1] === '/dropped/here'), 'a folder dropped from this machine was opened there');
      clickRow(row(m.root, 'aaa'));
      assert(JSON.stringify(host.attached) === '["aaa"]', `attached ${JSON.stringify(host.attached)}`);
      assert(JSON.stringify(host.attachedLinks) === '["/p/alpha-0123abcd/"]', `attached at ${JSON.stringify(host.attachedLinks)}`);
    } finally {
      m.dispose();
    }
  });

  // A window on another computer's server comes back at the next launch on
  // that server's page. The app tells the page which project's session the
  // window was showing, and the page opens it by its project rather than its
  // id, which does not outlive a restart of that server. A session that will
  // not open leaves the window on the server's page, saying why.
  await test('in a window on a server by URL the page reopens the project the app hands it', async () => {
    const api = stubApi([]);
    const host = stubHost();
    /** @type {string[]} */
    const attachedProjects = [];
    let asked = 0;
    const remoteHost = {
      attach: async (/** @type {string} */ id, /** @type {string} */ project) => {
        host.attached.push(id);
        attachedProjects.push(project);
      },
      answerClose: host.answerClose,
      reopen: async () => { asked++; return '/home/me/proj'; },
    };
    const m = await mount(api, { host: remoteHost });
    try {
      await waitFor(() => host.attached.length > 0, { description: 'the reopened session shown in the window' });
      assert(asked === 1, `the app was asked ${asked} times what to reopen`);
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/home/me/proj'), `opened ${JSON.stringify(api.calls)}`);
      assert(JSON.stringify(host.attached) === '["new1"]' && JSON.stringify(attachedProjects) === '["/home/me/proj"]',
        `attached ${JSON.stringify(host.attached)} for ${JSON.stringify(attachedProjects)}`);
      // A session opened from the list names its project to the app too.
      api.sessions = sessions;
      await m.page.refresh();
      clickRow(row(m.root, 'aaa'));
      await nextTask();
      assert(attachedProjects[1] === '/work/alpha', `the session opened from the list was attached for ${attachedProjects[1]}`);
    } finally {
      m.dispose();
    }

    const gone = stubApi([]);
    gone.onOpen = async () => { throw new Error('no such folder'); };
    const goneHost = { ...remoteHost, attach: async () => { throw new Error('attached a session that did not open'); } };
    const g = await mount(gone, { host: goneHost });
    try {
      await waitFor(() => (g.root.querySelector('.ms-launch-error')?.textContent || '') !== '', { description: 'why it did not reopen' });
      const err = g.root.querySelector('.ms-launch-error')?.textContent || '';
      assert(err.includes('/home/me/proj') && err.includes('no such folder'), `the page says ${JSON.stringify(err)}`);
    } finally {
      g.dispose();
    }
  });

  await test('the desktop host offers this machine\'s folders and Change server only on this machine\'s server', () => {
    const local = /** @type {any} */ (desktopHost({ external: false }));
    const remote = /** @type {any} */ (desktopHost({ external: true }));
    const offers = typeof local.pickDirectory === 'function' && typeof local.switchServer === 'function'
      && typeof local.discover === 'function' && local.takesDroppedFolders;
    assert(offers,
      'a window on this machine\'s server lacks the folder chooser, Change server or folder drop');
    assert(!('connect' in local), 'the host offers connect, an action the app does not have');
    assert(!remote.pickDirectory && !remote.switchServer && !remote.discover && !remote.takesDroppedFolders,
      'a window on a server by URL offers this machine\'s folders or Change server');
    assert(typeof remote.attach === 'function' && typeof remote.answerClose === 'function', 'a window on a server by URL cannot open a session');
    assert(typeof remote.reopen === 'function' && !local.reopen,
      'only a window on a server by URL asks the app which session to reopen (this machine\'s windows are reopened by the app)');
  });

  await test('in an app too old to move its window the page moves it, and says to update the app', async () => {
    /** @type {string[]} */
    const went = [];
    const old = /** @type {any} */ (desktopHost({ external: true, movesNoWindow: true, go: (url) => { went.push(url); } }));
    assert(!old.reopen, 'the page asks an app with no reopen which project to reopen');
    await old.attach('s1', '/work/proj', '/p/proj-0123abcd/', 'c1');
    assert(went.length === 1, `the page moved the window ${went.length} times, want once, with no attach posted`);
    const to = new URL(went[0]);
    assert(to.pathname === '/p/proj-0123abcd/' && to.searchParams.get('c') === 'c1',
      `the window went to ${went[0]}, want the session's link at its conversation`);

    const current = /** @type {any} */ (desktopHost({ external: true, movesNoWindow: false, go: (url) => { went.push(url); } }));
    assert(typeof current.reopen === 'function', 'an app that has reopen is not asked');

    const unnamed = olderAppNotice('v0.8.2', { older: true, app: '' });
    assert(unnamed.includes('v0.8.2') && unnamed.includes('Update the app'), `an app too old to say its version: ${JSON.stringify(unnamed)}`);
    const named = olderAppNotice('v0.9.0', { older: true, app: 'v0.8.2' });
    assert(named.includes('v0.8.2') && named.includes('v0.9.0'), `an app that says its version: ${JSON.stringify(named)}`);
    assert(olderAppNotice('v0.9.0', { older: false, app: 'v0.9.0' }) === '', 'an app that is not older is told to update');
  });

  await test('in a desktop window a refused attach says why', async () => {
    const host = stubHost('/work/new');
    host.attach = async () => { throw new Error('That session has stopped.'); };
    const m = await mount(stubApi([]), { host });
    try {
      clickRow(actionRow(m.root, 'act:open'));
      await waitFor(() => !!m.root.querySelector('.ms-launch-error')?.textContent, { description: 'why it did not open' });
      const err = m.root.querySelector('.ms-launch-error');
      assert(!!err && (err.textContent || '').includes('That session has stopped.'), `error shown: ${err?.textContent}`);
    } finally {
      m.dispose();
    }
  });

  await test('a notice the page was opened with is shown', async () => {
    const m = await mount(stubApi([]), { notice: 'The session for /work/gone could not be opened.' });
    try {
      const err = m.root.querySelector('.ms-launch-error');
      assert(!!err && !(/** @type {HTMLElement} */ (err)).hidden && (err.textContent || '').includes('/work/gone'),
        `notice shown: ${err?.textContent}`);
    } finally {
      m.dispose();
    }
  });

  await test('the credential is read from the page configuration', () => {
    const doc = document.implementation.createHTMLDocument('cfg');
    const el = doc.createElement('script');
    el.type = 'application/json';
    el.id = 'machine-config';
    el.textContent = JSON.stringify({ token: 'tok', version: 'v9', host: 'box', local: true });
    doc.head.appendChild(el);
    const cfg = readPageConfig(doc);
    assert(cfg.token === 'tok' && cfg.version === 'v9' && cfg.host === 'box' && cfg.local === true, `config ${JSON.stringify(cfg)}`);
    assert(cfg.base === '', `a page served at the root read the base ${JSON.stringify(cfg.base)}`);
    el.textContent = JSON.stringify({ token: 'tok', base: '/juggler' });
    assert(readPageConfig(doc).base === '/juggler', `base read as ${JSON.stringify(readPageConfig(doc).base)}`);
    el.textContent = JSON.stringify({ token: 'tok', local: 'yes' });
    assert(readPageConfig(doc).local === false, 'anything but true read as a viewer on this machine');
    assert(readPageConfig(doc).open === '' && readPageConfig(doc).openMissing === false, 'a plain page read as a project link');
    el.textContent = JSON.stringify({ token: 'tok', open: '/work/zeta' });
    assert(readPageConfig(doc).open === '/work/zeta', `open read as ${JSON.stringify(readPageConfig(doc).open)}`);
    el.textContent = JSON.stringify({ token: 'tok', openMissing: true });
    assert(readPageConfig(doc).openMissing === true, 'a link to no known project not read as one');
    assert(readPageConfig(doc).confirm === false, 'a link a visitor reached from here read as one to ask about');
    el.textContent = JSON.stringify({ token: 'tok', open: '/work/zeta', confirm: true });
    assert(readPageConfig(doc).confirm === true, 'a link reached from another site not read as one to ask about');
    assert(JSON.stringify(readPageConfig(doc).panels) === '[]', 'a page with no panels read some');
    el.textContent = JSON.stringify({ token: 'tok', panels: ['/v1/machine/panels/a.js', 7] });
    assert(JSON.stringify(readPageConfig(doc).panels) === '["/v1/machine/panels/a.js"]',
      `panels read as ${JSON.stringify(readPageConfig(doc).panels)}`);
  });

  // A project's link is where its session is served; while it has no running
  // session the server serves this page there instead, told to open the
  // project (config.open). It opens it — waiting for a spawn in flight — and
  // reloads the link, which is then the session. It never reloads into a
  // session that is not running, which would only serve this page again.
  await test('a project\'s link opens its project, then reloads into it', async () => {
    const api = stubApi([]);
    const nav = stubNavigate();
    let reloads = 0;
    const m = await mount(api, {
      navigate: nav.navigate,
      reload: () => { reloads++; },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/zeta' },
    });
    try {
      await waitFor(() => reloads > 0, { description: 'the linked project opened' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/zeta' && c[2] === true), `opened ${JSON.stringify(api.calls)}, want with wait`);
      assert(reloads === 1 && nav.went.length === 0, `reloaded ${reloads} times, went to ${JSON.stringify(nav.went)}`);
      const note = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-opening'));
      assert(!!note && !note.hidden && (note.textContent || '').includes('zeta'), `opening note ${note?.textContent}`);
    } finally {
      m.dispose();
    }

    const gone = stubApi([]);
    gone.onOpen = async () => { throw new Error('no such folder'); };
    const g = await mount(gone, {
      reload: () => { throw new Error('reloaded into a session that did not open'); },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/gone' },
    });
    try {
      await waitFor(() => (g.root.querySelector('.ms-launch-error')?.textContent || '') !== '', { description: 'why it did not open' });
      assert((g.root.querySelector('.ms-launch-error')?.textContent || '').includes('no such folder'), 'the failure does not say why');
      assert(/** @type {HTMLElement} */ (g.root.querySelector('.ms-opening')).hidden, 'still says it is opening a project that failed');
    } finally {
      g.dispose();
    }

    const failed = stubApi([]);
    failed.onOpen = async (project) => ({ id: 'e1', project, link: '/p/bad-0123abcd/', state: 'error', error: 'spawn failed: no binary', busy: false, startedAt: '' });
    const f = await mount(failed, {
      reload: () => { throw new Error('reloaded into a session that failed'); },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/bad' },
    });
    try {
      await waitFor(() => (f.root.querySelector('.ms-launch-error')?.textContent || '') !== '', { description: 'why it failed' });
      assert((f.root.querySelector('.ms-launch-error')?.textContent || '').includes('spawn failed: no binary'), 'the failure does not say why');
      assert(/** @type {HTMLElement} */ (f.root.querySelector('.ms-opening')).hidden, 'still says it is opening a project that failed');
    } finally {
      f.dispose();
    }
  });

  await test('a project\'s link waits out a restart before it reloads', async () => {
    const api = stubApi([]);
    const answers = [
      { state: 'restarting', nextRestartAt: new Date(NOW + 3000).toISOString() },
      { state: 'running' },
    ];
    api.onOpen = async (project) => ({ id: 'r1', project, link: '/p/zeta-0123abcd/', busy: false, startedAt: '', ...answers.shift() });
    /** @type {number[]} */
    const slept = [];
    /** @type {string[]} */
    const notes = [];
    let reloads = 0;
    const m = await mount(api, {
      reload: () => { reloads++; },
      // It may be asked before mount returns, so it reads the page from the
      // document rather than from m.
      sleep: async (/** @type {number} */ ms) => {
        slept.push(ms);
        notes.push(document.querySelector('.ms-opening')?.textContent || '');
      },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/zeta' },
    });
    try {
      await waitFor(() => reloads > 0, { description: 'the restarted project reloaded' });
      assert(reloads === 1, `reloaded ${reloads} times, want once, after the restart`);
      assert(api.calls.filter((c) => c[0] === 'open').length === 2, `opened ${JSON.stringify(api.calls)}, want twice`);
      assert(slept.length === 1 && slept[0] === 3000, `slept ${JSON.stringify(slept)}, want until the restart is due`);
      assert(notes[0].includes('restart') && notes[0].includes('zeta'), `while it waited the page said ${JSON.stringify(notes[0])}`);
    } finally {
      m.dispose();
    }
  });

  // A page another site sent the visitor to asks before it opens anything.
  await test('a project\'s link reached from another site asks before opening', async () => {
    const api = stubApi([]);
    let reloads = 0;
    const m = await mount(api, {
      reload: () => { reloads++; },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/zeta', confirm: true },
    });
    try {
      await nextTask();
      assert(!api.calls.some((c) => c[0] === 'open'), `opened before asking: ${JSON.stringify(api.calls)}`);
      const ask = /** @type {HTMLButtonElement|null} */ (m.root.querySelector('button.ms-opening-confirm'));
      assert(!!ask && (ask.textContent || '').includes('zeta'), `no button to open it: ${ask?.textContent}`);
      /** @type {HTMLButtonElement} */ (ask).click();
      await waitFor(() => reloads > 0, { description: 'the project opened once asked' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/zeta'), `opened ${JSON.stringify(api.calls)}`);
    } finally {
      m.dispose();
    }
  });

  // In a desktop window the link is already the window's page: the session is
  // reloaded into it, not attached through the app.
  await test('in a desktop window a project\'s link reloads into its session', async () => {
    const host = stubHost();
    let reloads = 0;
    const m = await mount(stubApi([]), {
      host,
      reload: () => { reloads++; },
      config: { token: 't', version: 'v1.2.3', host: 'studio', open: '/work/zeta' },
    });
    try {
      await waitFor(() => reloads > 0, { description: 'the linked project opened' });
      assert(host.attached.length === 0, `attached ${JSON.stringify(host.attached)} instead of reloading`);
    } finally {
      m.dispose();
    }
  });

  // The link the page was served at names the project by its old folder, or
  // by a recents entry spelled otherwise, while its session is served under
  // another: reloading this link would only serve the page again, forever.
  await test('a project\'s link whose session opens under another link goes there', async () => {
    const api = stubApi([]);
    const nav = stubNavigate();
    const m = await mount(api, {
      navigate: nav.navigate,
      reload: () => { throw new Error('reloaded a link that serves no session'); },
      config: { token: 't', version: 'v1', host: 'studio', open: '/work/zeta', link: '/p/zeta-old00000/' },
    });
    try {
      await waitFor(() => nav.went.length > 0, { description: 'gone to the session\'s link' });
      assert(JSON.stringify(nav.went) === '["/p/new1-0123abcd/"]', `went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }

    const host = stubHost();
    const d = await mount(stubApi([]), {
      host,
      reload: () => { throw new Error('reloaded a link that serves no session'); },
      config: { token: 't', version: 'v1', host: 'studio', open: '/work/zeta', link: '/p/zeta-old00000/' },
    });
    try {
      await waitFor(() => host.attached.length > 0, { description: 'the window attached to the session' });
      assert(JSON.stringify(host.attachedLinks) === '["/p/new1-0123abcd/"]', `attached ${JSON.stringify(host.attachedLinks)}`);
    } finally {
      d.dispose();
    }
  });

  // The open's answer never comes back — lost on the way, over a remote
  // connection — while the server's list shows the session running: the page
  // goes by the list rather than wait on the answer.
  await test('a project\'s link goes to its session once the list shows it running', async () => {
    const api = stubApi([]);
    api.onOpen = () => new Promise(() => {});
    let reloads = 0;
    const m = await mount(api, {
      reload: () => { reloads++; },
      config: { token: 't', version: 'v1', host: 'studio', open: '/work/zeta', link: '/p/zeta-0123abcd/' },
    });
    try {
      await nextTask();
      assert(reloads === 0, 'reloaded with nothing running');
      api.sessions = [{ id: 's1', project: '/work/zeta', link: '/p/zeta-0123abcd/', state: 'starting', busy: false, startedAt: '' }];
      await m.page.refresh();
      assert(reloads === 0, 'reloaded into a session still starting');
      api.sessions = [{ ...api.sessions[0], state: 'running' }];
      await m.page.refresh();
      await waitFor(() => reloads > 0, { description: 'reloaded into the running session' });
      assert(reloads === 1, `reloaded ${reloads} times`);
    } finally {
      m.dispose();
    }
  });

  // The open itself was lost: the server's list never shows the project. The
  // page cannot tell that from a spawn that is slow, so it asks again only
  // on evidence — the server became unreachable and came back, or the
  // project's session it had listed went away — and an open asked again joins
  // whatever spawn is already in flight.
  await test('a project\'s link asks again once its open may have been lost', async () => {
    const api = stubApi([]);
    /** @type {Array<(s: any) => void>} */
    const pending = [];
    api.onOpen = () => new Promise((resolve) => { pending.push(resolve); });
    const list = api.listSessions;
    let down = false;
    api.listSessions = async () => {
      if (down) throw new ControlApiError(0, 'Failed to fetch');
      return list();
    };
    let reloads = 0;
    const m = await mount(api, {
      reload: () => { reloads++; },
      config: { token: 't', version: 'v1', host: 'studio', open: '/work/zeta', link: '/p/zeta-0123abcd/' },
    });
    const opens = () => api.calls.filter((/** @type {any[]} */ c) => c[0] === 'open').length;
    try {
      await waitFor(() => opens() === 1, { description: 'the first open' });
      await m.page.refresh();
      assert(opens() === 1, `asked again with no sign the open was lost: ${opens()}`);
      down = true;
      await m.page.refresh();
      assert(opens() === 1, `asked again while the server was unreachable: ${opens()}`);
      down = false;
      await m.page.refresh();
      assert(opens() === 2, `did not ask again once the server was back: ${opens()}`);

      // The session it listed goes away (a crashed child the server gave up
      // waiting for): asked again.
      api.sessions = [{ id: 's1', project: '/work/zeta', link: '/p/zeta-0123abcd/', state: 'restarting', busy: false, startedAt: '' }];
      await m.page.refresh();
      assert(opens() === 2, `asked again while its session was listed: ${opens()}`);
      api.sessions = [];
      await m.page.refresh();
      assert(opens() === 3, `did not ask again once its session was gone: ${opens()}`);

      // The first open's answer arriving late still counts.
      pending[0]({ id: 's2', project: '/work/zeta', link: '/p/zeta-0123abcd/', state: 'running', busy: false, startedAt: '' });
      await waitFor(() => reloads > 0, { description: 'reloaded into the session' });
      assert(reloads === 1, `reloaded ${reloads} times`);
    } finally {
      m.dispose();
    }
  });

  await test('a project\'s link that names no known project says so, and opens nothing', async () => {
    const api = stubApi([]);
    const m = await mount(api, { config: { token: 't', version: 'v1.2.3', host: 'studio', openMissing: true } });
    try {
      const err = /** @type {HTMLElement|null} */ (m.root.querySelector('.ms-launch-error'));
      assert(!!err && !err.hidden && (err.textContent || '').trim() !== '', `notice shown: ${err?.textContent}`);
      assert(!api.calls.some((c) => c[0] === 'open'), `opened ${JSON.stringify(api.calls)}`);
    } finally {
      m.dispose();
    }
  });

  await test('under en-XA a project\'s link speaks the pseudo-locale', async () => {
    await underPseudoLocale('machine-sessions-link', async () => {
      const missing = await mount(stubApi([]), { config: { token: 't', version: 'v1', host: 'studio', openMissing: true } });
      try {
        const shown = missing.root.querySelector('.ms-launch-error')?.textContent || '';
        assert(isPseudoLocalized(shown), `the missing-project notice was not translated: ${JSON.stringify(shown)}`);
      } finally {
        missing.dispose();
      }
      // A name with no letters, so the parameter, which is data, cannot read as English.
      const opening = await mount(stubApi([]), {
        reload: () => {},
        config: { token: 't', version: 'v1', host: 'studio', open: '/1/2' },
      });
      try {
        const shown = opening.root.querySelector('.ms-opening')?.textContent || '';
        assert(isPseudoLocalized(shown) && shown.includes('2'), `the opening note was not translated: ${JSON.stringify(shown)}`);
      } finally {
        opening.dispose();
      }
      const restarting = stubApi([]);
      restarting.onOpen = async (project) => ({ id: 'r1', project, link: '/p/2-0123abcd/', state: 'restarting', busy: false, startedAt: '' });
      /** @type {string[]} */
      const notes = [];
      const waiting = await mount(restarting, {
        reload: () => {},
        // Never wakes: the note while it waits is all this asks.
        sleep: async () => {
          notes.push(document.querySelector('.ms-opening')?.textContent || '');
          await new Promise(() => {});
        },
        config: { token: 't', version: 'v1', host: 'studio', open: '/1/2' },
      });
      try {
        await waitFor(() => notes.length > 0, { description: 'the restart wait shown' });
        assert(isPseudoLocalized(notes[0]) && notes[0].includes('2'), `the restart note was not translated: ${JSON.stringify(notes[0])}`);
      } finally {
        waiting.dispose();
      }
      const asking = await mount(stubApi([]), { config: { token: 't', version: 'v1', host: 'studio', open: '/1/2', confirm: true } });
      try {
        const shown = asking.root.querySelector('button.ms-opening-confirm')?.textContent || '';
        assert(isPseudoLocalized(shown) && shown.includes('2'), `the open button was not translated: ${JSON.stringify(shown)}`);
      } finally {
        asking.dispose();
      }
    });
  });

  // A ⌘-click (Ctrl elsewhere) opens a session's link, or a recent project's,
  // in a tab of its own, so a link copied or bookmarked from there outlives
  // the session; a plain click on a recent opens the project here, then goes
  // to it.
  await test('a ⌘-click opens a session\'s or a recent project\'s link in a new tab', async () => {
    const api = stubApi(sessions, ['/work/zeta'], { '/work/zeta': '/p/zeta-89abcdef/' });
    const nav = stubNavigate();
    const m = await mount(api, { navigate: nav.navigate, openTab: nav.openTab });
    try {
      clickRow(row(m.root, 'aaa'), { metaKey: true });
      clickRow(recentRow(m.root, '/work/zeta'), { metaKey: true });
      await nextTask();
      assert(JSON.stringify(nav.tabs) === '["/p/alpha-0123abcd/","/p/zeta-89abcdef/"]', `opened tabs at ${JSON.stringify(nav.tabs)}`);
      assert(!api.calls.some((c) => c[0] === 'open') && nav.went.length === 0, 'a ⌘-click on a recent opened it here');
      clickRow(recentRow(m.root, '/work/zeta'));
      await waitFor(() => nav.went.length > 0, { description: 'the recent project opened' });
      assert(api.calls.some((c) => c[0] === 'open' && c[1] === '/work/zeta'), `opened ${JSON.stringify(api.calls)}`);
      assert(JSON.stringify(nav.went) === '["/p/new1-0123abcd/"]', `went to ${JSON.stringify(nav.went)}`);
    } finally {
      m.dispose();
    }
  });

  // ⌘K (Ctrl+K elsewhere) anywhere on the page puts the cursor in the filter.
  await test('⌘K anywhere on the page puts the cursor in the filter', async () => {
    const m = await mount(stubApi(sessions));
    const mod = isMac() ? { metaKey: true } : { ctrlKey: true };
    try {
      const input = m.root.querySelector('.session-switcher-input');
      /** @type {HTMLElement|null} */ (document.activeElement)?.blur?.();
      const shifted = new KeyboardEvent('keydown', { key: 'k', shiftKey: true, bubbles: true, cancelable: true, ...mod });
      document.body.dispatchEvent(shifted);
      assert(document.activeElement !== input && !shifted.defaultPrevented, 'a shifted ⌘K went to the filter');
      const press = new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...mod });
      document.body.dispatchEvent(press);
      assert(!!input && document.activeElement === input, `focus is on ${document.activeElement?.tagName}.${document.activeElement?.className}`);
      assert(press.defaultPrevented, '⌘K was left to the browser too');
    } finally {
      m.dispose();
    }
    const late = new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...mod });
    document.body.dispatchEvent(late);
    assert(!late.defaultPrevented, 'a page taken down still takes ⌘K');
  });

  return { passed, failed, errors };
}
