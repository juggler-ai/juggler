//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Connectivity tab — how other devices get in, and who already has.
 *
 * LAN access and tunnels belong to the machine server, and a viewer on this
 * machine switches them here, through the session's /api/connectivity/lan and
 * /api/connectivity/tunnel. Each way in is a row (`[data-row]`) in a group
 * (`[data-group]`); once open, it shows its addresses as lines: the address
 * as a link, a copy button, and a QR button that shows the QR — this
 * session's, with this session's link and the machine's sessions page beside
 * it, where the machine server names the session there. Detail is folded into
 * disclosures (`details[data-more]`) that stay open across redraws. A viewer
 * off this machine, or a session with no machine server (`exposure: false`),
 * sees only the other clients and the proxy box. The component is driven
 * through its own refresh path against a stubbed fetch.
 * @module unit-tests/connectivity-test
 */

import { assert, waitFor } from '../utilities/test-helpers.js';
import wsService from '../../js/services/websocket.js';
import { underPseudoLocale, assertPseudoLocalized } from '../utilities/pseudo-locale.js';
import '../../js/components/settings-panel.js';
import { ExposureView } from '../../js/components/connectivity/exposure-view.js';
import { PairRequestsView } from '../../js/components/connectivity/pair-requests-view.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/** A QR drawing as the server sends one (internal/qrsvg). */
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><g fill="currentColor"><rect x="0" y="0" width="7" height="1"/></g></svg>';

/** The QR of a session's own link, told apart from the machine's by its size. */
const SESSION_QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 25"><g fill="currentColor"><rect x="1" y="1" width="5" height="1"/></g></svg>';

/**
 * Which drawing a QR box holds: its SVG's viewBox.
 * @param {Element|null|undefined} box - A .connectivity-qr.
 * @returns {string|null|undefined} The viewBox.
 */
const qrOf = (box) => box?.querySelector('svg')?.getAttribute('viewBox');

/**
 * A LAN address as the machine server names it to a session that asked about
 * itself: the machine's root, and the session there.
 * @param {string} root - The machine's address.
 * @returns {any} The URL entry.
 */
const lanURL = (root) => ({ url: root, interface: 'en0', qr: QR, session: { url: `${root}s/abc123/`, qr: SESSION_QR } });

/**
 * A stand-in for the session's connectivity routes, recording each call.
 * @param {{exposure: boolean, clients?: any[], wayIn?: any, machine?: string, server?: any, lan?: any, tunnel?: any, launch?: any, holdLaunchRead?: Promise<void>, onLaunchRead?: (v?: any) => void, fail?: string, you?: any, minted?: any, devices?: any[], tailscale?: any}} state -
 *   What the routes answer; `clients` is the viewer list, `wayIn` a remote viewer's own way in, `machine`
 *   the server's computer's name, `fail` names a path whose PUT fails, `holdLaunchRead` holds each launch
 *   read's answer, and `onLaunchRead` is told when one is asked. `you` is who a remote viewer is,
 *   `minted` what a pairing code's mint answers, `devices` the paired devices and `tailscale` Tailscale.
 * @returns {{restore: () => void, calls: {method: string, url: string, body: any}[], state: any}} Handle.
 */
function installConnectivityFetch(state) {
  const orig = window.fetch;
  /** @type {{method: string, url: string, body: any}[]} */
  const calls = [];
  const ok = (/** @type {any} */ body) => ({ ok: true, status: 200, json: async () => body });
  window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: u, body });
    if (method === 'PUT' && u === state.fail) {
      return {
        ok: false, status: 502, statusText: 'Bad Gateway',
        text: async () => JSON.stringify({ error: 'cloudflared is not installed' }),
        json: async () => ({ error: 'cloudflared is not installed' }),
      };
    }
    if (u === '/api/connectivity') {
      const clients = state.clients || [];
      return ok({ clientCount: clients.length || 1, clients, exposure: state.exposure, ...(state.you ? { you: state.you } : {}) });
    }
    if (u === '/api/connectivity/ways-in') {
      return ok(state.wayIn || {});
    }
    if (u === '/api/version') {
      return ok({ version: 'v0.0.0', name: state.machine || '' });
    }
    if (u === '/api/connectivity/lan' && method === 'PUT' && 'open' in body) {
      state.lan = body.open ? { ...state.lan, open: true, openCallers: [] } : { ...state.lan, open: false, openCallers: undefined };
      return ok(state.lan);
    }
    if (u.startsWith('/api/connectivity/lan/open/') && method === 'DELETE') {
      const address = decodeURIComponent(u.slice('/api/connectivity/lan/open/'.length));
      state.lan = { ...state.lan, openCallers: (state.lan.openCallers || []).filter((/** @type {any} */ c) => c.address !== address) };
      return ok(state.lan);
    }
    if (u === '/api/connectivity/lan') {
      if (method === 'PUT') {
        state.lan = body.enabled
          ? { enabled: true, urls: [lanURL('http://192.168.1.4:3939/'), lanURL('http://10.0.0.7:3939/')] }
          : { enabled: false, urls: [] };
      }
      return ok(state.lan);
    }
    if (u === '/api/connectivity/launch') {
      if (method === 'PUT') {
        state.launch = { ...state.launch, ...body };
        return ok(state.launch);
      }
      // A read held by the test answers with what was saved when it was asked.
      const asked = { lanOnLaunch: false, wanOnLaunch: '', ...state.launch };
      state.onLaunchRead?.();
      if (state.holdLaunchRead) await state.holdLaunchRead;
      return ok(asked);
    }
    if (u === '/api/connectivity/server') {
      return ok(state.server || { status: 'ok', pid: 4242, addr: '127.0.0.1:3939', appStarted: true });
    }
    if (u === '/api/connectivity/tunnel') {
      if (method === 'PUT') {
        state.tunnel = {
          ...state.tunnel,
          running: body.mode
            ? { mode: body.mode, url: 'https://quiet-fox.trycloudflare.com/', relay: true, qr: QR, session: { url: 'https://quiet-fox.trycloudflare.com/s/abc123/', qr: SESSION_QR } }
            : null,
        };
      }
      return ok(state.tunnel);
    }
    if (u.startsWith('/api/connectivity/pairing/password')) {
      // Unset in state, the build has no password routes.
      if (!state.password) return { ok: false, status: 404, statusText: 'Not Found', text: async () => '', json: async () => ({}) };
      const path = u.split('?')[0];
      if (path.endsWith('/suggestion')) return ok({ password: 'apple-river-stone-cloud' });
      if (path.endsWith('/resume')) state.password = { ...state.password, paused: false, tries: 0 };
      else if (method === 'PUT') state.password = { ...state.password, set: true, setAt: new Date().toISOString() };
      else if (method === 'DELETE') state.password = { set: false, pairedDevices: 0 };
      return ok(state.password);
    }
    if (u === '/api/connectivity/pairing' || u === '/pair/new') {
      return ok(state.minted);
    }
    if (u === '/api/connectivity/devices') {
      if (method === 'DELETE') state.devices = [];
      return ok({ devices: state.devices || [] });
    }
    if (u.startsWith('/api/connectivity/devices/')) {
      const id = decodeURIComponent(u.slice('/api/connectivity/devices/'.length));
      if (method === 'DELETE') state.devices = (state.devices || []).filter((/** @type {any} */ d) => d.id !== id);
      if (method === 'PUT') state.devices = (state.devices || []).map((/** @type {any} */ d) => (d.id === id ? { ...d, name: body.name } : d));
      return ok({ id });
    }
    if (u === '/api/connectivity/tailscale') {
      if (method === 'PUT') state.tailscale = { ...state.tailscale, owner: body.owner };
      return ok(state.tailscale || { installed: false, running: false, port: 3939, command: 'tailscale serve --bg 3939', owner: true });
    }
    if (u === '/pair/forget') {
      return { ok: true, status: 204, json: async () => null };
    }
    return { ok: false, status: 404, statusText: 'Not Found', text: async () => '', json: async () => ({}) };
  });
  return { restore: () => { window.fetch = orig; }, calls, state };
}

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
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => Promise<void>|void} fn
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /**
   * Mount a settings-panel, render the connectivity fields, and let the tab
   * load its state from the stubbed routes.
   * @param {object} connectivity - The seeded connectivity state.
   * @returns {Promise<{el: any, tab: any}>} The mounted element (caller removes it) and its tab.
   */
  const mountWith = async (connectivity) => {
    const el = /** @type {any} */ (document.createElement('settings-panel'));
    document.body.appendChild(el);
    const tab = el._tabs.connectivity;
    tab.connectivity = connectivity;
    tab.renderConnectivityFields();
    await tab.refreshConnectivity();
    return { el, tab };
  };

  /**
   * Run fn with the routes stubbed by state, restoring fetch after.
   * @param {any} state - The stand-in's state.
   * @param {(api: ReturnType<typeof installConnectivityFetch>) => Promise<void>} fn
   */
  const withRoutes = async (state, fn) => {
    const api = installConnectivityFetch(state);
    try {
      await fn(api);
    } finally {
      api.restore();
    }
  };

  const now = Date.now();
  /**
   * What the API reports: this client and three others, one of them a tunnel's
   * caller its transport named. This client is named as the tab will read it
   * when drawn from what this answers: the socket's id, which it may be given
   * at any point in the run, or none yet.
   * @returns {object} The connectivity state.
   */
  const withClients = () => ({
    clientCount: 4,
    exposure: false,
    clients: [
      { id: wsService.clientId || 'self-client', origin: 'local', detail: '', userAgent: '', connectedAt: now - 60_000 },
      { id: 'c-lan', origin: 'lan', detail: '192.168.1.9', userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1', connectedAt: now - 30_000 },
      { id: 'c-remote', origin: 'remote', detail: 'Direct P2P', userAgent: '', connectedAt: now - 10_000 },
      { id: 'c-named', origin: 'remote', detail: 'Direct P2P', name: 'Alice', userAgent: '', connectedAt: now - 5_000 },
    ],
  });

  /**
   * The buttons in a section, by label.
   * @param {Element|null} scope
   * @param {string} label
   * @returns {HTMLButtonElement|undefined} The button.
   */
  const button = (scope, label) => /** @type {HTMLButtonElement|undefined} */ (
    [...(scope?.querySelectorAll('button') || [])].find((b) => b.textContent === label));

  /**
   * A row of the view, by its key.
   * @param {Element} el - The mounted panel.
   * @param {string} key - Its data-row.
   * @returns {HTMLElement|null} The row.
   */
  const rowOf = (el, key) => /** @type {HTMLElement|null} */ (el.querySelector(`#connectivity-view [data-row="${key}"]`));

  /**
   * A group of the view, by its key.
   * @param {Element} el - The mounted panel.
   * @param {string} key - Its data-group.
   * @returns {HTMLElement|null} The group.
   */
  const groupOf = (el, key) => /** @type {HTMLElement|null} */ (el.querySelector(`#connectivity-view [data-group="${key}"]`));

  /**
   * A disclosure in scope, opened as the viewer would open it to look inside.
   * @param {Element|null} scope
   * @param {string} key - Its data-more.
   * @returns {HTMLDetailsElement|null} The disclosure.
   */
  const unfold = (scope, key) => {
    const details = /** @type {HTMLDetailsElement|null} */ (scope?.querySelector(`details[data-more="${key}"]`) || null);
    if (details) details.open = true;
    return details;
  };

  /**
   * The address lines a row leads with: those in its body, not those folded
   * away or beside a QR.
   * @param {Element|null} row
   * @returns {HTMLElement[]} The lines.
   */
  const leadLines = (row) => /** @type {HTMLElement[]} */ ([...(row?.querySelectorAll('.connectivity-row-body > .connectivity-address') || [])]);

  /**
   * An address line's QR panel: the one under the line, not one of the lines
   * beside its QR.
   * @param {Element|null|undefined} line - A .connectivity-address.
   * @returns {HTMLElement|null} The panel.
   */
  const qrPanelOf = (line) => /** @type {HTMLElement|null} */ (line?.querySelector(':scope > .connectivity-qr-panel') || null);

  /**
   * Press an address line's QR code button.
   * @param {Element|null|undefined} line - A .connectivity-address.
   * @returns {HTMLElement|null} Its QR panel.
   */
  const showQR = (line) => {
    const toggle = /** @type {HTMLButtonElement|null} */ (line?.querySelector(':scope > .connectivity-address-row > .connectivity-qr-toggle') || null);
    assert(!!toggle && toggle.textContent === 'QR code', `no QR code button on ${line?.textContent}`);
    /** @type {HTMLButtonElement} */ (toggle).click();
    return qrPanelOf(line);
  };

  /**
   * The links in scope, by href.
   * @param {Element|null|undefined} scope
   * @returns {(string|null)[]} Them.
   */
  const hrefsIn = (scope) => [...(scope?.querySelectorAll('a') || [])].map((a) => a.getAttribute('href'));

  await run('Start LAN access turns it on, and each address is a line whose QR is this session\'s, with the machine\'s sessions beside it', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const row = rowOf(el, 'lan');
        assert(!row?.querySelector('input[role=switch], .toggle-switch'), 'LAN access is a switch, unlike the tunnel rows');
        const start = button(row, 'Start LAN access');
        assert(!!start, 'no Start LAN access button');
        assert(el.querySelectorAll('.connectivity-address').length === 0, 'addresses shown while LAN access is off');

        /** @type {HTMLButtonElement} */ (start).click();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT');
        assert(put?.url === '/api/connectivity/lan' && put.body.enabled === true, `start sent ${JSON.stringify(put)}`);

        const on = rowOf(el, 'lan');
        const lines = leadLines(on);
        assert(lines.length === 2, `${lines.length} address lines, want 2`);
        // At rest a line says where it is and offers its QR, which shows only
        // once asked for.
        const link = lines[0].querySelector(':scope > .connectivity-address-row > a.connectivity-address-link');
        assert(link?.textContent === '192.168.1.4:3939' && link.getAttribute('href') === 'http://192.168.1.4:3939/',
          `the line does not say where it is: ${lines[0].textContent}`);
        assert(!(lines[0].textContent || '').includes('en0'), `a lone IP address names its interface: ${lines[0].textContent}`);
        assert(qrPanelOf(lines[0])?.hidden === true, 'the line shows a QR no one asked for');
        assert((on?.querySelector('.connectivity-row-status')?.textContent || '').includes('on this network'),
          `the row does not say who it is for: ${on?.textContent}`);
        const panel = showQR(lines[0]);
        assert(panel?.hidden === false, 'QR code did not show the QR');
        assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 25 25', `the QR is ${qrOf(panel?.querySelector('.connectivity-qr'))}, not this session's`);
        assert(JSON.stringify(hrefsIn(panel)) === JSON.stringify(['http://192.168.1.4:3939/s/abc123/', 'http://192.168.1.4:3939/']),
          `beside the QR: ${JSON.stringify(hrefsIn(panel))}`);

        const stop = button(rowOf(el, 'lan'), 'Stop LAN access');
        assert(!!stop, 'no Stop LAN access button once it is on');
        /** @type {HTMLButtonElement} */ (stop).click();
        await tab.pending;
        assert(api.calls.filter((c) => c.method === 'PUT').at(-1)?.body.enabled === false, 'stop did not turn it off');
        assert(el.querySelectorAll('.connectivity-address').length === 0, 'the addresses outlived LAN access');
      } finally {
        el.remove();
      }
    });
  });

  await run('the tab says whether the app or a terminal started the machine server, to a viewer on this machine only', async () => {
    const terminal = { status: 'ok', pid: 4242, addr: '127.0.0.1:3939', appStarted: false };
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, server: terminal }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @returns {string} What the server's line says. */
        const said = () => el.querySelector('#connectivity-view .connectivity-server')?.textContent || '';
        assert(said().includes('from a terminal') && said().includes('4242') && said().includes('127.0.0.1:3939'),
          `a terminal's server: ${JSON.stringify(said())}`);
        api.state.server = { status: 'ok', pid: 77, addr: '127.0.0.1:3939', appStarted: true };
        await tab.refreshConnectivity();
        assert(said().includes('Juggler app') && !said().includes('terminal'), `the app's server: ${JSON.stringify(said())}`);
      } finally {
        el.remove();
      }
    });
    await withRoutes({ exposure: false, server: terminal }, async (api) => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
      try {
        const line = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-view .connectivity-server'));
        const said = line && !line.hidden ? line.textContent || '' : '';
        assert(!said.includes('terminal') && !said.includes('4242'), `who started the server was shown to a viewer off this machine: ${JSON.stringify(said)}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/server'), 'the tab asked a viewer off this machine for the server');
      } finally {
        el.remove();
      }
    });
  });

  await run('an address the machine server names no session at is a line for the machine alone', async () => {
    const paired = { id: 'd1', name: 'iPhone · Safari', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }] }, tunnel: { modes: [], running: null }, devices: [paired] }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const line = leadLines(rowOf(el, 'lan'))[0];
        const panel = showQR(line);
        assert(JSON.stringify(hrefsIn(line)) === '["http://192.168.1.4:3939/"]', `line links ${JSON.stringify(hrefsIn(line))}`);
        assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 21 21', 'the line does not draw the machine\'s address');
        assert(!panel?.querySelector('.connectivity-address'), `a lone address offers a session's link beside its QR: ${panel?.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  // The note that other computers can find this one is there only while the
  // server says its announcement is running: one that failed to start, or a
  // server that announces nothing, gets no such claim.
  await run('LAN access says the machine is findable only while it is announced', async () => {
    const urls = [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }];
    const says = 'announces itself on the network';
    for (const [announced, want] of /** @type {[boolean|undefined, boolean][]} */ ([[true, true], [false, false], [undefined, false]])) {
      await withRoutes({ exposure: true, lan: { enabled: true, urls, announced }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const row = rowOf(el, 'lan');
          unfold(row, 'lan-options');
          const text = row?.textContent || '';
          assert(text.includes(says) === want, `announced ${announced}: the row ${want ? 'does not say' : 'says'} it is announced: ${text}`);
        } finally {
          el.remove();
        }
      });
    }
  });

  // A server whose announcements do not leave the machine says why. One macOS
  // keeps off the local network names the app to allow and, in a plain
  // browser — which cannot open System Settings — where that setting is; one
  // that failed any other way says what failed. Neither claims to be findable.
  // An app already switched on that macOS still blocks is one whose choice
  // must be reset: where the list can remove it (removable), by removing it so
  // macOS asks again; before that, only by switching it.
  await run('LAN access not announced says why, and in a browser where to allow it', async () => {
    const urls = [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }];
    const toggle = 'If it is on already, turn it off and on again.';
    const remove = 'If it is on already, remove it from that list with the − button, then stop and start LAN access here so macOS asks again.';
    /** @type {[any, string[], string[]][]} */
    const cases = [
      [{ reason: 'local-network-denied', app: 'Juggler Server' }, [
        'macOS is blocking Juggler Server from the local network, so other computers won’t find this one automatically (they can still use the addresses above).',
        'turn on Juggler Server in System Settings → Privacy & Security → Local Network',
        toggle,
      ], [remove]],
      [{ reason: 'local-network-denied', app: 'Juggler Server', removable: true }, [
        'turn on Juggler Server in System Settings → Privacy & Security → Local Network.',
        remove,
      ], [toggle]],
      [{ reason: 'local-network-denied' }, [
        'macOS is blocking the app that started this server from the local network',
        'turn on the app that started this server in System Settings → Privacy & Security → Local Network',
      ], []],
      [{ reason: 'failed', error: 'address already in use' }, [
        'This computer is not announcing itself on the network (address already in use)',
        'they can still use the addresses above',
      ], [toggle, remove]],
    ];
    for (const [why, wants, unwanted] of cases) {
      await withRoutes({ exposure: true, lan: { enabled: true, urls, announced: false, notAnnounced: why }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const section = rowOf(el, 'lan');
          unfold(section, 'lan-options');
          const text = section?.textContent || '';
          for (const want of wants) assert(text.includes(want), `${JSON.stringify(why)}: no "${want}" in: ${text}`);
          for (const no of unwanted) assert(!text.includes(no), `${JSON.stringify(why)}: says "${no}": ${text}`);
          assert(!text.includes('announces itself on the network'), `${JSON.stringify(why)}: claims to be announced: ${text}`);
          assert(!section?.querySelector('a[href^="x-apple"]'), `${JSON.stringify(why)}: a plain browser is offered a link it cannot open`);
        } finally {
          el.remove();
        }
      });
    }
  });

  // In the desktop app, which can open it, the setting is a link: it opens
  // macOS's Privacy & Security settings, one click from Local Network, through
  // the app, and the page itself goes nowhere.
  await run('in the desktop app, LAN access macOS blocks links to the Privacy & Security settings', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    /** @type {string[]} */
    const opened = [];
    /** @type {boolean[]} */
    const prevented = [];
    // Records whether the link's own handler kept the page where it is, then
    // keeps it there regardless.
    root.addEventListener('click', (e) => { prevented.push(e.defaultPrevented); e.preventDefault(); });
    /** @type {any} */
    let lan = { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }], announced: false, notAnnounced: { reason: 'local-network-denied', app: 'Terminal' } };
    const view = new ExposureView({
      root,
      api: {
        getLAN: async () => lan,
        setLAN: async () => lan,
        setFindable: async () => lan,
        getTunnel: async () => ({ modes: [], running: null }),
        setTunnel: async () => ({ modes: [], running: null }),
        getLaunch: async () => ({ lanOnLaunch: false, wanOnLaunch: '' }),
        saveLaunch: async () => ({}),
      },
      // A viewer on this machine: it reads the paired devices.
      access: { mint: async () => { throw new Error('no code wanted'); }, next: '/', listDevices: async () => [] },
      openSettings: (url) => { opened.push(url); },
    });
    /** @returns {HTMLElement|null} LAN access's row. */
    const lanRow = () => root.querySelector('[data-row="lan"]');
    try {
      await view.refresh();
      const link = /** @type {HTMLAnchorElement|null} */ (lanRow()?.querySelector('a.connectivity-settings-link') || null);
      // No URL opens System Settings at Local Network itself (the Privacy &
      // Security pane has no anchor for it), so the link says where it does go.
      assert(!!link, `no settings link: ${lanRow()?.textContent}`);
      assert((lanRow()?.textContent || '').includes('turn it off and on again'),
        `does not say what to turn on: ${lanRow()?.textContent}`);
      link?.click();
      assert(JSON.stringify(opened) === JSON.stringify(['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork']),
        `opened ${JSON.stringify(opened)}, want the Local Network settings`);
      assert(JSON.stringify(prevented) === '[true]', `the page followed the link itself: ${JSON.stringify(prevented)}`);

      lan = { ...lan, notAnnounced: { ...lan.notAnnounced, removable: true } };
      await view.refresh();
      assert((lanRow()?.textContent || '').includes('remove it from that list'),
        `a removable app is not to be removed: ${lanRow()?.textContent}`);
    } finally {
      root.remove();
    }
  });

  await run('LAN access not announced speaks the UI language', async () => {
    await underPseudoLocale('connectivity-test', async () => {
      const urls = [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }];
      // The app's name and the error are data, so they are letter-free here.
      for (const why of [{ reason: 'local-network-denied', app: '42' }, { reason: 'local-network-denied', app: '42', removable: true }, { reason: 'local-network-denied' }, { reason: 'failed', error: '42' }]) {
        await withRoutes({ exposure: true, lan: { enabled: true, urls, announced: false, notAnnounced: why }, tunnel: { modes: [], running: null } }, async () => {
          const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
          try {
            const note = rowOf(el, 'lan')?.querySelector('.connectivity-not-announced');
            assert(!!note, `${JSON.stringify(why)}: no not-announced note`);
            // A refusal says why and where to allow it; another failure, only why.
            assertPseudoLocalized(/** @type {Element} */ (note), { atLeast: why.reason === 'failed' ? 1 : 2, where: JSON.stringify(why) });
          } finally {
            el.remove();
          }
        });
      }
    });
  });

  // A Linux server's firewall can keep other devices out without the server
  // knowing, so while LAN access is on the page says what to allow there —
  // the server's port and mDNS — with the commands for ufw and firewalld to
  // copy. A server elsewhere names no firewall, and nothing is said.
  await run('LAN access on a Linux server says what its firewall must allow', async () => {
    const urls = [{ url: 'http://192.168.1.4:3941/', interface: 'eth0', qr: QR }];
    const commands = [
      'sudo ufw allow 3941/tcp && sudo ufw allow 5353/udp',
      'sudo firewall-cmd --permanent --add-port=3941/tcp --add-service=mdns && sudo firewall-cmd --reload',
    ];
    await withRoutes({ exposure: true, lan: { enabled: true, urls, announced: true, firewall: { port: 3941 } }, tunnel: { modes: [], running: null } }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const row = rowOf(el, 'lan');
        const fold = unfold(row, 'lan-firewall');
        assert(fold?.querySelector('summary')?.textContent === 'If other devices can’t connect', `no firewall disclosure: ${row?.textContent}`);
        const note = fold?.querySelector('.connectivity-firewall');
        const text = note?.textContent || '';
        assert(text.includes('If other devices can’t connect to this computer or find it, its firewall may be blocking them: allow TCP port 3941, and UDP port 5353 for finding it. With ufw or firewalld, these do that:'),
          `no firewall advice: ${row?.textContent}`);
        const shown = [...(note?.querySelectorAll('code.connectivity-command') || [])].map((c) => c.textContent);
        assert(JSON.stringify(shown) === JSON.stringify(commands), `commands ${JSON.stringify(shown)}, want ${JSON.stringify(commands)}`);
        assert(note?.querySelectorAll('.connectivity-address-copy').length === 2, 'each command has a copy button');
      } finally {
        el.remove();
      }
    });
    await withRoutes({ exposure: true, lan: { enabled: true, urls, announced: true }, tunnel: { modes: [], running: null } }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        assert(!el.querySelector('.connectivity-firewall'), `firewall advice for a server that names no firewall: ${el.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('LAN access firewall advice speaks the UI language', async () => {
    await underPseudoLocale('connectivity-test', async () => {
      const urls = [{ url: 'http://192.168.1.4:3941/', interface: 'eth0', qr: QR }];
      await withRoutes({ exposure: true, lan: { enabled: true, urls, announced: true, firewall: { port: 3941 } }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const line = unfold(rowOf(el, 'lan'), 'lan-firewall')?.querySelector('.connectivity-firewall > div');
          assert(!!line, 'no firewall advice');
          assertPseudoLocalized(/** @type {Element} */ (line), { atLeast: 1, where: 'firewall advice' });
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('LAN access on with no address says so', async () => {
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const text = rowOf(el, 'lan')?.textContent || '';
        assert(text.includes('no address on a network'), `no "no address" line: ${text}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('a failed switch says why, and the button shows what is', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, fail: '/api/connectivity/lan' }, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLButtonElement} */ (button(rowOf(el, 'lan'), 'Start LAN access')).click();
        await tab.pending;
        const err = rowOf(el, 'lan')?.querySelector('.connectivity-error');
        assert(!!err && !(/** @type {HTMLElement} */ (err)).hidden && (err.textContent || '').includes('could not be switched'), `error line: ${err?.textContent}`);
        assert((err?.textContent || '').includes('cloudflared is not installed'), `the server's reason is missing: ${err?.textContent}`);
        const shown = button(rowOf(el, 'lan'), 'Start LAN access');
        assert(!!shown && !shown.disabled, 'Start is gone, or held, after the switch failed');
      } finally {
        el.remove();
      }
    });
  });

  await run('the first tunnel mode that can start starts from the row, the others from its options, and the open one shows its link and Stop', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: tunnelModes() }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const row = rowOf(el, 'tunnel');
        assert(!!row, 'no tunnel row with modes registered');
        const more = unfold(row, 'tunnel-more');
        assert(more?.querySelector('summary')?.textContent === 'Other links and options', `the other modes are folded under ${more?.querySelector('summary')?.textContent}`);
        const text = row?.textContent || '';
        for (const want of ['Direct P2P', 'Cloudflare Tunnel relay', 'Install the other thing.']) {
          assert(text.includes(want), `tunnel row lacks "${want}": ${text}`);
        }
        const modes = [...(more?.querySelectorAll('.connectivity-mode') || [])].map((m) => /** @type {HTMLElement} */ (m).dataset.mode);
        assert(JSON.stringify(modes) === '["p2p","cloudflared","other"]', `modes under the options: ${JSON.stringify(modes)}`);
        assert((more?.textContent || '').includes('pairs once with a code'), 'the tunnel modes do not say that each device pairs with a code');
        // The first mode that can start leads, in the row's own controls.
        assert(!!button(row?.querySelector('.connectivity-row-controls') || null, 'Start Direct P2P'), 'the first available mode does not lead the row');
        assert(!button(more, 'Start Direct P2P'), 'the leading mode is offered twice');
        const start = button(more?.querySelector('[data-mode="cloudflared"]') || null, 'Start relay');
        assert(!!start, 'no Start relay under the options');
        /** @type {HTMLButtonElement} */ (start).click();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT');
        assert(put?.url === '/api/connectivity/tunnel' && put.body.mode === 'cloudflared', `start sent ${JSON.stringify(put)}`);

        const open = rowOf(el, 'tunnel');
        const line = leadLines(open)[0];
        assert(line?.querySelector(':scope > .connectivity-address-row > a.connectivity-address-link')?.getAttribute('href') === 'https://quiet-fox.trycloudflare.com/',
          `no link for the open tunnel: ${open?.textContent}`);
        assert(qrPanelOf(line)?.hidden === true, 'the open tunnel shows a QR no one asked for');
        assert((open?.textContent || '').includes('Traffic is relayed through Cloudflare.'), 'no relay note');
        assert(![...(open?.querySelectorAll('button') || [])].some((b) => (b.textContent || '').startsWith('Start ')),
          'another mode offers Start while a tunnel is open');

        const stop = button(open, 'Stop Cloudflare Tunnel relay');
        assert(!!stop, 'no way to close the open tunnel');
        /** @type {HTMLButtonElement} */ (stop).click();
        await tab.pending;
        const close = api.calls.filter((c) => c.method === 'PUT').at(-1);
        assert(close?.body.mode === '', `stop sent ${JSON.stringify(close)}`);
        assert(!rowOf(el, 'tunnel')?.querySelector('.connectivity-address'), 'the link outlived the tunnel');
      } finally {
        el.remove();
      }
    });
  });

  /**
   * A row's "start whenever Juggler starts" checkbox.
   * @param {Element} el - The panel.
   * @param {string} which - 'lan', or a tunnel mode id.
   * @returns {HTMLInputElement|null} The checkbox.
   */
  const launchBox = (el, which) => {
    const row = rowOf(el, which === 'lan' ? 'lan' : 'tunnel');
    const fold = unfold(row, which === 'lan' ? 'lan-options' : 'tunnel-more');
    return /** @type {HTMLInputElement|null} */ (fold?.querySelector(which === 'lan'
      ? '.connectivity-launch input[type=checkbox]'
      : `.connectivity-launch input[data-mode="${which}"]`) || null);
  };

  // What opens at start is the machine server's, read and saved through the
  // session's /api/connectivity/launch — never the session's settings document.
  await run('each way in can be saved to start whenever Juggler starts; only one tunnel can', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: tunnelModes(), launch: { lanOnLaunch: false, wanOnLaunch: 'cloudflared' } }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        assert(api.calls.some((c) => c.method === 'GET' && c.url === '/api/connectivity/launch'), 'the tab never read what opens at start');
        for (const [which, want] of /** @type {[string, boolean][]} */ ([['lan', false], ['p2p', false], ['cloudflared', true], ['other', false]])) {
          const box = launchBox(el, which);
          assert(!!box, `no start-with-Juggler checkbox for ${which}`);
          assert(box?.checked === want, `${which} checkbox is ${box?.checked}, want ${want}`);
        }
        assert((rowOf(el, 'lan')?.querySelector('.connectivity-launch')?.textContent || '').includes('whenever Juggler starts'),
          'the LAN checkbox does not say what it does');

        /** @type {HTMLInputElement} */ (launchBox(el, 'lan')).click();
        await tab.pending;
        let put = api.calls.filter((c) => c.method === 'PUT').at(-1);
        assert(put?.url === '/api/connectivity/launch' && JSON.stringify(put.body) === '{"lanOnLaunch":true}', `LAN checkbox sent ${JSON.stringify(put)}`);
        assert(!!launchBox(el, 'lan')?.checked, 'the LAN checkbox did not stay ticked');

        /** @type {HTMLInputElement} */ (launchBox(el, 'p2p')).click();
        await tab.pending;
        put = api.calls.filter((c) => c.method === 'PUT').at(-1);
        assert(put?.url === '/api/connectivity/launch' && JSON.stringify(put.body) === '{"wanOnLaunch":"p2p"}', `p2p checkbox sent ${JSON.stringify(put)}`);
        assert(!!launchBox(el, 'p2p')?.checked && !launchBox(el, 'cloudflared')?.checked, 'two tunnels ticked to start at once');

        /** @type {HTMLInputElement} */ (launchBox(el, 'p2p')).click();
        await tab.pending;
        put = api.calls.filter((c) => c.method === 'PUT').at(-1);
        assert(put?.body.wanOnLaunch === '', `unticking p2p sent ${JSON.stringify(put)}`);
        assert(!launchBox(el, 'p2p')?.checked, 'p2p stayed ticked');
        assert(!api.calls.some((c) => c.url === '/api/settings'), `the tab used the settings document: ${JSON.stringify(api.calls.filter((c) => c.url === '/api/settings'))}`);

        // The sessions page, or another session, changed them: the next poll shows it.
        api.state.launch = { lanOnLaunch: false, wanOnLaunch: 'cloudflared' };
        await tab.refreshConnectivity();
        assert(!launchBox(el, 'lan')?.checked && !!launchBox(el, 'cloudflared')?.checked, 'a change from elsewhere is not shown');

        // The settings document saying otherwise changes nothing here.
        tab.onSettingsChanged({ connectivity: { lanOnLaunch: true, wanOnLaunch: 'p2p' } });
        assert(!launchBox(el, 'lan')?.checked && !!launchBox(el, 'cloudflared')?.checked, 'the settings document drove the start-with-Juggler boxes');
      } finally {
        el.remove();
      }
    });
  });

  await run('a refused start-with-Juggler choice says why and shows what is saved', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: tunnelModes(), fail: '/api/connectivity/launch' }, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLInputElement} */ (launchBox(el, 'lan')).click();
        await tab.pending;
        assert(!launchBox(el, 'lan')?.checked, 'the checkbox stayed ticked after the save failed');
        const err = rowOf(el, 'lan')?.querySelector('.connectivity-error');
        assert(!!err && !(/** @type {HTMLElement} */ (err)).hidden && (err.textContent || '').includes('could not be saved'), `error line: ${err?.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('a poll asked before a start-with-Juggler choice was saved does not put it back', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: tunnelModes() }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {() => void} */
        let answer = () => {};
        api.state.holdLaunchRead = new Promise((resolve) => { answer = resolve; });
        const asked = new Promise((resolve) => { api.state.onLaunchRead = () => resolve(true); });
        const poll = tab.refreshConnectivity();
        // The poll has asked what opens at start before the box is ticked.
        assert(await Promise.race([asked, poll.then(() => false)]), 'the poll never asked what opens at start');
        /** @type {HTMLInputElement} */ (launchBox(el, 'lan')).click();
        await tab.pending;
        answer();
        await poll;
        assert(!!launchBox(el, 'lan')?.checked, 'a poll answered with what was saved before the choice unticked it');
      } finally {
        el.remove();
      }
    });
  });

  await run('a build with no tunnel modes shows no tunnel section', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const slot = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-view [data-slot="tunnel"]'));
        assert(!!slot && slot.hidden && !rowOf(el, 'tunnel'), 'a tunnel row with no modes');
        assert(!!rowOf(el, 'lan'), 'the ways in were never drawn');
      } finally {
        el.remove();
      }
    });
  });

  await run('a viewer that may not switch exposure sees only who is connected', async () => {
    await withRoutes({ exposure: false }, async (api) => {
      const { el } = await mountWith(withClients());
      try {
        for (const key of ['ways-in', 'new-devices', 'who']) {
          const g = groupOf(el, key);
          assert(!!g && g.hidden, `${key} shown with exposure off`);
        }
        assert(!rowOf(el, 'lan') && !rowOf(el, 'tunnel'), 'a way in drawn with exposure off');
        assert(!api.calls.some((c) => c.url.startsWith('/api/connectivity/')), 'asked for LAN or tunnel state it may not have');
        assert(!!el.querySelector('#connectivity-clients-section'), 'the clients box is missing');
      } finally {
        el.remove();
      }
    });
  });

  await run('the clients box lists the other clients, oldest first', async () => {
    await withRoutes({ exposure: false }, async () => {
      const { el, tab } = await mountWith(withClients());
      try {
        tab.connectivity = withClients();
        tab._refreshClientsSection();
        const rows = [...el.querySelectorAll('#connectivity-clients-section .connectivity-row[data-row="client"]')]
          .map((r) => r.textContent || '');
        assert(rows.length === 3, `${rows.length} rows, want the 3 other clients: ${JSON.stringify(rows)}`);
        assert(rows[0].includes('LAN · 192.168.1.9') && rows[0].includes('iPhone'), `first row: ${rows[0]}`);
        assert(rows[1].includes('Direct P2P'), `second row: ${rows[1]}`);
        assert(rows[2].includes('Alice · Direct P2P'), `a named caller is shown by name and transport: ${rows[2]}`);
      } finally {
        el.remove();
      }
    });
  });

  // LAN access and tunnels are switched from the sessions page and from every
  // session's Settings too, so an open Connectivity tab polls to follow them.
  // It must poll however it came to be open: shown before the panel's first
  // load lands (opened straight onto it), and shown again when the panel is
  // reopened on it without naming a tab.
  await run('an open Connectivity tab polls, however the panel came to show it', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
      const el = /** @type {any} */ (document.createElement('settings-panel'));
      document.body.appendChild(el);
      const tab = el._tabs.connectivity;
      try {
        tab.show();
        tab.onConfigLoaded({ connectivity: { clientCount: 1, clients: [], exposure: true } }, true);
        assert(tab._connectivityPollId !== undefined, 'opened straight onto the tab, it never polls once the load lands');

        el._hasLoadedOnce = true;
        el.switchTab('connectivity');
        el.close();
        assert(tab._connectivityPollId === undefined, 'a closed panel still polls');
        await el.open();
        assert(tab._connectivityPollId !== undefined, 'reopened on the tab, it does not poll');
      } finally {
        el.close();
        el.remove();
      }
    });
  });

  /**
   * Run fn as the window whose socket id is 'self-client', so the tab finds
   * its own entry in the clients list; the id is put back after.
   * @param {() => Promise<void>} fn
   */
  const asSelf = async (fn) => {
    const was = wsService.clientId;
    wsService.clientId = 'self-client';
    try {
      await fn();
    } finally {
      wsService.clientId = was;
    }
  };

  /**
   * A client entry, connected a minute ago.
   * @param {string} id
   * @param {string} origin
   * @param {string} [detail]
   * @returns {any} The entry.
   */
  const client = (id, origin, detail = '') => ({ id, origin, detail, userAgent: '', connectedAt: now - 60_000 });

  /**
   * What the status row and each other client's row say.
   * @param {any} el - The mounted panel.
   * @returns {{status: string, rows: string[]}} Their text.
   */
  const placeText = (el) => ({
    status: (() => {
      const line = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-server-section'));
      return line && !line.hidden ? line.textContent || '' : '';
    })(),
    rows: [...el.querySelectorAll('#connectivity-clients-section .connectivity-row[data-row="client"] .connectivity-row-title')].map((r) => r.textContent || ''),
  });

  await run('clients are placed relative to the server, which a window onto another computer is told it is on', async () => {
    await asSelf(async () => {
      await withRoutes({ exposure: true, clients: [client('self-client', 'local'), client('c-desk', 'local')], lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const { status, rows } = placeText(el);
          // On the server's computer the view's own server line says where
          // the server is; no line above it says it is elsewhere.
          assert(status === '', `a window on the server's computer is told where it is: ${JSON.stringify(status)}`);
          const server = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-view .connectivity-server'));
          assert(!!server && !server.hidden && (server.textContent || '').includes('Juggler server'), `no server line: ${server?.textContent}`);
          assert(JSON.stringify(rows) === JSON.stringify(['This computer']), `another window there: ${JSON.stringify(rows)}`);
        } finally {
          el.remove();
        }
      });
      await withRoutes({ exposure: false, machine: 'Studio', clients: [client('self-client', 'lan', '192.168.1.9'), client('c-desk', 'local')] }, async (api) => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
        try {
          const { status, rows } = placeText(el);
          assert(status.includes('On another computer: Studio') && status.includes('local network') && status.includes(window.location.host),
            `a LAN window: ${JSON.stringify(status)}`);
          assert(JSON.stringify(rows) === JSON.stringify(['The server’s computer, Studio']), `a window on the server's computer, seen from the LAN: ${JSON.stringify(rows)}`);
          assert(!api.calls.some((c) => c.url === '/api/connectivity/server'), 'a window off the server\'s computer asked who started it');
        } finally {
          el.remove();
        }
      });
      await withRoutes({ exposure: false, clients: [client('self-client', 'remote', 'Direct P2P')] }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
        try {
          const { status } = placeText(el);
          assert(status.includes('On another computer') && status.includes('Direct P2P'), `a tunnel's window: ${JSON.stringify(status)}`);
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('a LAN viewer sees the addresses it came in by, to read only, and never a tunnel', async () => {
    await asSelf(async () => {
      const wayIn = { lan: { enabled: true, urls: [lanURL('http://192.168.1.4:3939/')] } };
      await withRoutes({ exposure: false, wayIn, clients: [client('self-client', 'lan', '192.168.1.9')] }, async (api) => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
        try {
          const lan = rowOf(el, 'lan');
          assert(!!lan, 'a LAN viewer is not shown LAN access');
          assert(!rowOf(el, 'tunnel'), 'a LAN viewer is shown a tunnel');
          const line = leadLines(lan)[0];
          assert(JSON.stringify(hrefsIn(line?.querySelector(':scope > .connectivity-address-row'))) === JSON.stringify(['http://192.168.1.4:3939/']),
            `its address ${JSON.stringify(hrefsIn(line))}`);
          const panel = showQR(line);
          assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 25 25', 'the QR is not this session\'s');
          assert(JSON.stringify(hrefsIn(panel)) === JSON.stringify(['http://192.168.1.4:3939/s/abc123/', 'http://192.168.1.4:3939/']), `its links ${JSON.stringify(hrefsIn(panel))}`);
          assert(!lan?.querySelector('button:not(.copy-button):not(.connectivity-qr-toggle), input[type=checkbox]'), 'a LAN viewer was given something to switch');
          const ways = groupOf(el, 'ways-in');
          assert(!!ways && !ways.hidden, 'the ways in are hidden over the addresses');
          const asked = api.calls.map((c) => c.url);
          assert(asked.includes('/api/connectivity/ways-in'), 'the tab never asked for its way in');
          assert(!asked.some((u) => /\/api\/connectivity\/(lan|tunnel|launch|server)$/.test(u)), `asked for what only the server's computer may read: ${JSON.stringify(asked)}`);
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('a tunnel viewer sees the link it came in by, to read only', async () => {
    await asSelf(async () => {
      const mode = tunnelModes().modes[1];
      const running = { mode: mode.mode, url: 'https://quiet-fox.trycloudflare.com/', relay: true, qr: QR, session: { url: 'https://quiet-fox.trycloudflare.com/s/abc123/', qr: SESSION_QR } };
      await withRoutes({ exposure: false, wayIn: { tunnel: { mode, running } }, clients: [client('self-client', 'remote', 'Cloudflare Tunnel relay')] }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
        try {
          const tunnel = rowOf(el, 'tunnel');
          assert(!rowOf(el, 'lan'), 'a tunnel viewer is shown LAN access');
          assert(!!tunnel && (tunnel.querySelector('.connectivity-row-title')?.textContent || '').includes('Cloudflare Tunnel relay'), 'a tunnel viewer is not shown its tunnel');
          const panel = showQR(leadLines(tunnel)[0]);
          const links = hrefsIn(panel);
          assert(links[0] === running.session.url, `the first link beside its QR ${links[0]}, want this session's`);
          assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 25 25', 'the QR is not this session\'s');
          assert((tunnel?.textContent || '').includes('Traffic is relayed through Cloudflare.'), 'the relay note is missing');
          assert(!tunnel?.querySelector('button:not(.copy-button):not(.connectivity-qr-toggle), input[type=checkbox]'), 'a tunnel viewer was given something to switch');
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('a window on the server\'s computer that may not switch them asks for no way in', async () => {
    await asSelf(async () => {
      await withRoutes({ exposure: false, clients: [client('self-client', 'local')] }, async (api) => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: false });
        try {
          assert(!api.calls.some((c) => c.url === '/api/connectivity/ways-in'), 'a local window asked for its way in');
          const ways = groupOf(el, 'ways-in');
          assert(!ways || ways.hidden, 'the ways in show over nothing');
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('the tab speaks the UI language', async () => {
    await underPseudoLocale('connectivity-test', async () => {
      await withRoutes({ exposure: true, lan: { enabled: true, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          assertPseudoLocalized(/** @type {Element} */ (rowOf(el, 'lan')), { atLeast: 2, where: 'the LAN row' });
          const box = el.querySelector('#connectivity-clients-section');
          assert(!!box?.querySelector('.connectivity-clients-empty'), 'no "none connected" line');
          assertPseudoLocalized(/** @type {Element} */ (box), { atLeast: 2, where: 'the clients box' });
          assertPseudoLocalized(/** @type {Element} */ (el.querySelector('#connectivity-view .connectivity-server')), { atLeast: 2, where: 'the server line' });
        } finally {
          el.remove();
        }
      });
    });
  });

  /** The QR of a pairing link, told apart from the others by its size. */
  const PAIR_QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><g fill="currentColor"><rect x="2" y="2" width="5" height="1"/></g></svg>';
  /**
   * A pairing code as the machine server mints one for a LAN address.
   * @param {string} root - The LAN address.
   * @returns {any} The mint's answer.
   */
  const mintedAt = (root) => ({
    code: 'K7QM2XPA', display: 'K7QM-2XPA', expiresAt: new Date(Date.now() + 600_000).toISOString(), next: '/',
    path: '/pair#code=K7QM2XPA&next=%2F',
    links: [{ url: `${root}pair#code=K7QM2XPA&next=%2F`, qr: PAIR_QR, via: 'lan', interface: 'en0' }],
  });
  const phone = {
    id: 'd1', name: 'iPhone · Safari', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
  };

  /**
   * The slot the pairing under way is drawn in, under Pair a device.
   * @param {Element} el - The mounted panel.
   * @returns {HTMLElement|null} The slot.
   */
  const pairSlot = (el) => /** @type {HTMLElement|null} */ (rowOf(el, 'code')?.querySelector('.connectivity-pair-slot') || null);

  /**
   * Every Pair a device button on the page.
   * @param {Element} el - The mounted panel.
   * @returns {HTMLButtonElement[]} Them.
   */
  const pairButtons = (el) => /** @type {HTMLButtonElement[]} */ ([...el.querySelectorAll('button')].filter((b) => b.textContent === 'Pair a device'));

  await run('Pair a device shows its code, then the device it paired', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: /** @type {any[]} */ ([]) };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        // One place pairs a device: the one-time code's row.
        assert(pairButtons(el).length === 1, `${pairButtons(el).length} Pair a device buttons, want the one`);
        const connect = button(rowOf(el, 'code'), 'Pair a device');
        assert(!!connect, 'no Pair a device in the one-time code\'s row');
        /** @type {HTMLButtonElement} */ (connect).click();
        await tab.pending;
        const mint = api.calls.find((c) => c.url === '/api/connectivity/pairing');
        assert(mint?.method === 'POST' && mint.body?.next === '/', `minted ${JSON.stringify(mint)}`);
        const slot = pairSlot(el);
        assert(qrOf(slot?.querySelector('.connectivity-qr')) === '0 0 29 29', `the QR is ${qrOf(slot?.querySelector('.connectivity-qr'))}, not the pairing link's`);
        assert((slot?.querySelector('.connectivity-qr-label')?.textContent || '') === 'Scan with the new device', 'the pairing QR does not say what it is for');
        // One QR, and beside it the one link it holds.
        assert(JSON.stringify(hrefsIn(slot)) === JSON.stringify([`${root}pair#code=K7QM2XPA&next=%2F`]), `links beside the pairing QR: ${JSON.stringify(hrefsIn(slot))}`);
        const text = slot?.textContent || '';
        assert(text.includes('K7QM-2XPA'), `no code to type: ${text}`);
        assert(!!slot?.querySelector('[aria-label="Copy link"]'), 'no Copy link');

        state.devices = [phone];
        await tab.refreshConnectivity();
        const now = pairSlot(el);
        assert((now?.textContent || '').includes('Paired: iPhone · Safari'), `not shown as paired: ${now?.textContent}`);
        assert(!now?.querySelector('.connectivity-qr svg'), 'the slot kept the spent code\'s QR');
        assert(!!button(now, 'Rename') && !!button(now, 'Pair another'), 'no Rename or Pair another');
        /** @type {HTMLButtonElement} */ (button(now, 'Done')).click();
        const done = pairSlot(el);
        assert(!done?.childElementCount && pairButtons(el).length === 1, `Done does not go back to Pair a device: ${rowOf(el, 'code')?.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('a code that has expired leaves no QR in its slot', async () => {
    const root = 'http://192.168.1.4:3939/';
    const minted = { ...mintedAt(root), expiresAt: new Date(Date.now() - 1000).toISOString() };
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted, devices: /** @type {any[]} */ ([]) };
    await withRoutes(state, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLButtonElement} */ (button(rowOf(el, 'code'), 'Pair a device')).click();
        await tab.pending;
        const slot = pairSlot(el);
        assert((slot?.textContent || '').includes('This code has expired.'), `not said to have expired: ${slot?.textContent}`);
        assert(!slot?.querySelector('.connectivity-qr svg'), `the slot shows the expired code's QR (${qrOf(slot?.querySelector('.connectivity-qr'))})`);
        assert(!!button(slot, 'Make a new code') && pairButtons(el).length === 1, 'no way to make a new code');
      } finally {
        el.remove();
      }
    });
  });

  await run('an address\'s QR code button shows this session\'s QR, for a paired device, and makes no code', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: [phone] };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const line = leadLines(rowOf(el, 'lan'))[0];
        assert(qrPanelOf(line)?.hidden === true, 'a QR shows before anyone asked for one');
        const toggle = line?.querySelector('.connectivity-qr-toggle');
        assert(toggle?.getAttribute('aria-expanded') === 'false', 'the QR code button says it is open');
        const panel = showQR(line);
        await tab.pending;
        assert(panel?.hidden === false && toggle?.getAttribute('aria-expanded') === 'true', 'QR code did not show the QR');
        // In a session's Settings what a paired phone opens is this session.
        assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 25 25', `the QR is ${qrOf(panel?.querySelector('.connectivity-qr'))}, not this session's link`);
        assert((panel?.querySelector('.connectivity-qr-label')?.textContent || '') === 'Scan with a paired device', 'the address QR does not say what it is for');
        assert(JSON.stringify(hrefsIn(panel)) === JSON.stringify([`${root}s/abc123/`, root]), `links beside the address QR: ${JSON.stringify(hrefsIn(panel))}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/pairing'), 'showing the QR made a pairing code');
        /** @type {HTMLButtonElement} */ (toggle).click();
        assert(panel?.hidden === true && toggle?.getAttribute('aria-expanded') === 'false', 'QR code does not hide the QR again');
      } finally {
        el.remove();
      }
    });
  });

  await run('removing a device takes it off the list, and a double click on Pair a device makes one code', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: [phone] };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLButtonElement} */ (button(groupOf(el, 'who')?.querySelector('[data-device="d1"]') || null, 'Remove')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'DELETE' && c.url === '/api/connectivity/devices/d1'), 'the device was not removed');
        assert(!groupOf(el, 'who')?.querySelector('[data-device="d1"]') && (groupOf(el, 'who')?.textContent || '').includes('No devices are paired yet.'),
          `the removed device is still listed: ${groupOf(el, 'who')?.textContent}`);

        const add = /** @type {HTMLButtonElement} */ (button(rowOf(el, 'code'), 'Pair a device'));
        add.click();
        const first = tab.pending;
        add.click();
        await Promise.all([first, tab.pending]);
        const mints = api.calls.filter((c) => c.url === '/api/connectivity/pairing').length;
        assert(mints === 1, `two clicks on Pair a device made ${mints} codes`);
      } finally {
        el.remove();
      }
    });
  });

  await run('the Tailscale serve address keeps its QR: the owner\'s devices need no code', async () => {
    const tailscale = {
      installed: true, running: true, login: 'owner@example.com', name: 'mac.tail1234.ts.net', port: 3939,
      command: 'tailscale serve --bg 3939', owner: true, serving: 'https://mac.tail1234.ts.net/', servingQR: QR,
    };
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [], tailscale }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const row = rowOf(el, 'tailscale');
        const panel = showQR(leadLines(row)[0]);
        assert(qrOf(panel?.querySelector('.connectivity-qr')) === '0 0 21 21', 'the serve address lost its QR');
        assert(!button(row, 'Pair a device'), 'the serve row asks to pair');
      } finally {
        el.remove();
      }
    });
  });

  await run('a serve still running stays shown, its link followable, until it ends', async () => {
    const link = 'https://login.tailscale.com/f/serve?node=n1';
    const base = {
      installed: true, running: true, login: 'owner@example.com', name: 'mac.tail1234.ts.net', port: 3939,
      command: 'tailscale serve --bg 3939', owner: true,
    };
    const state = {
      exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [],
      tailscale: { ...base, servePending: true, serveOutput: `To enable, visit:\n\n  ${link}` },
    };
    await withRoutes(state, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        await tab.refreshConnectivity();
        const row = /** @type {HTMLElement} */ (rowOf(el, 'tailscale'));
        assert((row.textContent || '').includes('tailscale serve is still running'), `no running note: ${row.textContent}`);
        const a = /** @type {HTMLAnchorElement|null} */ (row.querySelector('.connectivity-serve-output a'));
        assert(a?.href === link, `the link is not followable: ${row.querySelector('.connectivity-serve-output')?.innerHTML}`);
        assert(/** @type {HTMLButtonElement} */ (button(row, 'Publish'))?.disabled === true, 'Publish can start a second serve');

        state.tailscale = { ...base, serveError: 'serve: HTTPS is disabled' };
        await tab.refreshConnectivity();
        const now = /** @type {HTMLElement} */ (rowOf(el, 'tailscale'));
        assert(now.querySelector('.connectivity-serve-error')?.textContent === 'tailscale serve failed: serve: HTTPS is disabled', `no failure: ${now.textContent}`);
        assert(!now.querySelector('.connectivity-serve-output'), 'the ended serve still shows as running');
        assert(/** @type {HTMLButtonElement} */ (button(now, 'Publish'))?.disabled === false, 'Publish stays off after serve ended');
      } finally {
        el.remove();
      }
    });
  });

  await run('Who can connect lists the paired devices and this machine\'s Tailscale', async () => {
    const tailscale = {
      installed: true, running: true, login: 'owner@example.com', name: 'mac.tail1234.ts.net', port: 4000,
      command: 'tailscale serve --bg 4000', owner: true,
    };
    const laptop = { ...phone, id: 'd2', name: 'Work laptop', addedBy: 'd1', addedByName: 'iPhone · Safari', lastSeenAt: new Date().toISOString(), lastSeenVia: 'lan', lastAddr: '192.168.1.21:5000' };
    const state = { exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [phone, laptop], tailscale };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const section = /** @type {HTMLElement} */ (groupOf(el, 'who'));
        assert(!!section && !section.hidden, 'no Who can connect');
        const text = section.textContent || '';
        for (const want of ['Who can connect', 'iPhone · Safari', 'Work laptop', 'Paired from iPhone · Safari', 'Not used yet', '192.168.1.21']) {
          assert(text.includes(want), `"${want}" missing: ${text}`);
        }
        assert(!text.includes('192.168.1.21:5000'), 'the last address keeps its port');
        const ts = rowOf(el, 'tailscale');
        unfold(ts, 'tailscale-command');
        const tsText = ts?.textContent || '';
        assert(text.includes('owner@example.com') && tsText.includes('https://mac.tail1234.ts.net'), `no Tailscale login and name: ${text} ${tsText}`);
        assert(tsText.includes('tailscale serve --bg 4000') && tsText.includes('port 4000'), `no serve command or port warning: ${tsText}`);

        const laptopItem = section.querySelector('[data-device="d2"]');
        /** @type {HTMLButtonElement} */ (button(laptopItem, 'Remove')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'DELETE' && c.url === '/api/connectivity/devices/d2'), 'the laptop was not removed');
        assert(!(groupOf(el, 'who')?.textContent || '').includes('Work laptop'), 'the removed laptop is still listed');

        const owner = /** @type {HTMLInputElement} */ (unfold(groupOf(el, 'who')?.querySelector('.connectivity-tailscale-owner') || null, 'tailscale-owner')?.querySelector('input'));
        assert(owner?.checked === true, 'the Tailscale switch is not on');
        owner.click();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT' && c.url === '/api/connectivity/tailscale');
        assert(put?.body?.owner === false, `switch saved ${JSON.stringify(put)}`);
      } finally {
        el.remove();
      }
    });
  });

  /**
   * The pairing password's row in Who can connect, and its panel's parts.
   * @param {Element} el - The mounted panel.
   * @returns {{row: HTMLElement|null, panel: HTMLFormElement|null, input: HTMLInputElement|null, removeOld: HTMLInputElement|null}} Them, null where absent.
   */
  const passwordRow = (el) => {
    const row = /** @type {HTMLElement|null} */ (rowOf(el, 'password'));
    const panel = /** @type {HTMLFormElement|null} */ (row?.querySelector('form.connectivity-password-panel') || null);
    return {
      row,
      panel,
      input: /** @type {HTMLInputElement|null} */ (panel?.querySelector('input.connectivity-password-input') || null),
      removeOld: /** @type {HTMLInputElement|null} */ (panel?.querySelector('input[type="checkbox"]') || null),
    };
  };

  await run('Change and Remove the pairing password offer to remove its devices, unticked, and send the choice', async () => {
    const state = {
      exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [phone],
      password: { set: true, setAt: '2026-12-01T10:00:00Z', pairedDevices: 2 },
    };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const { row } = passwordRow(el);
        assert(!!row && (row.textContent || '').includes('Set on'), `no password row saying it is set: ${row?.textContent}`);
        assert((groupOf(el, 'who')?.textContent || '').includes('can pair again if it knows the pairing password'),
          'the device list does not say a removed device can pair again');
        /** @type {HTMLButtonElement} */ (button(row, 'Change…')).click();
        await waitFor(() => passwordRow(el).input?.value === 'apple-river-stone-cloud', 'the suggestion filled in');
        let parts = passwordRow(el);
        assert(!!parts.removeOld && !parts.removeOld.checked, 'the old devices\' box is missing or ticked');
        assert((parts.panel?.textContent || '').includes('Also remove the 2 devices paired with the old password'), `the box says: ${parts.panel?.textContent}`);
        assert((parts.panel?.textContent || '').includes('anywhere else'), 'no word about reusing a password');
        /** @type {HTMLInputElement} */ (parts.removeOld).click();
        /** @type {HTMLInputElement} */ (parts.input).value = 'my own new password';
        /** @type {HTMLFormElement} */ (parts.panel).requestSubmit();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT' && c.url === '/api/connectivity/pairing/password');
        assert(put?.body?.password === 'my own new password' && put.body.removeOld === true, `changed with ${JSON.stringify(put?.body)}`);
        assert(!passwordRow(el).panel, 'the panel stayed open after the change');

        api.state.password = { set: true, setAt: '2026-12-01T10:00:00Z', pairedDevices: 1 };
        await tab.refreshConnectivity();
        /** @type {HTMLButtonElement} */ (button(passwordRow(el).row, 'Remove')).click();
        parts = passwordRow(el);
        assert(!!parts.removeOld && !parts.removeOld.checked, 'Remove\'s box is missing or ticked');
        /** @type {HTMLInputElement} */ (parts.removeOld).click();
        /** @type {HTMLFormElement} */ (parts.panel).requestSubmit();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'DELETE' && c.url === '/api/connectivity/pairing/password?removeOld=1'),
          `removed with ${JSON.stringify(api.calls.filter((c) => c.method === 'DELETE').map((c) => c.url))}`);
        assert((passwordRow(el).row?.textContent || '').includes('Not set'), 'the row does not say it is not set');
      } finally {
        el.remove();
      }
    });
  });

  await run('a pairing password being typed survives the poll, and a short one is refused here', async () => {
    const state = {
      exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [],
      password: { set: false, pairedDevices: 0 },
    };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLButtonElement} */ (button(passwordRow(el).row, 'Set…')).click();
        await waitFor(() => passwordRow(el).input?.value === 'apple-river-stone-cloud', 'the suggestion filled in');
        assert(!passwordRow(el).removeOld, 'Set offers to remove devices');
        /** @type {HTMLInputElement} */ (passwordRow(el).input).value = 'short';
        api.state.password = { set: false, pairedDevices: 0, triesLastHour: 3 };
        await tab.refreshConnectivity();
        const parts = passwordRow(el);
        assert(parts.input?.value === 'short', `the poll replaced what was typed with ${JSON.stringify(parts.input?.value)}`);
        assert((parts.row?.textContent || '').includes('3 wrong passwords in the last hour'), `the row: ${parts.row?.textContent}`);
        /** @type {HTMLFormElement} */ (parts.panel).requestSubmit();
        await tab.pending;
        assert((parts.panel?.querySelector('.connectivity-error')?.textContent || '').includes('at least 8 characters'), 'a short password is not refused');
        assert(!api.calls.some((c) => c.method === 'PUT' && c.url.startsWith('/api/connectivity/pairing/password')), 'a short password was sent');
      } finally {
        el.remove();
      }
    });
  });

  await run('A paired device off this machine sees its own row, and forgets itself', async () => {
    const you = { kind: 'device', id: 'd1', name: 'Jules’s iPhone' };
    const state = {
      exposure: false, you, minted: mintedAt('http://192.168.1.4:3939/'),
      clients: [{ id: wsService.clientId || 'self-client', origin: 'lan', detail: '192.168.1.20', name: 'Jules’s iPhone', userAgent: '', connectedAt: now }],
    };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: state.clients, exposure: false, you });
      try {
        const section = /** @type {HTMLElement} */ (groupOf(el, 'you'));
        assert(!!section && !section.hidden, 'no row of its own');
        assert(section.querySelector('.connectivity-group-title')?.textContent === 'This device'
          && section.querySelector('[data-row="you"] .connectivity-row-title')?.textContent === 'Jules’s iPhone', `row says: ${section.textContent}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/devices'), 'a remote viewer read the device list');
        /** @type {HTMLButtonElement} */ (button(rowOf(el, 'code'), 'Pair a device')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'POST' && c.url === '/pair/new'), 'Pair a device did not mint on its own credential');
        assert((pairSlot(el)?.textContent || '').includes('K7QM-2XPA'), `no code shown: ${pairSlot(el)?.textContent}`);

        let forgot = false;
        tab._exposure._onForgotten = () => { forgot = true; };
        /** @type {HTMLButtonElement} */ (button(section, 'Forget this device')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'POST' && c.url === '/pair/forget'), 'Forget this device sent nothing');
        assert(forgot, 'the page was not told the device forgot itself');
      } finally {
        el.remove();
      }
    });
  });

  await run('Letting devices in without pairing asks first, and sends nothing until Let them in', async () => {
    const lan = { enabled: true, urls: [lanURL('http://192.168.1.4:3939/')], networks: ['192.168.1.0/24 (en0)', '10.0.0.0/24 (en1)'], open: false };
    await withRoutes({ exposure: true, lan, tunnel: { modes: [], running: null }, devices: [] }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @returns {HTMLElement|null} The door's row. */
        const door = () => rowOf(el, 'door');
        /** @returns {{method: string, url: string, body: any}[]} What changed anything. */
        const changes = () => api.calls.filter((c) => c.method !== 'GET');
        assert(!!button(door(), 'Allow…') && door()?.dataset.state === 'off', `no Allow… to let devices in without pairing, or it is on: ${door()?.textContent}`);

        /** @type {HTMLButtonElement} */ (button(door(), 'Allow…')).click();
        await tab.pending;
        let ask = door()?.querySelector('.connectivity-door-ask');
        assert(!!ask, 'Allow… asked nothing');
        assert((ask?.textContent || '').includes('Let anyone on this network use Juggler as you?'), `the ask says: ${ask?.textContent}`);
        assert((ask?.textContent || '').includes('192.168.1.0/24 (en0)') && (ask?.textContent || '').includes('10.0.0.0/24 (en1)'), `the ask does not name the networks: ${ask?.textContent}`);
        assert(changes().length === 0, `Allow… sent ${JSON.stringify(changes())} before it was confirmed`);

        /** @type {HTMLButtonElement} */ (button(ask || null, 'Cancel')).click();
        await tab.pending;
        assert(!door()?.querySelector('.connectivity-door-ask'), 'Cancel left the ask up');
        assert(door()?.dataset.state === 'off' && !!button(door(), 'Allow…'), 'Cancel left the door open');
        assert(changes().length === 0, `Cancel sent ${JSON.stringify(changes())}`);

        // The ask stays the one element across the tab's redraw of its row.
        /** @type {HTMLButtonElement} */ (button(door(), 'Allow…')).click();
        ask = door()?.querySelector('.connectivity-door-ask');
        const doorBefore = door();
        api.state.lan = { ...api.state.lan, urls: [lanURL('http://192.168.1.4:3939/'), lanURL('http://10.0.0.7:3939/')], networks: [...lan.networks, '172.16.0.0/16 (en2)'] };
        await tab.refreshConnectivity();
        assert(leadLines(rowOf(el, 'lan')).length === 2 && door() !== doorBefore, 'the redraw did not happen');
        assert(!!ask && door()?.querySelector('.connectivity-door-ask') === ask, 'the redraw wiped the ask');
        assert(changes().length === 0, `the redraw sent ${JSON.stringify(changes())}`);

        /** @type {HTMLButtonElement} */ (button(ask || null, 'Let them in')).click();
        await tab.pending;
        assert(JSON.stringify(changes().map((c) => [c.method, c.url, c.body])) === '[["PUT","/api/connectivity/lan",{"open":true}]]',
          `Let them in sent ${JSON.stringify(changes())}`);
        assert(!door()?.querySelector('.connectivity-door-ask') && door()?.dataset.state === 'danger' && !!button(door(), 'Stop'), 'the ask outlived the door opening');

        // Open, with one device let in: the band, and the device under who can connect.
        const seen = new Date(Date.now() - 60_000).toISOString();
        api.state.lan = { ...api.state.lan, openCallers: [{ address: '192.168.1.30', firstSeen: seen, lastSeen: seen }] };
        await tab.refreshConnectivity();
        const band = el.querySelector('.connectivity-door-band');
        assert((band?.textContent || '').includes('Anyone on this network can use Juggler as you.'), `no band: ${band?.textContent}`);
        const access = /** @type {HTMLElement} */ (groupOf(el, 'who'));
        const item = [...access.querySelectorAll('.connectivity-device')].find((li) => (li.textContent || '').includes('192.168.1.30'));
        assert(!!item, `the device let in is not listed: ${access.textContent}`);
        assert((access.textContent || '').includes('Let in without pairing'), `the list is not headed: ${access.textContent}`);
        /** @type {HTMLButtonElement} */ (button(item || null, 'Remove')).click();
        await tab.pending;
        assert(changes().at(-1)?.method === 'DELETE' && changes().at(-1)?.url === '/api/connectivity/lan/open/192.168.1.30',
          `Remove sent ${JSON.stringify(changes().at(-1))}`);

        /** @type {HTMLButtonElement} */ (button(el.querySelector('.connectivity-door-band'), 'Turn off')).click();
        await tab.pending;
        assert(JSON.stringify(changes().at(-1)?.body) === '{"open":false}', `Turn off sent ${JSON.stringify(changes().at(-1))}`);
        assert(!el.querySelector('.connectivity-door-band'), 'the band outlived the door');
      } finally {
        el.remove();
      }
    });
  });

  await run('A device let in without pairing is warned, and offered no pairing', async () => {
    const you = { kind: 'network', id: 'network:192.168.1.30', name: '192.168.1.30' };
    const clients = [{ id: wsService.clientId || 'self-client', origin: 'lan', detail: '192.168.1.30', name: '192.168.1.30', userAgent: '', connectedAt: now }];
    const wayIn = { lan: { enabled: true, urls: [lanURL('http://192.168.1.4:3939/')] } };
    await withRoutes({ exposure: false, you, clients, wayIn }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients, exposure: false, you });
      try {
        const band = el.querySelector('.connectivity-door-band');
        assert((band?.textContent || '').includes('Anyone on this network can use Juggler as you.'), `no band: ${band?.textContent}`);
        assert(!button(band, 'Turn off'), 'a viewer off this machine is offered Turn off');
        assert(!button(el, 'Pair a device') && !button(el, 'Forget this device'), `a device let in without pairing is offered pairing: ${el.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('A viewer in through its own Tailscale is told so', async () => {
    const you = { kind: 'tailscale', id: 'ts1', name: 'owner@example.com' };
    const clients = [{ id: wsService.clientId || 'self-client', origin: 'remote', detail: 'Tailscale', name: 'owner@example.com', userAgent: '', connectedAt: now }];
    await withRoutes({ exposure: false, you, clients }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients, exposure: false, you });
      try {
        const section = /** @type {HTMLElement} */ (groupOf(el, 'you'));
        assert((section?.textContent || '').includes('Connected as owner@example.com through Tailscale'), `row says: ${section?.textContent}`);
        assert(!button(section, 'Forget this device'), 'a Tailscale viewer is offered Forget this device');
      } finally {
        el.remove();
      }
    });
  });

  await run('A paired device on the LAN is listed by its name', async () => {
    const clients = [
      { id: wsService.clientId || 'self-client', origin: 'local', detail: '', userAgent: '', connectedAt: now - 60_000 },
      { id: 'c-phone', origin: 'lan', detail: '192.168.1.20', name: 'Jules’s iPhone', userAgent: '', connectedAt: now },
    ];
    await withRoutes({ exposure: false, clients }, async () => {
      const { el } = await mountWith({ clientCount: 2, clients, exposure: false });
      try {
        const text = el.querySelector('#connectivity-clients-section')?.textContent || '';
        assert(text.includes('Jules’s iPhone · LAN'), `listed as: ${text}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('en-XA: who can connect', async () => {
    await underPseudoLocale('connectivity-test', async () => {
      // Not running: its row's words carry no login or address, which no
      // pseudo-locale changes.
      const tailscale = { installed: true, running: false, port: 3939, command: 'tailscale serve --bg 3939', owner: true };
      await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [phone], tailscale }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const section = /** @type {Element} */ (groupOf(el, 'who'));
          assertPseudoLocalized(section, { skip: '.connectivity-device-name', atLeast: 6, where: 'who can connect' });
        } finally {
          el.remove();
        }
      });
    });
  });

  await run('a disclosure the viewer opened stays open when a poll redraws its row', async () => {
    const name = { url: 'http://studio.local:3939/', name: true, qr: QR, session: { url: 'http://studio.local:3939/s/abc123/', qr: SESSION_QR } };
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [name, lanURL('http://192.168.1.4:3939/')] }, tunnel: { modes: [], running: null } }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const before = rowOf(el, 'lan');
        const fold = /** @type {HTMLDetailsElement|null} */ (before?.querySelector('details[data-more="lan-fallback"]') || null);
        assert(!!fold && !fold.open, 'no closed disclosure of the other addresses');
        let toggled = false;
        fold?.addEventListener('toggle', () => { toggled = true; });
        /** @type {HTMLElement} */ (/** @type {HTMLDetailsElement} */ (fold).querySelector('summary')).click();
        await waitFor(() => toggled, 'the disclosure told it opened');
        api.state.lan = { ...api.state.lan, urls: [name, lanURL('http://192.168.1.4:3939/'), lanURL('http://10.0.0.7:3939/')] };
        await tab.refreshConnectivity();
        const after = rowOf(el, 'lan');
        assert(!!after && after !== before, 'the poll did not redraw the row');
        const now = /** @type {HTMLDetailsElement|null} */ (after?.querySelector('details[data-more="lan-fallback"]') || null);
        assert(!!now && now.open, 'the redraw closed the disclosure the viewer opened');
        assert((now?.querySelector('summary')?.textContent || '').includes('2 more addresses'), `the disclosure does not show the new content: ${now?.textContent}`);
        const options = /** @type {HTMLDetailsElement|null} */ (after?.querySelector('details[data-more="lan-options"]') || null);
        assert(!!options && !options.open, 'a disclosure the viewer never opened is open');
      } finally {
        el.remove();
      }
    });
  });

  await run('a number half typed for the one request moves to the shared box when a second arrives, and back when it goes', async () => {
    const section = document.createElement('div');
    document.body.append(section);
    try {
      const view = new PairRequestsView({ section, api: { approve: async () => {}, decline: async () => {}, approveNumber: async () => ({}) } });
      const r1 = { id: 'r1', name: 'PC', addr: '192.168.1.21', via: 'lan' };
      const r2 = { id: 'r2', name: 'Tablet', addr: '192.168.1.40', via: 'lan' };
      view.show([r1]);
      const card = /** @type {HTMLElement} */ (section.querySelector('[data-request="r1"]'));
      assert(!section.querySelector('.connectivity-request-all'), 'a shared box for one request');
      /** @type {HTMLInputElement} */ (card.querySelector('.connectivity-request-ask input')).value = '4';
      view.show([r1, r2]);
      const shared = /** @type {HTMLInputElement|null} */ (section.querySelector('.connectivity-request-all input'));
      assert(shared?.value === '4', `the shared box holds ${JSON.stringify(shared?.value)}, want the number typed`);
      assert(/** @type {HTMLElement} */ (card.querySelector('.connectivity-request-ask')).hidden, 'the card keeps its own box beside the shared one');
      assert(!/** @type {HTMLElement} */ (card.querySelector('.connectivity-request-head button')).hidden, 'the card offers no Decline of its own');
      /** @type {HTMLInputElement} */ (shared).value = '47';
      view.show([r2]);
      assert(!section.querySelector('.connectivity-request-all'), 'the shared box outlived the second request');
      const left = /** @type {HTMLInputElement|null} */ (section.querySelector('[data-request="r2"] .connectivity-request-ask input'));
      assert(left?.value === '47', `the request left holds ${JSON.stringify(left?.value)}, want the number typed`);
    } finally {
      section.remove();
    }
  });

  await run('the pairing QR opens the server\'s name first, and the chooser shows another address\'s instead', async () => {
    const NAME_QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33"><g fill="currentColor"><rect x="3" y="3" width="5" height="1"/></g></svg>';
    const byName = 'http://studio.local:3939/pair#code=K7QM2XPA&next=%2F';
    const byIP = 'http://192.168.1.4:3939/pair#code=K7QM2XPA&next=%2F';
    const minted = { ...mintedAt('http://192.168.1.4:3939/'), links: [{ url: byName, qr: NAME_QR, via: 'lan', name: true }, { url: byIP, qr: PAIR_QR, via: 'lan', interface: 'en0' }] };
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [lanURL('http://192.168.1.4:3939/')] }, tunnel: { modes: [], running: null }, minted, devices: [] }, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        /** @type {HTMLButtonElement} */ (button(rowOf(el, 'code'), 'Pair a device')).click();
        await tab.pending;
        let slot = pairSlot(el);
        assert(qrOf(slot?.querySelector('.connectivity-qr')) === '0 0 33 33', `the QR is ${qrOf(slot?.querySelector('.connectivity-qr'))}, not the name's`);
        assert(JSON.stringify(hrefsIn(slot)) === JSON.stringify([byName]), `the link is ${JSON.stringify(hrefsIn(slot))}, not the name's`);
        const chooser = /** @type {HTMLButtonElement|null} */ (slot?.querySelector('.connectivity-link-choice') || null);
        assert(!!chooser && (slot?.textContent || '').includes('QR code opens'), 'no QR code opens chooser');
        /** @type {HTMLButtonElement} */ (chooser).click();
        const choice = await waitFor(() => /** @type {HTMLElement|null} */ (document.querySelector('.menu-select-menu [data-value="http://192.168.1.4:3939"]')), 'the chooser\'s menu');
        choice.click();
        slot = pairSlot(el);
        assert(qrOf(slot?.querySelector('.connectivity-qr')) === '0 0 29 29', `the QR is ${qrOf(slot?.querySelector('.connectivity-qr'))} after choosing the IP address`);
        assert(JSON.stringify(hrefsIn(slot)) === JSON.stringify([byIP]), `the link is ${JSON.stringify(hrefsIn(slot))} after choosing the IP address`);
      } finally {
        el.remove();
      }
    });
  });

  return { passed, failed, errors };
}
