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
 * Who can connect, for a viewer on this machine: everyone who gets in, in one
 * card — the devices let in without pairing while LAN access lets anyone on
 * this network in (marked as the risk they are), the paired devices, the most
 * recently seen first with the rest folded away, those stranded at an address
 * this computer no longer has folded away with Remove stranded devices, and
 * the owner's own Tailscale devices, with the switch that lets them in folded
 * under Change. Remove all, which asks twice, closes the card.
 *
 * This draws only; ExposureView holds the state and makes the changes.
 * @module components/connectivity/who-can-connect
 */

import { t } from '../../../sdk/lib/i18n.js';
import { formatTimeAgo } from '../../utils/format.js';
import {
  button, checkbox, disclosure, errorLine, expiryText, factsLine, joinedText, lastSeenText, noteLine, outLink,
  renameForm, showError, strandedText, subhead,
} from './parts.js';

/** Where a device is removed from a tailnet. */
const TAILSCALE_ADMIN_URL = 'https://login.tailscale.com/admin/machines';

/** How many paired devices show before the rest are folded away. */
const DEVICES_SHOWN = 5;

/**
 * What the card is drawn from.
 * @typedef {object} WhoModel
 * @property {import('./exposure-view.js').PairedDevice[]} devices - The paired devices.
 * @property {import('./exposure-view.js').OpenCaller[]|null} letIn - Those let in without pairing, while LAN access lets anyone in; null while it does not.
 * @property {import('./exposure-view.js').TailscaleState|null} tailscale - This machine's Tailscale, as last read.
 * @property {boolean} passwordSet - A pairing password is set.
 * @property {string} renaming - The device whose name is being edited, or ''.
 * @property {boolean} confirmRemoveAll - Remove all was clicked once.
 * @property {boolean} busy - A change is in flight.
 * @property {string} error - The error to show.
 * @property {import('./parts.js').OpenState} opened - What the viewer has opened.
 * @property {((url: string) => void)|null} open - Opens an address, if the page opens it itself.
 */

/**
 * What the card's buttons do; a missing one is not offered.
 * @typedef {object} WhoActions
 * @property {((address: string) => void)|null} putOut - Ends a device let in without pairing.
 * @property {((id: string, name: string) => void)|null} rename - Saves a device's new name.
 * @property {(id: string) => void} startRename - Opens a device's name to edit.
 * @property {() => void} cancelRename - Cancels the rename.
 * @property {((id: string) => void)|null} remove - Removes one device.
 * @property {(() => void)|null} removeAll - Asks first, then removes every device.
 * @property {(() => void)|null} removeStranded - Removes the devices that can't reach this computer any more.
 * @property {((owner: boolean) => void)|null} setOwner - Saves whether the owner's own Tailscale devices come in without pairing.
 */

/**
 * The paired devices, the most recently seen first.
 * @param {import('./exposure-view.js').PairedDevice[]} devices
 * @returns {import('./exposure-view.js').PairedDevice[]} Them, sorted.
 */
function byLastSeen(devices) {
  const seen = (/** @type {import('./exposure-view.js').PairedDevice} */ d) => Date.parse(d.lastSeenAt || d.createdAt) || 0;
  return devices.slice().sort((a, b) => seen(b) - seen(a));
}

/**
 * One paired device: its name (or the box renaming it), when and how it last
 * came in, how it joined, and its removal date once near, with Rename and
 * Remove.
 * @param {import('./exposure-view.js').PairedDevice} d
 * @param {WhoModel} model
 * @param {WhoActions} on
 * @returns {HTMLElement} The item.
 */
function deviceItem(d, model, on) {
  const li = document.createElement('li');
  li.className = 'connectivity-device';
  li.dataset.device = d.id;
  const info = document.createElement('div');
  info.className = 'connectivity-device-info';
  const rename = on.rename;
  if (model.renaming === d.id && rename) {
    info.append(renameForm(d.name, (name) => rename(d.id, name), on.cancelRename));
  } else {
    info.append(noteLine(d.name, 'connectivity-device-name'));
  }
  if (d.stranded) info.append(noteLine(strandedText(d), 'connectivity-facts connectivity-stranded'));
  info.append(factsLine([lastSeenText(d), joinedText(d), expiryText(d)]));
  const actions = document.createElement('div');
  actions.className = 'connectivity-device-actions';
  if (rename && model.renaming !== d.id) actions.append(button(t('Rename'), () => on.startRename(d.id), 'ghost'));
  const remove = on.remove;
  if (remove) actions.append(button(t('Remove'), () => remove(d.id), 'danger-quiet'));
  for (const b of actions.querySelectorAll('button')) /** @type {HTMLButtonElement} */ (b).disabled = model.busy;
  li.append(info, actions);
  return li;
}

/**
 * A list of items.
 * @param {HTMLElement[]} items
 * @returns {HTMLElement} The list.
 */
function list(items) {
  const ul = document.createElement('ul');
  ul.className = 'connectivity-devices';
  ul.append(...items);
  return ul;
}

/**
 * The devices let in without pairing, each with when it first and last came
 * in and, where the viewer may, Remove, which ends its connections.
 * @param {import('./exposure-view.js').OpenCaller[]} letIn
 * @param {WhoModel} model
 * @param {WhoActions} on
 * @returns {Node[]} The run.
 */
function letInRun(letIn, model, on) {
  /** @type {Node[]} */
  const run = [
    subhead(t('Let in without pairing'), 'danger'),
    noteLine(t('Devices on this network that came in without pairing. Remove one to end its connections; it stays out until you let devices in without pairing again.'), 'connectivity-note connectivity-card-note'),
  ];
  if (letIn.length === 0) {
    run.push(noteLine(t('No device has come in this way yet.'), 'connectivity-note connectivity-card-note connectivity-devices-empty'));
    return run;
  }
  const putOut = on.putOut;
  run.push(list(letIn.map((c) => {
    const li = document.createElement('li');
    li.className = 'connectivity-device connectivity-let-in';
    li.dataset.address = c.address;
    const info = document.createElement('div');
    info.className = 'connectivity-device-info';
    info.append(noteLine(c.address, 'connectivity-device-name'), factsLine([
      t('First came in {when}', { when: formatTimeAgo(Date.parse(c.firstSeen)) }),
      t('Last seen {when}{via, select, none {} other { · {via}}}{address, select, none {} other { · {address}}}', {
        when: formatTimeAgo(Date.parse(c.lastSeen)), via: 'none', address: 'none',
      }),
    ]));
    li.append(info);
    if (putOut) {
      const actions = document.createElement('div');
      actions.className = 'connectivity-device-actions';
      const remove = button(t('Remove'), () => putOut(c.address), 'danger-quiet');
      remove.disabled = model.busy;
      actions.append(remove);
      li.append(actions);
    }
    return li;
  })));
  return run;
}

/**
 * The owner's own Tailscale devices: whether they come in without pairing,
 * with the switch, and where a lost one is removed, folded under Change.
 * None while Tailscale lets no login in (not running, or tagged).
 * @param {import('./exposure-view.js').TailscaleState|null} ts
 * @param {WhoModel} model
 * @param {WhoActions} on
 * @returns {HTMLElement|null} The line.
 */
function tailscaleLine(ts, model, on) {
  if (!ts?.installed || !ts.running || !ts.login) return null;
  const foot = document.createElement('div');
  foot.className = 'connectivity-card-foot connectivity-tailscale-owner';
  foot.append(noteLine(ts.owner
    ? t('Your own devices signed in to Tailscale as {login} come in without pairing.', { login: ts.login })
    : t('Your own devices signed in to Tailscale as {login} pair like any other.', { login: ts.login })));
  /** @type {Node[]} */
  const more = [];
  const setOwner = on.setOwner;
  if (setOwner) {
    const box = checkbox(t('Let my own Tailscale devices in without pairing'), ts.owner, setOwner);
    /** @type {HTMLInputElement} */ (box.querySelector('input')).disabled = model.busy;
    more.push(box);
  }
  more.push(
    noteLine(t('Tailscale names the login, not the device, so a lost device is removed from your tailnet in Tailscale’s admin console.')),
    outLink(TAILSCALE_ADMIN_URL, t('Open the Tailscale admin console'), model.open, 'connectivity-link connectivity-settings-link'),
  );
  foot.append(disclosure(model.opened, 'tailscale-owner', t('Change'), more));
  return foot;
}

/**
 * The card's contents, top to bottom.
 * @param {WhoModel} model
 * @param {WhoActions} on
 * @returns {Node[]} The nodes.
 */
export function whoCard(model, on) {
  const line = errorLine();
  showError(line, model.error);
  line.classList.add('connectivity-card-note');
  /** @type {Node[]} */
  const nodes = [line];
  if (model.letIn) nodes.push(...letInRun(model.letIn, model, on));

  const devices = byLastSeen(model.devices);
  const reachable = devices.filter((d) => !d.stranded);
  const stranded = devices.filter((d) => d.stranded);
  if (model.letIn) nodes.push(subhead(t('Paired devices')));
  if (devices.length === 0) {
    nodes.push(noteLine(t('No devices are paired yet.'), 'connectivity-note connectivity-card-note connectivity-devices-empty'));
  } else {
    const item = (/** @type {import('./exposure-view.js').PairedDevice} */ d) => deviceItem(d, model, on);
    // A device being renamed stays in view, wherever it falls.
    const shown = reachable.filter((d, i) => i < DEVICES_SHOWN || d.id === model.renaming);
    const rest = reachable.filter((d) => !shown.includes(d));
    if (shown.length) nodes.push(list(shown.map(item)));
    if (rest.length) {
      nodes.push(disclosure(model.opened, 'devices-more', t('{count, plural, one {Show # more device} other {Show # more devices}}', { count: rest.length }), [list(rest.map(item))]));
    }
    if (stranded.length) {
      /** @type {Node[]} */
      const inside = [list(stranded.map(item))];
      const removeStranded = on.removeStranded;
      if (removeStranded) {
        const b = button(t('Remove stranded devices'), removeStranded, 'danger-quiet');
        b.disabled = model.busy;
        inside.push(b);
      }
      const fold = disclosure(model.opened, 'devices-stranded', t('{count, plural, one {# device can’t reach this computer any more} other {# devices can’t reach this computer any more}}', { count: stranded.length }), inside);
      fold.classList.add('connectivity-card-fold');
      nodes.push(fold);
    }
  }

  const tailscale = tailscaleLine(model.tailscale, model, on);
  if (tailscale) nodes.push(tailscale);

  const removeAll = on.removeAll;
  if (devices.length > 0 && (removeAll || (model.passwordSet && on.remove))) {
    const foot = document.createElement('div');
    foot.className = 'connectivity-card-foot';
    foot.append(noteLine(model.passwordSet && on.remove ? t('A removed device can pair again if it knows the pairing password.') : ''));
    if (removeAll) {
      const all = button(model.confirmRemoveAll ? t('Remove every device') : t('Remove all'), removeAll, model.confirmRemoveAll ? 'danger' : 'danger-quiet');
      all.disabled = model.busy;
      foot.append(all);
    }
    nodes.push(foot);
  }
  return nodes;
}
