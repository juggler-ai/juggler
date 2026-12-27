//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The machine server's control API, as the sessions page reaches it.
 *
 * The page's credential comes from one place, {@link readPageConfig}, and goes
 * out in one place, {@link createControlApi}'s request. Nothing else in the
 * page knows what it is or how it travels, so a different credential (and a
 * different way of handing it over) replaces these two and nothing else.
 * @module machine/control-api
 */

import { extractErrorMessage } from '../sdk/lib/error-utils.js';
import { asRecents, readSessionsStream } from '../js/services/sessions-feed.js';

/** The header the control API reads its credential from (machineserver.TokenHeader). */
export const TOKEN_HEADER = 'X-Juggler-Token';

/**
 * @typedef {object} PageConfig
 * @property {string} token - The control-API credential.
 * @property {string} version - The machine server's version.
 * @property {string} host - The machine's name.
 * @property {boolean} local - The page was loaded on this machine, which alone
 *   may switch LAN access and tunnels and choose what opens at start.
 * @property {string} [open] - The project to open as the page loads: the page
 *   was served at that project's link, /p/<key>/, while it had no running
 *   session ('' or absent for none).
 * @property {string} [link] - The project link the page was served at, beside
 *   `open`, as this page addresses it ('' or absent for none): a session that
 *   opens under another link is gone to there.
 * @property {boolean} [openMissing] - The page was served at a project link
 *   that names no project the server knows of.
 * @property {boolean} [confirm] - Ask before opening `open`: another site sent
 *   the visitor here.
 * @property {string} [base] - The path a reverse proxy mounts the server
 *   under, which the control API is reached below; '' or absent at the root.
 * @property {string[]} [panels] - The URLs of a distribution's panel modules,
 *   which the page loads as it starts (sessions-page.js; sdk/lib/page-panels.js);
 *   absent for none.
 * @property {import('../js/components/connectivity/exposure-view.js').Viewer|null} [you] -
 *   Who loaded the page from off this machine, as the server recognised it;
 *   null on this machine.
 * @property {string} [nameHost] - The server's checked .local name, with its
 *   port, for a page served on the LAN at an IP address: where a paired
 *   device moves once it reaches it (name-move.js). '' for none.
 * @property {string} [machineId] - The machine id the name must answer with.
 */

/**
 * The machine server's sessions and recents, and its events stream's
 * snapshots of them (services/sessions-feed.js).
 * @typedef {import('../js/services/sessions-feed.js').Recents} Recents
 * @typedef {import('../js/services/sessions-feed.js').Snapshot} Snapshot
 * @typedef {import('../js/services/sessions-feed.js').Session} Session
 */

/**
 * @typedef {import('../js/components/connectivity/exposure-view.js').LANState} LANState
 * @typedef {import('../js/components/connectivity/exposure-view.js').TunnelState} TunnelState
 * @typedef {import('../js/components/connectivity/exposure-view.js').LaunchState} LaunchState
 * @typedef {import('../js/components/connectivity/exposure-view.js').MintedCode} MintedCode
 * @typedef {import('../js/components/connectivity/exposure-view.js').PairedDevice} PairedDevice
 * @typedef {import('../js/components/connectivity/exposure-view.js').TailscaleState} TailscaleState
 * @typedef {import('../js/components/connectivity/exposure-view.js').PasswordStatus} PasswordStatus
 */

/**
 * Read what the server handed the page in its #machine-config element.
 * @param {Document} [doc] - The page.
 * @returns {PageConfig} The page's configuration.
 */
export function readPageConfig(doc = document) {
  const el = doc.getElementById('machine-config');
  /** @type {Partial<PageConfig>} */
  const raw = el ? JSON.parse(el.textContent || '{}') : {};
  return {
    token: raw.token || '',
    version: raw.version || '',
    host: raw.host || '',
    local: raw.local === true,
    open: typeof raw.open === 'string' ? raw.open : '',
    link: typeof raw.link === 'string' ? raw.link : '',
    openMissing: raw.openMissing === true,
    confirm: raw.confirm === true,
    base: typeof raw.base === 'string' ? raw.base : '',
    panels: Array.isArray(raw.panels) ? raw.panels.filter((u) => typeof u === 'string') : [],
    you: raw.you && typeof raw.you === 'object' && typeof raw.you.kind === 'string'
      ? { kind: raw.you.kind, id: typeof raw.you.id === 'string' ? raw.you.id : '', name: typeof raw.you.name === 'string' ? raw.you.name : '' }
      : null,
    nameHost: typeof raw.nameHost === 'string' ? raw.nameHost : '',
    machineId: typeof raw.machineId === 'string' ? raw.machineId : '',
  };
}

/**
 * Where the control API is: /api/server, below the path the server is mounted
 * under (PageConfig.base).
 * @param {string} [base] - The mount path; '' at the root.
 * @returns {string} The control API's root, with no trailing slash.
 */
export function controlApiRoot(base = '') {
  return `${base}/api/server`;
}

/**
 * Where a pairing code is redeemed: /api/pair, below the path the server is
 * mounted under. Open to a device not yet paired, and so outside the control
 * API (web/machine/pair-view.js).
 * @param {string} [base] - The mount path; '' at the root.
 * @returns {string} The URL to POST a code to.
 */
export function pairingUrl(base = '') {
  return `${base}/api/pair`;
}

/**
 * Where a device not yet paired runs the first two steps of pairing with the
 * password (POST): open to it, and so outside the control API. The third is
 * pairingUrl's.
 * @param {string} [base] - The mount path; '' at the root.
 * @returns {string} The URL to POST to.
 */
export function pairPasswordUrl(base = '') {
  return `${base}/api/pair/password`;
}

/**
 * Where a device not yet paired asks to connect (POST), and follows or
 * withdraws its request (GET or DELETE, with the request's id): open to it,
 * and so outside the control API.
 * @param {string} [base] - The mount path; '' at the root.
 * @param {string} [id] - The request, once made.
 * @returns {string} The URL.
 */
export function pairRequestsUrl(base = '', id = '') {
  return id ? `${base}/api/pair/requests/${encodeURIComponent(id)}` : `${base}/api/pair/requests`;
}

/**
 * Where a paired device mints a ticket on its own credential: /api/pair/ticket,
 * below the path the server is mounted under (name-move.js).
 * @param {string} [base] - The mount path; '' at the root.
 * @returns {string} The URL to POST to.
 */
export function pairTicketUrl(base = '') {
  return `${base}/api/pair/ticket`;
}

/** The header a request's secret travels in (machineserver requestSecretHeader). */
export const REQUEST_SECRET_HEADER = 'X-Juggler-Request-Secret';

/**
 * Where a paired device forgets itself: /pair/forget, below the path the
 * server is mounted under. Outside the control API: the device's own
 * credential authenticates it.
 * @param {string} [base] - The mount path; '' at the root.
 * @returns {string} The URL to POST to.
 */
function forgetUrl(base = '') {
  return `${base}/pair/forget`;
}

/** A control-API call the server refused or could not answer. */
export class ControlApiError extends Error {
  /**
   * @param {number} status - HTTP status (0 when the server was unreachable).
   * @param {string} message - What the server said, or why it could not be asked.
   * @param {{key?: unknown, params?: unknown}|null} [serverMessage] - The
   *   message the server rendered `message` from, which errorText() shows
   *   translated; absent when the server sent text alone.
   * @param {Record<string, unknown>|null} [body] - The refusal's JSON body, for
   *   what else it says: a refused open's session record, a refused quiet
   *   relaunch's work running; null for text.
   */
  constructor(status, message, serverMessage = null, body = null) {
    super(message);
    this.name = 'ControlApiError';
    this.status = status;
    this.serverMessage = serverMessage;
    this.body = body;
  }

  /**
   * Whether the refusal is an open the server makes only once it is
   * relaunched, into the build installed in its place.
   * @returns {boolean} Whether a relaunch is needed.
   */
  get relaunchNeeded() {
    return this.body?.relaunchNeeded === true;
  }
}

/**
 * A client for the control API under /api/server.
 * @param {object} options
 * @param {string} options.token - The control-API credential.
 * @param {string} [options.base] - The path the server is mounted under
 *   (PageConfig.base); '' at the root.
 * @param {typeof fetch} [options.fetchImpl] - Fetch to send with.
 * @returns {{
 *   listSessions: () => Promise<Session[]>,
 *   openSession: (project: string, options?: {wait?: boolean}) => Promise<Session>,
 *   stopSession: (id: string) => Promise<void>,
 *   recents: () => Promise<Recents>,
 *   createFolder: (parent: string, name: string) => Promise<string>,
 *   getLAN: () => Promise<LANState>,
 *   setLAN: (enabled: boolean) => Promise<LANState>,
 *   setLANFindable: (findable: boolean) => Promise<LANState>,
 *   setLANOpen: (open: boolean) => Promise<LANState>,
 *   putOutOfLAN: (address: string) => Promise<LANState>,
 *   getTunnel: () => Promise<TunnelState>,
 *   setTunnel: (mode: string) => Promise<TunnelState>,
 *   getLaunch: () => Promise<LaunchState>,
 *   setLaunch: (change: Partial<LaunchState>) => Promise<LaunchState>,
 *   getStatus: () => Promise<import('../js/components/connectivity/exposure-view.js').ServerStatus>,
 *   relaunch: (options?: {quiet?: boolean}) => Promise<void>,
 *   events: (onSnapshot: (snapshot: Snapshot) => void, signal: AbortSignal) => Promise<'relaunching'|void>,
 *   request: (method: string, path: string, body?: unknown) => Promise<unknown>,
 *   mintPairing: (next: string) => Promise<MintedCode>,
 *   listDevices: () => Promise<PairedDevice[]>,
 *   renameDevice: (id: string, name: string) => Promise<void>,
 *   removeDevice: (id: string) => Promise<void>,
 *   removeAllDevices: () => Promise<void>,
 *   removeStrandedDevices: () => Promise<void>,
 *   getTailscale: () => Promise<TailscaleState>,
 *   setTailscaleOwner: (owner: boolean) => Promise<TailscaleState>,
 *   runTailscaleServe: () => Promise<TailscaleState>,
 *   getPairingPassword: () => Promise<PasswordStatus>,
 *   setPairingPassword: (password: string, removeOld: boolean) => Promise<void>,
 *   clearPairingPassword: (removeOld: boolean) => Promise<void>,
 *   resumePairingPassword: () => Promise<void>,
 *   suggestPairingPassword: () => Promise<string>,
 *   forget: () => Promise<void>,
 *   approvePairRequest: (id: string, number: string) => Promise<void>,
 *   declinePairRequest: (id: string) => Promise<void>,
 *   approvePairRequestNumber: (number: string) => Promise<{id?: string, name?: string}>,
 *   declineAllPairRequests: () => Promise<void>,
 * }} The calls the sessions page makes, and request, any other call under
 *   /api/server — a distribution's own routes there (sdk/lib/page-panels.js).
 */
export function createControlApi({ token, base = '', fetchImpl = (input, init) => fetch(input, init) }) {
  /**
   * @param {string} method
   * @param {string} path - Under /api/server.
   * @param {unknown} [body]
   * @returns {Promise<unknown>} The decoded JSON body, or null when there is none.
   */
  async function request(method, path, body) {
    /** @type {Record<string, string>} */
    const headers = { [TOKEN_HEADER]: token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let resp;
    try {
      resp = await fetchImpl(`${controlApiRoot(base)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // The server reads only the token, but a reverse proxy in front of it
        // may sign its users in (basic auth, a cookie): that credential goes
        // too, as it did on the page load, or the proxy refuses the call.
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch (err) {
      throw new ControlApiError(0, extractErrorMessage(err));
    }
    const text = await resp.text();
    if (!resp.ok) {
      // A refused open answers with its record (a spawn that failed), a route's
      // refusal with {error, message} — the English and the message it was
      // rendered from — and a guard with plain text.
      let message = text.trim();
      /** @type {{key?: unknown, params?: unknown}|null} */
      let serverMessage = null;
      /** @type {Record<string, unknown>|null} */
      let body = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') body = parsed;
        if (parsed && typeof parsed.error === 'string') message = parsed.error;
        if (parsed && parsed.message && typeof parsed.message === 'object') serverMessage = parsed.message;
      } catch {
        // plain text
      }
      throw new ControlApiError(resp.status, message || resp.statusText, serverMessage, body);
    }
    return text ? JSON.parse(text) : null;
  }

  return {
    listSessions: async () => /** @type {Session[]} */ (await request('GET', '/sessions')),
    // With wait, a spawn already in flight for the project is waited for, and
    // answered as it settles; without, it is answered as starting at once.
    openSession: async (project, { wait = false } = {}) => /** @type {Session} */ (
      await request('POST', '/sessions', wait ? { project, wait } : { project })),
    stopSession: async (id) => { await request('DELETE', `/sessions/${encodeURIComponent(id)}`); },
    recents: async () => asRecents(await request('GET', '/recents')),
    // Makes the folder `name` directly inside `parent` and answers its absolute
    // path; it opens nothing.
    createFolder: async (parent, name) => (/** @type {{path: string}} */ (await request('POST', '/folders', { parent, name }))).path,
    // The machine's ways in. Switching one, or what opens at start, is for
    // this machine only: the server refuses a viewer off it.
    getLAN: async () => /** @type {LANState} */ (await request('GET', '/lan')),
    setLAN: async (enabled) => /** @type {LANState} */ (await request('PUT', '/lan', { enabled })),
    // Saves whether the server is also findable while LAN access is on.
    setLANFindable: async (findable) => /** @type {LANState} */ (await request('PUT', '/lan', { findable })),
    // Opens LAN access to anyone on this network, or shuts it to paired
    // devices only; and puts one device it let in out again.
    setLANOpen: async (open) => /** @type {LANState} */ (await request('PUT', '/lan', { open })),
    putOutOfLAN: async (address) => /** @type {LANState} */ (await request('DELETE', `/lan/open/${encodeURIComponent(address)}`)),
    getTunnel: async () => /** @type {TunnelState} */ (await request('GET', '/tunnel')),
    // Opens a tunnel in mode, or with '' closes it.
    setTunnel: async (mode) => /** @type {TunnelState} */ (await request('PUT', '/tunnel', { mode })),
    getLaunch: async () => /** @type {LaunchState} */ (await request('GET', '/launch')),
    // Saves the keys it is given, and answers with both as saved.
    setLaunch: async (change) => /** @type {LaunchState} */ (await request('PUT', '/launch', change)),
    // The server's own status: its process, and whether the desktop app
    // started it.
    getStatus: async () => /** @type {import('../js/components/connectivity/exposure-view.js').ServerStatus} */ (await request('GET', '/status')),
    // Relaunches the server into the build installed in its place, every
    // session stopping with it; with quiet, only if no work runs in it, and
    // refused (409) otherwise with the work that runs (relaunch-server.js).
    relaunch: async ({ quiet = false } = {}) => { await request('POST', '/relaunch', quiet ? { quiet } : undefined); },
    // Who can connect. A code is minted by this machine, or by a device
    // paired with it (the server names the device that added each); the rest
    // is this machine's alone.
    mintPairing: async (next) => /** @type {MintedCode} */ (await request('POST', '/pairing', { next })),
    listDevices: async () => {
      const got = /** @type {{devices?: PairedDevice[]}|null} */ (await request('GET', '/devices'));
      return got?.devices || [];
    },
    renameDevice: async (id, name) => { await request('PUT', `/devices/${encodeURIComponent(id)}`, { name }); },
    removeDevice: async (id) => { await request('DELETE', `/devices/${encodeURIComponent(id)}`); },
    removeAllDevices: async () => { await request('DELETE', '/devices'); },
    removeStrandedDevices: async () => { await request('DELETE', '/devices?stranded=1'); },
    getTailscale: async () => /** @type {TailscaleState} */ (await request('GET', '/tailscale')),
    setTailscaleOwner: async (owner) => /** @type {TailscaleState} */ (await request('PUT', '/tailscale', { owner })),
    runTailscaleServe: async () => /** @type {TailscaleState} */ (await request('POST', '/tailscale/serve')),
    // The pairing password, this machine's alone to see and change.
    getPairingPassword: async () => /** @type {PasswordStatus} */ (await request('GET', '/pairing/password')),
    setPairingPassword: async (password, removeOld) => { await request('PUT', '/pairing/password', { password, removeOld }); },
    clearPairingPassword: async (removeOld) => { await request('DELETE', `/pairing/password${removeOld ? '?removeOld=1' : ''}`); },
    resumePairingPassword: async () => { await request('POST', '/pairing/password/resume'); },
    suggestPairingPassword: async () => {
      const got = /** @type {{password?: unknown}|null} */ (await request('GET', '/pairing/password/suggestion'));
      return typeof got?.password === 'string' ? got.password : '';
    },
    // Devices asking to connect, which the events stream lists for the
    // owner: one is let in on the number its own screen shows, which the
    // server declines it for getting wrong.
    approvePairRequest: async (id, number) => { await request('POST', '/pair-requests/approve', { id, number }); },
    declinePairRequest: async (id) => { await request('POST', '/pair-requests/decline', { id }); },
    // Lets in whichever request shows number, answering which (404 for none),
    // and turns every waiting request away.
    approvePairRequestNumber: async (number) => /** @type {{id?: string, name?: string}} */ (
      (await request('POST', '/pair-requests/approve', { number })) || {}),
    declineAllPairRequests: async () => { await request('POST', '/pair-requests/decline', { all: true }); },
    // This device unpairs itself, on its own credential rather than the
    // page's grant.
    forget: async () => {
      let resp;
      try {
        resp = await fetchImpl(forgetUrl(base), { method: 'POST', credentials: 'same-origin', cache: 'no-store' });
      } catch (err) {
        throw new ControlApiError(0, extractErrorMessage(err));
      }
      if (!resp.ok) throw new ControlApiError(resp.status, resp.statusText);
    },
    // Any other call: path under /api/server, answered with the decoded JSON
    // body (null for none), refused with a ControlApiError as the rest are.
    request,
    // Follows the server's events stream, handing onSnapshot each snapshot
    // of the sessions and recents it sends, until the stream ends — which
    // resolves, with 'relaunching' when the server ended it to relaunch — or
    // signal aborts it. One that cannot be opened, or that breaks, rejects
    // with a ControlApiError. Read with fetch rather than an EventSource,
    // which could carry the token only in the address.
    events: async (onSnapshot, signal) => {
      let resp;
      try {
        resp = await fetchImpl(`${base}/api/server/events`, {
          method: 'GET',
          headers: { [TOKEN_HEADER]: token, Accept: 'text/event-stream' },
          credentials: 'same-origin', // a signing-in proxy's, as request() sends
          cache: 'no-store',
          signal,
        });
      } catch (err) {
        if (signal.aborted) return undefined;
        throw new ControlApiError(0, extractErrorMessage(err));
      }
      if (!resp.ok || !resp.body) throw new ControlApiError(resp.status, resp.statusText);
      try {
        return await readSessionsStream(resp.body, onSnapshot);
      } catch (err) {
        if (signal.aborted) return undefined;
        throw new ControlApiError(0, extractErrorMessage(err));
      }
    },
  };
}
