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
 * The machine's ways in — LAN access and its tunnels — as both places that
 * switch them draw them: a session's Settings → Connectivity and the machine
 * server's sessions page. One row for LAN access and one per tunnel mode, each
 * with its Start or Stop and whether to start it whenever Juggler starts, and
 * under an open one a card per address: its QR, the address as a link with a
 * copy button, and how to use it.
 *
 * Each page hands it how to reach the machine server (ExposureApi) and how it
 * draws a row and a button (ExposureChrome); the cards, checkboxes and error
 * lines are this module's, styled by css/components/connectivity.css.
 *
 * An address the machine server names a session at (a session asking about
 * itself) is that session's card: its QR and link are the session's. Where
 * the page cannot pair a device, the card shows the session's link first,
 * with the QR, and the machine's sessions page under it.
 *
 * Every device off this machine pairs once with a code before it gets in, so
 * where the page can pair one (an AccessApi), a card asks what it is for
 * before it shows any QR: an address scanned by a device not yet paired leads
 * to a pairing page with no code on any screen. At rest it says where it is,
 * with Pair a device, and once a device is paired, Open on a paired device
 * before it. Each shows one QR, labelled with who scans it, beside the
 * one link it holds: the code's link, with the code to type, then the device
 * it paired, with Rename and Pair another; or the address, with no code made
 * (_drawCard). In a section of its own, a viewer on this machine gets Who can
 * connect — the paired devices, with Pair a device,
 * Rename, Remove and Remove all, and this machine's Tailscale, with serve's
 * command and the switch that lets the owner's own devices in without
 * pairing — and a viewer off it gets its own row only (showYou).
 * @module components/connectivity/exposure-view
 */

import { t, serverText, htmlSlots, formatDate } from '../../../sdk/lib/i18n.js';
import { formatTimeAgo } from '../../utils/format.js';
import { withNodes } from '../../../sdk/lib/html.js';
import { createCopyButton } from '../../../sdk/lib/copy-button.js';
import { hasNativeHost, openExternalURL } from '../../../sdk/lib/window-control.js';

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
 * macOS's System Settings at Privacy & Security. Its Privacy_LocalNetwork
 * anchor goes no further: the pane has no anchor for Local Network, so the
 * page says to click it there.
 */
const LOCAL_NETWORK_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';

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
 * @property {string} kind - The credential's kind: "device", "tailscale", …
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
 * @property {() => Promise<TailscaleState>} [getTailscale] - This machine's Tailscale.
 * @property {(owner: boolean) => Promise<TailscaleState>} [setTailscaleOwner] - Saves the switch.
 * @property {() => Promise<TailscaleState>} [runTailscaleServe] - Runs serve for this server.
 * @property {() => Promise<void>} [forget] - This device unpairs itself.
 */

/**
 * The port `tailscale serve` is shown forwarding to when the server has its
 * usual one (machineserver DefaultPort).
 */
const USUAL_PORT = 3939;

/** Where a device is removed from a tailnet. */
const TAILSCALE_ADMIN_URL = 'https://login.tailscale.com/admin/machines';

/**
 * How a page reaches the machine server's ways in. A refusal throws an error
 * carrying the server's reason as `detail`, and the message it was rendered
 * from as `serverMessage`, when it gave one.
 * @typedef {object} ExposureApi
 * @property {() => Promise<ServerStatus>} [getServer] - The machine server's status.
 * @property {() => Promise<LANState>} getLAN - LAN access as it stands.
 * @property {(enabled: boolean) => Promise<LANState>} setLAN - Switches it, answering what is.
 * @property {(findable: boolean) => Promise<LANState>} setFindable - Saves whether the server is findable, answering what is.
 * @property {() => Promise<TunnelState>} getTunnel - The tunnel as it stands.
 * @property {(mode: string) => Promise<TunnelState>} setTunnel - Opens mode, or with '' closes it, answering what is.
 * @property {() => Promise<LaunchState>} getLaunch - What opens at start, as saved.
 * @property {(change: Partial<LaunchState>) => Promise<unknown>} saveLaunch - Saves one key.
 */

/**
 * How a page draws a way in's row and its buttons.
 * @typedef {object} ExposureChrome
 * @property {(title: string, description: string, controls: HTMLElement[], warning: string) => HTMLElement} row -
 *   A row: its title, description and warning, and its controls, top to
 *   bottom. The view appends a row's error line and cards to it.
 * @property {(text: string, kind: 'start'|'stop') => HTMLButtonElement} button - A Start or Stop button.
 */

/**
 * Copy the server sent from a registered spec: its message translated, else
 * the English beside it.
 * @template {string} F
 * @param {Partial<Record<F, string>>} copy - A tunnel mode, or the findable switch.
 * @param {F} field - Which text.
 * @returns {string} The text ('' when there is none).
 */
function specText(copy, field) {
  const messages = /** @type {Record<string, {key?: unknown, params?: unknown}|undefined>} */ (/** @type {unknown} */ (copy));
  const message = messages[`${field}Message`];
  return message ? serverText(message, copy[field] || '') : (copy[field] || '');
}

/**
 * A tunnel mode's copy, as the server wrote it (specText).
 * @param {TunnelMode} mode - The mode.
 * @param {'title'|'description'|'startLabel'|'relayNote'|'unavailableHint'} field - Which text.
 * @returns {string} The text ('' when the mode has none).
 */
function modeText(mode, field) {
  return specText(mode, field);
}

/**
 * What to say when a switch failed: lead, then the server's reason, if it gave
 * one, in the UI's language where it can be.
 * @param {string} lead - The translated "could not" line.
 * @param {unknown} err - What the call threw.
 * @returns {string} The line to show.
 */
function failureText(lead, err) {
  const { detail, serverMessage } = /** @type {{detail?: unknown, serverMessage?: any}} */ (err || {});
  if (typeof detail !== 'string' || !detail) return lead;
  const reason = serverMessage ? serverText(serverMessage, detail) : detail;
  return t('{lead} {reason}', { lead, reason });
}

/**
 * One address as a link with its copy button, under its label when it has one.
 * The link opens apart from the page: in a new tab, or through open when the
 * page has one (a desktop window, whose WebView drops a target=_blank click).
 * @param {HTMLElement} into - Where it goes.
 * @param {string} url - The address.
 * @param {string} label - What it opens ('' for no label).
 * @param {((url: string) => void)|null} open - Opens the address, if the page opens it itself.
 * @param {string} [copyLabel] - The copy button's label; Copy address by default.
 */
function addressLine(into, url, label, open, copyLabel = '') {
  if (label) {
    const name = document.createElement('div');
    name.className = 'connectivity-address-label caps-label';
    name.textContent = label;
    into.appendChild(name);
  }
  const row = document.createElement('div');
  row.className = 'connectivity-address-row';
  const link = document.createElement('a');
  link.className = 'connectivity-address-link';
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = url;
  link.title = url;
  if (open) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      open(url);
    });
  }
  row.appendChild(link);
  row.appendChild(createCopyButton(url, 'connectivity-address-copy', copyLabel || t('Copy address')));
  into.appendChild(row);
}

/**
 * One address another device can open, as a card: the QR drawing of what a
 * phone should open, big enough to scan, and beside it the address as a link
 * with a copy button, then muted lines saying how to use it. With a session
 * link, the card is that session's: its link first, with the QR, and the
 * machine's sessions page under it.
 *
 * This is the card for a page that pairs nothing. Where the page pairs
 * devices, a card is drawn by the state it is in instead
 * (ExposureView._drawCard).
 * @param {{url: string, qr?: string, session?: PageLink}} address - The machine's address, and the session's there.
 * @param {string[]} notes - How to use it, and anything else worth knowing; '' entries are skipped.
 * @param {((url: string) => void)|null} open - Opens an address, if the page opens it itself (addressLine).
 * @returns {HTMLElement} The card.
 */
function addressCard(address, notes, open) {
  const card = document.createElement('div');
  card.className = 'connectivity-address';
  const scanned = address.session || address;
  if (scanned.qr) card.appendChild(qrBox(scanned.qr));
  const details = document.createElement('div');
  details.className = 'connectivity-address-details';
  if (address.session) {
    addressLine(details, address.session.url, t('This session'), open);
    addressLine(details, address.url, t('All sessions on this machine'), open);
  } else {
    addressLine(details, address.url, '', open);
  }
  for (const text of notes) {
    if (!text) continue;
    const note = document.createElement('div');
    note.className = 'connectivity-address-caption';
    note.textContent = text;
    details.appendChild(note);
  }
  card.appendChild(details);
  return card;
}

/**
 * What a Linux server's firewall must let in for LAN access to work — the
 * server's TCP port, and mDNS (UDP 5353) for other computers to find it —
 * and the commands that do it under ufw and firewalld, each to copy. The
 * server cannot see a firewall drop what others send it, so this is said
 * whether or not one is.
 * @param {number} port - The server's TCP port.
 * @returns {HTMLElement} The note.
 */
function firewallNote(port) {
  const note = document.createElement('div');
  note.className = 'connectivity-note connectivity-firewall';
  const line = document.createElement('div');
  line.textContent = t('If other devices can’t connect to this computer or find it, its firewall may be blocking them: allow TCP port {port}, and UDP port 5353 for finding it. With ufw or firewalld, these do that:', { port: String(port) });
  note.appendChild(line);
  for (const command of [
    `sudo ufw allow ${port}/tcp && sudo ufw allow 5353/udp`,
    `sudo firewall-cmd --permanent --add-port=${port}/tcp --add-service=mdns && sudo firewall-cmd --reload`,
  ]) {
    const row = document.createElement('div');
    row.className = 'connectivity-address-row';
    const code = document.createElement('code');
    code.className = 'connectivity-command';
    code.textContent = command;
    row.appendChild(code);
    row.appendChild(createCopyButton(command, 'connectivity-address-copy', t('Copy command')));
    note.appendChild(row);
  }
  return note;
}

/**
 * A way in's "Start whenever Juggler starts" checkbox.
 * @param {boolean} checked - Whether it is saved to start.
 * @param {string} mode - The tunnel mode it stands for, or '' for LAN access.
 * @param {(checked: boolean) => void} onChange - Called with the new state.
 * @returns {HTMLElement} The labelled checkbox.
 */
function launchCheckbox(checked, mode, onChange) {
  const label = document.createElement('label');
  label.className = 'connectivity-launch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  if (mode) input.dataset.mode = mode;
  input.addEventListener('change', () => onChange(input.checked));
  const text = document.createElement('span');
  text.textContent = t('Start whenever Juggler starts');
  label.appendChild(input);
  label.appendChild(text);
  return label;
}

/**
 * LAN access's "also findable" checkbox, labelled with the build's copy, whose
 * {url} is a link to the page that lists findable servers. It is shown whether
 * or not LAN access is on: the choice is saved, and applies whenever it is.
 * The link opens as an address card's does (addressLine); a click on it
 * follows it without ticking the box, as a link inside a label does.
 * @param {Findable} findable - The switch as the server reports it.
 * @param {boolean} held - Whether a switch is in flight, which holds it.
 * @param {((url: string) => void)|null} open - Opens the link, if the page opens it itself.
 * @param {(checked: boolean) => void} onChange - Called with the new state.
 * @returns {HTMLElement} The labelled checkbox.
 */
function findableCheckbox(findable, held, open, onChange) {
  const label = document.createElement('label');
  label.className = 'connectivity-launch connectivity-findable';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = findable.enabled;
  input.disabled = held;
  input.addEventListener('change', () => onChange(input.checked));
  label.appendChild(input);
  label.appendChild(findableLabel(findable, open));
  return label;
}

/**
 * The findable switch's label: its message with {url} as a link to the page,
 * or its text alone when the server sent no message or no page.
 * @param {Findable} findable - The switch as the server reports it.
 * @param {((url: string) => void)|null} open - Opens the link, if the page opens it itself.
 * @returns {HTMLElement} The label's text.
 */
function findableLabel(findable, open) {
  const message = /** @type {{key?: unknown, params?: unknown}|undefined} */ (
    /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (findable)).labelMessage);
  const url = findable.pageURL;
  if (!message || !url) {
    const text = document.createElement('span');
    text.textContent = specText(findable, 'label');
    return text;
  }
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = url;
  if (open) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      open(url);
    });
  }
  const nodes = { url: link };
  const params = message.params && typeof message.params === 'object'
    ? /** @type {Record<string, unknown>} */ (message.params) : {};
  return withNodes(serverText({ ...message, params: htmlSlots(nodes, params) }, findable.label), nodes);
}

/**
 * An inline error line, hidden while empty.
 * @returns {HTMLElement} The line.
 */
function errorLine() {
  const p = document.createElement('div');
  p.className = 'connectivity-error';
  p.setAttribute('role', 'alert');
  p.hidden = true;
  return p;
}

/**
 * Show message on an error line, or clear it with ''.
 * @param {HTMLElement} line
 * @param {string} message
 */
function showError(line, message) {
  line.textContent = message;
  line.hidden = !message;
}

/**
 * The text an error line in section shows, if it shows one.
 * @param {HTMLElement} section
 * @returns {string} Its text, or ''.
 */
function shownError(section) {
  const line = /** @type {HTMLElement|null} */ (section.querySelector('.connectivity-error'));
  return line?.hidden === false ? line.textContent || '' : '';
}

/**
 * What LAN access's row warns of.
 * @returns {string} The warning.
 */
function lanWarning() {
  return t('Each device pairs once with a code before it can use Juggler here. LAN traffic is not encrypted: anyone who can watch this network can read it.');
}

/**
 * What a tunnel's row warns of.
 * @returns {string} The warning.
 */
function tunnelWarning() {
  return t('Anyone with the link reaches this computer’s pairing page. Each device pairs once with a code before it can use Juggler here.');
}

/**
 * How to use a LAN address card whose QR is the address's own, for a viewer
 * that pairs nothing.
 * @param {{session?: PageLink}} address
 * @returns {string[]} Its notes.
 */
function lanNotes(address) {
  return [address.session
    ? t('Scan with a phone on the same network to open this session, or open either address on another device.')
    : t('Scan with a phone on the same network, or open the address on another device.')];
}

/**
 * How to use a tunnel's card whose QR is the link's own, for a viewer that
 * pairs nothing.
 * @param {{session?: PageLink}} running
 * @returns {string} Its note.
 */
function tunnelNote(running) {
  return running.session
    ? t('Scan with a phone to open this session, or open either link on any device.')
    : t('Scan with a phone, or open the link on any device.');
}

/**
 * What a card a viewer pairs devices from says at rest: with nothing paired
 * yet, that another device pairs first, by a QR code; with a device paired,
 * the two things it can do.
 * @param {boolean} lan - The card is a LAN address, for devices on the same network.
 * @param {boolean} session - The card is a session's, which a paired device opens.
 * @param {boolean} anyPaired - A device is paired already.
 * @returns {string} The note.
 */
function restNote(lan, session, anyPaired) {
  if (!anyPaired) {
    return lan
      ? t('Another device on the same network pairs once before it can connect. You’ll get a QR code to scan with it.')
      : t('Another device pairs once before it can connect. You’ll get a QR code to scan with it.');
  }
  return session
    ? t('Open this session on a device that’s already paired, or pair a new one.')
    : t('Open Juggler on a device that’s already paired, or pair a new one.');
}

/**
 * The address a card names at rest, as plain text: its host and port.
 * @param {string} url
 * @returns {string} The host, or '' for none.
 */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * A button for an address card's choices: Pair a device, Open on a paired
 * device, Back.
 * @param {string} text
 * @param {() => void} onClick
 * @param {boolean} [primary] - The card's main choice.
 * @returns {HTMLButtonElement} The button.
 */
function cardButton(text, onClick, primary = false) {
  const b = smallButton(text, onClick);
  if (primary) b.classList.replace('btn-secondary', 'btn-primary');
  return b;
}

/**
 * A row of an address card's buttons.
 * @param {...HTMLElement} buttons
 * @returns {HTMLElement} The row.
 */
function actionRow(...buttons) {
  const row = document.createElement('div');
  row.className = 'connectivity-pair-actions';
  row.append(...buttons);
  return row;
}

/**
 * A QR drawing with what it is for under it.
 * @param {string} svg
 * @param {string} label
 * @returns {HTMLElement} The QR and its label.
 */
function labelledQR(svg, label) {
  const spot = document.createElement('div');
  spot.className = 'connectivity-qr-spot';
  const caption = document.createElement('div');
  caption.className = 'connectivity-qr-label';
  caption.textContent = label;
  spot.append(qrBox(svg), caption);
  return spot;
}

/**
 * A pairing code as a person reads it off the screen: under its label, in
 * large monospace, with a button copying it.
 * @param {MintedCode} minted
 * @returns {HTMLElement} The code.
 */
function pairingCode(minted) {
  const block = document.createElement('div');
  block.className = 'connectivity-code';
  const label = document.createElement('div');
  label.className = 'connectivity-address-label caps-label';
  label.textContent = t('Pairing code');
  const row = document.createElement('div');
  row.className = 'connectivity-address-row';
  const code = document.createElement('span');
  code.className = 'connectivity-code-text';
  code.textContent = minted.display;
  row.append(code, createCopyButton(minted.display, 'connectivity-address-copy', t('Copy code')));
  block.append(label, row);
  return block;
}

/**
 * A small button for the access rows: Rename, Remove, Done.
 * @param {string} text
 * @param {() => void} onClick
 * @param {string} [className] - Its own class, beside the shared one.
 * @returns {HTMLButtonElement} The button.
 */
function smallButton(text, onClick, className = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn btn-sm btn-secondary connectivity-small-button ${className}`.trim();
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * A muted line of text.
 * @param {string} text
 * @param {string} [className]
 * @returns {HTMLElement} The line.
 */
function noteLine(text, className = 'connectivity-note') {
  const line = document.createElement('div');
  line.className = className;
  line.textContent = text;
  return line;
}

/**
 * The origin of an address, or '' for one that does not parse.
 * @param {string} url
 * @returns {string} Its origin.
 */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * The link a pairing panel shows for a code. On an address card, the code's
 * link at that card's address. Otherwise, for a viewer on this machine, the
 * first address another device can reach (LAN access, then the tunnel), or
 * none while every way in is closed; for one off it, the link at the address
 * it came by — this page's own, or the tunnel's when the page came through it.
 * @param {MintedCode} minted
 * @param {string} anchor - The card's address, or '' for Pair a device.
 * @param {boolean} local - The viewer is on this machine.
 * @returns {PairingLink|null} The link, or null for none.
 */
function pairingLinkFor(minted, anchor, local) {
  const links = minted.links || [];
  if (anchor) return links.find((l) => originOf(l.url) === originOf(anchor)) || links[0] || null;
  if (local) return links[0] || null;
  const own = globalThis.location?.origin || '';
  return links.find((l) => originOf(l.url) === own) || (own ? { url: `${own}${minted.path}`, via: '' } : links[0] || null);
}

/**
 * An inline form to name a device: a box holding its name, Save and Cancel.
 * @param {string} current - Its name now.
 * @param {(name: string) => void} onSave - Given the name typed, trimmed and not empty.
 * @param {() => void} onCancel
 * @returns {HTMLFormElement} The form.
 */
function renameForm(current, onSave, onCancel) {
  const form = document.createElement('form');
  form.className = 'connectivity-rename';
  const input = document.createElement('input');
  input.className = 'field-input';
  input.value = current;
  input.maxLength = 64;
  input.setAttribute('aria-label', t('Device name'));
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'btn btn-sm btn-primary';
  save.textContent = t('Save');
  form.append(input, save, smallButton(t('Cancel'), onCancel));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (name) onSave(name);
  });
  return form;
}

/**
 * How a device last came in, as a list row says it.
 * @param {PairedDevice} d
 * @returns {string} The line.
 */
function lastSeenText(d) {
  if (!d.lastSeenAt) return t('Not used yet');
  const when = formatTimeAgo(Date.parse(d.lastSeenAt));
  const via = d.lastSeenVia === 'lan' ? t('LAN') : (d.lastSeenVia === 'proxy' ? t('Reverse proxy') : (d.lastSeenVia || ''));
  const address = (d.lastAddr || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return t('Last seen {when}{via, select, none {} other { · {via}}}{address, select, none {} other { · {address}}}', {
    when, via: via || 'none', address: address || 'none',
  });
}

/**
 * Where a device was added from, and when it is removed if unused.
 * @param {PairedDevice} d
 * @returns {string} The line.
 */
function addedText(d) {
  const params = {
    from: d.addedBy ? 'device' : 'here',
    name: d.addedByName || t('another device'),
    date: formatDate(new Date(d.expiresAt), { dateStyle: 'medium' }),
  };
  return t('Added from {from, select, here {this computer} other {{name}}} · removed if unused by {date}', params);
}

/**
 * A QR drawing in its box, the server's own: an <svg> of <rect>s, no text or
 * attributes from anywhere else.
 * @param {string} svg
 * @returns {HTMLElement} The box.
 */
function qrBox(svg) {
  const code = document.createElement('div');
  code.className = 'connectivity-qr';
  code.setAttribute('aria-hidden', 'true');
  code.innerHTML = svg;
  return code;
}

/**
 * A pairing under way: a code minted from one place on the page — an address
 * card, by its address, or Pair a device ('') — and how it stands.
 * @typedef {object} Pairing
 * @property {string} anchor - The card's address, or '' for Pair a device.
 * @property {MintedCode|null} minted - The code, once minted.
 * @property {string} error - Why minting failed, or ''.
 * @property {Set<string>|null} known - The devices paired before it, to tell the new one by; null where the list is not this viewer's to read.
 * @property {PairedDevice|null} paired - The device it paired, once it has.
 * @property {boolean} renaming - The paired device's name is being edited.
 * @property {string} [renameError] - Why renaming it failed, or ''.
 * @property {ReturnType<typeof setTimeout>} [expiry] - Redraws it when its code expires.
 */

/**
 * Whether a minted code has expired.
 * @param {MintedCode} minted
 * @returns {boolean} It no longer pairs anything.
 */
function expired(minted) {
  return Date.parse(minted.expiresAt) <= Date.now();
}

/**
 * LAN access and the tunnel, drawn into two sections a page owns, and
 * switched through its ExposureApi. A switch in flight owns the sections until
 * it answers: refreshes leave them be, and their controls are held. Above
 * them, in a third section when the page gives one, is the machine server
 * itself: which process, and whether the desktop app or a terminal started it.
 */
export class ExposureView {
  /**
   * @param {object} options
   * @param {HTMLElement} [options.serverSection] - Where the machine server is named.
   * @param {HTMLElement} options.lanSection - Where LAN access is drawn.
   * @param {HTMLElement} options.tunnelSection - Where the tunnel modes are drawn.
   * @param {ExposureApi} options.api - How the machine server is reached.
   * @param {ExposureChrome} options.chrome - How the page draws a row and a button.
   * @param {LaunchState} [options.launch] - What opens at start, as last known.
   * @param {(url: string) => void} [options.openAddress] - Opens an address
   *   card's link, for a page whose WebView would drop it (a desktop window);
   *   without it a link opens in a new tab.
   * @param {((url: string) => void)|null} [options.openSettings] - Opens a
   *   system settings URL. By default, the desktop app does, when the page
   *   is in one of its windows; null, as for a plain browser, which cannot.
   * @param {HTMLElement} [options.accessSection] - Where who can connect is
   *   drawn: the paired devices and Tailscale for a viewer on this machine,
   *   its own row for one off it.
   * @param {AccessApi|null} [options.access] - How devices are paired and
   *   managed; without it, address cards show the address's own QR and pair nothing.
   * @param {() => void} [options.onForgotten] - Called once this device has
   *   forgotten itself; reloads the page by default, which then asks to pair.
   */
  constructor({ serverSection, lanSection, tunnelSection, api, chrome, launch = { lanOnLaunch: false, wanOnLaunch: '' }, openAddress, openSettings, accessSection, access = null, onForgotten }) {
    /** @private */
    this._accessSection = accessSection || null;
    /** @private */
    this._access = access;
    /** @type {boolean} @private - The viewer manages who can connect: it is on this machine. */
    this._local = !!access?.listDevices;
    /** @private */
    this._onForgotten = onForgotten || (() => { globalThis.location?.reload(); });
    /** @type {Pairing|null} @private - The pairing under way, if any. */
    this._pairing = null;
    /** @type {Map<string, {card: HTMLElement, address: {url: string, qr?: string, session?: PageLink}, lan: boolean, extra: string}>} @private - Each address card a viewer pairs from, by its address. */
    this._cards = new Map();
    /** @type {HTMLElement|null} @private - Where Pair a device in a row draws its pairing. */
    this._rowSlot = null;
    /** @type {string|null} @private - The card showing its address's QR, by its address, if any. */
    this._opening = null;
    /** @type {PairedDevice[]|null} @private - The paired devices as last read; null before. */
    this._devices = null;
    /** @type {TailscaleState|null} @private - Tailscale as last read; null before, or where it is not this viewer's. */
    this._tailscale = null;
    /** @type {Viewer|null} @private - Who a viewer off this machine is. */
    this._you = null;
    /** @type {string} @private - What the access section last drew. */
    this._accessDrawn = '';
    /** @type {string} @private - The device whose name is being edited in the list, or ''. */
    this._renaming = '';
    /** @type {boolean} @private - Remove all was clicked once, and asks to be confirmed. */
    this._confirmRemoveAll = false;
    /** @type {boolean} @private - A change to who can connect is in flight. */
    this._accessBusy = false;
    /** @private */
    this._openAddress = openAddress || null;
    /** @private */
    this._openSettings = openSettings === undefined ? (hasNativeHost() ? openExternalURL : null) : openSettings;
    /** @private */
    this._serverSection = serverSection || null;
    /** @type {string} @private - What the server section last drew. */
    this._serverDrawn = '';
    /** @private */
    this._lanSection = lanSection;
    /** @private */
    this._tunnelSection = tunnelSection;
    /** @private */
    this._api = api;
    /** @private */
    this._chrome = chrome;
    /** @type {LaunchState} */
    this.launch = launch;
    /** @type {LANState|null} @private - LAN access as last shown. */
    this._lan = null;
    /** @type {TunnelState|null} @private - The tunnel as last shown. */
    this._tunnel = null;
    /** @type {string} @private - What the LAN section last drew, so a refresh that changes nothing redraws nothing. */
    this._lanDrawn = '';
    /** @type {string} @private - Likewise for the tunnel section. */
    this._tunnelDrawn = '';
    /** @type {boolean} @private - A switch is in flight. */
    this._busy = false;
    /**
     * How many choices of what opens at start the viewer has made, so a read
     * asked before the latest is not shown over it.
     * @type {number} @private
     */
    this._launchSaves = 0;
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

  /** Hide every section, as for a viewer who may not switch them. */
  hide() {
    if (this._serverSection) this._serverSection.hidden = true;
    this._lanSection.hidden = true;
    this._tunnelSection.hidden = true;
    if (this._accessSection) this._accessSection.hidden = true;
  }

  /**
   * Show a viewer off the server's machine the way in it came by, to read
   * only: LAN access's addresses, or the tunnel it came through, each as the
   * cards a viewer on the machine sees, with nothing to switch. Whichever it
   * did not come by is hidden, as is a way in that has closed.
   * @param {import('../../services/settings-api.js').WayIn} wayIn
   */
  showWayIn(wayIn) {
    if (this._serverSection) this._serverSection.hidden = true;
    const lan = wayIn.lan?.enabled ? wayIn.lan : null;
    this._lanSection.hidden = !lan;
    const drawnLAN = JSON.stringify(['read-only', lan]);
    if (lan && drawnLAN !== this._lanDrawn) {
      this._lanDrawn = drawnLAN;
      const row = this._chrome.row(t('LAN access'),
        t('This server’s addresses on its network, for another device on the same network to join this session.'),
        [],
        lanWarning());
      const addresses = document.createElement('div');
      addresses.className = 'connectivity-addresses';
      for (const u of lan.urls) addresses.appendChild(this._addressCard(u, lanNotes(u), { lan: true }));
      row.appendChild(addresses);
      this._lanSection.replaceChildren(row);
    }
    const tunnel = wayIn.tunnel || null;
    this._tunnelSection.hidden = !tunnel;
    const drawnTunnel = JSON.stringify(['read-only', tunnel]);
    if (tunnel && drawnTunnel !== this._tunnelDrawn) {
      this._tunnelDrawn = drawnTunnel;
      const { mode, running } = tunnel;
      const row = this._chrome.row(modeText(mode, 'title') || mode.mode,
        t('The link this window came in by, for another device to join this session.'),
        [],
        tunnelWarning());
      const addresses = document.createElement('div');
      addresses.className = 'connectivity-addresses';
      const relay = running.relay ? modeText(mode, 'relayNote') : '';
      addresses.appendChild(this._addressCard(running, [tunnelNote(running)], { lan: false, extra: relay }));
      row.appendChild(addresses);
      this._tunnelSection.replaceChildren(row);
    }
  }

  /**
   * Fetch and show the machine server, LAN access, the tunnel and what opens
   * at start. A switch in flight owns the sections until it answers, a choice
   * made while the fetch was out stands over what it answers, and whatever
   * failed to fetch is left as it was.
   * @returns {Promise<void>} Resolves once shown.
   */
  async refresh() {
    const saves = this._launchSaves;
    const getServer = this._serverSection && this._api.getServer;
    const access = this._access;
    const [server, lan, tunnel, launch, devices, tailscale] = await Promise.all([
      getServer ? getServer().catch(() => null) : null,
      this._api.getLAN().catch(() => null),
      this._api.getTunnel().catch(() => null),
      this._api.getLaunch().catch(() => null),
      access?.listDevices ? access.listDevices().catch(() => null) : null,
      access?.getTailscale ? access.getTailscale().catch(() => null) : null,
    ]);
    if (launch && saves === this._launchSaves) {
      this.launch = { lanOnLaunch: !!launch.lanOnLaunch, wanOnLaunch: launch.wanOnLaunch || '' };
    }
    if (server) this._showServer(server);
    if (devices) this._takeDevices(devices);
    if (tailscale && !this._accessBusy) this._tailscale = tailscale;
    if (this._local) this._showWhoCanConnect();
    if (this._busy) return;
    if (lan) this._showLAN(lan);
    if (tunnel) this._showTunnel(tunnel);
  }

  /**
   * Show a viewer off this machine its own row: the device it is, with Pair a
   * device and Forget this device, or the Tailscale login it came in as. With
   * no one to show (a viewer here, or one the server named no credential
   * for), the section is hidden.
   * @param {Viewer|null|undefined} you
   */
  showYou(you) {
    const section = this._accessSection;
    if (!section || this._local) return;
    this._you = you || null;
    section.hidden = !you;
    if (!you) return;
    const drawn = JSON.stringify(['you', you, this._accessBusy]);
    if (drawn === this._accessDrawn) return;
    this._accessDrawn = drawn;
    const errorText = shownError(section);
    /** @type {HTMLElement[]} */
    const controls = [];
    if (this._access) {
      const add = this._chrome.button(t('Pair a device'), 'start');
      add.disabled = this._accessBusy;
      add.addEventListener('click', () => { this.pending = this._startPairing(''); });
      controls.push(add);
    }
    let row;
    if (you.kind === 'tailscale') {
      row = this._chrome.row(t('Connected as {login} through Tailscale', { login: you.name }),
        t('Your own devices signed in to Tailscale as {login} connect without pairing. Another device pairs once with a code.', { login: you.name }),
        controls, '');
    } else {
      if (this._access?.forget) {
        const forget = this._chrome.button(t('Forget this device'), 'stop');
        forget.disabled = this._accessBusy;
        forget.addEventListener('click', () => { this.pending = this._forget(); });
        controls.push(forget);
      }
      row = this._chrome.row(t('This device: {name}', { name: you.name }),
        t('This device is paired with the computer running Juggler. Pair a device lets another in from here. Forget this device unpairs this one, which then needs a new code to come back.'),
        controls, '');
    }
    row.classList.add('connectivity-you');
    const line = errorLine();
    showError(line, errorText);
    row.appendChild(line);
    const slot = this._pairSlot();
    if (slot) row.appendChild(slot);
    section.replaceChildren(row);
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
    this._accessDrawn = '';
    this.showYou(this._you);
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
    this._accessDrawn = '';
    this.showYou(this._you);
    this._showAccessError(failure);
  }

  /**
   * Say why a change to who can connect failed, on the access section's error line.
   * @private
   * @param {string} message
   */
  _showAccessError(message) {
    const line = /** @type {HTMLElement|null} */ (this._accessSection?.querySelector('.connectivity-error') || null);
    if (line) showError(line, message);
  }

  /**
   * The slot Pair a device in a row (Who can connect, This device) draws its
   * pairing in, made afresh for a redraw. Null where this viewer pairs
   * nothing.
   * @private
   * @returns {HTMLElement|null} The slot.
   */
  _pairSlot() {
    if (!this._access) return null;
    const slot = document.createElement('div');
    slot.className = 'connectivity-pair-slot';
    this._rowSlot = slot;
    this._drawPairSlot('');
    return slot;
  }

  /**
   * An address card. Where this viewer pairs devices it is drawn by the state
   * it is in (_drawCard); otherwise it is the address with its QR
   * (addressCard).
   * @private
   * @param {{url: string, qr?: string, session?: PageLink}} address
   * @param {string[]} notes - How to use it, for a viewer that pairs nothing.
   * @param {{lan: boolean, extra?: string}} kind - Whether it is a LAN address, and a note it always shows ('' for none).
   * @returns {HTMLElement} The card.
   */
  _addressCard(address, notes, { lan, extra = '' }) {
    if (!this._access) return addressCard(address, [...notes, extra], this._openAddress);
    const card = document.createElement('div');
    card.className = 'connectivity-address';
    this._cards.set(address.url, { card, address, lan, extra });
    this._drawCard(address.url);
    return card;
  }

  /**
   * Whether a device is paired already, so a card offers to open on one. A
   * viewer off this machine is one itself.
   * @private
   * @returns {boolean} True when one is.
   */
  _anyPaired() {
    return !this._local || (this._devices?.length ?? 0) > 0;
  }

  /**
   * Draw the pairing anchored at anchor where it is: an address card, or the
   * row's slot for ''.
   * @private
   * @param {string} anchor
   */
  _drawPairSlot(anchor) {
    if (anchor) {
      this._drawCard(anchor);
      return;
    }
    const pairing = this._pairing?.anchor === '' ? this._pairing : null;
    this._rowSlot?.replaceChildren(...(pairing ? [this._pairPanel(pairing)] : []));
  }

  /**
   * Draw an address card as it stands. It shows at most one QR, and then the
   * one link it holds, labelled with who scans it:
   * - at rest, where it is and what can be done, with no QR or link: Pair a
   *   device, and with a device paired already, Open on a paired device
   *   before it;
   * - pairing, the QR of the code's link, to scan with the new device;
   * - paired, the device it paired;
   * - opening, the QR of the address (the session's, for a session's card),
   *   to scan with a paired device. No code is made for it.
   * A code that expires, Cancel, Done and Back return it to rest.
   * @private
   * @param {string} anchor - The card's address.
   */
  _drawCard(anchor) {
    const entry = this._cards.get(anchor);
    if (!entry) return;
    const { card, address, lan, extra } = entry;
    const pairing = this._pairing?.anchor === anchor ? this._pairing : null;
    const details = document.createElement('div');
    details.className = 'connectivity-address-details';
    const lapsed = !!pairing?.minted && !pairing.paired && expired(pairing.minted);
    if (pairing && !lapsed) {
      const minted = pairing.minted;
      const link = minted && !pairing.paired ? pairingLinkFor(minted, anchor, this._local) : null;
      details.append(this._pairPanel(pairing));
      card.replaceChildren(...(link?.qr ? [labelledQR(link.qr, t('Scan with the new device'))] : []), details);
      return;
    }
    if (this._opening === anchor) {
      const page = address.session || address;
      details.append(noteLine(address.session
        ? t('Opens this session. A device that isn’t paired gets the pairing page instead.')
        : t('Opens Juggler. A device that isn’t paired gets the pairing page instead.')));
      addressLine(details, page.url, '', this._openAddress, t('Copy link'));
      details.append(actionRow(cardButton(t('Back'), () => {
        this._opening = null;
        this._drawCard(anchor);
      })));
      card.replaceChildren(...(page.qr ? [labelledQR(page.qr, t('Scan with a paired device'))] : []), details);
      return;
    }
    const where = lan ? hostOf(address.url) : '';
    if (where) details.append(noteLine(where, 'connectivity-where'));
    if (lapsed) details.append(noteLine(t('This code has expired.')));
    const anyPaired = this._anyPaired();
    details.append(noteLine(restNote(lan, !!address.session, anyPaired)));
    if (extra) details.append(noteLine(extra));
    const pair = () => { this.pending = this._startPairing(anchor); };
    details.append(actionRow(...(anyPaired
      ? [cardButton(t('Open on a paired device'), () => { this._openOn(anchor); }, true), cardButton(t('Pair a device'), pair)]
      : [cardButton(t('Pair a device'), pair, true)])));
    card.replaceChildren(details);
  }

  /**
   * Show the address QR on anchor's card, for a paired device to scan; any
   * pairing, or another card's QR, is closed first.
   * @private
   * @param {string} anchor
   */
  _openOn(anchor) {
    const pairing = this._pairing;
    if (pairing) this._closePairing(pairing);
    const before = this._opening;
    this._opening = anchor;
    if (before && before !== anchor) this._drawCard(before);
    this._drawCard(anchor);
  }

  /**
   * Close the pairing under way, if it is still pairing, and redraw where it
   * was.
   * @private
   * @param {Pairing} pairing
   */
  _closePairing(pairing) {
    clearTimeout(pairing.expiry);
    if (this._pairing === pairing) this._pairing = null;
    this._drawPairSlot(pairing.anchor);
  }

  /**
   * Mint a code for anchor, and show it there; any other pairing is closed.
   * The devices paired before it are noted first, where this viewer may read
   * them, so the one it pairs can be told.
   * @private
   * @param {string} anchor
   * @returns {Promise<void>} Resolves once shown.
   */
  async _startPairing(anchor) {
    const access = this._access;
    if (!access) return;
    const previous = this._pairing;
    // A second click while its code is being made makes no second code.
    if (previous?.anchor === anchor && !previous.minted && !previous.error) return;
    /** @type {Pairing} */
    const pairing = { anchor, minted: null, error: '', known: null, paired: null, renaming: false };
    this._pairing = pairing;
    if (previous) clearTimeout(previous.expiry);
    if (previous && previous.anchor !== anchor) this._drawPairSlot(previous.anchor);
    const opened = this._opening;
    this._opening = null;
    if (opened && opened !== anchor) this._drawCard(opened);
    this._drawPairSlot(anchor);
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
          if (this._pairing === pairing) this._drawPairSlot(anchor);
        }, Date.parse(minted.expiresAt) - Date.now());
      }
    } catch (err) {
      pairing.error = failureText(t('A pairing code could not be made.'), err);
    }
    if (this._pairing === pairing) this._drawPairSlot(anchor);
  }

  /**
   * Take the paired devices as last read: note the device the pairing under
   * way paired, if it has, and redraw every card when whether any is paired
   * has changed, since a card offers Open on a paired device only while there
   * is one to open on.
   * @private
   * @param {PairedDevice[]} devices
   */
  _takeDevices(devices) {
    const anyPaired = this._anyPaired();
    this._devices = devices;
    this._notePaired(devices);
    if (this._anyPaired() !== anyPaired) {
      for (const anchor of this._cards.keys()) this._drawCard(anchor);
    }
  }

  /**
   * Note the device the pairing under way paired, if it has: one in devices
   * that was not paired before it.
   * @private
   * @param {PairedDevice[]} devices
   */
  _notePaired(devices) {
    const pairing = this._pairing;
    if (!pairing?.minted || pairing.paired || !pairing.known) return;
    const known = pairing.known;
    const found = devices.find((d) => !known.has(d.id));
    if (!found) return;
    pairing.paired = found;
    // Its code is spent: its expiry must not redraw the panel over a rename.
    clearTimeout(pairing.expiry);
    this._drawPairSlot(pairing.anchor);
  }

  /**
   * A pairing as its slot shows it: making the code; why it could not be
   * made; the code's link and QR, with Copy link and the code to type; that
   * it expired; or, once a device has paired, its name, with Rename and
   * Pair another.
   * @private
   * @param {Pairing} pairing
   * @returns {HTMLElement} The panel.
   */
  _pairPanel(pairing) {
    const panel = document.createElement('div');
    panel.className = 'connectivity-pair';
    const close = () => { this._closePairing(pairing); };
    const again = () => { this.pending = this._startPairing(pairing.anchor); };
    // Where the device it pairs goes on to: this session, from a session's
    // Settings, or the machine's sessions page.
    const session = (this._access?.next || '/') !== '/';
    const actions = document.createElement('div');
    actions.className = 'connectivity-pair-actions';
    if (pairing.error) {
      const line = errorLine();
      showError(line, pairing.error);
      actions.append(smallButton(t('Try again'), again), smallButton(t('Close'), close));
      panel.append(line, actions);
      return panel;
    }
    const minted = pairing.minted;
    if (!minted) {
      panel.append(noteLine(t('Making a pairing code…')));
      return panel;
    }
    if (pairing.paired) {
      const paired = pairing.paired;
      if (pairing.renameError) {
        const line = errorLine();
        showError(line, pairing.renameError);
        panel.append(line);
      }
      if (pairing.renaming && this._access?.renameDevice) {
        panel.append(renameForm(paired.name, (name) => { this.pending = this._renamePaired(pairing, name); }, () => {
          pairing.renaming = false;
          this._drawPairSlot(pairing.anchor);
        }));
      } else {
        panel.append(noteLine(t('Paired: {name}', { name: paired.name }), 'connectivity-paired'));
        panel.append(noteLine(session
          ? t('It has this session open now, and can come straight in next time.')
          : t('It has Juggler open now, and can come straight in next time.')));
        if (this._access?.renameDevice) {
          actions.append(smallButton(t('Rename'), () => {
            pairing.renaming = true;
            this._drawPairSlot(pairing.anchor);
          }));
        }
      }
      actions.append(smallButton(t('Pair another'), again), smallButton(t('Done'), close));
      panel.append(actions);
      return panel;
    }
    if (expired(minted)) {
      actions.append(smallButton(t('Make a new code'), again), smallButton(t('Close'), close));
      panel.append(noteLine(t('This code has expired.')), actions);
      return panel;
    }
    const link = pairingLinkFor(minted, pairing.anchor, this._local);
    // On an address card the card draws the QR, labelled (_drawCard).
    if (link?.qr && !pairing.anchor) panel.append(labelledQR(link.qr, t('Scan with the new device')));
    const details = document.createElement('div');
    details.className = 'connectivity-address-details';
    const until = formatDate(new Date(minted.expiresAt), { timeStyle: 'short' });
    // The code leads, big enough to read across a desk: it is what a person
    // types. The link is for copying, not reading, so it keeps to one line.
    details.append(pairingCode(minted));
    if (link) {
      details.append(noteLine(session
        ? t('Pairs it and opens this session on it. Works once, until {time}.', { time: until })
        : t('Pairs it and opens Juggler on it. Works once, until {time}.', { time: until })));
      addressLine(details, link.url, '', this._openAddress, t('Copy link'));
      details.append(noteLine(t('No camera? Open the link on it, or type the code on the page it shows.')));
    } else {
      details.append(noteLine(t('No other device can reach this computer yet. Start LAN access or a tunnel, or use Tailscale, then type the code on the pairing page its address opens. It works once, until {time}.', { time: until })));
    }
    actions.append(smallButton(t('Cancel'), close));
    details.append(actions);
    panel.append(details);
    return panel;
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
    this._drawPairSlot(pairing.anchor);
  }

  /**
   * Draw who can connect, for a viewer on this machine: the paired devices,
   * with Pair a device, Rename, Remove and Remove all, then this machine's
   * Tailscale, while it has it. Redrawn only when they change.
   * @private
   */
  _showWhoCanConnect() {
    const section = this._accessSection;
    if (!section || !this._devices) return;
    section.hidden = false;
    const devices = this._devices;
    const drawn = JSON.stringify([devices, this._tailscale, this._renaming, this._confirmRemoveAll, this._accessBusy]);
    if (drawn === this._accessDrawn) return;
    this._accessDrawn = drawn;
    const errorText = shownError(section);

    const add = this._chrome.button(t('Pair a device'), 'start');
    add.disabled = this._accessBusy;
    add.addEventListener('click', () => { this.pending = this._startPairing(''); });
    /** @type {HTMLElement[]} */
    const controls = [add];
    const removeAll = this._access?.removeAllDevices;
    if (devices.length > 0 && removeAll) {
      const all = smallButton(this._confirmRemoveAll ? t('Remove every device') : t('Remove all'), () => {
        if (!this._confirmRemoveAll) {
          this._confirmRemoveAll = true;
          this._showWhoCanConnect();
          return;
        }
        this.pending = this._changeAccess(() => removeAll(), t('The devices could not be removed.'));
      }, this._confirmRemoveAll ? 'btn-danger' : '');
      all.disabled = this._accessBusy;
      controls.push(all);
    }
    const row = this._chrome.row(t('Who can connect'),
      t('Each device that is not this computer pairs once with a code before it can use Juggler here. Remove one to shut it out.'),
      controls, '');
    row.classList.add('connectivity-who');
    const line = errorLine();
    showError(line, errorText);
    row.appendChild(line);
    const slot = this._pairSlot();
    if (slot) row.appendChild(slot);
    if (devices.length === 0) {
      row.appendChild(noteLine(t('No devices are paired yet.'), 'connectivity-note connectivity-devices-empty'));
    } else {
      const list = document.createElement('ul');
      list.className = 'connectivity-devices';
      for (const d of devices) list.appendChild(this._deviceItem(d));
      row.appendChild(list);
    }
    const rows = [row];
    const tailscale = this._tailscale && this._tailscaleRow(this._tailscale);
    if (tailscale) rows.push(tailscale);
    section.replaceChildren(...rows);
  }

  /**
   * One paired device in the list: its name (or the box renaming it), when
   * and how it last came in, where it was added from and when it goes if
   * unused, with Rename and Remove.
   * @private
   * @param {PairedDevice} d
   * @returns {HTMLElement} The item.
   */
  _deviceItem(d) {
    const li = document.createElement('li');
    li.className = 'connectivity-device';
    li.dataset.device = d.id;
    const info = document.createElement('div');
    info.className = 'connectivity-device-info';
    const rename = this._access?.renameDevice;
    if (this._renaming === d.id && rename) {
      info.append(renameForm(d.name, (name) => {
        this.pending = this._changeAccess(async () => {
          await rename(d.id, name);
          this._renaming = '';
        }, t('The device could not be renamed.'));
      }, () => {
        this._renaming = '';
        this._showWhoCanConnect();
      }));
    } else {
      info.append(noteLine(d.name, 'connectivity-device-name'));
    }
    info.append(noteLine(lastSeenText(d)), noteLine(addedText(d)));
    const actions = document.createElement('div');
    actions.className = 'connectivity-pair-actions';
    if (rename && this._renaming !== d.id) {
      actions.append(smallButton(t('Rename'), () => {
        this._renaming = d.id;
        this._showWhoCanConnect();
      }));
    }
    const remove = this._access?.removeDevice;
    if (remove) {
      actions.append(smallButton(t('Remove'), () => {
        this.pending = this._changeAccess(() => remove(d.id), t('The device could not be removed.'));
      }, 'btn-danger'));
    }
    for (const b of actions.querySelectorAll('button')) b.disabled = this._accessBusy;
    li.append(info, actions);
    return li;
  }

  /**
   * Make a change to who can connect, then read the devices and Tailscale
   * again and show them — or, if it failed, why. A change that answers with
   * Tailscale's state (the switch, running serve) is shown as it answered.
   * @private
   * @param {() => Promise<unknown>} change
   * @param {string} lead - What to say if it fails.
   * @returns {Promise<void>} Resolves once shown.
   */
  async _changeAccess(change, lead) {
    if (this._accessBusy) return;
    this._accessBusy = true;
    this._showWhoCanConnect();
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
    const access = this._access;
    const [devices, tailscale] = await Promise.all([
      access?.listDevices ? access.listDevices().catch(() => null) : null,
      access?.getTailscale && !answered ? access.getTailscale().catch(() => null) : null,
    ]);
    if (devices) this._takeDevices(devices);
    if (answered || tailscale) this._tailscale = answered || tailscale;
    this._accessBusy = false;
    this._showWhoCanConnect();
    this._showAccessError(failure);
  }

  /**
   * This machine's Tailscale, as a row: whether the owner's own devices come
   * in without pairing, and where; serve's command, with Run it, until serve
   * publishes this server, then the address with its QR; the switch; and
   * where a lost device is removed. None while Tailscale is not installed.
   * @private
   * @param {TailscaleState} ts
   * @returns {HTMLElement|null} The row.
   */
  _tailscaleRow(ts) {
    if (!ts.installed) return null;
    const access = this._access;
    /** @type {HTMLElement[]} */
    const controls = [];
    let description;
    if (!ts.running) {
      description = t('Tailscale is installed but not running here. Start it to let your own devices connect without pairing.');
    } else if (!ts.login) {
      description = t('This computer is in Tailscale under a tag, not a person’s login, so devices that come through Tailscale pair like any other.');
    } else {
      const address = ts.serving || `https://${ts.name}`;
      description = ts.serving
        ? t('Your own devices signed in to Tailscale as {login} can connect at {address} without pairing.', { login: ts.login, address })
        : t('Publish this server on your tailnet with tailscale serve, and your own devices signed in to Tailscale as {login} can connect at {address} without pairing.', { login: ts.login, address });
      const setOwner = access?.setTailscaleOwner;
      if (setOwner) {
        const label = document.createElement('label');
        label.className = 'connectivity-launch connectivity-tailscale-owner';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = ts.owner;
        input.disabled = this._accessBusy;
        input.addEventListener('change', () => {
          this.pending = this._changeAccess(() => setOwner(input.checked), t('Your choice could not be saved.'));
        });
        const text = document.createElement('span');
        text.textContent = t('Let my own Tailscale devices in without pairing');
        label.append(input, text);
        controls.push(label);
      }
    }
    const row = this._chrome.row(t('Tailscale'), description, controls, '');
    row.classList.add('connectivity-tailscale');
    if (ts.running && ts.login && !ts.serving) row.appendChild(this._serveCommand(ts));
    if (ts.running && ts.login && !ts.serving && ts.port !== USUAL_PORT) {
      row.appendChild(noteLine(t('This server is on port {port}, not {usual}. Serve forwards to the port in the command, so run it again if the server starts on another port.', { port: String(ts.port), usual: String(USUAL_PORT) })));
    }
    if (!ts.serving && ts.servePending) {
      row.appendChild(noteLine(t('tailscale serve is still running. If it gives a link, open it to finish; this updates by itself once serve is done.')));
      if (ts.serveOutput) {
        row.appendChild(noteLine(t('Tailscale is waiting. It said:')));
        row.appendChild(this._serveOutput(ts.serveOutput));
      }
    } else if (!ts.serving && ts.serveError) {
      row.appendChild(noteLine(t('tailscale serve failed: {error}', { error: ts.serveError }), 'connectivity-serve-error'));
    }
    if (ts.serving) {
      const addresses = document.createElement('div');
      addresses.className = 'connectivity-addresses';
      addresses.appendChild(addressCard({ url: ts.serving, qr: ts.servingQR },
        [t('Scan with a phone signed in to Tailscale as {login}.', { login: ts.login || '' })], this._openAddress));
      row.appendChild(addresses);
    }
    if (ts.running && ts.login) row.append(...this._lostDeviceNote());
    return row;
  }

  /**
   * Serve's command, to copy, with Run it where this viewer may run it.
   * @private
   * @param {TailscaleState} ts
   * @returns {HTMLElement} The row.
   */
  _serveCommand(ts) {
    const command = document.createElement('div');
    command.className = 'connectivity-address-row connectivity-tailscale-command';
    const code = document.createElement('code');
    code.className = 'connectivity-command';
    code.textContent = ts.command;
    command.append(code, createCopyButton(ts.command, 'connectivity-address-copy', t('Copy command')));
    const run = this._access?.runTailscaleServe;
    if (run) {
      const button = smallButton(t('Run it'), () => {
        this.pending = this._changeAccess(() => run(), t('tailscale serve could not be run.'));
      });
      button.disabled = this._accessBusy || !!ts.servePending;
      command.append(button);
    }
    return command;
  }

  /**
   * What a running serve has printed, its links followable: on a tailnet
   * where serve is not yet enabled, the one that enables it.
   * @private
   * @param {string} text
   * @returns {HTMLElement} The output.
   */
  _serveOutput(text) {
    const said = document.createElement('code');
    said.className = 'connectivity-command connectivity-serve-output';
    const open = this._openAddress;
    let at = 0;
    for (const m of text.matchAll(/https:\/\/\S+/g)) {
      const start = m.index ?? 0;
      said.append(text.slice(at, start));
      const url = m[0];
      const link = document.createElement('a');
      link.className = 'connectivity-settings-link';
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = url;
      if (open) {
        link.addEventListener('click', (event) => {
          event.preventDefault();
          open(url);
        });
      }
      said.append(link);
      at = start + url.length;
    }
    said.append(text.slice(at));
    return said;
  }

  /**
   * Where a lost Tailscale device is removed, and a link there.
   * @private
   * @returns {HTMLElement[]} The note and the link.
   */
  _lostDeviceNote() {
    const lost = noteLine(t('Tailscale names the login, not the device, so a lost device is removed from your tailnet in Tailscale’s admin console.'));
    const link = document.createElement('a');
    link.className = 'connectivity-settings-link';
    link.href = TAILSCALE_ADMIN_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = t('Open the Tailscale admin console');
    const open = this._openAddress;
    if (open) {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        open(TAILSCALE_ADMIN_URL);
      });
    }
    return [lost, link];
  }

  /**
   * Name the machine server: its process and address, and whether the desktop
   * app started it — and so starts it again if it stops — or someone at a
   * terminal, where it is theirs to start again.
   * @private
   * @param {ServerStatus} server
   */
  _showServer(server) {
    const section = this._serverSection;
    if (!section) return;
    section.hidden = false;
    const params = { pid: server.pid, addr: server.addr };
    const description = server.appStarted
      ? t('Started by the Juggler app, which restarts it if it stops. Process {pid} on {addr}.', params)
      : t('Started from a terminal. If it stops, restart it there, or let the app start a new one. Process {pid} on {addr}.', params);
    if (description === this._serverDrawn) return;
    this._serverDrawn = description;
    const row = this._chrome.row(t('Juggler server'), description, [], '');
    row.classList.add('connectivity-server');
    section.replaceChildren(row);
  }

  /**
   * Show what opens when Juggler starts on the rows already drawn.
   * @param {LaunchState} launch
   */
  showLaunch(launch) {
    this.launch = launch;
    if (this._lan) this._showLAN(this._lan);
    if (this._tunnel) this._showTunnel(this._tunnel);
  }

  /**
   * Save one change to what opens when Juggler starts, shown at once and put
   * back, with why, if the server refuses it. Only the key changed is put
   * back, so a change to the other one meanwhile stands.
   * @private
   * @param {{lanOnLaunch: boolean}|{wanOnLaunch: string}} change - One key.
   * @param {HTMLElement} section - The section whose error line says why.
   * @returns {Promise<void>} Resolves once the answer is shown.
   */
  async _saveLaunch(change, section) {
    const { lanOnLaunch, wanOnLaunch } = this.launch;
    const undo = 'lanOnLaunch' in change ? { lanOnLaunch } : { wanOnLaunch };
    this._launchSaves++;
    this.showLaunch({ ...this.launch, ...change });
    let failure = '';
    try {
      await this._api.saveLaunch(change);
    } catch (err) {
      failure = failureText(t('Your choice could not be saved.'), err);
      this.showLaunch({ ...this.launch, ...undo });
    }
    const line = /** @type {HTMLElement|null} */ (section.querySelector('.connectivity-error'));
    if (line) showError(line, failure);
  }

  /**
   * A Start or Stop button that runs action, held while a switch is in flight.
   * @private
   * @param {string} text
   * @param {'start'|'stop'} kind
   * @param {() => Promise<void>} action
   * @returns {HTMLButtonElement} The button.
   */
  _actionButton(text, kind, action) {
    const b = this._chrome.button(text, kind);
    b.disabled = this._busy;
    b.addEventListener('click', () => {
      this.pending = action();
    });
    return b;
  }

  /**
   * Draw LAN access: one row with its Start or Stop, like each tunnel mode's,
   * and whether to start it whenever Juggler starts, then, while it is on, a
   * card for each of this machine's addresses.
   * @private
   * @param {LANState} lan
   */
  _showLAN(lan) {
    this._lan = lan;
    const section = this._lanSection;
    section.hidden = false;
    const drawn = JSON.stringify([lan, this._busy, this.launch.lanOnLaunch]);
    if (drawn === this._lanDrawn) return;
    this._lanDrawn = drawn;
    const errorText = shownError(section);

    const control = lan.enabled
      ? this._actionButton(t('Stop LAN access'), 'stop', () => this._switchLAN(false))
      : this._actionButton(t('Start LAN access'), 'start', () => this._switchLAN(true));
    const atStart = launchCheckbox(this.launch.lanOnLaunch, '', (on) => {
      this.pending = this._saveLaunch({ lanOnLaunch: on }, section);
    });
    const findable = lan.findable
      ? findableCheckbox(lan.findable, this._busy, this._openAddress, (on) => { this.pending = this._switchFindable(on); })
      : null;
    const row = this._chrome.row(t('LAN access'),
      t('Lets phones, tablets and other computers on this network use Juggler here.'),
      /** @type {HTMLElement[]} */ ([control, atStart, findable].filter(Boolean)),
      lanWarning());
    if (lan.findable) {
      const about = document.createElement('div');
      about.className = 'connectivity-note connectivity-findable-note';
      about.textContent = specText(lan.findable, 'description');
      row.appendChild(about);
    }
    const line = errorLine();
    showError(line, errorText);
    row.appendChild(line);
    if (lan.enabled) {
      const addresses = document.createElement('div');
      addresses.className = 'connectivity-addresses';
      if (lan.urls.length === 0) {
        const none = document.createElement('div');
        none.className = 'connectivity-note';
        none.textContent = t('This machine has no address on a network right now.');
        addresses.appendChild(none);
      }
      for (const u of lan.urls) {
        addresses.appendChild(this._addressCard(u, lanNotes(u), { lan: true }));
      }
      if (lan.urls.length > 0 && lan.announced) {
        // The server announces itself on the network while LAN access is on
        // (machineserver startAdvertising), once an announcement has left the
        // machine.
        const announced = document.createElement('div');
        announced.className = 'connectivity-note';
        announced.textContent = t('This computer also announces itself on the network, so Juggler on other computers can find it under Change server.');
        addresses.appendChild(announced);
      } else if (lan.urls.length > 0 && lan.notAnnounced) {
        addresses.appendChild(this._notAnnouncedNote(lan.notAnnounced));
      }
      if (lan.urls.length > 0 && lan.firewall) addresses.appendChild(firewallNote(lan.firewall.port));
      row.appendChild(addresses);
    }
    section.replaceChildren(row);
  }

  /**
   * Why other computers will not find this one, and what to do about it. One
   * macOS keeps off the local network names the app to allow there and links
   * to Privacy & Security, one click from the setting, where the page can open
   * it (the desktop app), or else says where the setting is.
   * @private
   * @param {NotAnnounced} why
   * @returns {HTMLElement} The note.
   */
  _notAnnouncedNote(why) {
    const note = document.createElement('div');
    note.className = 'connectivity-note connectivity-not-announced';
    const line = (/** @type {string} */ text) => {
      const p = document.createElement('div');
      p.textContent = text;
      note.appendChild(p);
      return p;
    };
    if (why.reason !== 'local-network-denied') {
      line(t('This computer is not announcing itself on the network ({error}), so other computers won’t find it automatically (they can still use the addresses above).', { error: why.error || '' }));
      return note;
    }
    const app = { named: why.app ? 'yes' : 'no', app: why.app || '' };
    line(t('macOS is blocking {named, select, yes {{app}} other {the app that started this server}} from the local network, so other computers won’t find this one automatically (they can still use the addresses above).', app));
    // An app already switched on that is still blocked has a choice macOS is
    // not applying to it (one recorded for another copy of it, say). Removing
    // it from the list (macOS 27.2 and later) resets that choice, and the next
    // start asks afresh; before then, switching it is all the list offers.
    const advice = { ...app, removable: why.removable ? 'yes' : 'no' };
    const open = this._openSettings;
    if (!open) {
      line(t('To allow it, {named, select, yes {turn on {app}} other {turn on the app that started this server}} in System Settings → Privacy & Security → Local Network. {removable, select, yes {If it is on already, remove it from that list with the − button, then stop and start LAN access here so macOS asks again.} other {If it is on already, turn it off and on again.}}', advice));
      return note;
    }
    const link = document.createElement('a');
    link.className = 'connectivity-settings-link';
    link.href = LOCAL_NETWORK_SETTINGS_URL;
    link.textContent = t('Open Privacy & Security settings');
    link.addEventListener('click', (e) => {
      e.preventDefault();
      open(LOCAL_NETWORK_SETTINGS_URL);
    });
    note.appendChild(link);
    line(t('{named, select, yes {Click Local Network there, then turn on {app}.} other {Click Local Network there, then turn on the app that started this server.}} {removable, select, yes {If it is on already, remove it from that list with the − button, then stop and start LAN access here so macOS asks again.} other {If it is on already, turn it off and on again.}}', advice));
    return note;
  }

  /**
   * Draw the tunnel: a row for each mode with its Start (or why it cannot)
   * and whether to open it whenever Juggler starts, the open one with its card
   * and its Stop. A build with no modes shows nothing.
   * @private
   * @param {TunnelState} tunnel
   */
  _showTunnel(tunnel) {
    this._tunnel = tunnel;
    const section = this._tunnelSection;
    const modes = tunnel.modes || [];
    section.hidden = modes.length === 0;
    const drawn = JSON.stringify([tunnel, this._busy, this.launch.wanOnLaunch]);
    if (drawn === this._tunnelDrawn) return;
    this._tunnelDrawn = drawn;

    const line = errorLine();
    showError(line, shownError(section));
    const warning = tunnelWarning();

    const running = tunnel.running;
    const rows = modes.map((m) => {
      const open = running?.mode === m.mode;
      const title = modeText(m, 'title') || m.mode;
      /** @type {HTMLElement|null} */
      let control = null;
      if (open) {
        control = this._actionButton(t('Stop {mode}', { mode: title }), 'stop', () => this._switchTunnel(''));
      } else if (!running) {
        if (m.available) {
          control = this._actionButton(modeText(m, 'startLabel') || t('Open'), 'start', () => this._switchTunnel(m.mode));
        } else {
          control = document.createElement('span');
          control.className = 'connectivity-note';
          control.textContent = modeText(m, 'unavailableHint');
        }
      }
      // One tunnel runs at a time, so one mode is saved to start: ticking one
      // unticks the others, and unticking it saves none.
      const atStart = launchCheckbox(this.launch.wanOnLaunch === m.mode, m.mode, (on) => {
        this.pending = this._saveLaunch({ wanOnLaunch: on ? m.mode : '' }, section);
      });
      const row = this._chrome.row(title, modeText(m, 'description'),
        /** @type {HTMLElement[]} */ ([control, atStart].filter(Boolean)), warning);
      if (open && running) {
        const addresses = document.createElement('div');
        addresses.className = 'connectivity-addresses';
        const relay = running.relay ? modeText(m, 'relayNote') : '';
        addresses.appendChild(this._addressCard(running, [tunnelNote(running)], { lan: false, extra: relay }));
        row.appendChild(addresses);
      }
      return row;
    });
    section.replaceChildren(line, ...rows);
  }

  /**
   * Turn LAN access on or off, and show the answer — or, if it failed, why,
   * with the switch put back to what is.
   * @private
   * @param {boolean} enabled
   * @returns {Promise<void>} Resolves once shown.
   */
  async _switchLAN(enabled) {
    if (this._busy) return;
    this._busy = true;
    if (this._lan) this._showLAN(this._lan);
    let lan = this._lan;
    let failure = '';
    try {
      lan = await this._api.setLAN(enabled);
    } catch (err) {
      failure = failureText(t('LAN access could not be switched.'), err);
    } finally {
      this._busy = false;
    }
    this._lanDrawn = '';
    if (lan) this._showLAN(lan);
    const line = /** @type {HTMLElement|null} */ (this._lanSection.querySelector('.connectivity-error'));
    if (line) showError(line, failure);
  }

  /**
   * Save whether the server is findable, and show the answer — or, if it
   * failed, why, with the checkbox put back to what is saved.
   * @private
   * @param {boolean} findable
   * @returns {Promise<void>} Resolves once shown.
   */
  async _switchFindable(findable) {
    if (this._busy) return;
    this._busy = true;
    if (this._lan) this._showLAN(this._lan);
    let lan = this._lan;
    let failure = '';
    try {
      lan = await this._api.setFindable(findable);
    } catch (err) {
      failure = failureText(t('Your choice could not be saved.'), err);
    } finally {
      this._busy = false;
    }
    this._lanDrawn = '';
    if (lan) this._showLAN(lan);
    const line = /** @type {HTMLElement|null} */ (this._lanSection.querySelector('.connectivity-error'));
    if (line) showError(line, failure);
  }

  /**
   * Open the tunnel in mode, or close it with '', and show the answer — or,
   * if it failed, why.
   * @private
   * @param {string} mode
   * @returns {Promise<void>} Resolves once shown.
   */
  async _switchTunnel(mode) {
    if (this._busy) return;
    this._busy = true;
    if (this._tunnel) this._showTunnel(this._tunnel);
    let tunnel = this._tunnel;
    let failure = '';
    try {
      tunnel = await this._api.setTunnel(mode);
    } catch (err) {
      failure = failureText(t('The tunnel could not be opened or closed.'), err);
    } finally {
      this._busy = false;
    }
    if (tunnel) this._showTunnel(tunnel);
    const line = /** @type {HTMLElement|null} */ (this._tunnelSection.querySelector('.connectivity-error'));
    if (line) showError(line, failure);
  }
}
