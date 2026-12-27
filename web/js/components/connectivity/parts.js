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
 * The pieces every part of the Connectivity view is drawn from: a group (a
 * heading with a one-line answer, over a card of rows), a row (a status dot,
 * title, tags and one line of status, its controls, and a body under them),
 * an address line (the link, Copy, and a QR shown on request), disclosures
 * that stay open across a redraw, and the small things the rows share: error
 * lines, buttons, notes and the server's copy. Styled by
 * css/components/connectivity.css.
 * @module components/connectivity/parts
 */

import { t, serverText, htmlSlots, formatDate } from '../../../sdk/lib/i18n.js';
import { formatTimeAgo } from '../../utils/format.js';
import { withNodes } from '../../../sdk/lib/html.js';
import { createCopyButton } from '../../../sdk/lib/copy-button.js';

/**
 * Which disclosures and QR codes the viewer has opened, by key, so a redraw
 * draws them as they were left.
 */
export class OpenState {
  constructor() {
    /** @type {Set<string>} @private */
    this._open = new Set();
  }

  /**
   * @param {string} key
   * @returns {boolean} It is open.
   */
  has(key) {
    return this._open.has(key);
  }

  /**
   * @param {string} key
   * @param {boolean} open
   */
  set(key, open) {
    if (open) this._open.add(key);
    else this._open.delete(key);
  }
}

/**
 * Copy the server sent from a registered spec: its message translated, else
 * the English beside it.
 * @template {string} F
 * @param {Partial<Record<F, string>>} copy - A tunnel mode, or the findable switch.
 * @param {F} field - Which text.
 * @returns {string} The text ('' when there is none).
 */
export function specText(copy, field) {
  const messages = /** @type {Record<string, {key?: unknown, params?: unknown}|undefined>} */ (/** @type {unknown} */ (copy));
  const message = messages[`${field}Message`];
  return message ? serverText(message, copy[field] || '') : (copy[field] || '');
}

/**
 * What to say when a change failed: lead, then the server's reason, if it
 * gave one, in the UI's language where it can be.
 * @param {string} lead - The translated "could not" line.
 * @param {unknown} err - What the call threw.
 * @returns {string} The line to show.
 */
export function failureText(lead, err) {
  const { detail, serverMessage } = /** @type {{detail?: unknown, serverMessage?: any}} */ (err || {});
  if (typeof detail !== 'string' || !detail) return lead;
  const reason = serverMessage ? serverText(serverMessage, detail) : detail;
  return t('{lead} {reason}', { lead, reason });
}

/**
 * An inline error line, hidden while empty.
 * @returns {HTMLElement} The line.
 */
export function errorLine() {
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
export function showError(line, message) {
  line.textContent = message;
  line.hidden = !message;
}

/**
 * The text the first error line in scope shows, if it shows one: what a
 * redraw carries over.
 * @param {Element|null} scope
 * @returns {string} Its text, or ''.
 */
export function shownError(scope) {
  const line = /** @type {HTMLElement|null} */ (scope?.querySelector('.connectivity-error') || null);
  return line?.hidden === false ? line.textContent || '' : '';
}

/**
 * Say message on the first error line in scope, if it has one.
 * @param {Element|null} scope
 * @param {string} message
 */
export function sayError(scope, message) {
  const line = /** @type {HTMLElement|null} */ (scope?.querySelector('.connectivity-error') || null);
  if (line) showError(line, message);
}

/**
 * A muted line of text.
 * @param {string} text
 * @param {string} [className]
 * @returns {HTMLElement} The line.
 */
export function noteLine(text, className = 'connectivity-note') {
  const line = document.createElement('div');
  line.className = className;
  line.textContent = text;
  return line;
}

/**
 * A compact button.
 * @param {string} text
 * @param {() => void} onClick
 * @param {'primary'|'secondary'|'ghost'|'danger'|'danger-quiet'} [role] - Its role (patterns/buttons.css).
 * @returns {HTMLButtonElement} The button.
 */
export function button(text, onClick, role = 'secondary') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn btn-sm btn-${role}`;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * A row of buttons.
 * @param {...HTMLElement} buttons
 * @returns {HTMLElement} The row.
 */
export function actionRow(...buttons) {
  const row = document.createElement('div');
  row.className = 'connectivity-actions';
  row.append(...buttons);
  return row;
}

/**
 * A labelled checkbox.
 * @param {string|Node} label - Its text, or a node drawing it.
 * @param {boolean} checked
 * @param {(checked: boolean) => void} onChange
 * @param {string} [className] - Its own class, beside the shared one.
 * @returns {HTMLLabelElement} The checkbox, in its label.
 */
export function checkbox(label, checked, onChange, className = '') {
  const wrap = document.createElement('label');
  wrap.className = 'connectivity-check';
  if (className) wrap.classList.add(className);
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  const text = typeof label === 'string' ? document.createElement('span') : label;
  if (typeof label === 'string') text.textContent = label;
  wrap.append(input, text);
  return wrap;
}

/**
 * The origin of an address, or '' for one that does not parse.
 * @param {string} url
 * @returns {string} Its origin.
 */
export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * The host and port an address names, or '' for one that does not parse.
 * @param {string} url
 * @returns {string} The host.
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * A link that opens apart from the page: in a new tab, or through open when
 * the page has one (a desktop window, whose WebView drops a target=_blank
 * click).
 * @param {string} url
 * @param {string} text
 * @param {((url: string) => void)|null} open
 * @param {string} [className]
 * @returns {HTMLAnchorElement} The link.
 */
export function outLink(url, text, open, className = 'connectivity-link') {
  const link = document.createElement('a');
  link.className = className;
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = text;
  if (open) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      open(url);
    });
  }
  return link;
}

/**
 * A QR drawing in its box, the server's own: an <svg> of <rect>s, no text or
 * attributes from anywhere else.
 * @param {string} svg
 * @returns {HTMLElement} The box.
 */
export function qrBox(svg) {
  const code = document.createElement('div');
  code.className = 'connectivity-qr';
  code.setAttribute('aria-hidden', 'true');
  code.innerHTML = svg;
  return code;
}

/**
 * A QR drawing beside what it is for: who scans it, and anything else to
 * know.
 * @param {string} svg
 * @param {string} label - Who scans it ('' for none).
 * @param {Node[]} beside - What goes beside it.
 * @returns {HTMLElement} The panel.
 */
export function qrPanel(svg, label, beside) {
  const panel = document.createElement('div');
  panel.className = 'connectivity-qr-panel';
  const spot = document.createElement('div');
  spot.className = 'connectivity-qr-spot';
  spot.append(qrBox(svg));
  if (label) spot.append(noteLine(label, 'connectivity-qr-label'));
  const details = document.createElement('div');
  details.className = 'connectivity-qr-details';
  details.append(...beside);
  panel.append(spot, details);
  return panel;
}

/**
 * One address as a line: the address as a link, its copy button, and, when it
 * has a QR, a QR button that shows the QR under the line and hides it again.
 * Whether the QR shows is kept in opened, by the address, across redraws.
 * @param {object} options
 * @param {string} options.url - The address.
 * @param {string} [options.text] - What the link says; the address by default.
 * @param {string} [options.note] - Muted text after the copy button: an interface's name.
 * @param {string} [options.copyLabel] - The copy button's label; Copy address by default.
 * @param {((url: string) => void)|null} options.open - Opens the address, if the page opens it itself.
 * @param {{svg: string, label: string, beside: Node[]}|null} [options.qr] - The QR it shows, who scans it, and what goes beside it.
 * @param {OpenState} options.opened - Where whether its QR shows is kept.
 * @returns {HTMLElement} The line, with its QR panel under it.
 */
export function addressLine({ url, text, note = '', copyLabel = '', open, qr = null, opened }) {
  const block = document.createElement('div');
  block.className = 'connectivity-address';
  const line = document.createElement('div');
  line.className = 'connectivity-address-row';
  const link = outLink(url, text || url, open, 'connectivity-address-link');
  link.title = url;
  line.append(link, createCopyButton(url, 'connectivity-address-copy', copyLabel || t('Copy address')));
  if (note) line.append(noteLine(note, 'connectivity-address-note'));
  block.append(line);
  if (qr) {
    const key = `qr:${url}`;
    const panel = qrPanel(qr.svg, qr.label, qr.beside);
    panel.hidden = !opened.has(key);
    const toggle = button(t('QR code'), () => {
      const show = !!panel.hidden;
      panel.hidden = !show;
      toggle.setAttribute('aria-expanded', String(show));
      opened.set(key, show);
    }, 'ghost');
    toggle.classList.add('connectivity-qr-toggle');
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    line.insertBefore(toggle, line.children[2] || null);
    block.append(panel);
  }
  return block;
}

/**
 * A disclosure: a summary line that opens on what is under it. Whether it is
 * open is kept in opened, by key, across redraws.
 * @param {OpenState} opened
 * @param {string} key
 * @param {string} summary
 * @param {Node[]} content
 * @returns {HTMLDetailsElement} The disclosure.
 */
export function disclosure(opened, key, summary, content) {
  const details = document.createElement('details');
  details.className = 'connectivity-more';
  details.dataset.more = key;
  details.open = opened.has(key);
  const head = document.createElement('summary');
  head.textContent = summary;
  const body = document.createElement('div');
  body.className = 'connectivity-more-body';
  body.append(...content);
  details.append(head, body);
  details.addEventListener('toggle', () => { opened.set(key, details.open); });
  return details;
}

/**
 * How a row's dot reads its state: off, on, needing a look, or a risk.
 * @typedef {'off'|'on'|'warning'|'danger'} RowState
 */

/**
 * A row in a group's card: a dot for its state, its title with any tags, one
 * line of status, its controls on the right, and a body under them.
 * @param {object} options
 * @param {string} options.key - What it is, for the page and its tests (data-row).
 * @param {RowState} options.state
 * @param {string} options.title
 * @param {{text: string, tone: 'warning'|'danger'|'neutral', title?: string}[]} [options.tags]
 * @param {string} [options.status]
 * @param {(HTMLElement|null)[]} [options.controls]
 * @param {(Node|null|false)[]} [options.body]
 * @returns {HTMLElement} The row.
 */
export function row({ key, state, title, tags = [], status = '', controls = [], body = [] }) {
  const el = document.createElement('div');
  el.className = 'connectivity-row';
  el.dataset.row = key;
  el.dataset.state = state;
  const dot = document.createElement('span');
  dot.className = 'connectivity-dot';
  dot.setAttribute('aria-hidden', 'true');
  const main = document.createElement('div');
  main.className = 'connectivity-row-main';
  const head = document.createElement('div');
  head.className = 'connectivity-row-title';
  const name = document.createElement('span');
  name.textContent = title;
  head.append(name);
  for (const tag of tags) {
    const chip = document.createElement('span');
    chip.className = 'connectivity-tag';
    chip.dataset.tone = tag.tone;
    chip.textContent = tag.text;
    if (tag.title) chip.title = tag.title;
    head.append(chip);
  }
  main.append(head);
  if (status) main.append(noteLine(status, 'connectivity-row-status'));
  el.append(dot, main);
  const shown = controls.filter((c) => !!c);
  if (shown.length) {
    const box = document.createElement('div');
    box.className = 'connectivity-row-controls';
    box.append(.../** @type {HTMLElement[]} */ (shown));
    el.append(box);
  }
  const parts = /** @type {Node[]} */ (body.filter(Boolean));
  if (parts.length) {
    const under = document.createElement('div');
    under.className = 'connectivity-row-body';
    under.append(...parts);
    el.append(under);
  }
  return el;
}

/**
 * A group of the view: its heading, with a one-line answer beside it, over a
 * card its rows are drawn in. Hidden until shown.
 * @param {string} key - What it is (data-group).
 * @param {string} title
 * @returns {{element: HTMLElement, card: HTMLElement, title: HTMLElement, summary: HTMLElement}} The group.
 */
export function group(key, title) {
  const element = document.createElement('section');
  element.className = 'connectivity-group';
  element.dataset.group = key;
  element.hidden = true;
  const head = document.createElement('div');
  head.className = 'connectivity-group-head';
  const heading = document.createElement('h3');
  heading.className = 'connectivity-group-title caps-label-lg';
  heading.textContent = title;
  const summary = document.createElement('div');
  summary.className = 'connectivity-group-summary';
  head.append(heading, summary);
  const card = document.createElement('div');
  card.className = 'connectivity-card';
  element.append(head, card);
  return { element, card, title: heading, summary };
}

/**
 * A slot in a card that one row is drawn into and redrawn in, looked through
 * by the layout, so the card spaces its rows as if the slot were not there.
 * @param {string} key
 * @returns {HTMLElement} The slot.
 */
export function slot(key) {
  const el = document.createElement('div');
  el.className = 'connectivity-slot';
  el.dataset.slot = key;
  el.hidden = true;
  return el;
}

/**
 * A small heading inside a card, over a run of items.
 * @param {string} text
 * @param {'neutral'|'danger'} [tone]
 * @returns {HTMLElement} The heading.
 */
export function subhead(text, tone = 'neutral') {
  const el = noteLine(text, 'connectivity-subhead caps-label');
  el.dataset.tone = tone;
  return el;
}

/**
 * A "Start whenever Juggler starts" checkbox.
 * @param {boolean} checked - Whether it is saved to start.
 * @param {string} mode - The tunnel mode it stands for, or '' for LAN access.
 * @param {(checked: boolean) => void} onChange
 * @returns {HTMLLabelElement} The labelled checkbox.
 */
export function launchCheckbox(checked, mode, onChange) {
  const label = checkbox(t('Start whenever Juggler starts'), checked, onChange, 'connectivity-launch');
  const input = /** @type {HTMLInputElement} */ (label.querySelector('input'));
  if (mode) input.dataset.mode = mode;
  return label;
}

/**
 * The findable switch's label: its message with {url} as a link to the page,
 * or its text alone when the server sent no message or no page.
 * @param {import('./exposure-view.js').Findable} findable
 * @param {((url: string) => void)|null} open
 * @returns {HTMLElement} The label's text.
 */
export function findableLabel(findable, open) {
  const message = /** @type {{key?: unknown, params?: unknown}|undefined} */ (
    /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (findable)).labelMessage);
  const url = findable.pageURL;
  if (!message || !url) {
    const text = document.createElement('span');
    text.textContent = specText(findable, 'label');
    return text;
  }
  const nodes = { url: outLink(url, url, open) };
  const params = message.params && typeof message.params === 'object'
    ? /** @type {Record<string, unknown>} */ (message.params) : {};
  return withNodes(serverText({ ...message, params: htmlSlots(nodes, params) }, findable.label), nodes);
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
export function firewallNote(port) {
  const note = document.createElement('div');
  note.className = 'connectivity-note connectivity-firewall';
  note.append(noteLine(t('If other devices can’t connect to this computer or find it, its firewall may be blocking them: allow TCP port {port}, and UDP port 5353 for finding it. With ufw or firewalld, these do that:', { port: String(port) }), ''));
  for (const command of [
    `sudo ufw allow ${port}/tcp && sudo ufw allow 5353/udp`,
    `sudo firewall-cmd --permanent --add-port=${port}/tcp --add-service=mdns && sudo firewall-cmd --reload`,
  ]) {
    note.append(commandLine(command));
  }
  return note;
}

/**
 * A command to copy.
 * @param {string} command
 * @returns {HTMLElement} The line.
 */
export function commandLine(command) {
  const line = document.createElement('div');
  line.className = 'connectivity-address-row';
  const code = document.createElement('code');
  code.className = 'connectivity-command';
  code.textContent = command;
  line.append(code, createCopyButton(command, 'connectivity-address-copy', t('Copy command')));
  return line;
}

/**
 * An inline form to name a device: a box holding its name, Save and Cancel.
 * @param {string} current - Its name now.
 * @param {(name: string) => void} onSave - Given the name typed, trimmed and not empty.
 * @param {() => void} onCancel
 * @returns {HTMLFormElement} The form.
 */
export function renameForm(current, onSave, onCancel) {
  const form = document.createElement('form');
  form.className = 'connectivity-rename';
  const input = document.createElement('input');
  input.className = 'field-input field-input-sm';
  input.value = current;
  input.maxLength = 64;
  input.setAttribute('aria-label', t('Device name'));
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'btn btn-sm btn-primary';
  save.textContent = t('Save');
  form.append(input, save, button(t('Cancel'), onCancel, 'ghost'));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (name) onSave(name);
  });
  return form;
}

/**
 * A device's address as shown: no port, no IPv6 brackets.
 * @param {string} addr
 * @returns {string} The address.
 */
function bareAddress(addr) {
  return (addr || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
}

/**
 * How a device last came in, as its row says it.
 * @param {import('./exposure-view.js').PairedDevice} d
 * @returns {string} The line.
 */
export function lastSeenText(d) {
  if (!d.lastSeenAt) return t('Not used yet');
  const when = formatTimeAgo(Date.parse(d.lastSeenAt));
  const via = d.lastSeenVia === 'lan' ? t('LAN') : (d.lastSeenVia === 'proxy' ? t('Reverse proxy') : (d.lastSeenVia || ''));
  const address = bareAddress(d.lastAddr || '');
  return t('Last seen {when}{via, select, none {} other { · {via}}}{address, select, none {} other { · {address}}}', {
    when, via: via || 'none', address: address || 'none',
  });
}

/**
 * How a device joined, as its row says it: by whose code, when another
 * device's; else how.
 * @param {import('./exposure-view.js').PairedDevice} d
 * @returns {string} The words, or '' where that was not kept.
 */
export function joinedText(d) {
  if (d.addedBy) return t('Paired from {name}', { name: d.addedByName || t('another device') });
  switch (d.pairedBy) {
    case 'code': return t('Paired with a code');
    case 'request': return t('Asked to connect');
    case 'added': return t('Added on this computer');
    case 'password': return t('Paired with the password');
    default: return '';
  }
}

/** How close to its removal date a device's row starts saying it, in ms. */
const EXPIRY_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * When an unused device is removed, once that is near; '' before.
 * @param {import('./exposure-view.js').PairedDevice} d
 * @returns {string} The words, or ''.
 */
export function expiryText(d) {
  const at = Date.parse(d.expiresAt);
  if (!Number.isFinite(at) || at - Date.now() > EXPIRY_SHOWN_MS) return '';
  return t('Removed {date} if unused', { date: formatDate(new Date(at), { dateStyle: 'medium' }) });
}

/**
 * What a stranded device's row says: the address it last used, which this
 * computer no longer has.
 * @param {import('./exposure-view.js').PairedDevice} d
 * @returns {string} The line.
 */
export function strandedText(d) {
  const hosts = d.hosts || [];
  const address = hosts[hosts.length - 1] || bareAddress(d.lastAddr || '');
  return t('Last used at {address}, an address this computer no longer has', { address });
}

/**
 * A line of facts, each its own span, set apart by the stylesheet.
 * @param {string[]} facts - '' entries are skipped.
 * @param {string} [className]
 * @returns {HTMLElement} The line.
 */
export function factsLine(facts, className = 'connectivity-facts') {
  const line = document.createElement('div');
  line.className = className;
  for (const fact of facts) {
    if (!fact) continue;
    const span = document.createElement('span');
    span.textContent = fact;
    line.append(span);
  }
  return line;
}
