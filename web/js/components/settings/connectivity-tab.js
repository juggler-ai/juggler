//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   https://juggler.studio
//
//   This program is free software: you can redistribute it and/or modify it under the terms of
//   the GNU Affero General Public License as published by the Free Software Foundation, either
//   version 3 of the License, or (at your option) any later version. This program is distributed
//   in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
//   warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE file or
//   <https://www.gnu.org/licenses/agpl-3.0.html> for full terms.

import { formatTimeAgo } from '../../utils/format.js';
import wsService from '../../services/websocket.js';
import { ProxySettings } from './proxy-settings.js';
import * as settingsApi from '../../services/settings-api.js';
import { t } from '../../../sdk/lib/i18n.js';
import { ExposureView } from '../connectivity/exposure-view.js';
import { group } from '../connectivity/parts.js';
import { PairRequestsView } from '../connectivity/pair-requests-view.js';
import { appendNumberField } from './number-field.js';
import { sessionPathOnMachine } from '../../utils/api-url.js';
import { recordUsage } from '../../services/guidance/usage-signals.js';
import { reportFact } from '../../services/guidance/facts.js';

/** Polling interval (ms) for refreshing the Connectivity tab while it's open. */
const CONNECTIVITY_POLL_MS = 2000;

/**
 * One connected viewer client, as reported by GET /api/connectivity `clients`
 * and the clients-changed event. The `id` lets a client exclude itself.
 * @typedef {object} ClientDescriptor
 * @property {string} id - Server-assigned client id
 * @property {string} origin - "local" (the server's own computer), "lan", or "remote"
 * @property {string} detail - LAN IP, or remote transport label; "" for local
 * @property {string} [name] - Who a client off this machine is: its paired device's name, its Tailscale login, or what its transport named it
 * @property {string} userAgent - Raw User-Agent, when the transport had one
 * @property {number} connectedAt - Connect time, unix milliseconds
 */

/**
 * Where this window is, relative to the server it views: what the server
 * says of this window's own connection (`origin`, and `detail` for a remote
 * one), and the name of the computer the server runs on, once read.
 * @typedef {object} ViewerPlace
 * @property {''|'local'|'lan'|'remote'} origin - This window's own origin; '' until known
 * @property {string} transport - How a remote window comes in, as the server labels it
 * @property {string} machine - The server's computer's name; '' when not known
 */

/**
 * Human label for where a client is, relative to the server, which is not
 * necessarily this window's computer: a client on the server's own computer
 * is "This computer" only when this window is there too, else the server's
 * computer, by name once known. Then "LAN · 192.168.1.4", or the remote
 * transport name ("Cloudflare Tunnel relay"), which the server supplies and is
 * shown as given — after the caller's name, when its transport named it
 * ("Alice · Direct P2P").
 * @param {ClientDescriptor} c
 * @param {ViewerPlace} place - Where this window is.
 * @returns {string} The origin label.
 */
function clientOriginLabel(c, place) {
  switch (c.origin) {
    case 'local':
      if (place.origin === 'local') return t('This computer');
      return t('{named, select, yes {The server’s computer, {machine}} other {The server’s computer}}',
        { named: place.machine ? 'yes' : 'no', machine: place.machine });
    case 'lan':
      if (c.name) return t('{name} · LAN', { name: c.name });
      return c.detail ? t('LAN · {address}', { address: c.detail }) : t('LAN');
    case 'remote': {
      const transport = c.detail || t('Remote');
      return c.name ? t('{name} · {transport}', { name: c.name, transport }) : transport;
    }
    default: return t('Connected');
  }
}

/**
 * Coarse "Browser · OS" label from a User-Agent, best-effort. Returns '' when
 * nothing recognisable is present (UA parsing is deliberately shallow).
 * @param {string} ua
 * @returns {string} A "Browser · OS" label, or '' when nothing is recognised.
 */
function clientDeviceLabel(ua) {
  if (!ua) return '';
  let os = '';
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua)) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'Mac';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';
  let br = '';
  if (/Edg\//.test(ua)) br = 'Edge';
  else if (/OPR\//.test(ua)) br = 'Opera';
  else if (/Chrome\//.test(ua)) br = 'Chrome';
  else if (/Firefox\//.test(ua)) br = 'Firefox';
  else if (/Safari\//.test(ua)) br = 'Safari';
  return [br, os].filter(Boolean).join(' · ');
}

/**
 * Where the server is, relative to this window, for a window that is not on
 * its computer, or one on it with no machine server to name: a headline
 * naming the computer it runs on, and how this window reaches it. Null for a
 * window on the server's computer whose machine server the view names.
 * @param {ViewerPlace} place - Where this window is.
 * @param {boolean} exposure - The view names the machine server (a window on its computer).
 * @param {string} host - The address this window reaches the server at.
 * @returns {{title: string, description: string}|null} The line's text.
 */
function placeText(place, exposure, host) {
  const named = { named: place.machine ? 'yes' : 'no', machine: place.machine };
  switch (place.origin) {
    case 'local':
      return exposure ? null : { title: t('On this computer'), description: t('This window and the Juggler server run on the same computer.') };
    case 'lan':
      return {
        title: t('{named, select, yes {On another computer: {machine}} other {On another computer}}', named),
        description: t('This window reaches it over the local network, at {host}. The agent’s files, commands and tools are on that computer, not this one.', { host }),
      };
    case 'remote':
      return {
        title: t('{named, select, yes {On another computer: {machine}} other {On another computer}}', named),
        description: t('This window reaches it remotely ({transport}). The agent’s files, commands and tools are on that computer, not this one.',
          { transport: place.transport || t('Remote') }),
      };
    default:
      return null;
  }
}

/**
 * The session's own routes to the machine server's ways in, which pass each
 * call on naming this session, so each address comes with this session's link
 * there (ExposureApi).
 * @type {import('../connectivity/exposure-view.js').ExposureApi}
 */
const sessionExposureApi = {
  getServer: () => settingsApi.getServer(),
  getLAN: () => settingsApi.getLAN(),
  setLAN: (enabled) => settingsApi.setLAN(enabled),
  setFindable: (findable) => settingsApi.setLANFindable(findable),
  setOpen: (open) => settingsApi.setLANOpen(open),
  putOut: (address) => settingsApi.putOutOfLAN(address),
  getTunnel: () => settingsApi.getTunnel(),
  setTunnel: (mode) => settingsApi.setTunnel(mode),
  getLaunch: () => settingsApi.getLaunch(),
  saveLaunch: (change) => settingsApi.setLaunch(change),
};

/**
 * How this tab pairs devices and manages who can connect (AccessApi): through
 * the session's routes for a viewer on this machine, which may do all of it;
 * on its own credential at the machine server for one off it, which may pair
 * another device and forget itself. A device paired from here goes on to this
 * session.
 * @param {boolean} local - The viewer is on this machine.
 * @returns {import('../connectivity/exposure-view.js').AccessApi} The calls.
 */
function sessionAccessApi(local) {
  const next = sessionPathOnMachine();
  if (!local) {
    return { mint: (path) => settingsApi.mintOwnPairing(path), next, forget: () => settingsApi.forgetThisDevice() };
  }
  return {
    // A code minted here is minted by hand, which guidance counts.
    mint: async (path) => {
      const minted = await settingsApi.mintPairing(path);
      recordUsage('pair:code');
      return minted;
    },
    next,
    // Whether a password is set is a guidance fact: the hint suggesting one
    // stands down once it is.
    getPassword: async () => {
      const status = await settingsApi.getPairingPassword();
      reportFact('pairing-password', 'machine', !!status?.set);
      return status;
    },
    setPassword: (password, removeOld) => settingsApi.setPairingPassword(password, removeOld),
    clearPassword: (removeOld) => settingsApi.clearPairingPassword(removeOld),
    resumePassword: () => settingsApi.resumePairingPassword(),
    suggestPassword: () => settingsApi.suggestPairingPassword(),
    listDevices: () => settingsApi.listDevices(),
    renameDevice: (id, name) => settingsApi.renameDevice(id, name),
    removeDevice: (id) => settingsApi.removeDevice(id),
    removeAllDevices: () => settingsApi.removeAllDevices(),
    removeStrandedDevices: () => settingsApi.removeStrandedDevices(),
    getTailscale: () => settingsApi.getTailscale(),
    setTailscaleOwner: (owner) => settingsApi.setTailscaleOwner(owner),
    runTailscaleServe: () => settingsApi.runTailscaleServe(),
  };
}

/**
 * Whether this tab pairs devices for its viewer: one on this machine, or one
 * off it the machine server knows — save one let in without pairing, which
 * pairs no one.
 * @param {boolean} local - The viewer is on this machine.
 * @param {import('../connectivity/exposure-view.js').Viewer|null|undefined} you - Who a viewer off it is.
 * @returns {boolean} It does.
 */
function pairsFrom(local, you) {
  return local || (!!you && you.kind !== 'network');
}

/**
 * The calls answering devices asking to connect, with each request the owner
 * lets in from this machine counted for guidance (pair:approve).
 * @param {ReturnType<typeof settingsApi.pairRequestsApi>} api
 * @param {boolean} local - The viewer is on this machine.
 * @returns {ReturnType<typeof settingsApi.pairRequestsApi>} The calls.
 */
function countedApprovals(api, local) {
  if (!local) return api;
  return {
    ...api,
    approve: async (id, number) => {
      await api.approve(id, number);
      recordUsage('pair:approve');
    },
    approveNumber: async (number) => {
      const answer = await api.approveNumber(number);
      recordUsage('pair:approve');
      return answer;
    },
  };
}

/**
 * Draw the stream idle timeout: the window a streaming provider waits for the
 * next event before declaring the connection dead ("stream stalled: no data
 * for 3m0s"). Raising it helps gateways whose cold starts exceed the 180s
 * default. Persists to credentials.json via PUT /api/config; the server reads
 * it live.
 * @param {Element} container - The form to draw into.
 * @param {any} config - The loaded /api/config object; a save writes the new value back onto it.
 */
export function renderStreamIdleTimeoutField(container, config) {
  container.innerHTML = '';
  appendNumberField(container, {
    heading: t('Stream idle timeout'),
    name: t('Seconds to wait'),
    description: t(
      'Seconds to wait for the next stream event before treating the connection ' +
      'as dropped ("stream stalled"). Raise it for gateways with slow cold ' +
      'starts. Leave blank for the default (180).'),
    inputId: 'stream-idle-timeout-input',
    placeholder: '180',
    current: () => config.streamIdleTimeout || '',
    validate: (value) => (parseInt(value, 10) <= 0 ? t('Must be greater than zero.') : ''),
    save: async (value) => {
      await settingsApi.setConfig('stream_idle_timeout', value);
      config.streamIdleTimeout = value;
      return value ? t('Saved. Waiting up to {value}s.', { value }) : t('Saved. Using default (180s).');
    },
    failureLog: 'stream idle timeout',
  });
}

/**
 * Connectivity tab: where the server is relative to this window, who else is
 * connected to the session, how other devices reach it, the outbound proxy
 * box, and how long to wait on a stalled model stream. The last is a
 * session's (it comes with the shared config load), so the sessions page's
 * Settings, which has no such load, does not draw it.
 *
 * Where the server is comes from this window's own entry in the clients
 * list, whose origin the server judged from how this window reached it, so a
 * window onto another computer's server is told so, by that computer's name,
 * and the other clients are placed relative to the server, not to this window.
 *
 * The rest is ExposureView, as the sessions page draws it. LAN access and
 * tunnels are the machine server's, machine-wide; a viewer on this machine
 * switches them here, through this session (`exposure` in the connectivity
 * state says it may), and chooses which opens whenever Juggler starts, which
 * the machine server saves. Each address leads to this session. A viewer off
 * the machine is shown the way it came in by, and no wider one, to read only,
 * with its own row, which pairs another device and forgets itself on its own
 * credential at the machine server. This session's other clients are a group
 * of the view. Seeded from the shared
 * loadConfig() fetch, then kept current by its own 2 s poll while visible and
 * by the `clients-changed` ws event even between polls.
 */
export class ConnectivityTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {HTMLElement} @private */
    this.host = host;
    /**
     * The outbound-proxy box shown at the bottom of this tab. It renders into
     * its own `#proxy-form` container, so the connectivity poll never touches
     * it; this tab just forwards render()/load() to it.
     * @type {ProxySettings} @private
     */
    this._proxy = new ProxySettings(host);
    /** @type {number|undefined} @private */
    this._connectivityPollId = undefined;
    /** @type {{clientCount: number, clients: ClientDescriptor[]}} @private */
    this.connectivity = { clientCount: 1, clients: [] };
    /** @type {boolean} @private - True once the shared loadConfig() has seeded this tab (gates the poll/live-update like the panel's first-load flag did). */
    this._loaded = false;
    /** @type {boolean} @private - True while this tab is the visible one. */
    this._visible = false;

    /** @type {(() => void)|null} @private - Drops the clients-changed subscription; null while not taken. */
    this._clientsChangedOff = null;

    /**
     * LAN access and the tunnel, drawn into the sections the last render made;
     * null before the first.
     * @type {ExposureView|null} @private
     */
    this._exposure = null;
    /** @type {boolean} @private - Whether the view was made for a viewer that may switch the ways in. */
    this._exposureLocal = false;
    /** @type {boolean} @private - Whether the view was made to pair devices for its viewer (pairsFrom). */
    this._exposurePairs = false;
    /** @type {ReturnType<typeof settingsApi.pairRequestsApi>|null} @private - How this viewer answers devices asking to connect; null where it may not. */
    this._requestsApi = null;
    /** @type {PairRequestsView|null} @private - The devices asking to connect, as the last render drew them. */
    this._requests = null;
    /** @type {string} @private - The server's computer's name, once read; '' until then or when it gives none. */
    this._machine = '';
    /** @type {boolean} @private - Whether the name has been asked for. It is asked once, by a window off that computer. */
    this._machineAsked = false;
    /** @type {boolean} @private - The pairing password's row was asked to be revealed, and has not been yet. */
    this._revealPassword = false;
    this.connect();
  }

  /**
   * The last switch or choice the viewer made, settled once its answer is shown.
   * @returns {Promise<void>} It.
   */
  get pending() {
    return this._exposure?.pending ?? Promise.resolve();
  }

  /**
   * Keep the connected-clients box live as viewers join or leave, independent
   * of the 2 s poll (which only runs while this tab is open). Idempotent; taken
   * again after dispose().
   */
  connect() {
    if (this._clientsChangedOff) return;
    this._clientsChangedOff = wsService.on('clients-changed', (/** @type {any} */ data) => {
      this.connectivity.clientCount = data.count;
      this.connectivity.clients = data.clients || [];
      if (this._visible && this._loaded) {
        this._refreshClientsSection();
        this._refreshStatusSection();
      }
    });
  }

  /** Build the static DOM the shell owns for this tab (the proxy box). */
  render() {
    this._proxy.render();
  }

  /**
   * Receive the shared loadConfig() payload: store the connectivity state and
   * (on a full render) build the fields.
   * @param {{connectivity: object, config?: object}} data
   * @param {boolean} renderFields
   */
  onConfigLoaded(data, renderFields) {
    this.connectivity = /** @type {any} */ (data.connectivity);
    this._loaded = true;
    if (renderFields) {
      this.renderConnectivityFields();
      const streamIdle = this.host.querySelector('#stream-idle-form');
      if (streamIdle && data.config) renderStreamIdleTimeoutField(streamIdle, data.config);
    }
    // Shown before this first load landed (the panel opened straight onto
    // this tab): show() could not poll then, so it starts now.
    if (this._visible && this._connectivityPollId === undefined) this._startPoll();
  }

  /**
   * The connectivity state this tab holds — what the panel's config load keeps
   * when its re-read fails, rather than blanking the form already drawn.
   * @returns {object} The current state.
   */
  currentConnectivity() {
    return this.connectivity;
  }

  /**
   * Tab became visible: refresh and arm the background poll, which follows LAN
   * access and tunnels switched elsewhere (the sessions page, another
   * session). Before the first load lands, onConfigLoaded starts it instead.
   */
  show() {
    this._visible = true;
    if (this._loaded) this._startPoll();
  }

  /**
   * Refresh now and every CONNECTIVITY_POLL_MS, replacing any poll running.
   * @private
   */
  _startPoll() {
    clearInterval(this._connectivityPollId);
    this.refreshConnectivity();
    this._connectivityPollId = setInterval(() => this.refreshConnectivity(), CONNECTIVITY_POLL_MS);
  }

  /**
   * The settings document arrived — from the panel's fetch, or because it changed
   * here or in another window, which share the one file. The proxy box owns its
   * own section of it; what opens when Juggler starts is the machine server's,
   * read with LAN access and the tunnel.
   * @param {any} settings - The whole settings document.
   */
  onSettingsChanged(settings) {
    this._proxy.onSettingsChanged(settings);
  }

  /** Tab hidden: stop the background poll. */
  hide() {
    this._visible = false;
    clearInterval(this._connectivityPollId);
    this._connectivityPollId = undefined;
  }

  /** Panel closed: stop the background poll. */
  close() {
    this.hide();
  }

  /** Element disconnected: drop the clients-changed subscription, stop the poll, release the proxy box. */
  dispose() {
    this._clientsChangedOff?.();
    this._clientsChangedOff = null;
    this.hide();
    this._proxy.dispose();
  }

  /**
   * Fetch the current connectivity state and redraw the clients box, which
   * owns no inputs, so every tick can redraw it — that keeps the relative
   * "connected N ago" times and the membership current. Then, where this
   * viewer may switch them, LAN access and the tunnel, redrawn only if they
   * changed.
   * @returns {Promise<void>} Resolves once everything fetched is shown.
   */
  async refreshConnectivity() {
    try {
      const next = await settingsApi.getConnectivity();
      if (!next) return;
      this.connectivity = next;
      this._refreshClientsSection();
      await Promise.all([this._refreshPlace(), this._refreshExposure(), this._refreshRequests()]);
    } catch (e) {
      console.error('Failed to refresh connectivity:', e);
    }
  }

  /**
   * This window's own entry in the clients list, by id; undefined before the
   * session id is known.
   * @private
   * @returns {ClientDescriptor|undefined} It.
   */
  _self() {
    const selfId = wsService.clientId;
    return selfId ? (this.connectivity.clients || []).find((c) => c.id === selfId) : undefined;
  }

  /**
   * Where this window is, relative to the server: by its own entry's origin,
   * or, before that is known, on the server's computer when it may switch
   * the ways in there (only a window on that computer may).
   * @private
   * @returns {ViewerPlace} It.
   */
  _place() {
    const self = this._self();
    const exposure = !!(/** @type {any} */ (this.connectivity)).exposure;
    const origin = /** @type {ViewerPlace['origin']} */ (self?.origin || (exposure ? 'local' : ''));
    return { origin, transport: self?.origin === 'remote' ? self.detail : '', machine: this._machine };
  }

  /**
   * Read the name of the server's computer, once, for a window off it, then
   * redraw where the server is and the clients, whose labels depend on it.
   * @private
   * @returns {Promise<void>} Resolves once shown.
   */
  async _refreshPlace() {
    const place = this._place();
    if (place.origin && place.origin !== 'local' && !this._machineAsked) {
      this._machineAsked = true;
      await settingsApi.getMachineName().then((name) => { this._machine = name; }, () => {});
    }
    this._refreshStatusSection();
    this._refreshClientsSection();
  }

  /**
   * (Re)draw where the server is relative to this window, above the view,
   * for a window it does not say so to otherwise (placeText). Safe to call
   * before the line exists (no-op).
   * @private
   */
  _refreshStatusSection() {
    const line = /** @type {HTMLElement|null} */ (this.host.querySelector('#connectivity-server-section'));
    if (!line) return;
    const exposure = !!(/** @type {any} */ (this.connectivity)).exposure;
    const text = placeText(this._place(), exposure, window.location.host);
    line.hidden = !text;
    if (!text) return;
    const title = document.createElement('div');
    title.className = 'connectivity-context-title';
    title.textContent = text.title;
    const description = document.createElement('div');
    description.className = 'connectivity-note';
    description.textContent = text.description;
    line.replaceChildren(title, description);
  }

  /**
   * Render the Connectivity tab content, as the sessions page draws it: the
   * warning band, where the server is for a window off its computer, the
   * devices asking to connect, then the view (ExposureView) — with this
   * session's other clients, which _refreshClientsSection draws, as a group
   * of its own in it.
   * @private
   */
  renderConnectivityFields() {
    const container = this.host.querySelector('#connectivity-form');
    if (!container) return;
    container.innerHTML = '';

    // The warning band, at the top of the tab, while LAN access is open to
    // anyone on this network (ExposureView).
    const bandSlot = document.createElement('div');
    bandSlot.className = 'connectivity-door-slot';

    const place = document.createElement('div');
    place.id = 'connectivity-server-section';
    place.className = 'connectivity-context';
    place.hidden = true;

    const exposure = !!(/** @type {any} */ (this.connectivity)).exposure;
    // Devices asking to connect, for the owner — a viewer on this machine, or
    // a paired device — to let in on the number each shows; read on each tick
    // (refreshConnectivity).
    const requestsSection = document.createElement('div');
    requestsSection.id = 'connectivity-requests-section';
    const owner = exposure || (/** @type {any} */ (this.connectivity)).you?.kind === 'device';
    this._requestsApi = owner ? countedApprovals(settingsApi.pairRequestsApi(exposure), exposure) : null;
    this._requests = this._requestsApi ? new PairRequestsView({ section: requestsSection, api: this._requestsApi }) : null;

    const clients = group('clients', t('Connected to this session now'));
    clients.element.id = 'connectivity-clients-section';
    clients.element.hidden = false;

    const root = document.createElement('div');
    root.id = 'connectivity-view';
    container.append(bandSlot, place, requestsSection, root);
    this._exposurePairs = pairsFrom(exposure, (/** @type {any} */ (this.connectivity)).you);
    this._exposure = new ExposureView({
      root,
      api: sessionExposureApi,
      launch: this._exposure?.launch,
      access: this._exposurePairs ? sessionAccessApi(exposure) : null,
      bandSlot,
      clients: clients.element,
    });
    this._exposureLocal = exposure;

    this._refreshStatusSection();
    this._refreshClientsSection();
    void this._refreshExposure();
    void this._refreshRequests();
  }

  /**
   * Fetch and show the devices asking to connect, where this viewer may let
   * them in; a fetch that fails leaves them as shown.
   * @private
   * @returns {Promise<void>} Resolves once shown.
   */
  async _refreshRequests() {
    if (!this._requestsApi || !this._requests) return;
    const list = await this._requestsApi.list().catch(() => null);
    if (list) this._requests.show(list);
  }

  /**
   * Fetch and show the view: everything, to switch and manage, if this
   * viewer may; else, for a viewer off the server's computer, who it is and
   * the way it came in by, to read only; else only the clients. A switch in
   * flight owns the ways in until it answers.
   * @private
   * @returns {Promise<void>} Resolves once shown.
   */
  async _refreshExposure() {
    const connectivity = /** @type {any} */ (this.connectivity);
    // The view is made for one kind of viewer: on this machine, or off it, and
    // who it is. A state that says otherwise draws it afresh.
    if (this._exposure && (!!connectivity.exposure !== this._exposureLocal || pairsFrom(!!connectivity.exposure, connectivity.you) !== this._exposurePairs)) {
      this.renderConnectivityFields();
      return;
    }
    const view = this._exposure;
    if (!view) return;
    const origin = this._place().origin;
    if (connectivity.exposure) {
      await view.refresh();
    } else if (origin === 'lan' || origin === 'remote') {
      view.showYou(connectivity.you);
      const wayIn = await settingsApi.getWayIn().catch(() => null);
      if (wayIn) view.showWayIn(wayIn);
    } else {
      view.hide();
    }
    this._showPasswordRow();
  }

  /**
   * Bring the pairing password's row into view and focus its first button,
   * once it is drawn (a guidance hint's action opens the tab on it).
   */
  revealPairingPassword() {
    this._revealPassword = true;
    this._showPasswordRow();
  }

  /**
   * Bring the pairing password's row into view, if it was asked for and is
   * drawn.
   * @private
   */
  _showPasswordRow() {
    if (!this._revealPassword) return;
    const row = /** @type {HTMLElement|null} */ (this.host.querySelector('#connectivity-view .connectivity-row[data-row="password"]'));
    if (!row) return;
    this._revealPassword = false;
    row.scrollIntoView({ block: 'center' });
    row.querySelector('button')?.focus();
  }

  /**
   * (Re)build the clients group in place: one line per OTHER client (this
   * window is filtered out by id) — where it is, its device, and how long
   * it's been connected — or a muted "none" line. Safe to call before the
   * group exists (no-op) and cheap to call on every poll tick (it owns no
   * inputs).
   * @private
   */
  _refreshClientsSection() {
    const card = this.host.querySelector('#connectivity-clients-section .connectivity-card');
    if (!card) return;

    const all = this.connectivity.clients || [];
    // Exclude our own window by id. Before the session id is known (a brief
    // window at startup) nothing matches, so drop one entry so we never count
    // ourselves as an "other" client.
    const selfId = wsService.clientId;
    let others = selfId ? all.filter((c) => c.id !== selfId) : all.slice(1);
    // Oldest first, so the list order stays stable as clients join.
    others = others.slice().sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0));
    const place = this._place();

    if (others.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'connectivity-note connectivity-card-note connectivity-clients-empty';
      empty.textContent = t('No other clients connected');
      card.replaceChildren(empty);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'connectivity-client-list';
    for (const c of others) {
      const li = document.createElement('li');
      li.className = 'connectivity-client';

      const dot = document.createElement('span');
      dot.className = `connectivity-client-dot origin-${c.origin || 'unknown'}`;
      li.appendChild(dot);

      const originEl = document.createElement('span');
      originEl.className = 'connectivity-client-origin';
      originEl.textContent = clientOriginLabel(c, place);
      li.appendChild(originEl);

      // Device + connected-since, muted. Either may be absent.
      const device = clientDeviceLabel(c.userAgent);
      const since = formatTimeAgo(c.connectedAt);
      const metaText = device && since ? t('{device} — {since}', { device, since }) : (device || since);
      if (metaText) {
        const meta = document.createElement('span');
        meta.className = 'connectivity-client-meta';
        meta.textContent = metaText;
        li.appendChild(meta);
      }

      list.appendChild(li);
    }
    card.replaceChildren(list);
  }
}
