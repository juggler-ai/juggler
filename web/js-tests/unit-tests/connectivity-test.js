//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Connectivity tab — how other devices get in, and who already has.
 *
 * LAN access and tunnels belong to the machine server, and a viewer on this
 * machine switches them here, through the session's /api/connectivity/lan and
 * /api/connectivity/tunnel. Each way in, once open, shows its addresses as
 * cards: a scannable QR, the address as a link, and a copy button — this
 * session's link with the QR, and the machine's sessions page under it, where
 * the machine server names the session there. A viewer
 * off this machine, or a session with no machine server (`exposure: false`),
 * sees only the other clients and the proxy box. The component is driven
 * through its own refresh path against a stubbed fetch.
 * @module unit-tests/connectivity-test
 */

import { assert } from '../utilities/test-helpers.js';
import wsService from '../../js/services/websocket.js';
import { underPseudoLocale, assertPseudoLocalized } from '../utilities/pseudo-locale.js';
import '../../js/components/settings-panel.js';
import { ExposureView } from '../../js/components/connectivity/exposure-view.js';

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

  await run('Start LAN access turns it on, and each address is a card for this session, with the machine\'s sessions beside it', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const section = el.querySelector('#connectivity-lan-section');
        assert(!section?.querySelector('input[role=switch], .toggle-switch'), 'LAN access is a switch, unlike the tunnel rows');
        const start = button(section, 'Start LAN access');
        assert(!!start, 'no Start LAN access button');
        assert(el.querySelectorAll('.connectivity-address').length === 0, 'addresses shown while LAN access is off');

        /** @type {HTMLButtonElement} */ (start).click();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT');
        assert(put?.url === '/api/connectivity/lan' && put.body.enabled === true, `start sent ${JSON.stringify(put)}`);

        const cards = [...el.querySelectorAll('#connectivity-lan-section .connectivity-address')];
        assert(cards.length === 2, `${cards.length} address cards, want 2`);
        // At rest a card says where it is and what can be done, and shows no
        // QR and no link until one is asked for. With nothing paired yet,
        // the one thing to do is pair.
        assert(!cards[0].querySelector('a') && !cards[0].querySelector('.copy-button'), `a card at rest shows a link: ${cards[0].textContent}`);
        assert(!cards[0].querySelector('.connectivity-qr svg'), 'the card shows a QR no one asked for');
        assert(!!button(cards[0], 'Pair a device') && !button(cards[0], 'Open on a paired device'), 'the card does not offer just Pair a device');
        assert((cards[0].querySelector('.connectivity-where')?.textContent || '') === '192.168.1.4:3939', `the card does not say where it is: ${cards[0].textContent}`);
        assert(!(cards[0].textContent || '').includes('en0'), `the card shows its interface name: ${cards[0].textContent}`);
        assert((cards[0].textContent || '').includes('same network'), `the card does not say who it is for: ${cards[0].textContent}`);

        const stop = button(el.querySelector('#connectivity-lan-section'), 'Stop LAN access');
        assert(!!stop, 'no Stop LAN access button once it is on');
        /** @type {HTMLButtonElement} */ (stop).click();
        await tab.pending;
        assert(api.calls.filter((c) => c.method === 'PUT').at(-1)?.body.enabled === false, 'stop did not turn it off');
        assert(el.querySelectorAll('.connectivity-address').length === 0, 'the cards outlived LAN access');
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
        /** @returns {string} What the server's row says. */
        const said = () => el.querySelector('#connectivity-server-section .connectivity-server')?.textContent || '';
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
        const said = el.querySelector('#connectivity-server-section .connectivity-server')?.textContent || '';
        assert(!said.includes('terminal') && !said.includes('4242'), `who started the server was shown to a viewer off this machine: ${JSON.stringify(said)}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/server'), 'the tab asked a viewer off this machine for the server');
      } finally {
        el.remove();
      }
    });
  });

  await run('an address the machine server names no session at is a card for the machine alone', async () => {
    const paired = { id: 'd1', name: 'iPhone · Safari', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }] }, tunnel: { modes: [], running: null }, devices: [paired] }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-lan-section .connectivity-address');
        /** @type {HTMLButtonElement} */ (button(card, 'Open on a paired device')).click();
        const hrefs = [...(card?.querySelectorAll('a') || [])].map((a) => a.getAttribute('href'));
        assert(JSON.stringify(hrefs) === '["http://192.168.1.4:3939/"]', `card links ${JSON.stringify(hrefs)}`);
        assert(qrOf(card?.querySelector('.connectivity-qr')) === '0 0 21 21', 'the card does not draw the machine\'s address');
        assert(!card?.querySelector('.connectivity-address-label'), 'a lone address is labelled');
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
          const text = el.querySelector('#connectivity-lan-section')?.textContent || '';
          assert(text.includes(says) === want, `announced ${announced}: the section ${want ? 'does not say' : 'says'} it is announced: ${text}`);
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
          const section = el.querySelector('#connectivity-lan-section');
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
    const lanSection = document.createElement('div');
    const tunnelSection = document.createElement('div');
    document.body.append(lanSection, tunnelSection);
    /** @type {string[]} */
    const opened = [];
    /** @type {boolean[]} */
    const prevented = [];
    // Records whether the link's own handler kept the page where it is, then
    // keeps it there regardless.
    lanSection.addEventListener('click', (e) => { prevented.push(e.defaultPrevented); e.preventDefault(); });
    /** @type {any} */
    let lan = { enabled: true, urls: [{ url: 'http://192.168.1.4:3939/', interface: 'en0', qr: QR }], announced: false, notAnnounced: { reason: 'local-network-denied', app: 'Terminal' } };
    const view = new ExposureView({
      lanSection,
      tunnelSection,
      api: {
        getLAN: async () => lan,
        setLAN: async () => lan,
        getTunnel: async () => ({ modes: [], running: null }),
        setTunnel: async () => ({ modes: [], running: null }),
        getLaunch: async () => ({ lanOnLaunch: false, wanOnLaunch: '' }),
        saveLaunch: async () => ({}),
      },
      chrome: {
        row: (title, description, controls, warning) => {
          const row = document.createElement('div');
          row.append(title, description, ...controls, warning);
          return row;
        },
        button: (text) => {
          const b = document.createElement('button');
          b.textContent = text;
          return b;
        },
      },
      openSettings: (url) => { opened.push(url); },
    });
    try {
      await view.refresh();
      const link = /** @type {HTMLAnchorElement|null} */ (lanSection.querySelector('a.connectivity-settings-link'));
      // No URL opens System Settings at Local Network itself (the Privacy &
      // Security pane has no anchor for it), so the link says where it does go.
      assert(!!link, `no settings link: ${lanSection.textContent}`);
      assert((lanSection.textContent || '').includes('turn it off and on again'),
        `does not say what to turn on: ${lanSection.textContent}`);
      link?.click();
      assert(JSON.stringify(opened) === JSON.stringify(['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork']),
        `opened ${JSON.stringify(opened)}, want the Local Network settings`);
      assert(JSON.stringify(prevented) === '[true]', `the page followed the link itself: ${JSON.stringify(prevented)}`);

      lan = { ...lan, notAnnounced: { ...lan.notAnnounced, removable: true } };
      await view.refresh();
      assert((lanSection.textContent || '').includes('remove it from that list'),
        `a removable app is not to be removed: ${lanSection.textContent}`);
    } finally {
      lanSection.remove();
      tunnelSection.remove();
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
            const note = el.querySelector('#connectivity-lan-section .connectivity-not-announced');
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
        const note = el.querySelector('#connectivity-lan-section .connectivity-firewall');
        const text = note?.textContent || '';
        assert(text.includes('If other devices can’t connect to this computer or find it, its firewall may be blocking them: allow TCP port 3941, and UDP port 5353 for finding it. With ufw or firewalld, these do that:'),
          `no firewall advice: ${el.querySelector('#connectivity-lan-section')?.textContent}`);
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
          const line = el.querySelector('#connectivity-lan-section .connectivity-firewall > div');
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
        const text = el.querySelector('#connectivity-lan-section')?.textContent || '';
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
        /** @type {HTMLButtonElement} */ (button(el.querySelector('#connectivity-lan-section'), 'Start LAN access')).click();
        await tab.pending;
        const err = el.querySelector('#connectivity-lan-section .connectivity-error');
        assert(!!err && !(/** @type {HTMLElement} */ (err)).hidden && (err.textContent || '').includes('could not be switched'), `error line: ${err?.textContent}`);
        assert((err?.textContent || '').includes('cloudflared is not installed'), `the server's reason is missing: ${err?.textContent}`);
        const shown = button(el.querySelector('#connectivity-lan-section'), 'Start LAN access');
        assert(!!shown && !shown.disabled, 'Start is gone, or held, after the switch failed');
      } finally {
        el.remove();
      }
    });
  });

  await run('each tunnel mode starts from its own row, and the open one shows its card and Stop', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: tunnelModes() }, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const section = /** @type {HTMLElement} */ (el.querySelector('#connectivity-tunnel-section'));
        assert(!!section && !section.hidden, 'no tunnel section with modes registered');
        const text = section.textContent || '';
        for (const want of ['Direct P2P', 'Cloudflare Tunnel relay', 'Install the other thing.']) {
          assert(text.includes(want), `tunnel section lacks "${want}": ${text}`);
        }
        assert(!section.querySelector('.settings-section-heading'), 'the modes sit under a heading of their own');
        const rows = [...section.querySelectorAll('.provider-field')];
        assert(rows.length === 3 && rows.every((r) => (r.querySelector('.provider-info')?.textContent || '').includes('pairs once with a code')),
          'a mode row does not say, in its own words, that each device pairs with a code');
        const start = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Start relay');
        assert(!!start, 'no Start relay button');
        /** @type {HTMLButtonElement} */ (start).click();
        await tab.pending;
        const put = api.calls.find((c) => c.method === 'PUT');
        assert(put?.url === '/api/connectivity/tunnel' && put.body.mode === 'cloudflared', `start sent ${JSON.stringify(put)}`);

        const card = section.querySelector('.connectivity-address');
        // The tunnel's bare link leads an unpaired device to a pairing page
        // with no code on any screen, so at rest the card offers neither it
        // nor its QR: only Pair a device.
        assert(!card?.querySelector('a') && !card?.querySelector('.connectivity-qr svg'), `the tunnel card at rest shows a link or QR: ${card?.textContent}`);
        assert(!!button(card || null, 'Pair a device'), 'the tunnel card does not offer Pair a device');
        assert((section.textContent || '').includes('Traffic is relayed through Cloudflare.'), 'no relay note');
        assert(![...section.querySelectorAll('button')].some((b) => b.textContent === 'Start Direct P2P'),
          'another mode offers Start while a tunnel is open');

        const stop = button(section, 'Stop Cloudflare Tunnel relay');
        assert(!!stop, 'no way to close the open tunnel');
        /** @type {HTMLButtonElement} */ (stop).click();
        await tab.pending;
        const close = api.calls.filter((c) => c.method === 'PUT').at(-1);
        assert(close?.body.mode === '', `stop sent ${JSON.stringify(close)}`);
        assert(!section.querySelector('.connectivity-address'), 'the card outlived the tunnel');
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
  const launchBox = (el, which) => /** @type {HTMLInputElement|null} */ (el.querySelector(which === 'lan'
    ? '#connectivity-lan-section .connectivity-launch input[type=checkbox]'
    : `#connectivity-tunnel-section .connectivity-launch input[data-mode="${which}"]`));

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
        assert((el.querySelector('#connectivity-lan-section .connectivity-launch')?.textContent || '').includes('whenever Juggler starts'),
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
        const err = el.querySelector('#connectivity-lan-section .connectivity-error');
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

  await run('the server comes first, then who is connected, and every row in a group is the same distance from the next', async () => {
    await withRoutes({ exposure: true, lan: { enabled: true, urls: [lanURL('http://192.168.1.4:3939/')] }, tunnel: tunnelModes() }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        el.classList.add('is-open');
        el.switchTab('connectivity');
        const rows = [...el.querySelectorAll('#connectivity-form .provider-field')];
        assert(rows.length === 7, `${rows.length} rows, want the server, clients, LAN, 3 modes and who can connect`);
        assert(rows[0]?.classList.contains('connectivity-server'), `the first row is ${rows[0]?.textContent}, want the server`);
        assert(rows[1]?.id === 'connectivity-clients-section', `the second row is ${rows[1]?.id || rows[1]?.textContent}`);
        const headings = [...el.querySelectorAll('#connectivity-form .settings-section-heading')]
          .filter((h) => !(/** @type {HTMLElement} */ (h)).hidden).map((h) => h.textContent);
        assert(JSON.stringify(headings) === JSON.stringify(['Server Status', 'Other Devices']), `headings ${JSON.stringify(headings)}`);
        const boxes = rows.map((r) => r.getBoundingClientRect());
        assert(boxes.every((b) => b.height > 0), 'the rows were never laid out');
        const gaps = boxes.slice(1).map((b, i) => Math.round(b.top - boxes[i].bottom));
        // The heading over the ways in sits between rows 1 and 2.
        const inGroups = [gaps[0], ...gaps.slice(2)];
        assert(inGroups.every((g) => g === inGroups[0] && g > 0), `uneven gaps between rows: ${JSON.stringify(gaps)}`);
        assert(gaps[1] > inGroups[0], `the groups are not set apart: ${JSON.stringify(gaps)}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('a build with no tunnel modes shows no tunnel section', async () => {
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const section = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-tunnel-section'));
        assert(!section || section.hidden, 'a tunnel section with no modes');
      } finally {
        el.remove();
      }
    });
  });

  await run('a viewer that may not switch exposure sees only who is connected', async () => {
    await withRoutes({ exposure: false }, async (api) => {
      const { el } = await mountWith(withClients());
      try {
        for (const id of ['#connectivity-lan-section', '#connectivity-tunnel-section']) {
          const s = /** @type {HTMLElement|null} */ (el.querySelector(id));
          assert(!s || s.hidden, `${id} shown with exposure off`);
        }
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
        const rows = [...el.querySelectorAll('#connectivity-clients-section .connectivity-client')]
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
    status: el.querySelector('#connectivity-server-section .connectivity-server')?.textContent || '',
    rows: [...el.querySelectorAll('#connectivity-clients-section .connectivity-client-origin')].map((r) => r.textContent || ''),
  });

  await run('clients are placed relative to the server, which a window onto another computer is told it is on', async () => {
    await asSelf(async () => {
      await withRoutes({ exposure: true, clients: [client('self-client', 'local'), client('c-desk', 'local')], lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null } }, async () => {
        const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
        try {
          const { status, rows } = placeText(el);
          assert(status.includes('On this computer'), `a window on the server's computer: ${JSON.stringify(status)}`);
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
          const lan = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-lan-section'));
          const tunnel = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-tunnel-section'));
          assert(!!lan && !lan.hidden, 'a LAN viewer is not shown LAN access');
          assert(!tunnel || tunnel.hidden, 'a LAN viewer is shown a tunnel section');
          const links = [...(lan?.querySelectorAll('.connectivity-address a') || [])].map((a) => a.getAttribute('href'));
          assert(JSON.stringify(links) === JSON.stringify(['http://192.168.1.4:3939/s/abc123/', 'http://192.168.1.4:3939/']), `its links ${JSON.stringify(links)}`);
          assert(!lan?.querySelector('button:not(.copy-button), input[type=checkbox]'), 'a LAN viewer was given something to switch');
          const heading = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-access-heading'));
          assert(!!heading && !heading.hidden, 'the Other Devices heading is hidden over the addresses');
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
          const lan = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-lan-section'));
          const tunnel = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-tunnel-section'));
          assert(!lan || lan.hidden, 'a tunnel viewer is shown LAN access');
          assert(!!tunnel && !tunnel.hidden && (tunnel.textContent || '').includes('Cloudflare Tunnel relay'), 'a tunnel viewer is not shown its tunnel');
          const links = [...(tunnel?.querySelectorAll('.connectivity-address a') || [])].map((a) => a.getAttribute('href'));
          assert(links[0] === running.session.url, `its first link ${links[0]}, want this session's`);
          assert((tunnel?.textContent || '').includes('Traffic is relayed through Cloudflare.'), 'the relay note is missing');
          assert(!tunnel?.querySelector('button:not(.copy-button), input[type=checkbox]'), 'a tunnel viewer was given something to switch');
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
          const heading = /** @type {HTMLElement|null} */ (el.querySelector('#connectivity-access-heading'));
          assert(!heading || heading.hidden, 'the Other Devices heading shows over nothing');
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
          assertPseudoLocalized(/** @type {Element} */ (el.querySelector('#connectivity-lan-section')), { atLeast: 2, where: 'the LAN section' });
          const box = el.querySelector('#connectivity-clients-section');
          assert(!!box?.querySelector('.connectivity-clients-empty'), 'no "none connected" line');
          assertPseudoLocalized(/** @type {Element} */ (box), { atLeast: 2, where: 'the clients box' });
          assertPseudoLocalized(/** @type {Element} */ (el.querySelector('#connectivity-server-section')), { atLeast: 2, where: 'the server status' });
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

  await run('Pair a device on an address card shows its code, then the device it paired', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: /** @type {any[]} */ ([]) };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-lan-section .connectivity-address');
        const connect = button(card, 'Pair a device');
        assert(!!connect, 'no Pair a device on the card');
        // With nothing paired yet there is no one to open the address for.
        assert(!button(card, 'Open on a paired device'), 'offers to open on a paired device with none paired');
        /** @type {HTMLButtonElement} */ (connect).click();
        await tab.pending;
        const mint = api.calls.find((c) => c.url === '/api/connectivity/pairing');
        assert(mint?.method === 'POST' && mint.body?.next === '/', `minted ${JSON.stringify(mint)}`);
        assert(qrOf(card?.querySelector('.connectivity-qr')) === '0 0 29 29', `the card's QR is ${qrOf(card?.querySelector('.connectivity-qr'))}, not the pairing link's`);
        assert((card?.querySelector('.connectivity-qr-label')?.textContent || '') === 'Scan with the new device', 'the pairing QR does not say what it is for');
        // One QR, and beside it the one link it holds.
        const hrefs = [...(card?.querySelectorAll('a') || [])].map((a) => a.getAttribute('href'));
        assert(JSON.stringify(hrefs) === JSON.stringify([`${root}pair#code=K7QM2XPA&next=%2F`]), `links beside the pairing QR: ${JSON.stringify(hrefs)}`);
        const text = card?.textContent || '';
        assert(text.includes('K7QM-2XPA'), `no code to type: ${text}`);
        assert(!!card?.querySelector('[aria-label="Copy link"]'), 'no Copy link');

        state.devices = [phone];
        await tab.refreshConnectivity();
        const now = el.querySelector('#connectivity-lan-section .connectivity-address');
        assert((now?.textContent || '').includes('Paired: iPhone · Safari'), `not shown as paired: ${now?.textContent}`);
        assert(!now?.querySelector('.connectivity-qr svg'), 'the card kept the spent code\'s QR');
        assert(!!button(now || null, 'Rename') && !!button(now || null, 'Pair another'), 'no Rename or Pair another');
        /** @type {HTMLButtonElement} */ (button(now || null, 'Done')).click();
        // A device is paired now, so the card offers both ways, and no QR.
        const done = el.querySelector('#connectivity-lan-section .connectivity-address');
        assert(!!button(done, 'Pair a device') && !!button(done, 'Open on a paired device') && !done?.querySelector('.connectivity-qr svg'),
          `Done does not offer both ways: ${done?.textContent}`);
      } finally {
        el.remove();
      }
    });
  });

  await run('a code that has expired leaves no QR on its card', async () => {
    const root = 'http://192.168.1.4:3939/';
    const minted = { ...mintedAt(root), expiresAt: new Date(Date.now() - 1000).toISOString() };
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted, devices: /** @type {any[]} */ ([]) };
    await withRoutes(state, async () => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-lan-section .connectivity-address');
        /** @type {HTMLButtonElement} */ (button(card, 'Pair a device')).click();
        await tab.pending;
        assert((card?.textContent || '').includes('This code has expired.'), `not said to have expired: ${card?.textContent}`);
        assert(!card?.querySelector('.connectivity-qr svg'), `the card shows the expired code's QR (${qrOf(card?.querySelector('.connectivity-qr'))})`);
        assert(!!button(card, 'Pair a device'), 'the card does not offer Pair a device again');
      } finally {
        el.remove();
      }
    });
  });

  await run('with a device paired, Open on a paired device shows the address\'s QR and makes no code', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: [phone] };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-lan-section .connectivity-address');
        assert(!card?.querySelector('.connectivity-qr svg'), 'a QR shows before anyone asked for one');
        assert(!!button(card, 'Pair a device'), 'no Pair a device');
        const open = button(card, 'Open on a paired device');
        assert(!!open, 'no Open on a paired device');
        /** @type {HTMLButtonElement} */ (open).click();
        await tab.pending;
        // In a session's Settings what a paired phone opens is this session.
        assert(qrOf(card?.querySelector('.connectivity-qr')) === '0 0 25 25', `the card's QR is ${qrOf(card?.querySelector('.connectivity-qr'))}, not this session's link`);
        assert((card?.querySelector('.connectivity-qr-label')?.textContent || '') === 'Scan with a paired device', 'the address QR does not say what it is for');
        const hrefs = [...(card?.querySelectorAll('a') || [])].map((a) => a.getAttribute('href'));
        assert(JSON.stringify(hrefs) === JSON.stringify([`${root}s/abc123/`]), `links beside the address QR: ${JSON.stringify(hrefs)}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/pairing'), 'opening made a pairing code');
        /** @type {HTMLButtonElement} */ (button(card, 'Back')).click();
        assert(!card?.querySelector('.connectivity-qr svg') && !!button(card, 'Open on a paired device'), 'Back does not return to the choice');
      } finally {
        el.remove();
      }
    });
  });

  await run('removing the last device takes Open on a paired device off the cards, and a double click makes one code', async () => {
    const root = 'http://192.168.1.4:3939/';
    const state = { exposure: true, lan: { enabled: true, urls: [lanURL(root)] }, tunnel: { modes: [], running: null }, minted: mintedAt(root), devices: [phone] };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-lan-section .connectivity-address');
        assert(!!button(card, 'Open on a paired device'), 'no Open on a paired device with one paired');
        const section = el.querySelector('#connectivity-access-section');
        /** @type {HTMLButtonElement} */ (button(section?.querySelector('[data-device="d1"]') || null, 'Remove')).click();
        await tab.pending;
        assert(!button(card, 'Open on a paired device') && !!button(card, 'Pair a device'),
          `with nothing paired the card still offers to open on a paired device: ${card?.textContent}`);

        const add = /** @type {HTMLButtonElement} */ (button(section, 'Pair a device'));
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

  await run('the Tailscale serve card keeps its QR: the owner\'s devices need no code', async () => {
    const tailscale = {
      installed: true, running: true, login: 'owner@example.com', name: 'mac.tail1234.ts.net', port: 3939,
      command: 'tailscale serve --bg 3939', owner: true, serving: 'https://mac.tail1234.ts.net/', servingQR: QR,
    };
    await withRoutes({ exposure: true, lan: { enabled: false, urls: [] }, tunnel: { modes: [], running: null }, devices: [], tailscale }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients: [], exposure: true });
      try {
        const card = el.querySelector('#connectivity-access-section .connectivity-tailscale .connectivity-address');
        assert(qrOf(card?.querySelector('.connectivity-qr')) === '0 0 21 21', 'the serve card lost its QR');
        assert(!button(card || null, 'Pair a device'), 'the serve card asks to pair');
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
        const row = /** @type {HTMLElement} */ (el.querySelector('#connectivity-access-section .connectivity-tailscale'));
        await tab.refreshConnectivity();
        assert((row.textContent || '').includes('tailscale serve is still running'), `no running note: ${row.textContent}`);
        const a = /** @type {HTMLAnchorElement|null} */ (row.querySelector('.connectivity-serve-output a'));
        assert(a?.href === link, `the link is not followable: ${row.querySelector('.connectivity-serve-output')?.innerHTML}`);
        assert(/** @type {HTMLButtonElement} */ (button(row, 'Run it'))?.disabled === true, 'Run it can start a second serve');

        state.tailscale = { ...base, serveError: 'serve: HTTPS is disabled' };
        await tab.refreshConnectivity();
        const now = /** @type {HTMLElement} */ (el.querySelector('#connectivity-access-section .connectivity-tailscale'));
        assert(now.querySelector('.connectivity-serve-error')?.textContent === 'tailscale serve failed: serve: HTTPS is disabled', `no failure: ${now.textContent}`);
        assert(!now.querySelector('.connectivity-serve-output'), 'the ended serve still shows as running');
        assert(/** @type {HTMLButtonElement} */ (button(now, 'Run it'))?.disabled === false, 'Run it stays off after serve ended');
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
        const section = /** @type {HTMLElement} */ (el.querySelector('#connectivity-access-section'));
        assert(!!section && !section.hidden, 'no Who can connect');
        const text = section.textContent || '';
        for (const want of ['Who can connect', 'iPhone · Safari', 'Work laptop', 'Added from this computer', 'Added from iPhone · Safari', 'Not used yet', '192.168.1.21']) {
          assert(text.includes(want), `"${want}" missing: ${text}`);
        }
        assert(!text.includes('192.168.1.21:5000'), 'the last address keeps its port');
        assert(text.includes('owner@example.com') && text.includes('https://mac.tail1234.ts.net'), `no Tailscale login and name: ${text}`);
        assert(text.includes('tailscale serve --bg 4000') && text.includes('port 4000'), `no serve command or port warning: ${text}`);

        const laptopItem = section.querySelector('[data-device="d2"]');
        /** @type {HTMLButtonElement} */ (button(laptopItem, 'Remove')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'DELETE' && c.url === '/api/connectivity/devices/d2'), 'the laptop was not removed');
        assert(!(section.textContent || '').includes('Work laptop'), 'the removed laptop is still listed');

        const owner = /** @type {HTMLInputElement} */ (section.querySelector('.connectivity-tailscale-owner input'));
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

  await run('A paired device off this machine sees its own row, and forgets itself', async () => {
    const you = { kind: 'device', id: 'd1', name: 'Jules’s iPhone' };
    const state = {
      exposure: false, you, minted: mintedAt('http://192.168.1.4:3939/'),
      clients: [{ id: wsService.clientId || 'self-client', origin: 'lan', detail: '192.168.1.20', name: 'Jules’s iPhone', userAgent: '', connectedAt: now }],
    };
    await withRoutes(state, async (api) => {
      const { el, tab } = await mountWith({ clientCount: 1, clients: state.clients, exposure: false, you });
      try {
        const section = /** @type {HTMLElement} */ (el.querySelector('#connectivity-access-section'));
        assert(!!section && !section.hidden, 'no row of its own');
        assert((section.textContent || '').includes('This device: Jules’s iPhone'), `row says: ${section.textContent}`);
        assert(!api.calls.some((c) => c.url === '/api/connectivity/devices'), 'a remote viewer read the device list');
        /** @type {HTMLButtonElement} */ (button(section, 'Pair a device')).click();
        await tab.pending;
        assert(api.calls.some((c) => c.method === 'POST' && c.url === '/pair/new'), 'Pair a device did not mint on its own credential');
        assert((section.textContent || '').includes('K7QM-2XPA'), `no code shown: ${section.textContent}`);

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

  await run('A viewer in through its own Tailscale is told so', async () => {
    const you = { kind: 'tailscale', id: 'ts1', name: 'owner@example.com' };
    const clients = [{ id: wsService.clientId || 'self-client', origin: 'remote', detail: 'Tailscale', name: 'owner@example.com', userAgent: '', connectedAt: now }];
    await withRoutes({ exposure: false, you, clients }, async () => {
      const { el } = await mountWith({ clientCount: 1, clients, exposure: false, you });
      try {
        const section = /** @type {HTMLElement} */ (el.querySelector('#connectivity-access-section'));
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
          const section = /** @type {Element} */ (el.querySelector('#connectivity-access-section'));
          assertPseudoLocalized(section, { skip: '.connectivity-device-name', atLeast: 6, where: 'who can connect' });
        } finally {
          el.remove();
        }
      });
    });
  });

  return { passed, failed, errors };
}
