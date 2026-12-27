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
 * Ways in: how other devices reach this computer, one row each — LAN access,
 * a link from anywhere (the tunnel modes a build registered) and Tailscale —
 * with the address each is reached at first and the rest folded away:
 * LAN access's IP addresses under its name, its options, the other tunnel
 * modes, serve's command. Each address offers its QR on request, for a device
 * already paired to scan; a new device pairs under New devices instead.
 *
 * These draw rows only; ExposureView holds the state and makes the changes.
 * @module components/connectivity/ways-in
 */

import { t } from '../../../sdk/lib/i18n.js';
import {
  addressLine, button, commandLine, disclosure, errorLine, findableLabel, firewallNote, hostOf,
  launchCheckbox, noteLine, outLink, row, showError, specText, checkbox,
} from './parts.js';

/**
 * macOS's System Settings at Privacy & Security. Its Privacy_LocalNetwork
 * anchor goes no further: the pane has no anchor for Local Network, so the
 * note says to click it there.
 */
const LOCAL_NETWORK_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';

/**
 * The port `tailscale serve` is shown forwarding to when the server has its
 * usual one (machineserver DefaultPort).
 */
const USUAL_PORT = 3939;

/**
 * What every row here is drawn with.
 * @typedef {object} WaysContext
 * @property {import('./parts.js').OpenState} opened - What the viewer has opened.
 * @property {((url: string) => void)|null} open - Opens an address, if the page opens it itself.
 * @property {((url: string) => void)|null} openSettings - Opens a system settings URL, where the page can.
 * @property {boolean} busy - A switch is in flight, which holds every control.
 * @property {boolean} pairs - The viewer pairs devices, so an address's QR is for a device already paired.
 */

/**
 * What LAN access warns of.
 * @returns {string} The warning.
 */
export function lanWarning() {
  return t('Each device pairs once with a code before it can use Juggler here. LAN traffic is not encrypted: anyone who can watch this network can read it.');
}

/**
 * What a tunnel warns of.
 * @returns {string} The warning.
 */
function tunnelWarning() {
  return t('Anyone with the link reaches this computer’s pairing page. Each device pairs once with a code before it can use Juggler here.');
}

/**
 * One address with its QR on request. The QR is the session's, where the
 * machine server names this session there, with both links beside it; else
 * the address's own. Who scans it: a device already paired, where the viewer
 * pairs devices (a new one pairs under New devices); else anyone, as the note
 * says.
 * @param {import('./exposure-view.js').ExposureURL} address
 * @param {WaysContext} ctx
 * @param {{note?: string, lan: boolean, extra?: string}} kind - The interface to name, whether it is a LAN address, and a note it always shows.
 * @returns {HTMLElement} The line.
 */
export function addressWithQR(address, ctx, { note = '', lan, extra = '' }) {
  const page = address.session || address;
  /** @type {Node[]} */
  const beside = [];
  if (address.session) {
    beside.push(
      addressLine({ url: address.session.url, open: ctx.open, opened: ctx.opened, copyLabel: t('Copy link'), text: t('This session') }),
      addressLine({ url: address.url, open: ctx.open, opened: ctx.opened, text: t('All sessions on this machine') }),
    );
  }
  let caption;
  if (ctx.pairs) {
    caption = address.session
      ? t('Opens this session. A device that isn’t paired gets the pairing page instead.')
      : t('Opens Juggler. A device that isn’t paired gets the pairing page instead.');
  } else if (lan) {
    caption = address.session
      ? t('Scan with a phone on the same network to open this session, or open either address on another device.')
      : t('Scan with a phone on the same network, or open the address on another device.');
  } else {
    caption = address.session
      ? t('Scan with a phone to open this session, or open either link on any device.')
      : t('Scan with a phone, or open the link on any device.');
  }
  beside.push(noteLine(caption));
  if (extra) beside.push(noteLine(extra));
  return addressLine({
    url: address.url,
    text: lan ? hostOf(address.url) || address.url : address.url,
    note,
    open: ctx.open,
    opened: ctx.opened,
    qr: page.qr ? { svg: page.qr, label: ctx.pairs ? t('Scan with a paired device') : '', beside } : null,
  });
}

/**
 * LAN access's addresses in the order a device should try them: the server's
 * .local name, which keeps working when the IP address changes, then its IP
 * addresses, each naming its interface. With no name, the IP addresses lead,
 * with no interface to tell them from one.
 * @param {import('./exposure-view.js').ExposureURL[]} urls
 * @returns {{lead: import('./exposure-view.js').ExposureURL[], fallback: import('./exposure-view.js').ExposureURL[]}} Them.
 */
function lanOrder(urls) {
  const names = urls.filter((u) => u.name);
  const ips = urls.filter((u) => !u.name);
  if (names.length === 0) return { lead: ips.map((u) => ({ ...u, interface: '' })), fallback: [] };
  return { lead: names, fallback: ips };
}

/**
 * LAN access's addresses as lines: the lead ones, then the rest folded away
 * under "If the name doesn't open".
 * @param {import('./exposure-view.js').ExposureURL[]} urls
 * @param {WaysContext} ctx
 * @returns {Node[]} The lines.
 */
function lanAddresses(urls, ctx) {
  if (urls.length === 0) return [noteLine(t('This machine has no address on a network right now.'))];
  const { lead, fallback } = lanOrder(urls);
  const line = (/** @type {import('./exposure-view.js').ExposureURL} */ u) => addressWithQR(u, ctx, { note: u.interface || '', lan: true });
  /** @type {Node[]} */
  const lines = lead.map(line);
  if (fallback.length) {
    lines.push(disclosure(ctx.opened, 'lan-fallback',
      t('{count, plural, one {If the name doesn’t open: # more address} other {If the name doesn’t open: # more addresses}}', { count: fallback.length }),
      fallback.map(line)));
  }
  return lines;
}

/**
 * Why other computers will not find this one, and what to do about it. One
 * macOS keeps off the local network names the app to allow there and links
 * to Privacy & Security, one click from the setting, where the page can open
 * it (the desktop app), or else says where the setting is.
 * @param {import('./exposure-view.js').NotAnnounced} why
 * @param {((url: string) => void)|null} openSettings
 * @returns {HTMLElement} The note.
 */
function notAnnouncedNote(why, openSettings) {
  const note = document.createElement('div');
  note.className = 'connectivity-notice connectivity-not-announced';
  const line = (/** @type {string} */ text) => { note.append(noteLine(text, '')); };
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
  if (!openSettings) {
    line(t('To allow it, {named, select, yes {turn on {app}} other {turn on the app that started this server}} in System Settings → Privacy & Security → Local Network. {removable, select, yes {If it is on already, remove it from that list with the − button, then stop and start LAN access here so macOS asks again.} other {If it is on already, turn it off and on again.}}', advice));
    return note;
  }
  const link = document.createElement('a');
  link.className = 'connectivity-link connectivity-settings-link';
  link.href = LOCAL_NETWORK_SETTINGS_URL;
  link.textContent = t('Open Privacy & Security settings');
  link.addEventListener('click', (e) => {
    e.preventDefault();
    openSettings(LOCAL_NETWORK_SETTINGS_URL);
  });
  note.append(link);
  line(t('{named, select, yes {Click Local Network there, then turn on {app}.} other {Click Local Network there, then turn on the app that started this server.}} {removable, select, yes {If it is on already, remove it from that list with the − button, then stop and start LAN access here so macOS asks again.} other {If it is on already, turn it off and on again.}}', advice));
  return note;
}

/**
 * LAN access's row: Start or Stop, the address to open first with the rest
 * folded under it, and its options folded away with what they are set to in
 * the summary — start whenever Juggler starts, findable — beside whether the
 * server announces itself and what LAN traffic exposes. What stops other
 * devices finding it is said in the open; a Linux firewall's advice, which
 * applies whether or not one is blocking, is folded away.
 * @param {import('./exposure-view.js').LANState} lan
 * @param {WaysContext} ctx
 * @param {object} on
 * @param {boolean} on.atStart - LAN access is saved to start whenever Juggler starts.
 * @param {string} on.error - The error to show.
 * @param {(enabled: boolean) => void} on.switchLAN
 * @param {(findable: boolean) => void} on.switchFindable
 * @param {(atStart: boolean) => void} on.saveAtStart
 * @returns {HTMLElement} The row.
 */
export function lanRow(lan, ctx, on) {
  const control = button(lan.enabled ? t('Stop LAN access') : t('Start LAN access'),
    () => on.switchLAN(!lan.enabled), lan.enabled ? 'secondary' : 'primary');
  control.disabled = ctx.busy;
  const line = errorLine();
  showError(line, on.error);

  /** @type {Node[]} */
  const options = [launchCheckbox(on.atStart, '', on.saveAtStart)];
  const findable = lan.findable;
  if (findable) {
    const box = checkbox(findableLabel(findable, ctx.open), findable.enabled, on.switchFindable, 'connectivity-findable');
    /** @type {HTMLInputElement} */ (box.querySelector('input')).disabled = ctx.busy;
    options.push(box, noteLine(specText(findable, 'description'), 'connectivity-note connectivity-findable-note'));
  }
  const hasAddress = lan.enabled && lan.urls.length > 0;
  if (hasAddress && lan.announced) {
    // The server announces itself on the network while LAN access is on
    // (machineserver startAdvertising), once an announcement has left the
    // machine.
    options.push(noteLine(t('This computer also announces itself on the network, so Juggler on other computers can find it under Change server.')));
  }
  options.push(noteLine(lanWarning()));
  const findableHost = findable?.pageURL ? hostOf(findable.pageURL) : '';
  const optionsSummary = t('Options: {atStart, select, yes {starts with Juggler} other {off when Juggler starts}}{findable, select, yes { · findable on {host}} no { · not findable} other {}}', {
    atStart: on.atStart ? 'yes' : 'no',
    findable: findable ? (findable.enabled ? 'yes' : 'no') : 'none',
    host: findableHost || t('the web'),
  });

  /** @type {(Node|null|false)[]} */
  const body = [line];
  if (lan.enabled) body.push(...lanAddresses(lan.urls, ctx));
  if (hasAddress && !lan.announced && lan.notAnnounced) body.push(notAnnouncedNote(lan.notAnnounced, ctx.openSettings));
  if (hasAddress && lan.firewall) {
    body.push(disclosure(ctx.opened, 'lan-firewall', t('If other devices can’t connect'), [firewallNote(lan.firewall.port)]));
  }
  body.push(disclosure(ctx.opened, 'lan-options', optionsSummary, options));

  return row({
    key: 'lan',
    state: lan.enabled ? 'on' : 'off',
    title: t('LAN access'),
    tags: lan.enabled ? [{ text: t('Not encrypted'), tone: 'warning', title: lanWarning() }] : [],
    status: t('Lets phones, tablets and other computers on this network use Juggler here.'),
    controls: [control],
    body,
  });
}

/**
 * A tunnel mode's copy, as the server wrote it (specText).
 * @param {import('./exposure-view.js').TunnelMode} mode
 * @param {'title'|'description'|'startLabel'|'relayNote'|'unavailableHint'} field
 * @returns {string} The text ('' when the mode has none).
 */
export function modeText(mode, field) {
  return specText(mode, field);
}

/**
 * The tunnel's row: a link from anywhere. Closed, it starts the first mode
 * that can, and folds away the others — each with what it does, its Start
 * (or why it cannot) and whether it opens whenever Juggler starts. Open, it
 * is that mode's, with the link and its QR, whether it is relayed, and Stop;
 * the others wait until it stops. None in a build with no modes.
 * @param {import('./exposure-view.js').TunnelState} tunnel
 * @param {WaysContext} ctx
 * @param {object} on
 * @param {string} on.atStart - The mode saved to open whenever Juggler starts ('' for none).
 * @param {string} on.error - The error to show.
 * @param {(mode: string) => void} on.switchTunnel - Opens mode, or with '' closes it.
 * @param {(mode: string) => void} on.saveAtStart - Saves the mode to open at start ('' for none).
 * @returns {HTMLElement|null} The row.
 */
export function tunnelRow(tunnel, ctx, on) {
  const modes = tunnel.modes || [];
  if (modes.length === 0) return null;
  const running = tunnel.running;
  const openMode = running ? modes.find((m) => m.mode === running.mode) || null : null;
  const lead = openMode ? null : modes.find((m) => m.available) || null;
  const start = (/** @type {import('./exposure-view.js').TunnelMode} */ m) => {
    const b = button(modeText(m, 'startLabel') || t('Open'), () => on.switchTunnel(m.mode), m === lead ? 'secondary' : 'ghost');
    b.disabled = ctx.busy;
    return b;
  };
  const line = errorLine();
  showError(line, on.error);

  // Each mode, with what it does and whether it opens whenever Juggler
  // starts; one tunnel runs at a time, so ticking one unticks the others.
  const blocks = modes.map((m) => {
    const block = document.createElement('div');
    block.className = 'connectivity-mode';
    block.dataset.mode = m.mode;
    const title = noteLine(modeText(m, 'title') || m.mode, 'connectivity-mode-title');
    block.append(title, noteLine(modeText(m, 'description')));
    if (!m.available) block.append(noteLine(modeText(m, 'unavailableHint'), 'connectivity-note connectivity-unavailable'));
    else if (!running && m !== lead) block.append(start(m));
    block.append(launchCheckbox(on.atStart === m.mode, m.mode, (checked) => on.saveAtStart(checked ? m.mode : '')));
    return block;
  });
  const more = disclosure(ctx.opened, 'tunnel-more',
    running ? t('Options') : (modes.length > 1 ? t('Other links and options') : t('Options')),
    [...blocks, noteLine(tunnelWarning())]);

  if (running && openMode) {
    const title = modeText(openMode, 'title') || openMode.mode;
    const stop = button(t('Stop {mode}', { mode: title }), () => on.switchTunnel(''), 'secondary');
    stop.disabled = ctx.busy;
    const relay = running.relay ? modeText(openMode, 'relayNote') : '';
    return row({
      key: 'tunnel',
      state: 'on',
      title,
      status: relay || t('A link that works from anywhere.'),
      controls: [stop],
      body: [line, addressWithQR(running, ctx, { lan: false }), more],
    });
  }
  const saved = modes.find((m) => m.mode === on.atStart);
  const status = saved
    ? t('Off. {mode} opens whenever Juggler starts.', { mode: modeText(saved, 'title') || saved.mode })
    : t('Off. A link opens Juggler here from any network.');
  return row({
    key: 'tunnel',
    state: 'off',
    title: t('A link from anywhere'),
    status,
    controls: [lead ? start(lead) : null],
    body: [line, lead || !modes[0] ? null : noteLine(modeText(modes[0], 'unavailableHint'), 'connectivity-note connectivity-unavailable'), more],
  });
}

/**
 * What a running serve has printed, its links followable: on a tailnet
 * where serve is not yet enabled, the one that enables it.
 * @param {string} text
 * @param {((url: string) => void)|null} open
 * @returns {HTMLElement} The output.
 */
function serveOutput(text, open) {
  const said = document.createElement('code');
  said.className = 'connectivity-command connectivity-serve-output';
  let at = 0;
  for (const m of text.matchAll(/https:\/\/\S+/g)) {
    const start = m.index ?? 0;
    said.append(text.slice(at, start), outLink(m[0], m[0], open));
    at = start + m[0].length;
  }
  said.append(text.slice(at));
  return said;
}

/**
 * This machine's Tailscale as a way in: the address serve publishes this
 * server at, with its QR; or Publish, which runs serve, with the command
 * folded away; or why it is no way in yet. None while it is not installed.
 * Whether the owner's own devices come in without pairing is said under Who
 * can connect.
 * @param {import('./exposure-view.js').TailscaleState} ts
 * @param {WaysContext} ctx
 * @param {object} on
 * @param {boolean} on.accessBusy - A change to who can connect is in flight.
 * @param {string} on.error - The error to show.
 * @param {(() => void)|null} on.runServe - Runs serve, where the viewer may.
 * @returns {HTMLElement|null} The row.
 */
export function tailscaleRow(ts, ctx, on) {
  if (!ts.installed) return null;
  const line = errorLine();
  showError(line, on.error);
  if (!ts.running || !ts.login) {
    return row({
      key: 'tailscale',
      state: 'off',
      title: t('Tailscale'),
      status: !ts.running
        ? t('Tailscale is installed but not running here. Start it to let your own devices connect without pairing.')
        : t('This computer is in Tailscale under a tag, not a person’s login, so devices that come through Tailscale pair like any other.'),
      body: [line],
    });
  }
  if (ts.serving) {
    return row({
      key: 'tailscale',
      state: 'on',
      title: t('Tailscale'),
      status: t('Published on your tailnet.'),
      body: [line, addressLine({
        url: ts.serving,
        open: ctx.open,
        opened: ctx.opened,
        qr: ts.servingQR ? { svg: ts.servingQR, label: '', beside: [noteLine(t('Scan with a phone signed in to Tailscale as {login}.', { login: ts.login }))] } : null,
      })],
    });
  }
  const run = on.runServe;
  const publish = run ? button(t('Publish'), run, 'secondary') : null;
  if (publish) publish.disabled = on.accessBusy || !!ts.servePending;
  /** @type {Node[]} */
  const command = [
    noteLine(t('Publish this server on your tailnet with tailscale serve, and your own devices signed in to Tailscale as {login} can connect at {address} without pairing.', { login: ts.login, address: `https://${ts.name}` })),
    commandLine(ts.command),
  ];
  if (ts.port !== USUAL_PORT) {
    command.push(noteLine(t('This server is on port {port}, not {usual}. Serve forwards to the port in the command, so run it again if the server starts on another port.', { port: String(ts.port), usual: String(USUAL_PORT) })));
  }
  /** @type {Node[]} */
  const said = [];
  if (ts.servePending) {
    said.push(noteLine(t('tailscale serve is still running. If it gives a link, open it to finish; this updates by itself once serve is done.')));
    if (ts.serveOutput) said.push(noteLine(t('Tailscale is waiting. It said:')), serveOutput(ts.serveOutput, ctx.open));
  } else if (ts.serveError) {
    said.push(noteLine(t('tailscale serve failed: {error}', { error: ts.serveError }), 'connectivity-error-text connectivity-serve-error'));
  }
  return row({
    key: 'tailscale',
    state: 'warning',
    title: t('Tailscale'),
    status: t('Running, but not publishing this server.'),
    controls: [publish],
    body: [line, ...said, disclosure(ctx.opened, 'tailscale-command', t('What Publish runs'), command)],
  });
}

/**
 * LAN access as a viewer off this machine that came in by it sees it, to
 * read only: its addresses, nothing to switch.
 * @param {{enabled: boolean, urls: import('./exposure-view.js').ExposureURL[]}} lan
 * @param {WaysContext} ctx
 * @returns {HTMLElement} The row.
 */
export function readOnlyLANRow(lan, ctx) {
  return row({
    key: 'lan',
    state: 'on',
    title: t('LAN access'),
    tags: [{ text: t('Not encrypted'), tone: 'warning', title: lanWarning() }],
    status: t('This server’s addresses on its network, for another device on the same network to join this session.'),
    body: lanAddresses(lan.urls, ctx),
  });
}

/**
 * The tunnel a viewer off this machine came in by, to read only.
 * @param {{mode: import('./exposure-view.js').TunnelMode, running: NonNullable<import('./exposure-view.js').TunnelState['running']>}} tunnel
 * @param {WaysContext} ctx
 * @returns {HTMLElement} The row.
 */
export function readOnlyTunnelRow({ mode, running }, ctx) {
  return row({
    key: 'tunnel',
    state: 'on',
    title: modeText(mode, 'title') || mode.mode,
    status: t('The link this window came in by, for another device to join this session.'),
    body: [addressWithQR(running, ctx, { lan: false, extra: running.relay ? modeText(mode, 'relayNote') : '' })],
  });
}
