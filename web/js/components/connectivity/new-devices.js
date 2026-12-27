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
 * New devices: how a device that has never been here gets in, one row each —
 * the pairing password, a one-time code (the one place a device is paired
 * from), asking to connect, and, on this machine while LAN access is on,
 * letting anyone on this network in without pairing, which asks first. The
 * password's panels and the door's confirmation are inline, made once when
 * opened so a redraw keeps what was typed.
 *
 * These draw rows and panels only; ExposureView holds the state and makes
 * the changes.
 * @module components/connectivity/new-devices
 */

import { t, formatDate, formatList } from '../../../sdk/lib/i18n.js';
import { createCopyButton } from '../../../sdk/lib/copy-button.js';
import { createMenuSelect } from '../menu-select.js';
import {
  actionRow, addressLine, button, checkbox, errorLine, hostOf, noteLine, originOf, qrPanel, renameForm, row, showError,
} from './parts.js';

/**
 * The shortest pairing password the server takes, in characters
 * (machineserver passwordMinLength).
 */
const PASSWORD_MIN_LENGTH = 8;

/**
 * Whether a minted code has expired.
 * @param {import('./exposure-view.js').MintedCode} minted
 * @returns {boolean} It no longer pairs anything.
 */
export function expired(minted) {
  return Date.parse(minted.expiresAt) <= Date.now();
}

/**
 * The link a code's QR holds. For a viewer on this machine, the one chosen,
 * else the first address another device can reach (the server's .local name,
 * then its IP addresses, then the tunnel), or none while every way in is
 * closed; for one off it, the link at the address it came by — this page's
 * own, or the tunnel's when the page came through it.
 * @param {import('./exposure-view.js').MintedCode} minted
 * @param {string} chosen - The origin chosen, or '' for the first.
 * @param {boolean} local - The viewer is on this machine.
 * @returns {import('./exposure-view.js').PairingLink|null} The link, or null for none.
 */
export function pairingLinkFor(minted, chosen, local) {
  const links = minted.links || [];
  if (local) return (chosen && links.find((l) => originOf(l.url) === chosen)) || links[0] || null;
  const own = globalThis.location?.origin || '';
  return links.find((l) => originOf(l.url) === own) || (own ? { url: `${own}${minted.path}`, via: '' } : links[0] || null);
}

/**
 * How the QR chooser names a link: its host, with the interface an IP
 * address is on.
 * @param {import('./exposure-view.js').PairingLink} link
 * @returns {string} The name.
 */
function linkName(link) {
  const host = hostOf(link.url);
  return link.interface && !link.name ? t('{address} on {interface}', { address: host, interface: link.interface }) : host;
}

/**
 * The pairing password's row: whether one is set, with Set…, or Change… and
 * Remove; what the limits on guessing have done (paused, with Turn it back
 * on; the wrong tries in the last hour); and, while one is open, the panel
 * setting, changing or removing it.
 * @param {import('./exposure-view.js').PasswordStatus} pw
 * @param {object} ctx
 * @param {boolean} ctx.busy - A change to who can connect is in flight.
 * @param {import('./exposure-view.js').PasswordEdit|null} ctx.edit - The panel open, if one is.
 * @param {boolean} ctx.canClear - The viewer may remove it.
 * @param {string} ctx.error - The error to show.
 * @param {object} on
 * @param {(mode: 'set'|'change'|'remove') => void} on.edit - Opens a panel.
 * @param {(() => void)|null} on.resume - Turns password pairing back on.
 * @returns {HTMLElement} The row.
 */
export function passwordRow(pw, ctx, on) {
  /** @type {HTMLButtonElement[]} */
  const controls = [];
  let status;
  /** @type {import('./parts.js').RowState} */
  let state = 'off';
  if (pw.broken) {
    status = t('The file that keeps the pairing password, pairing.json, can’t be read, so password pairing is off. Fix or delete the file, then set the password again.');
    state = 'warning';
  } else if (!pw.set) {
    status = t('Not set. With a pairing password, a device that knows it pairs without a code or anyone letting it in.');
    controls.push(button(t('Set…'), () => on.edit('set')));
  } else {
    const date = pw.setAt ? formatDate(new Date(pw.setAt), { dateStyle: 'medium' }) : '';
    status = t('Set{date, select, none {} other { on {date}}}. A device that knows it pairs without a code or anyone letting it in.', { date: date || 'none' });
    state = pw.paused ? 'warning' : 'on';
    controls.push(button(t('Change…'), () => on.edit('change')));
    if (ctx.canClear) controls.push(button(t('Remove'), () => on.edit('remove'), 'danger-quiet'));
  }
  for (const c of controls) c.disabled = ctx.busy || !!ctx.edit;
  const line = errorLine();
  showError(line, ctx.error);
  /** @type {Node[]} */
  const body = [line];
  if (pw.paused) {
    const paused = noteLine(t('Password pairing paused after {count, plural, one {# wrong try} other {# wrong tries}}{from, select, none {} other { (most from {from})}}.', {
      count: pw.tries || 0, from: pw.from || 'none',
    }), 'connectivity-notice connectivity-password-paused');
    if (on.resume) {
      const resume = button(t('Turn it back on'), on.resume);
      resume.disabled = ctx.busy;
      paused.append(' ', resume);
    }
    body.push(paused);
  }
  if (!pw.paused && (pw.triesLastHour ?? 0) > 0) {
    body.push(noteLine(t('{count, plural, one {# wrong password} other {# wrong passwords}} in the last hour', { count: pw.triesLastHour || 0 }), 'connectivity-warning-text'));
  }
  if (ctx.edit) {
    for (const el of ctx.edit.panel.querySelectorAll('button, input')) /** @type {HTMLButtonElement|HTMLInputElement} */ (el).disabled = ctx.busy;
    body.push(ctx.edit.panel);
  }
  return row({ key: 'password', state, title: t('Pairing password'), status, controls, body });
}

/**
 * The panel that sets, changes or removes the pairing password. Set and
 * Change are filled with a suggested password, to keep or type over; Change
 * and Remove offer to remove the devices paired with the old one, unticked.
 * A password shorter than the server takes is refused here.
 * @param {'set'|'change'|'remove'} mode
 * @param {import('./exposure-view.js').PasswordStatus} pw
 * @param {import('./exposure-view.js').AccessApi} access
 * @param {object} on
 * @param {() => void} on.close - Cancel.
 * @param {(change: () => Promise<unknown>) => void} on.submit - Makes the change.
 * @returns {import('./exposure-view.js').PasswordEdit} The panel.
 */
export function passwordPanel(mode, pw, access, on) {
  const panel = document.createElement('form');
  panel.className = 'connectivity-panel connectivity-password-panel';
  const error = errorLine();
  /** @type {HTMLInputElement|null} */
  let removeOld = null;
  const old = pw.pairedDevices || 0;
  /** @type {Node[]} */
  const parts = [];
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = `btn btn-sm ${mode === 'remove' ? 'btn-danger' : 'btn-primary'}`;
  if (mode === 'remove') {
    submit.textContent = t('Remove password');
    parts.push(noteLine(t('Devices already paired keep their access unless you remove them too.')));
    panel.addEventListener('submit', (event) => {
      event.preventDefault();
      const clear = access.clearPassword;
      if (clear) on.submit(() => clear(!!removeOld?.checked));
    });
  } else {
    submit.textContent = t('Save password');
    const field = document.createElement('div');
    field.className = 'connectivity-actions';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'field-input field-input-sm connectivity-password-input';
    input.autocomplete = 'new-password';
    input.spellcheck = false;
    input.autocapitalize = 'off';
    input.setAttribute('aria-label', t('Pairing password'));
    const suggest = access.suggestPassword;
    // A suggestion that arrives after the owner has typed leaves what they
    // typed alone.
    const fill = () => {
      if (!suggest) return;
      const before = input.value;
      void suggest().then((words) => { if (input.value === before) input.value = words; }, () => {});
    };
    field.append(input);
    if (suggest) field.append(button(t('Suggest another'), fill));
    parts.push(field, noteLine(t('Use a password you don’t use anywhere else: on a plain-HTTP network someone who can change traffic could capture it as it is typed.')));
    panel.addEventListener('submit', (event) => {
      event.preventDefault();
      const password = input.value;
      if ([...password].length < PASSWORD_MIN_LENGTH) {
        showError(error, t('A pairing password needs at least {count} characters.', { count: PASSWORD_MIN_LENGTH }));
        return;
      }
      const set = access.setPassword;
      if (set) on.submit(() => set(password, !!removeOld?.checked));
    });
    fill();
  }
  if (mode !== 'set' && old > 0) {
    const label = checkbox(t('{count, plural, one {Also remove the device paired with the old password} other {Also remove the # devices paired with the old password}}', { count: old }), false, () => {});
    removeOld = /** @type {HTMLInputElement} */ (label.querySelector('input'));
    parts.push(label);
  }
  panel.append(...parts, error, actionRow(submit, button(t('Cancel'), on.close, 'ghost')));
  return { mode, panel, error };
}

/**
 * The one-time code's row: Pair a device, and under it the slot its pairing
 * is drawn in.
 * @param {object} ctx
 * @param {boolean} ctx.local - The viewer is on this machine.
 * @param {boolean} ctx.passwordSet - A pairing password is set.
 * @param {boolean} ctx.busy - A change to who can connect is in flight.
 * @param {HTMLElement} ctx.slot - Where the pairing is drawn.
 * @param {() => void} onPair - Makes a code.
 * @returns {HTMLElement} The row.
 */
export function codeRow({ local, passwordSet, busy, slot }, onPair) {
  const pair = button(t('Pair a device'), onPair, 'primary');
  pair.disabled = busy;
  let status;
  if (!local) status = t('Makes a code that pairs another device with this computer, once.');
  else if (passwordSet) status = t('For a guest, without telling them the password. Works once.');
  else status = t('Pairs one device, once. It scans a QR code or types the code.');
  return row({ key: 'code', state: 'on', title: t('One-time code'), status, controls: [pair], body: [slot] });
}

/**
 * Asking to connect, as a row: what a device with no other way in does, and
 * where its request shows.
 * @returns {HTMLElement} The row.
 */
export function askingRow() {
  return row({
    key: 'asking',
    state: 'on',
    title: t('Asking to connect'),
    status: t('A device without a code asks from its pairing page. Its request shows at the top of Connectivity, to let in by the number it shows.'),
  });
}

/**
 * Letting devices on this network in without pairing, as a row: shut, with
 * Allow…, which asks first; being asked, with the confirmation under it; or
 * open, marked as the risk it is, with Stop.
 * @param {import('./exposure-view.js').LANState} lan
 * @param {object} ctx
 * @param {boolean} ctx.busy - A switch is in flight.
 * @param {import('./exposure-view.js').DoorAsk|null} ctx.ask - The confirmation, while asked.
 * @param {string} ctx.error - The error to show.
 * @param {object} on
 * @param {() => void} on.ask - Asks to open it.
 * @param {() => void} on.shut - Shuts it.
 * @returns {HTMLElement} The row.
 */
export function doorRow(lan, ctx, on) {
  const open = !!lan.open;
  const control = open ? button(t('Stop'), on.shut) : button(t('Allow…'), on.ask);
  control.disabled = ctx.busy || !!ctx.ask;
  const line = errorLine();
  showError(line, ctx.error);
  /** @type {Node[]} */
  const body = [line];
  if (ctx.ask) {
    for (const b of ctx.ask.panel.querySelectorAll('button')) /** @type {HTMLButtonElement} */ (b).disabled = ctx.busy;
    body.push(ctx.ask.panel);
  }
  return row({
    key: 'door',
    state: open ? 'danger' : 'off',
    title: t('Without pairing'),
    tags: open ? [{ text: t('On'), tone: 'danger' }] : [],
    status: open
      ? t('Anyone on this network can use Juggler as you, until LAN access stops or the server does.')
      : t('Let devices on this network in without pairing'),
    controls: [control],
    body,
  });
}

/**
 * The confirmation that opens LAN access to anyone on this network: what
 * that lets them do, where to do it, and Cancel or Let them in, which alone
 * opens it.
 * @param {import('./exposure-view.js').LANState} lan
 * @param {object} on
 * @param {() => void} on.cancel
 * @param {() => void} on.confirm
 * @returns {import('./exposure-view.js').DoorAsk} The confirmation.
 */
export function doorAskPanel(lan, on) {
  const panel = document.createElement('div');
  panel.className = 'connectivity-panel connectivity-door-ask';
  panel.setAttribute('role', 'group');
  const title = noteLine(t('Let anyone on this network use Juggler as you?'), 'connectivity-door-ask-title');
  title.id = `connectivity-door-ask-${Math.random().toString(36).slice(2)}`;
  panel.setAttribute('aria-labelledby', title.id);
  const networks = lan.networks || [];
  const error = errorLine();
  panel.append(
    title,
    noteLine(t('Any device on {network, select, none {this network} other {{network}}} will be able to open your sessions and run commands on this computer as you, without pairing. That includes reading and changing your files, and seeing the API keys and other secrets your account can read. LAN access is plain HTTP, so anyone on the network can also read what your sessions show.', {
      network: networks.length ? formatList(networks, { type: 'disjunction' }) : 'none',
    })),
    noteLine(t('Do this only on a network where you trust every device: your home network, not a café, office or hotel. It turns itself off when the server stops or LAN access is switched off.')),
    error,
    actionRow(button(t('Cancel'), on.cancel, 'ghost'), button(t('Let them in'), on.confirm, 'danger')),
  );
  return { panel, error };
}

/**
 * A pairing code as a person reads it off the screen: under its label, in
 * large monospace, with a button copying it.
 * @param {import('./exposure-view.js').MintedCode} minted
 * @returns {HTMLElement} The code.
 */
function pairingCode(minted) {
  const block = document.createElement('div');
  block.className = 'connectivity-code';
  const label = noteLine(t('Pairing code'), 'caps-label connectivity-code-label');
  const line = document.createElement('div');
  line.className = 'connectivity-address-row';
  const code = document.createElement('span');
  code.className = 'connectivity-code-text';
  code.textContent = minted.display;
  line.append(code, createCopyButton(minted.display, 'connectivity-address-copy', t('Copy code')));
  block.append(label, line);
  return block;
}

/**
 * What a pairing panel is drawn with.
 * @typedef {object} PairContext
 * @property {boolean} local - The viewer is on this machine.
 * @property {boolean} session - A device it pairs goes on to this session, not the sessions page.
 * @property {((url: string) => void)|null} open - Opens an address, if the page opens it itself.
 * @property {import('./parts.js').OpenState} opened - What the viewer has opened.
 * @property {boolean} canRename - The viewer may rename the device it paired.
 */

/**
 * What a pairing panel's buttons do.
 * @typedef {object} PairActions
 * @property {() => void} close - Cancel, Done or Close.
 * @property {() => void} again - Try again, Make a new code, Pair another.
 * @property {(origin: string) => void} choose - Shows the code's link at another address.
 * @property {() => void} startRename - Rename.
 * @property {() => void} cancelRename - Cancels the rename.
 * @property {(name: string) => void} rename - Names the paired device.
 */

/**
 * A pairing as its slot shows it: making the code; why it could not be made;
 * the code's QR, for the new device to scan, with the code to type, its link
 * to copy and, where the viewer has a choice of addresses, which one the QR
 * opens; that it expired; or, once a device has paired, its name, with Rename
 * and Pair another.
 * @param {import('./exposure-view.js').Pairing} pairing
 * @param {PairContext} ctx
 * @param {PairActions} on
 * @returns {HTMLElement} The panel.
 */
export function pairPanel(pairing, ctx, on) {
  const panel = document.createElement('div');
  panel.className = 'connectivity-panel connectivity-pair';
  if (pairing.error) {
    const line = errorLine();
    showError(line, pairing.error);
    panel.append(line, actionRow(button(t('Try again'), on.again), button(t('Close'), on.close, 'ghost')));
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
    /** @type {HTMLElement[]} */
    const actions = [];
    if (pairing.renaming && ctx.canRename) {
      panel.append(renameForm(paired.name, on.rename, on.cancelRename));
    } else {
      panel.append(noteLine(t('Paired: {name}', { name: paired.name }), 'connectivity-paired'));
      panel.append(noteLine(ctx.session
        ? t('It has this session open now, and can come straight in next time.')
        : t('It has Juggler open now, and can come straight in next time.')));
      if (ctx.canRename) actions.push(button(t('Rename'), on.startRename));
    }
    panel.append(actionRow(...actions, button(t('Pair another'), on.again), button(t('Done'), on.close, 'ghost')));
    return panel;
  }
  if (expired(minted)) {
    panel.append(noteLine(t('This code has expired.')), actionRow(button(t('Make a new code'), on.again), button(t('Close'), on.close, 'ghost')));
    return panel;
  }
  const link = pairingLinkFor(minted, pairing.chosen || '', ctx.local);
  const until = formatDate(new Date(minted.expiresAt), { timeStyle: 'short' });
  /** @type {Node[]} */
  const beside = [pairingCode(minted)];
  if (link) {
    beside.push(noteLine(ctx.session
      ? t('Pairs it and opens this session on it. Works once, until {time}.', { time: until })
      : t('Pairs it and opens Juggler on it. Works once, until {time}.', { time: until })));
    beside.push(addressLine({ url: link.url, open: ctx.open, opened: ctx.opened, copyLabel: t('Copy link') }));
    const links = minted.links || [];
    if (ctx.local && links.length > 1) beside.push(linkChooser(links, link, on.choose));
    beside.push(noteLine(t('No camera? Open the link on it, or type the code on the page it shows.')));
  } else {
    beside.push(noteLine(t('No other device can reach this computer yet. Start LAN access or a tunnel, or use Tailscale, then type the code on the pairing page its address opens. It works once, until {time}.', { time: until })));
  }
  beside.push(actionRow(button(t('Cancel'), on.close, 'ghost')));
  if (link?.qr) {
    panel.append(qrPanel(link.qr, t('Scan with the new device'), beside));
  } else {
    panel.append(...beside);
  }
  return panel;
}

/**
 * Which address a code's QR opens, chosen from every one the code is reached
 * at: the server's name first, for a device that cannot open it to be shown
 * an IP address instead.
 * @param {import('./exposure-view.js').PairingLink[]} links
 * @param {import('./exposure-view.js').PairingLink} shown
 * @param {(origin: string) => void} choose
 * @returns {HTMLElement} The chooser, with its label.
 */
function linkChooser(links, shown, choose) {
  const picker = createMenuSelect({ className: 'connectivity-link-choice', label: t('Address the QR code opens'), onChoose: choose });
  picker.set(links.map((l) => ({ value: originOf(l.url), label: linkName(l) })), originOf(shown.url));
  const wrap = document.createElement('div');
  wrap.className = 'connectivity-actions';
  wrap.append(noteLine(t('QR code opens'), 'connectivity-note'), picker.element);
  return wrap;
}
