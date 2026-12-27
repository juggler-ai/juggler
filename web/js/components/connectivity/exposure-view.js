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


/**
 * The Connectivity view, as both places that show it draw it — a session's
 * Settings → Connectivity and the machine server's sessions page — so each
 * answers the same questions in the same order. For a viewer on this
 * machine:
 * - Ways in: can other devices reach this computer, and at what address —
 *   LAN access, a link from anywhere, Tailscale (ways-in.js);
 * - New devices: how one gets in — the pairing password, a one-time code,
 *   asking, or no pairing at all (new-devices.js);
 * - Who can connect: who is in (who-can-connect.js).
 * What is risky shows where it applies: the warning band while anyone on
 * this network gets in, the door's row and the devices it let in marked as
 * such, and LAN access marked as not encrypted. A viewer off this machine
 * sees who it is, Pair a device, and in Settings the way it came in, to
 * read only. Devices asking to connect are the page's own
 * (pair-requests-view.js), at its top.
 *
 * Each page hands it how to reach the machine server (ExposureApi) and, where
 * the viewer may pair devices, an AccessApi; the rows are drawn from
 * parts.js and styled by css/components/connectivity.css. Folded-away detail
 * — other addresses, options, QR codes — opens on request and stays open
 * across the page's redraws.
 * @module components/connectivity/exposure-view
 */

import { t, formatList } from '../../../sdk/lib/i18n.js';
import { formatTimeAgo } from '../../utils/format.js';
import { hasNativeHost, openExternalURL } from '../../../sdk/lib/window-control.js';
import { OpenState, button, errorLine, failureText, group, noteLine, row, sayError, showError, shownError, slot } from './parts.js';
import { lanRow, readOnlyLANRow, readOnlyTunnelRow, tailscaleRow, tunnelRow } from './ways-in.js';
import { askingRow, codeRow, doorAskPanel, doorRow, expired, pairPanel, passwordPanel, passwordRow } from './new-devices.js';
import { whoCard } from './who-can-connect.js';

/**
 * One page of the server at one address, with its QR drawing.
 * @typedef {object} PageLink
 * @property {string} url - The address
 * @property {string} [qr] - SVG markup drawing it as a QR code (internal/qrsvg)
 */

/**
 * One address another device can open, as the machine server names it.
 * @typedef {object} ExposureURL
 * @property {string} url - The address of the machine's sessions page
 * @property {string} [interface] - The network interface it is on (LAN only)
 * @property {boolean} [name] - It is at the server's .local name, not an IP
 *   address: the address that survives the IP address changing, listed first
 * @property {string} [qr] - SVG markup drawing the address as a QR code
 * @property {PageLink} [session] - The session that asked, at this address
 */

/**
 * Why a server with LAN access on is not announced (machineserver lanNotAnnounced).
 * @typedef {object} NotAnnounced
 * @property {'local-network-denied'|'failed'} reason - macOS refusing it the local network, or another failure
 * @property {string} [error] - What failed, for 'failed'
 * @property {string} [app] - The app macOS asks to allow onto the local network, when it can be told
 * @property {boolean} [removable] - Whether System Settings can remove that app from its Local Network list, so macOS asks again
 */

/**
 * LAN access, as the machine server reports it.
 * @typedef {object} LANState
 * @property {boolean} enabled - Whether devices on this network may come in
 * @property {ExposureURL[]} urls - This machine's addresses on its networks, while enabled
 * @property {boolean} [announced] - Whether the server's announcements are leaving the machine, so other computers' apps list it
 * @property {NotAnnounced} [notAnnounced] - Why not, while LAN access is on and they are not
 * @property {{port: number}} [firewall] - What a host firewall must let in, on a server where one may be dropping it unseen (Linux)
 * @property {Findable} [findable] - Whether the server is also findable from elsewhere, in a build that can be
 * @property {boolean} [open] - Whether it is open to anyone on this network: a device on it comes in without pairing
 * @property {string[]} [networks] - The subnets that lets devices in from, as shown ("192.168.1.0/24 (en0)")
 * @property {OpenCaller[]} [openCallers] - The devices it has let in since it opened, while it is open
 */

/**
 * A device let in without pairing, while LAN access is open to anyone on this
 * network.
 * @typedef {object} OpenCaller
 * @property {string} address - Its address
 * @property {string} firstSeen - When it first came in (RFC 3339)
 * @property {string} lastSeen - When it last did
 */

/**
 * Whether the server is also findable through the build's LAN announcer while
 * LAN access is on, with the switch's copy as the build wrote it: each text
 * field English, with its translatable message beside it as `<field>Message`.
 * @typedef {object} Findable
 * @property {boolean} enabled - Whether it is saved on
 * @property {string} label - The switch's label
 * @property {string} [pageURL] - The page that lists findable servers, drawn as a link where the label says {url}
 * @property {string} description - What being findable tells the third party
 */

/**
 * One tunnel mode a build registered. Each text field is English, with its
 * translatable message beside it as `<field>Message`.
 * @typedef {object} TunnelMode
 * @property {string} mode - Its id
 * @property {boolean} available - Whether it can start on this machine
 * @property {string} [title] - Its name
 * @property {string} [description] - What it does, and its trade-offs
 * @property {string} [startLabel] - Its start button's label
 * @property {string} [relayNote] - Said of an open link whose traffic is relayed
 * @property {string} [unavailableHint] - Why it cannot start, and what would let it
 */

/**
 * The machine's tunnel: the modes it can open, and the open one, if any.
 * @typedef {object} TunnelState
 * @property {TunnelMode[]} modes - Every mode this build registered
 * @property {{mode: string, url: string, relay: boolean, qr?: string, session?: PageLink}|null} running -
 *   The open tunnel: its mode, link, whether it is relayed, the link's QR
 *   drawing, and the session that asked, through it
 */

/**
 * What opens whenever Juggler starts: LAN access, and one tunnel mode ('' for none).
 * @typedef {{lanOnLaunch: boolean, wanOnLaunch: string}} LaunchState
 */

/**
 * The machine server's status, as far as this view reads it.
 * @typedef {object} ServerStatus
 * @property {number} pid - Its process
 * @property {string} addr - Its loopback address, host:port
 * @property {boolean} [appStarted] - Whether the desktop app started it, rather than someone at a terminal
 */

/**
 * One address a device reaches the pairing page at with a code, as the
 * machine server names it (machineserver pairingLink).
 * @typedef {object} PairingLink
 * @property {string} url - The pairing page, with the code
 * @property {string} [qr] - SVG markup drawing it as a QR code
 * @property {string} via - How: "lan", or a tunnel's mode
 * @property {string} [interface] - The network interface, for a LAN address
 * @property {boolean} [name] - It is at the server's .local name, listed first
 */

/**
 * A pairing code, as minted (machineserver mintedCodeResponse).
 * @typedef {object} MintedCode
 * @property {string} code - The code
 * @property {string} display - The code as shown, in two fours
 * @property {string} expiresAt - When it stops working (RFC 3339)
 * @property {string} next - Where the device goes once paired
 * @property {string} path - The pairing page for the code, below the server's root
 * @property {PairingLink[]} links - Every address the pairing page is reached at
 */

/**
 * A paired device, as the machine server lists it (machineserver deviceView).
 * @typedef {object} PairedDevice
 * @property {string} id - Its id
 * @property {string} name - Its name
 * @property {string} createdAt - When it was paired
 * @property {string} [lastSeenAt] - When it last came in
 * @property {string} [lastSeenVia] - How: "lan", "proxy", or a tunnel's mode
 * @property {string} [lastAddr] - From where
 * @property {string} expiresAt - When it is removed if it is not used before
 * @property {string} [addedBy] - The device whose code paired it; absent for this computer
 * @property {string} [addedByName] - That device's name then
 * @property {'code'|'request'|'added'|'password'} [pairedBy] - How it was
 *   paired; absent for a device paired before that was kept
 * @property {string[]} [hosts] - The hosts its cookie has been used at, the latest last
 * @property {boolean} [stranded] - Every one of its hosts is an IP address this
 *   computer no longer has, so it cannot come in until it pairs again
 */

/**
 * This machine's Tailscale, as its CLI says (machineserver tailscaleView).
 * @typedef {object} TailscaleState
 * @property {boolean} installed - The CLI was found
 * @property {boolean} running - Tailscale answers and is running
 * @property {string} [login] - The login this machine is signed in as; absent when tagged
 * @property {string} [name] - The machine's tailnet name
 * @property {string} [serving] - The https address serve publishes this server at
 * @property {string} [servingQR] - Its QR drawing
 * @property {number} port - The port this server listens on
 * @property {string} command - The command that publishes it with serve
 * @property {boolean} owner - The owner's own login comes in without pairing
 * @property {boolean} [servePending] - The serve this server ran is still running
 * @property {string} [serveOutput] - What it has printed: on a tailnet where
 *   serve is not enabled yet, a link to enable it
 * @property {string} [serveError] - What the serve this server last ran said
 *   when it failed, while serve does not publish this server
 */

/**
 * Who a viewer off this machine is, as the server recognised it.
 * @typedef {object} Viewer
 * @property {string} kind - The credential's kind: "device", "tailscale", "network" (let in without pairing), …
 * @property {string} id - The credential's id
 * @property {string} name - Its name: the device's, or the Tailscale login
 */

/**
 * How a page pairs devices and manages who can connect. mint is there for
 * every viewer that may pair one (this machine, or a viewer off it on its own
 * credential); the rest are this machine's alone, and absent elsewhere,
 * except forget, which is a paired device's own.
 * @typedef {object} AccessApi
 * @property {(next: string) => Promise<MintedCode>} mint - A pairing code.
 * @property {string} next - Where a device paired from here goes, below the machine server.
 * @property {() => Promise<PairedDevice[]>} [listDevices] - The paired devices.
 * @property {(id: string, name: string) => Promise<void>} [renameDevice] - Names one anew.
 * @property {(id: string) => Promise<void>} [removeDevice] - Unpairs one.
 * @property {() => Promise<void>} [removeAllDevices] - Unpairs every one.
 * @property {() => Promise<void>} [removeStrandedDevices] - Unpairs every stranded one.
 * @property {() => Promise<TailscaleState>} [getTailscale] - This machine's Tailscale.
 * @property {(owner: boolean) => Promise<TailscaleState>} [setTailscaleOwner] - Saves the switch.
 * @property {() => Promise<TailscaleState>} [runTailscaleServe] - Runs serve for this server.
 * @property {() => Promise<void>} [forget] - This device unpairs itself.
 * @property {() => Promise<PasswordStatus>} [getPassword] - The pairing password as it stands.
 * @property {(password: string, removeOld: boolean) => Promise<unknown>} [setPassword] - Sets
 *   it; with removeOld, the devices paired with the old one are removed.
 * @property {(removeOld: boolean) => Promise<unknown>} [clearPassword] - Removes it, likewise.
 * @property {() => Promise<unknown>} [resumePassword] - Turns password pairing back on after
 *   too many wrong tries paused it.
 * @property {() => Promise<string>} [suggestPassword] - A password to suggest: random words.
 */

/**
 * The pairing password, as the machine server reports it (machineserver
 * passwordStatus).
 * @typedef {object} PasswordStatus
 * @property {boolean} set - One is set.
 * @property {string} [setAt] - When (RFC 3339).
 * @property {boolean} [broken] - pairing.json cannot be read, so no password pairs.
 * @property {boolean} [paused] - Too many wrong tries paused password pairing.
 * @property {number} [tries] - Tries that paired nothing since the last that did.
 * @property {string} [from] - Where most of them came from.
 * @property {number} [triesLastHour] - Wrong tries in the last hour.
 * @property {number} pairedDevices - Devices paired with the password.
 */

/**
 * The confirmation that opens LAN access to anyone on this network, drawn
 * under its row in New devices. It is one element for as long as it is
 * asked, so a redraw of the row puts it back as it was.
 * @typedef {object} DoorAsk
 * @property {HTMLElement} panel - The panel.
 * @property {HTMLElement} error - The panel's error line.
 */

/**
 * The pairing password being set, changed or removed: its panel under the
 * row, made once when opened so a redraw keeps what was typed.
 * @typedef {object} PasswordEdit
 * @property {'set'|'change'|'remove'} mode - What it does.
 * @property {HTMLElement} panel - The panel, drawn under the row.
 * @property {HTMLElement} error - The panel's error line.
 */

/**
 * How a page reaches the machine server's ways in. A refusal throws an error
 * carrying the server's reason as `detail`, and the message it was rendered
 * from as `serverMessage`, when it gave one.
 * @typedef {object} ExposureApi
 * @property {() => Promise<ServerStatus>} [getServer] - The machine server's status.
 * @property {() => Promise<LANState>} getLAN - LAN access as it stands.
 * @property {(enabled: boolean) => Promise<LANState>} setLAN - Switches it, answering what is.
 * @property {(findable: boolean) => Promise<LANState>} setFindable - Saves whether the server is findable, answering what is.
 * @property {(open: boolean) => Promise<LANState>} [setOpen] - Opens LAN access to anyone on this network, or shuts it to paired devices only, answering what is.
 * @property {(address: string) => Promise<LANState>} [putOut] - Puts a device let in without pairing out again, answering what is.
 * @property {() => Promise<TunnelState>} getTunnel - The tunnel as it stands.
 * @property {(mode: string) => Promise<TunnelState>} setTunnel - Opens mode, or with '' closes it, answering what is.
 * @property {() => Promise<LaunchState>} getLaunch - What opens at start, as saved.
 * @property {(change: Partial<LaunchState>) => Promise<unknown>} saveLaunch - Saves one key.
 */

/**
 * The slots of the rows the view redraws one at a time.
 * @typedef {'lan'|'tunnel'|'tailscale'|'password'|'code'|'asking'|'door'} SlotKey
 */

/**
 * A pairing under way, from Pair a device, and how it stands.
 * @typedef {object} Pairing
 * @property {MintedCode|null} minted - The code, once minted.
 * @property {string} error - Why minting failed, or ''.
 * @property {string} chosen - The origin of the address its QR opens, as chosen; '' for the first.
 * @property {Set<string>|null} known - The devices paired before it, to tell the new one by; null where the list is not this viewer's to read.
 * @property {PairedDevice|null} paired - The device it paired, once it has.
 * @property {boolean} renaming - The paired device's name is being edited.
 * @property {string} [renameError] - Why renaming it failed, or ''.
 * @property {ReturnType<typeof setTimeout>} [expiry] - Redraws it when its code expires.
 */

/**
 * The Connectivity view, drawn into one element a page owns and kept current
 * by its refreshes: Ways in, New devices and Who can connect for a viewer on
 * this machine, or This device (and, in Settings, the way it came in) for one
 * off it, then the page's own clients box, if it has one, and the machine
 * server's line. The warning band goes into a slot of the page's own, at its
 * top.
 *
 * Each row is redrawn only when what it shows changes, so a refresh that
 * changes nothing redraws nothing; panels being filled in — a pairing, the
 * password's, the door's confirmation — are elements kept across redraws, and
 * so is what the viewer has opened. A switch in flight holds every control of
 * the ways in until it answers, and refreshes leave them as they are.
 */
export class ExposureView {
  /**
   * @param {object} options
   * @param {HTMLElement} options.root - Where the view is drawn.
   * @param {ExposureApi} options.api - How the machine server is reached.
   * @param {LaunchState} [options.launch] - What opens at start, as last known.
   * @param {(url: string) => void} [options.openAddress] - Opens an address's
   *   link, for a page whose WebView would drop it (a desktop window);
   *   without it a link opens in a new tab.
   * @param {((url: string) => void)|null} [options.openSettings] - Opens a
   *   system settings URL. By default, the desktop app does, when the page
   *   is in one of its windows; null, as for a plain browser, which cannot.
   * @param {AccessApi|null} [options.access] - How devices are paired and
   *   managed; without it, the view pairs nothing.
   * @param {() => void} [options.onForgotten] - Called once this device has
   *   forgotten itself; reloads the page by default, which then asks to pair.
   * @param {HTMLElement} [options.bandSlot] - Where the warning band is drawn
   *   while LAN access is open to anyone on this network; none without it.
   * @param {HTMLElement} [options.clients] - The page's own box of who is
   *   connected, drawn by the page, placed before the server's line and shown
   *   whatever else is.
   */
  constructor({ root, api, launch = { lanOnLaunch: false, wanOnLaunch: '' }, openAddress, openSettings, access = null, onForgotten, bandSlot, clients }) {
    /** @private */
    this._api = api;
    /** @type {LaunchState} */
    this.launch = launch;
    /** @private */
    this._access = access;
    /** @type {boolean} @private - The viewer manages who can connect: it is on this machine. */
    this._local = !!access?.listDevices;
    /** @private */
    this._onForgotten = onForgotten || (() => { globalThis.location?.reload(); });
    /** @private */
    this._openAddress = openAddress || null;
    /** @private */
    this._openSettings = openSettings === undefined ? (hasNativeHost() ? openExternalURL : null) : openSettings;
    /** @private */
    this._bandSlot = bandSlot || null;
    /** @type {string} @private - What the band last drew. */
    this._bandDrawn = '';
    /** @type {OpenState} @private - What the viewer has opened. */
    this._opened = new OpenState();
    /** @type {Record<string, string>} @private - What each row last drew, by its slot. */
    this._drawn = {};

    /** @type {LANState|null} @private - LAN access as last shown. */
    this._lan = null;
    /** @type {TunnelState|null} @private - The tunnel as last shown. */
    this._tunnel = null;
    /** @type {boolean} @private - A switch is in flight. */
    this._busy = false;
    /**
     * How many choices of what opens at start the viewer has made, so a read
     * asked before the latest is not shown over it.
     * @type {number} @private
     */
    this._launchSaves = 0;
    /** @type {DoorAsk|null} @private - The confirmation letting anyone on this network in, while it is asked. */
    this._doorAsk = null;
    /** @type {boolean} @private - The way a viewer off this machine came in is shown. */
    this._wayInShown = false;

    /** @type {PairedDevice[]|null} @private - The paired devices as last read; null before. */
    this._devices = null;
    /** @type {TailscaleState|null} @private - Tailscale as last read; null before, or where it is not this viewer's. */
    this._tailscale = null;
    /** @type {PasswordStatus|null} @private - The pairing password as last read; null before, or where it is not this viewer's. */
    this._password = null;
    /** @type {PasswordEdit|null} @private - The password being set, changed or removed, if it is. */
    this._passwordEdit = null;
    /** @type {Viewer|null} @private - Who a viewer off this machine is. */
    this._you = null;
    /** @type {string} @private - The device whose name is being edited in the list, or ''. */
    this._renaming = '';
    /** @type {boolean} @private - Remove all was clicked once, and asks to be confirmed. */
    this._confirmRemoveAll = false;
    /** @type {boolean} @private - A change to who can connect is in flight. */
    this._accessBusy = false;
    /** @type {Pairing|null} @private - The pairing under way, if any. */
    this._pairing = null;
    /** @type {HTMLDivElement} @private - Where the pairing is drawn, under Pair a device. */
    this._pairSlot = document.createElement('div');
    this._pairSlot.className = 'connectivity-pair-slot';

    /** @private */
    this._waysIn = group('ways-in', t('Ways in'));
    /** @private */
    this._newDevices = group('new-devices', t('New devices'));
    /** @private */
    this._who = group('who', t('Who can connect'));
    /** @private */
    this._yours = group('you', t('This device'));
    /** @private */
    this._slots = {
      lan: slot('lan'),
      tunnel: slot('tunnel'),
      tailscale: slot('tailscale'),
      password: slot('password'),
      code: slot('code'),
      asking: slot('asking'),
      door: slot('door'),
    };
    this._waysIn.card.append(this._slots.lan, this._slots.tunnel, this._slots.tailscale);
    this._newDevices.card.append(this._slots.password, this._slots.code, this._slots.asking, this._slots.door);
    /** @type {HTMLDivElement} @private - The machine server's line. */
    this._serverLine = document.createElement('div');
    this._serverLine.className = 'connectivity-server';
    this._serverLine.hidden = true;
    root.classList.add('connectivity-view');
    root.replaceChildren(this._waysIn.element, this._newDevices.element, this._who.element, this._yours.element,
      ...(clients ? [clients] : []), this._serverLine);

    /**
     * The last switch or choice the viewer made, settled once its answer is shown.
     * @type {Promise<void>}
     */
    this.pending = Promise.resolve();
  }

  /**
   * Whether this view pairs devices (it was given an AccessApi).
   * @returns {boolean} It does.
   */
  get hasAccess() {
    return !!this._access;
  }

  /** Hide everything but the page's clients box, as for a viewer who may not switch the ways in. */
  hide() {
    this._wayInShown = false;
    for (const g of [this._waysIn, this._newDevices, this._who, this._yours]) g.element.hidden = true;
    this._serverLine.hidden = true;
    this._showBand(false, false);
  }

  /**
   * Show a viewer off the server's machine the way in it came by, to read
   * only: LAN access's addresses, or the tunnel it came through, each with
   * its QR on request, with nothing to switch. Whichever it did not come by
   * is hidden, as is a way in that has closed.
   * @param {import('../../services/settings-api.js').WayIn} wayIn
   */
  showWayIn(wayIn) {
    if (this._local) return;
    const lan = wayIn.lan?.enabled ? wayIn.lan : null;
    const tunnel = wayIn.tunnel || null;
    const ctx = this._waysContext();
    this._paint('lan', JSON.stringify(['read-only', lan]), () => (lan ? readOnlyLANRow(lan, ctx) : null));
    this._paint('tunnel', JSON.stringify(['read-only', tunnel]), () => (tunnel ? readOnlyTunnelRow(tunnel, ctx) : null));
    this._wayInShown = !!(lan || tunnel);
    this._showGroups();
  }

  /**
   * Fetch and show the machine server, LAN access, the tunnel, what opens at
   * start, and who can connect. A switch in flight owns the ways in until it
   * answers, a choice made while the fetch was out stands over what it
   * answers, and whatever failed to fetch is left as it was.
   * @returns {Promise<void>} Resolves once shown.
   */
  async refresh() {
    const saves = this._launchSaves;
    const access = this._access;
    const getServer = this._api.getServer;
    const [server, lan, tunnel, launch, devices, tailscale, password] = await Promise.all([
      getServer ? getServer().catch(() => null) : null,
      this._api.getLAN().catch(() => null),
      this._api.getTunnel().catch(() => null),
      this._api.getLaunch().catch(() => null),
      access?.listDevices ? access.listDevices().catch(() => null) : null,
      access?.getTailscale ? access.getTailscale().catch(() => null) : null,
      access?.getPassword ? access.getPassword().catch(() => null) : null,
    ]);
    if (launch && saves === this._launchSaves) {
      this.launch = { lanOnLaunch: !!launch.lanOnLaunch, wanOnLaunch: launch.wanOnLaunch || '' };
    }
    if (server) this._showServer(server);
    if (devices) this._takeDevices(devices);
    if (tailscale && !this._accessBusy) this._tailscale = tailscale;
    if (password && !this._accessBusy) this._password = password;
    if (!this._busy) {
      if (lan) this._lan = lan;
      if (tunnel) this._tunnel = tunnel;
    }
    this._draw();
  }

  /**
   * Show a viewer off this machine who it is: the device it is, with Forget
   * this device, or the Tailscale login it came in as, and Pair a device
   * under New devices. One let in without pairing is told so, under the
   * warning band, and offered neither: the server lets it pair no one, and it
   * has no pairing to forget. With no one to show (a viewer here, or one the
   * server named no credential for), nothing is.
   * @param {Viewer|null|undefined} you
   */
  showYou(you) {
    if (this._local) return;
    this._showBand(you?.kind === 'network', false);
    this._you = you || null;
    this._draw();
  }

  // ── Drawing ────────────────────────────────────────────────────────────

  /**
   * Draw a row into its slot, unless what it shows is what it last showed.
   * The slot's error is carried over to the new row; a row of null hides it.
   * @private
   * @param {SlotKey} key
   * @param {string} drawn - What the row shows, as a key.
   * @param {(error: string) => HTMLElement|null} build - Draws it, given the error it carries.
   */
  _paint(key, drawn, build) {
    if (this._drawn[key] === drawn) return;
    this._drawn[key] = drawn;
    const target = this._slots[key];
    const node = build(shownError(target));
    target.hidden = !node;
    target.replaceChildren(...(node ? [node] : []));
  }

  /**
   * What the ways in are drawn with.
   * @private
   * @returns {import('./ways-in.js').WaysContext} It.
   */
  _waysContext() {
    return { opened: this._opened, open: this._openAddress, openSettings: this._openSettings, busy: this._busy, pairs: !!this._access };
  }

  /**
   * Draw everything from the state as it stands; each row redraws only if
   * what it shows has changed.
   * @private
   */
  _draw() {
    // What refresh read is drawn whoever the viewer is; who can connect is
    // drawn only for a viewer on this machine.
    const lan = this._lan;
    if (lan) {
      if (!this._api.setOpen || !lan.enabled || lan.open) this._doorAsk = null;
      this._showBand(lan.enabled && !!lan.open, !!this._api.setOpen);
      this._drawLAN(lan);
      this._drawDoor(lan);
    }
    if (this._tunnel) this._drawTunnel(this._tunnel);
    if (this._local) {
      this._drawTailscale();
      this._drawPassword();
      this._drawWho();
    } else {
      this._drawYou();
    }
    this._drawCode();
    this._drawAsking();
    this._showGroups();
  }

  /**
   * @private
   * @param {LANState} lan
   */
  _drawLAN(lan) {
    this._paint('lan', JSON.stringify([lan, this._busy, this.launch.lanOnLaunch]), (error) => lanRow(lan, this._waysContext(), {
      atStart: this.launch.lanOnLaunch,
      error,
      switchLAN: (enabled) => {
        this.pending = this._switch(async () => { this._lan = await this._api.setLAN(enabled); }, t('LAN access could not be switched.'), 'lan');
      },
      switchFindable: (findable) => {
        this.pending = this._switch(async () => { this._lan = await this._api.setFindable(findable); }, t('Your choice could not be saved.'), 'lan');
      },
      saveAtStart: (on) => { this.pending = this._saveLaunch({ lanOnLaunch: on }, 'lan'); },
    }));
  }

  /**
   * @private
   * @param {TunnelState} tunnel
   */
  _drawTunnel(tunnel) {
    this._paint('tunnel', JSON.stringify([tunnel, this._busy, this.launch.wanOnLaunch]), (error) => tunnelRow(tunnel, this._waysContext(), {
      atStart: this.launch.wanOnLaunch,
      error,
      switchTunnel: (mode) => {
        this.pending = this._switch(async () => { this._tunnel = await this._api.setTunnel(mode); }, t('The tunnel could not be opened or closed.'), 'tunnel');
      },
      saveAtStart: (mode) => { this.pending = this._saveLaunch({ wanOnLaunch: mode }, 'tunnel'); },
    }));
  }

  /** @private */
  _drawTailscale() {
    const ts = this._tailscale;
    const run = this._access?.runTailscaleServe;
    this._paint('tailscale', JSON.stringify([ts, this._accessBusy]), (error) => (ts ? tailscaleRow(ts, this._waysContext(), {
      accessBusy: this._accessBusy,
      error,
      runServe: run ? () => { this.pending = this._changeAccess(() => run(), t('tailscale serve could not be run.'), 'tailscale'); } : null,
    }) : null));
  }

  /** @private */
  _drawPassword() {
    const pw = this._password;
    const access = this._access;
    const resume = access?.resumePassword;
    this._paint('password', JSON.stringify([pw, this._passwordEdit?.mode, this._accessBusy]), (error) => (pw && access?.setPassword ? passwordRow(pw, {
      busy: this._accessBusy,
      edit: this._passwordEdit,
      canClear: !!access.clearPassword,
      error,
    }, {
      edit: (mode) => { this._openPasswordEdit(mode); },
      resume: resume ? () => { this.pending = this._changeAccess(() => resume(), t('Password pairing could not be turned back on.'), 'password'); } : null,
    }) : null));
  }

  /** @private */
  _drawCode() {
    const you = this._you;
    const shown = !!this._access && (this._local ? !!this._devices : !!you && you.kind !== 'network');
    const passwordSet = !!this._password?.set;
    this._paint('code', JSON.stringify([shown, this._local, passwordSet, this._accessBusy]), () => (shown ? codeRow({
      local: this._local, passwordSet, busy: this._accessBusy, slot: this._pairSlot,
    }, () => { this.pending = this._startPairing(); }) : null));
  }

  /** @private */
  _drawAsking() {
    const shown = (this._local && !!this._devices) || this._you?.kind === 'device';
    this._paint('asking', JSON.stringify([shown]), () => (shown ? askingRow() : null));
  }

  /**
   * @private
   * @param {LANState} lan
   */
  _drawDoor(lan) {
    const shown = !!this._api.setOpen && lan.enabled;
    const ask = this._doorAsk;
    this._paint('door', JSON.stringify([shown, !!lan.open, lan.networks, !!ask, this._busy]), (error) => (shown ? doorRow(lan, { busy: this._busy, ask, error }, {
      ask: () => { this._openDoorAsk(); },
      shut: () => { this.pending = this._switchDoor(false); },
    }) : null));
  }

  /** @private */
  _drawWho() {
    const devices = this._devices;
    if (!devices) return;
    const lan = this._lan;
    const letIn = lan?.enabled && lan.open ? (lan.openCallers || []) : null;
    // Keyed on what is shown, so a device coming in again within the same
    // minute redraws nothing.
    const letInShown = letIn?.map((c) => [c.address, formatTimeAgo(Date.parse(c.firstSeen)), formatTimeAgo(Date.parse(c.lastSeen))]);
    const drawn = JSON.stringify([devices, letInShown, this._tailscale, !!this._password?.set, this._renaming, this._confirmRemoveAll, this._accessBusy]);
    if (this._drawn.who === drawn) return;
    this._drawn.who = drawn;
    const access = this._access;
    const card = this._who.card;
    const putOut = this._api.putOut;
    const rename = access?.renameDevice;
    const remove = access?.removeDevice;
    const removeAll = access?.removeAllDevices;
    const removeStranded = access?.removeStrandedDevices;
    const setOwner = access?.setTailscaleOwner;
    card.replaceChildren(...whoCard({
      devices,
      letIn,
      tailscale: this._tailscale,
      passwordSet: !!this._password?.set,
      renaming: this._renaming,
      confirmRemoveAll: this._confirmRemoveAll,
      busy: this._accessBusy,
      error: shownError(card),
      opened: this._opened,
      open: this._openAddress,
    }, {
      putOut: putOut ? (address) => {
        this.pending = this._changeAccess(async () => { this._takeLAN(await putOut(address)); }, t('The device could not be removed.'));
      } : null,
      rename: rename ? (id, name) => {
        this.pending = this._changeAccess(async () => {
          await rename(id, name);
          this._renaming = '';
        }, t('The device could not be renamed.'));
      } : null,
      startRename: (id) => { this._renaming = id; this._drawWho(); },
      cancelRename: () => { this._renaming = ''; this._drawWho(); },
      remove: remove ? (id) => { this.pending = this._changeAccess(() => remove(id), t('The device could not be removed.')); } : null,
      removeAll: removeAll ? () => {
        if (!this._confirmRemoveAll) {
          this._confirmRemoveAll = true;
          this._drawWho();
          return;
        }
        this.pending = this._changeAccess(() => removeAll(), t('The devices could not be removed.'));
      } : null,
      removeStranded: removeStranded ? () => {
        this.pending = this._changeAccess(() => removeStranded(), t('The stranded devices could not be removed.'));
      } : null,
      setOwner: setOwner ? (owner) => { this.pending = this._changeAccess(() => setOwner(owner), t('Your choice could not be saved.')); } : null,
    }));
  }

  /** @private */
  _drawYou() {
    const you = this._you;
    const card = this._yours.card;
    const drawn = JSON.stringify([you, this._accessBusy]);
    if (this._drawn.you === drawn) return;
    this._drawn.you = drawn;
    if (!you) {
      card.replaceChildren();
      return;
    }
    const line = errorLine();
    showError(line, shownError(card));
    /** @type {HTMLButtonElement|null} */
    let forget = null;
    if (you.kind === 'device' && this._access?.forget) {
      forget = button(t('Forget this device'), () => { this.pending = this._forget(); }, 'danger-quiet');
      forget.disabled = this._accessBusy;
    }
    let title = you.name;
    let status;
    /** @type {import('./parts.js').RowState} */
    let state = 'on';
    if (you.kind === 'tailscale') {
      title = t('Connected as {login} through Tailscale', { login: you.name });
      status = t('Your own devices signed in to Tailscale as {login} connect without pairing. Another device pairs once with a code.', { login: you.name });
    } else if (you.kind === 'network') {
      state = 'danger';
      status = t('This device came in without pairing, because the computer running Juggler lets in anyone on this network. It can’t pair other devices, and it loses access once that computer stops letting devices in without pairing.');
    } else {
      status = t('This device is paired with the computer running Juggler. Pair a device lets another in from here. Forget this device unpairs this one, which then needs a new code to come back.');
    }
    const youRow = row({ key: 'you', state, title, status, controls: [forget], body: [line] });
    youRow.classList.add('connectivity-you');
    card.replaceChildren(youRow);
  }

  /**
   * Show and hide the groups as there is something in each, and say each
   * one's answer beside its heading.
   * @private
   */
  _showGroups() {
    const local = this._local;
    const you = this._you;
    const show = (/** @type {{element: HTMLElement}} */ g, /** @type {boolean} */ on) => { g.element.hidden = !on; };
    const drawn = (/** @type {SlotKey[]} */ keys) => keys.some((key) => !this._slots[key].hidden);
    show(this._waysIn, drawn(['lan', 'tunnel', 'tailscale']));
    show(this._newDevices, drawn(['password', 'code', 'asking', 'door']));
    show(this._who, local && !!this._devices);
    show(this._yours, !local && !!you);
    this._waysIn.summary.textContent = this._wayInShown ? t('How this device reached it') : this._reachSummary();
    this._newDevices.summary.textContent = this._joinSummary();
    this._who.summary.textContent = this._whoSummary();
    this._yours.summary.textContent = you?.kind === 'network' ? t('In without pairing') : '';
  }

  /**
   * Whether other devices can reach this computer, and how.
   * @private
   * @returns {string} The answer.
   */
  _reachSummary() {
    const places = [];
    if (this._lan?.enabled) places.push(t('on this network'));
    if (this._tunnel?.running) places.push(t('from anywhere'));
    if (this._tailscale?.serving) places.push(t('on your tailnet'));
    if (places.length === 0) return t('Only this computer can use Juggler.');
    return t('Reachable {places}', { places: formatList(places) });
  }

  /**
   * Whether anything can reach this computer for a new device to get in at.
   * @private
   * @returns {boolean} Something can.
   */
  _reachable() {
    return !!(this._lan?.enabled || this._tunnel?.running || this._tailscale?.serving);
  }

  /**
   * How a new device gets in.
   * @private
   * @returns {string} The answer.
   */
  _joinSummary() {
    if (!this._local) return t('Pair one from here');
    if (this._lan?.enabled && this._lan.open) return t('Anyone on this network gets in without pairing');
    if (!this._reachable()) return t('Start a way in first');
    return t('{password, select, yes {With the password, a code, or by asking} other {With a code, or by asking}}', {
      password: this._password?.set && !this._password.paused ? 'yes' : 'no',
    });
  }

  /**
   * Who gets in.
   * @private
   * @returns {string} The answer.
   */
  _whoSummary() {
    const devices = this._devices || [];
    const lan = this._lan;
    const letIn = lan?.enabled && lan.open ? (lan.openCallers || []).length : 0;
    const ts = this._tailscale;
    const tailscale = !!(ts?.running && ts.login && ts.owner);
    if (devices.length === 0 && letIn === 0 && !tailscale) return t('Only this computer');
    return t('{devices, plural, =0 {No paired devices} one {# paired device} other {# paired devices}}{letIn, plural, =0 {} other { · # without pairing}}{tailscale, select, yes { · your Tailscale devices} other {}}', {
      devices: devices.length, letIn, tailscale: tailscale ? 'yes' : 'no',
    });
  }

  /**
   * Name the machine server: its process and address, and whether the desktop
   * app started it — and so starts it again if it stops — or someone at a
   * terminal, where it is theirs to start again.
   * @private
   * @param {ServerStatus} server
   */
  _showServer(server) {
    const params = { pid: server.pid, addr: server.addr };
    const description = server.appStarted
      ? t('Started by the Juggler app, which restarts it if it stops. Process {pid} on {addr}.', params)
      : t('Started from a terminal. If it stops, restart it there, or let the app start a new one. Process {pid} on {addr}.', params);
    this._serverLine.hidden = false;
    if (this._drawn.server === description) return;
    this._drawn.server = description;
    this._serverLine.replaceChildren(noteLine(t('Juggler server'), 'connectivity-server-title'), noteLine(description, 'connectivity-server-text'));
  }

  /**
   * Draw the warning band while LAN access is open to anyone on this network,
   * naming the networks where it can, with Turn off where this viewer may
   * shut it; nothing while it is shut.
   * @private
   * @param {boolean} open
   * @param {boolean} canShut
   */
  _showBand(open, canShut) {
    const target = this._bandSlot;
    if (!target) return;
    const networks = open ? this._lan?.networks || [] : [];
    const drawn = JSON.stringify([open, canShut, networks, this._busy]);
    if (drawn === this._bandDrawn) return;
    this._bandDrawn = drawn;
    if (!open) {
      target.replaceChildren();
      return;
    }
    const band = document.createElement('div');
    band.className = 'connectivity-door-band';
    band.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'connectivity-door-band-text';
    text.append(noteLine(t('Anyone on this network can use Juggler as you.'), 'connectivity-door-band-title'));
    if (networks.length) {
      text.append(noteLine(t('Devices on {networks} come in without pairing.', { networks: formatList(networks) }), 'connectivity-door-band-note'));
    }
    band.append(text);
    if (canShut) {
      const off = button(t('Turn off'), () => { this.pending = this._switchDoor(false); });
      off.disabled = this._busy;
      band.append(off);
    }
    target.replaceChildren(band);
  }

  // ── Ways in ────────────────────────────────────────────────────────────

  /**
   * Make a switch to the ways in, holding every control until it answers,
   * then show what is — or, if it failed, why, on the row it was made from.
   * @private
   * @param {() => Promise<void>} change - Makes it, and keeps what it answered.
   * @param {string} lead - What to say if it fails.
   * @param {SlotKey} where - The row whose error line says why.
   * @returns {Promise<void>} Resolves once shown.
   */
  async _switch(change, lead, where) {
    if (this._busy) return;
    this._busy = true;
    this._draw();
    let failure = '';
    try {
      await change();
    } catch (err) {
      failure = failureText(lead, err);
    } finally {
      this._busy = false;
    }
    this._draw();
    sayError(this._slots[where], failure);
  }

  /**
   * Save one change to what opens when Juggler starts, shown at once and put
   * back, with why, if the server refuses it. Only the key changed is put
   * back, so a change to the other one meanwhile stands.
   * @private
   * @param {{lanOnLaunch: boolean}|{wanOnLaunch: string}} change - One key.
   * @param {SlotKey} where - The row whose error line says why.
   * @returns {Promise<void>} Resolves once the answer is shown.
   */
  async _saveLaunch(change, where) {
    const { lanOnLaunch, wanOnLaunch } = this.launch;
    const undo = 'lanOnLaunch' in change ? { lanOnLaunch } : { wanOnLaunch };
    this._launchSaves++;
    this.launch = { ...this.launch, ...change };
    this._draw();
    let failure = '';
    try {
      await this._api.saveLaunch(change);
    } catch (err) {
      failure = failureText(t('Your choice could not be saved.'), err);
      this.launch = { ...this.launch, ...undo };
      this._draw();
    }
    sayError(this._slots[where], failure);
  }

  /**
   * Show LAN access as a change to who can connect answered it, unless a
   * switch in flight owns it, which then shows its own answer.
   * @private
   * @param {LANState} lan
   */
  _takeLAN(lan) {
    this._lan = lan;
    if (!this._busy) this._draw();
  }

  /**
   * Ask whether to let anyone on this network in, under its row.
   * @private
   */
  _openDoorAsk() {
    const lan = this._lan;
    if (!lan || !this._api.setOpen) return;
    this._doorAsk = doorAskPanel(lan, {
      cancel: () => {
        this._doorAsk = null;
        this._draw();
      },
      confirm: () => { this.pending = this._switchDoor(true); },
    });
    this._draw();
  }

  /**
   * Open LAN access to anyone on this network, or shut it to paired devices
   * only, and show the answer. The confirmation closes once it opens, and
   * stays, saying why, if it failed; a failure to shut is said on the door's
   * row.
   * @private
   * @param {boolean} open
   * @returns {Promise<void>} Resolves once shown.
   */
  async _switchDoor(open) {
    const setOpen = this._api.setOpen;
    if (!setOpen || this._busy) return;
    const ask = this._doorAsk;
    if (ask) showError(ask.error, '');
    this._busy = true;
    this._draw();
    let failure = '';
    try {
      this._lan = await setOpen(open);
    } catch (err) {
      failure = failureText(open
        ? t('Devices on this network could not be let in without pairing.')
        : t('LAN access could not be closed to devices that aren’t paired.'), err);
    } finally {
      this._busy = false;
    }
    if (!failure && this._doorAsk === ask) this._doorAsk = null;
    this._draw();
    const shown = this._doorAsk;
    if (shown && failure) {
      showError(shown.error, failure);
      return;
    }
    sayError(this._slots.door, failure);
  }

  // ── Who can connect ────────────────────────────────────────────────────

  /**
   * Make a change to who can connect, then read the devices, the password
   * and Tailscale again and show them — or, if it failed, why. A change that
   * answers with Tailscale's state (the switch, running serve) is shown as it
   * answered.
   * @private
   * @param {() => Promise<unknown>} change
   * @param {string} lead - What to say if it fails.
   * @param {SlotKey|'who'} [where] - The row whose error line says why.
   * @returns {Promise<void>} Resolves once shown.
   */
  async _changeAccess(change, lead, where = 'who') {
    if (this._accessBusy) return;
    this._accessBusy = true;
    this._draw();
    let failure = '';
    /** @type {TailscaleState|null} */
    let answered = null;
    try {
      const answer = await change();
      if (answer && typeof answer === 'object' && 'command' in answer) answered = /** @type {TailscaleState} */ (answer);
    } catch (err) {
      failure = failureText(lead, err);
    }
    this._confirmRemoveAll = false;
    await this._rereadAccess(!answered);
    if (answered) this._tailscale = answered;
    this._accessBusy = false;
    this._draw();
    sayError(where === 'who' ? this._who.card : this._slots[where], failure);
  }

  /**
   * Read the devices, the pairing password and (with tailscale) Tailscale
   * again, after a change; whatever fails to read is left as it was.
   * @private
   * @param {boolean} tailscale - Read Tailscale too.
   * @returns {Promise<void>} Resolves once read.
   */
  async _rereadAccess(tailscale) {
    const access = this._access;
    const [devices, ts, password] = await Promise.all([
      access?.listDevices ? access.listDevices().catch(() => null) : null,
      access?.getTailscale && tailscale ? access.getTailscale().catch(() => null) : null,
      access?.getPassword ? access.getPassword().catch(() => null) : null,
    ]);
    if (devices) this._takeDevices(devices);
    if (ts) this._tailscale = ts;
    if (password) this._password = password;
  }

  /**
   * Open the panel that sets, changes or removes the pairing password, under
   * its row.
   * @private
   * @param {'set'|'change'|'remove'} mode
   */
  _openPasswordEdit(mode) {
    const access = this._access;
    const pw = this._password;
    if (!access || !pw) return;
    this._passwordEdit = passwordPanel(mode, pw, access, {
      close: () => {
        this._passwordEdit = null;
        this._draw();
      },
      submit: (change) => { this.pending = this._submitPassword(change); },
    });
    this._draw();
  }

  /**
   * Make a change to the pairing password from its panel, then read who can
   * connect again: the panel closes once it is made, and stays, saying why,
   * if it failed.
   * @private
   * @param {() => Promise<unknown>} change
   * @returns {Promise<void>} Resolves once shown.
   */
  async _submitPassword(change) {
    const edit = this._passwordEdit;
    if (!edit || this._accessBusy) return;
    this._accessBusy = true;
    showError(edit.error, '');
    this._draw();
    let failure = '';
    try {
      await change();
    } catch (err) {
      failure = failureText(t('The pairing password could not be changed.'), err);
    }
    if (!failure && this._passwordEdit === edit) this._passwordEdit = null;
    await this._rereadAccess(false);
    this._accessBusy = false;
    this._draw();
    if (failure) showError(edit.error, failure);
  }

  /**
   * This device unpairs itself, then hands over to onForgotten — or, if the
   * server refused, says why.
   * @private
   * @returns {Promise<void>} Resolves once done.
   */
  async _forget() {
    if (!this._access?.forget || this._accessBusy) return;
    this._accessBusy = true;
    this._draw();
    let failure = '';
    try {
      await this._access.forget();
    } catch (err) {
      failure = failureText(t('This device could not be forgotten.'), err);
    } finally {
      this._accessBusy = false;
    }
    if (!failure) {
      this._onForgotten();
      return;
    }
    this._draw();
    sayError(this._yours.card, failure);
  }

  // ── Pairing ────────────────────────────────────────────────────────────

  /**
   * Draw the pairing under way, or nothing, under Pair a device.
   * @private
   */
  _drawPairing() {
    const pairing = this._pairing;
    if (!pairing) {
      this._pairSlot.replaceChildren();
      return;
    }
    this._pairSlot.replaceChildren(pairPanel(pairing, {
      local: this._local,
      session: (this._access?.next || '/') !== '/',
      open: this._openAddress,
      opened: this._opened,
      canRename: !!this._access?.renameDevice,
    }, {
      close: () => { this._closePairing(pairing); },
      again: () => { this.pending = this._startPairing(); },
      choose: (origin) => {
        pairing.chosen = origin;
        if (this._pairing === pairing) this._drawPairing();
      },
      startRename: () => {
        pairing.renaming = true;
        this._drawPairing();
      },
      cancelRename: () => {
        pairing.renaming = false;
        this._drawPairing();
      },
      rename: (name) => { this.pending = this._renamePaired(pairing, name); },
    }));
  }

  /**
   * Close the pairing under way, if it is still the one under way.
   * @private
   * @param {Pairing} pairing
   */
  _closePairing(pairing) {
    clearTimeout(pairing.expiry);
    if (this._pairing === pairing) this._pairing = null;
    this._drawPairing();
  }

  /**
   * Mint a code, and show it; a pairing already under way is replaced. The
   * devices paired before it are noted first, where this viewer may read
   * them, so the one it pairs can be told.
   * @private
   * @returns {Promise<void>} Resolves once shown.
   */
  async _startPairing() {
    const access = this._access;
    if (!access) return;
    const previous = this._pairing;
    // A second click while its code is being made makes no second code.
    if (previous && !previous.minted && !previous.error) return;
    /** @type {Pairing} */
    const pairing = { minted: null, error: '', chosen: previous?.chosen || '', known: null, paired: null, renaming: false };
    this._pairing = pairing;
    if (previous) clearTimeout(previous.expiry);
    this._drawPairing();
    try {
      if (access.listDevices) {
        const devices = this._devices || await access.listDevices();
        pairing.known = new Set(devices.map((d) => d.id));
      }
      const minted = await access.mint(access.next);
      pairing.minted = minted;
      // Its QR and link come down once the code stops working, not at the
      // next redraw: a QR left up would be scanned and refused.
      if (this._pairing === pairing && !expired(minted)) {
        pairing.expiry = setTimeout(() => {
          if (this._pairing === pairing) this._drawPairing();
        }, Date.parse(minted.expiresAt) - Date.now());
      }
    } catch (err) {
      pairing.error = failureText(t('A pairing code could not be made.'), err);
    }
    if (this._pairing === pairing) this._drawPairing();
  }

  /**
   * Take the paired devices as last read, and note the device the pairing
   * under way paired, if it has: one that was not paired before it.
   * @private
   * @param {PairedDevice[]} devices
   */
  _takeDevices(devices) {
    this._devices = devices;
    const pairing = this._pairing;
    if (!pairing?.minted || pairing.paired || !pairing.known) return;
    const known = pairing.known;
    const found = devices.find((d) => !known.has(d.id));
    if (!found) return;
    pairing.paired = found;
    // Its code is spent: its expiry must not redraw the panel over a rename.
    clearTimeout(pairing.expiry);
    this._drawPairing();
  }

  /**
   * Name the device a pairing paired, and show it.
   * @private
   * @param {Pairing} pairing
   * @param {string} name
   * @returns {Promise<void>} Resolves once shown.
   */
  async _renamePaired(pairing, name) {
    const paired = pairing.paired;
    if (!paired || !this._access?.renameDevice) return;
    try {
      await this._access.renameDevice(paired.id, name);
      pairing.paired = { ...paired, name };
      pairing.renaming = false;
      pairing.renameError = '';
    } catch (err) {
      // Said beside the device it paired, with the name still to edit: the
      // pairing itself went through.
      pairing.renameError = failureText(t('The device could not be renamed.'), err);
    }
    if (this._pairing === pairing) this._drawPairing();
  }
}
