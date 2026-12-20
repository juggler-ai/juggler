//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Where a request's tokens went, drawn: the segmented bar every surface shares,
 * and the popover the footer meter opens.
 *
 * The numbers are {@link module:services/context-breakdown}'s; this module only
 * names and draws them. A source is the same colour wherever it is drawn.
 *
 * The popover answers the question a large number raises — "what is all
 * that?" — by who put each part there. The initial context (the tools, the
 * prompt, the instruction files, and whatever the provider adds of its own:
 * what a conversation holds before anything is said) is listed apart from the
 * conversation itself,
 * because only the conversation is something the user wrote. An MCP server's
 * row offers its settings, since that is the one large source a user can
 * switch off here; the offer sits before the count, so every row's count
 * lines up at the right.
 *
 * It opens on whatever the meter has: a measured request, the start cost
 * before any, a running turn's live total over the parts from before it, or a
 * total alone when the request's parts were not kept.
 * @module components/context-breakdown-popover
 */

import { registerOpenPopup } from '../utils/popup-manager.js';
import { formatTokens } from '../utils/format.js';
import { t, formatNumber } from '../../sdk/lib/i18n.js';
import { escapeHtml } from '../../sdk/lib/html.js';

/** The popup id the popover registers under. */
const CONTEXT_BREAKDOWN_POPUP_ID = 'context-breakdown';

/** Room kept between the popover and the window's edges, in px. */
const EDGE = 12;

/** The popover's widest, in px (26rem): wide enough that a row's footnote fits on its one line. */
const MAX_WIDTH = 416;

/** The space between the popover and the control that opened it, in px. */
const GAP = 6;

/**
 * The source a part is drawn as (patterns/token-segments.css keys its colour
 * off this): Juggler's own tools and its prompt share one, since they are one
 * decision — Juggler's setup.
 * @param {import('../services/context-breakdown.js').BreakdownKind} kind - The part's source.
 * @returns {string} The segment's `data-source`.
 */
function segmentSource(kind) {
  return kind === 'tools' || kind === 'system' ? 'setup' : kind;
}

/**
 * The segments of a bar, each part as its share of `scale`: the context window
 * on the meter (so the bar's length is how full it is), the total in the
 * popover (so it is the mix alone). Never longer than the track.
 * @param {import('../services/context-breakdown.js').BreakdownPart[]} parts - In draw order.
 * @param {number} scale - The token count the whole track stands for.
 * @returns {string} The segments' HTML.
 */
export function segmentsHTML(parts, scale) {
  if (!(scale > 0)) return '';
  let left = 100;
  return parts.map((p) => {
    const width = Math.min(left, (p.tokens / scale) * 100);
    left -= width;
    return width > 0 ? `<div class="token-seg" data-source="${segmentSource(p.kind)}" style="width: ${width}%;"></div>` : '';
  }).join('');
}

/**
 * A part's name, and a smaller note beside it.
 * @param {import('../services/context-breakdown.js').BreakdownPart} part - The part.
 * @param {string} ownContextBy - Who adds the provider's own context.
 * @returns {{name: string, detail: string}} Both, translated.
 */
function partLabel(part, ownContextBy) {
  const tools = (/** @type {number} */ count) => t('{count, plural, one {# tool} other {# tools}}', { count });
  switch (part.kind) {
    case 'mcp': return { name: t('MCP · {server}', { server: part.server || '' }), detail: tools(part.toolCount || 0) };
    case 'tools': return { name: t('Juggler tools'), detail: tools(part.toolCount || 0) };
    case 'system': return { name: t('System prompt'), detail: '' };
    case 'instructions': return { name: t('Project instructions'), detail: '' };
    case 'provider': return { name: t('Added by {name}', { name: ownContextBy }), detail: '' };
    default: return { name: t('Messages and tool results'), detail: '' };
  }
}

/**
 * What the popover shows.
 * @typedef {object} BreakdownView
 * @property {import('../services/context-breakdown.js').ContextBreakdown} breakdown - The numbers.
 * @property {number} budget - The model's context window; 0 when unknown.
 * @property {number|null} [cached] - Of the total, served from cache; null when not reported.
 * @property {string} [ownContextBy] - Who adds the provider's own context.
 * @property {boolean} [beforeFirstMessage] - The figures are what a first request will cost.
 * @property {number|null} [liveTotal] - A turn is running and has measured its request at this; the parts are from before it.
 * @property {() => void} [onShowTransaction] - Opens the request the figures came from.
 * @property {() => void} [onManageMcp] - Opens the MCP servers' settings.
 */

/**
 * The popover's HTML.
 * @param {BreakdownView} view - What it shows.
 * @returns {string} Its HTML.
 */
export function breakdownHTML(view) {
  const { breakdown, budget } = view;
  const approx = breakdown.approximate ? '~' : '';
  const live = view.liveTotal !== null && view.liveTotal !== undefined && view.liveTotal > 0;
  const shown = live ? Number(view.liveTotal) : breakdown.total;
  const total = live ? formatTokens(shown) : `${approx}${formatTokens(shown)}`;
  let headline;
  if (live) headline = t('{count} tokens in the request running now', { count: total });
  else if (view.beforeFirstMessage) headline = t('{count} tokens before you write a word', { count: total });
  else headline = t('{count} tokens in the last request', { count: total });
  const share = budget > 0
    ? t('{percent}% of {window}', {
      percent: formatNumber(Math.round((shown / budget) * 100)),
      window: formatTokens(budget),
    })
    : '';

  /**
   * @param {import('../services/context-breakdown.js').BreakdownPart} p - The part.
   * @returns {string} Its row.
   */
  const row = (p) => {
    const { name, detail } = partLabel(p, view.ownContextBy || '');
    const manage = p.kind === 'mcp' && view.onManageMcp
      ? `<button type="button" class="btn btn-xs btn-ghost context-breakdown-manage">${escapeHtml(t('Manage'))}</button>`
      : '';
    const hint = p.kind === 'provider'
      ? `<div class="context-breakdown-hint">${escapeHtml(t('Its own prompt and settings, which Juggler can’t see.'))}</div>`
      : '';
    return `<div class="context-breakdown-row" data-kind="${escapeHtml(p.kind)}">`
      + `<span class="token-seg context-breakdown-swatch" data-source="${segmentSource(p.kind)}"></span>`
      + `<span class="context-breakdown-name">${escapeHtml(name)}`
      + `${detail ? ` <span class="context-breakdown-detail">${escapeHtml(detail)}</span>` : ''}</span>`
      + `${manage}<span class="context-breakdown-count">${approx}${escapeHtml(formatTokens(p.tokens))}</span></div>${hint}`;
  };

  const fixed = breakdown.parts.filter((p) => p.fixed);
  const conversation = breakdown.parts.filter((p) => !p.fixed);
  const group = (/** @type {string} */ title, /** @type {number} */ tokens) => `<div class="menu-header menu-header-plain caps-label context-breakdown-group">`
    + `<span>${escapeHtml(title)}</span><span>${approx}${escapeHtml(formatTokens(tokens))}</span></div>`;

  let note = '';
  if (live) {
    note = breakdown.parts.length
      ? t('A turn is running: the parts below are from before it.')
      : t('A turn is running.');
  } else if (!breakdown.parts.length) note = t('This request’s parts weren’t kept, only its total.');
  else if (view.beforeFirstMessage) note = t('An estimate, before the first reply.');
  else if (view.cached !== null && view.cached !== undefined) {
    note = t('{cached} cached · {fresh} new', {
      cached: formatTokens(view.cached), fresh: formatTokens(Math.max(0, breakdown.total - view.cached)),
    });
  } else if (breakdown.approximate) note = t('An estimate: the provider reported no count.');
  const link = view.onShowTransaction
    ? `<button type="button" class="btn btn-xs btn-ghost context-breakdown-request">${escapeHtml(t('Full request →'))}</button>`
    : '';

  return `<div class="context-breakdown-head"><span class="context-breakdown-total">${escapeHtml(headline)}</span>`
    + `${share ? `<span class="context-breakdown-share">${escapeHtml(share)}</span>` : ''}</div>`
    + (breakdown.parts.length ? `<div class="context-breakdown-bar">${segmentsHTML(breakdown.parts, breakdown.total)}</div>` : '')
    + (fixed.length ? group(t('Initial context'), breakdown.fixed) + fixed.map(row).join('') : '')
    + (conversation.length ? group(t('This conversation'), breakdown.total - breakdown.fixed) + conversation.map(row).join('') : '')
    + (note || link ? `<div class="context-breakdown-foot"><span class="context-breakdown-note">${escapeHtml(note)}</span>${link}</div>` : '');
}

/**
 * Where the popover stands, always inside the window: its right edge with the
 * control's, narrowed to fit; above the control when it fits there whole,
 * below when only that side holds it, and otherwise on the roomier side with
 * its height capped to that side, scrolling within.
 * @param {{anchorRight: number, anchorTop: number, anchorBottom: number, viewportWidth: number, viewportHeight: number, height: number}} o -
 *   In px; `height` is the popover's own at the width this returns.
 * @returns {{left: number, top: number, width: number, maxHeight: number|null}} Its place and width, and the cap on its height (null for none), in px.
 */
export function placeBreakdown({ anchorRight, anchorTop, anchorBottom, viewportWidth, viewportHeight, height }) {
  const width = Math.min(MAX_WIDTH, viewportWidth - 2 * EDGE);
  const left = Math.max(EDGE, Math.min(anchorRight - width, viewportWidth - width - EDGE));
  const above = anchorTop - GAP - EDGE;
  const below = viewportHeight - EDGE - anchorBottom - GAP;
  if (height <= above) return { left, top: anchorTop - GAP - height, width, maxHeight: null };
  if (height <= below) return { left, top: anchorBottom + GAP, width, maxHeight: null };
  if (above >= below) return { left, top: EDGE, width, maxHeight: Math.max(0, above) };
  return { left, top: anchorBottom + GAP, width, maxHeight: Math.max(0, below) };
}

/** @type {{close: () => void, anchor: HTMLElement}|null} */
let current = null;

/**
 * Open the breakdown over `anchor`, or close it if it is already open there:
 * the control that opens it is also how it is put away. Escape, a click
 * outside, the Back button, and another popup opening all close it too.
 * @param {HTMLElement} anchor - The control it belongs to.
 * @param {BreakdownView} view - What it shows.
 * @returns {() => void} Closes it.
 */
export function toggleContextBreakdown(anchor, view) {
  if (current) {
    const wasHere = current.anchor === anchor;
    current.close();
    if (wasHere) return () => {};
  }

  const el = document.createElement('div');
  el.className = 'context-breakdown';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('Where the tokens go'));
  el.innerHTML = breakdownHTML(view);

  // Its height depends on its width, so it is laid out at its width first,
  // unseen, and placed by the height that gives.
  const rect = anchor.getBoundingClientRect();
  const place = (/** @type {number} */ height) => placeBreakdown({
    anchorRight: rect.right, anchorTop: rect.top, anchorBottom: rect.bottom,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, height,
  });
  el.style.setProperty('--context-breakdown-width', `${place(0).width}px`);
  el.style.visibility = 'hidden';
  document.body.append(el);
  const at = place(el.offsetHeight);
  el.style.setProperty('--context-breakdown-left', `${at.left}px`);
  el.style.setProperty('--context-breakdown-top', `${at.top}px`);
  if (at.maxHeight !== null) el.style.setProperty('--context-breakdown-max-height', `${at.maxHeight}px`);
  el.style.visibility = '';

  /** @type {(() => void)|null} */
  let release = null;
  const close = () => {
    if (!el.isConnected) return;
    el.remove();
    anchor.setAttribute('aria-expanded', 'false');
    release?.();
    release = null;
    if (current?.anchor === anchor) current = null;
  };
  el.addEventListener('click', (e) => {
    const target = /** @type {Element} */ (e.target);
    if (target.closest('.context-breakdown-request')) { close(); view.onShowTransaction?.(); }
    else if (target.closest('.context-breakdown-manage')) { close(); view.onManageMcp?.(); }
  });
  // With `anchor`, a second press of the control closes the popover and goes
  // no further, rather than closing it and opening it again.
  release = registerOpenPopup({
    id: CONTEXT_BREAKDOWN_POPUP_ID, onClose: close, insideSelectors: [el], anchor,
  });
  anchor.setAttribute('aria-expanded', 'true');
  current = { close, anchor };
  return close;
}
