//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { formatNumber, translator } from 'juggler/i18n';
import { formatFileSizeForDisplay } from 'juggler/item-utils';
import { createElement, errorText, injectStylesOnce } from 'juggler/ui';
import { reconcileParts, reconcileRows, setText } from '../lib/reconcile.js';
import { pinEmpty } from '../lib/pin-empty.js';

const t = translator('@juggler/core');

injectStylesOnce('tasks-pin-styles', `
.tasks-pin {
  display: flex;
  flex-direction: column;
  gap: var(--space-12);
  height: 100%;
}

.tasks-pin__machine {
  display: flex;
  flex-direction: column;
  gap: var(--space-12);
}

.tasks-pin__hero {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-16);
  min-width: 0;
}

.tasks-pin__hero-text {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.tasks-pin__host {
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tasks-pin__identity {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-6);
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.tasks-pin__identity > * + *::before {
  content: "·";
  margin-right: var(--space-6);
}

.tasks-pin__uptime {
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
}

.tasks-pin__uptime-label {
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.tasks-pin__uptime-value {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* A strip of readings ruled like a table. Each cell draws the rule on its
   left and top; the strip clips the ones that would fall outside it, so the
   rules stay between cells however the grid wraps. */
.tasks-pin__tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
  overflow: hidden;
  border-block: 0.0625rem solid var(--border-subtle);
}

.tasks-pin__tile {
  --tone: var(--text-secondary);

  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-12) var(--space-14);
  box-shadow: -0.0625rem 0 0 var(--border-subtle), 0 -0.0625rem 0 var(--border-subtle);
}

.tasks-pin__tile--high {
  --tone: var(--warning);
}

.tasks-pin__tile-label {
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.tasks-pin__tile-value {
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-medium);
  font-variant-numeric: tabular-nums;
  line-height: var(--leading-snug);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tasks-pin__tile--high .tasks-pin__tile-value {
  color: var(--warning);
}

.tasks-pin__tile-detail {
  overflow: hidden;
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tasks-pin__graph {
  display: block;
  width: 100%;
  height: 1.75rem;
  margin-top: auto;
  padding-top: var(--space-8);
  overflow: visible;
}

.tasks-pin__graph-area {
  fill: color-mix(in srgb, var(--tone) 8%, transparent);
}

.tasks-pin__graph-line {
  fill: none;
  stroke: var(--tone);
  stroke-linejoin: round;
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}

.tasks-pin__graph-line--second {
  stroke: var(--text-tertiary);
  stroke-dasharray: 2 2;
}

.tasks-pin__bar {
  height: 0.125rem;
  margin-top: auto;
  overflow: hidden;
  background: var(--border-subtle);
}

.tasks-pin__bar-fill {
  height: 100%;
  background: var(--tone);
  transition: width var(--duration-slower) var(--ease-out);
}

.tasks-pin__section-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-8);
  margin: var(--space-4) 0 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}

.tasks-pin__count {
  color: var(--text-tertiary);
  font-weight: var(--font-weight-normal);
  font-variant-numeric: tabular-nums;
}

.tasks-pin__groups {
  display: flex;
  flex-direction: column;
  gap: var(--space-16);
}

.tasks-pin__group {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
}

.tasks-pin__heading {
  display: flex;
  align-items: baseline;
  gap: var(--space-8);
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  overflow-wrap: anywhere;
}

.tasks-pin__here {
  color: var(--text-tertiary);
  font-weight: var(--font-weight-normal);
}

.tasks-pin__list {
  display: flex;
  flex-direction: column;
}

.tasks-pin__row {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  padding-block: var(--space-8);
}

.tasks-pin__row + .tasks-pin__row {
  border-top: 0.0625rem solid var(--border-subtle);
}

.tasks-pin__open {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  min-width: 0;
  padding: 0;
  border: none;
  border-radius: var(--radius-md, 0.25rem);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.tasks-pin__open:hover .tasks-pin__command {
  text-decoration: underline;
}

.tasks-pin__command {
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.tasks-pin__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-8);
  color: var(--text-tertiary);
  font-size: var(--font-size-sm);
}

.tasks-pin__tool {
  font-family: var(--font-mono);
}

.tasks-pin__kind {
  text-transform: lowercase;
}

.tasks-pin__label {
  color: var(--text-secondary);
}

.tasks-pin__elapsed {
  margin-left: auto;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.tasks-pin__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-4);
}

.tasks-pin__previews {
  display: contents;
}

.tasks-pin__preview,
.tasks-pin__stop {
  padding: var(--space-4) var(--space-8);
  border: 0.0625rem solid var(--border-color);
  border-radius: var(--radius-md, 0.25rem);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.tasks-pin__preview {
  display: inline-flex;
  align-items: center;
  gap: var(--space-4);
  font-family: var(--font-mono);
}

.tasks-pin__preview:hover {
  border-color: var(--accent-blue);
  color: var(--text-primary);
}

.tasks-pin__stop:hover:not(:disabled) {
  border-color: var(--danger, var(--border-color));
  color: var(--danger, var(--text-primary));
}

.tasks-pin__stop:disabled {
  cursor: default;
  opacity: var(--disabled-opacity);
}

.tasks-pin__note {
  margin-top: auto;
  color: var(--text-tertiary);
  font-size: var(--font-size-sm);
}

.tasks-pin__error {
  color: var(--danger, var(--text-secondary));
  overflow-wrap: anywhere;
}
`);

/** How much of a command line to show before it is cut short. */
const COMMAND_LIMIT = 160;

/**
 * How often the ports the background tasks listen on are read, while any is
 * running and the window is visible. The server reads them from the system on
 * each ask and pushes nothing, because nothing announces a port opening.
 */
const PORTS_POLL_MS = 3000;

/**
 * How often the elapsed times are redrawn. The host speaks only when the set of
 * running tasks changes, which for a build that has been going for ten minutes is
 * never — so a clock of the pin's own is what keeps "10m" from being a stopped
 * one. It writes nothing but those words.
 */
const ELAPSED_TICK_MS = 1000;

/**
 * How long a task has been running, in the coarsest unit that still says
 * something. Seconds below a minute, then minutes, then hours: nobody watching a
 * two-hour build needs it to the second.
 * @param {number} startedAt - Unix ms the task started.
 * @param {number} now - Unix ms now.
 * @returns {string} An elapsed time, or '' when the start time is not known yet.
 */
function elapsed(startedAt, now) {
  if (!Number.isFinite(startedAt)) return '';
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return t('{seconds}s', { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('{minutes}m', { minutes });
  return t('{hours}h {minutes}m', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/**
 * What kind of process a task is, in a word, for when the transcript that would
 * name its tool is not loaded here.
 * @param {string} kind - The task's kind.
 * @returns {string} The word.
 */
function kindWord(kind) {
  switch (kind) {
    case 'background': return t('background');
    case 'python': return t('python');
    case 'terminal': return t('terminal');
    default: return t('foreground');
  }
}

/** A tile at or past this share of full is drawn in the warning colour. */
const HIGH_SHARE = 0.9;

/** How many readings a graph spans: two minutes at one every three seconds. */
const GRAPH_POINTS = 40;

/** The smallest rate a network graph's height stands for, so an idle line lies flat. */
const NETWORK_FLOOR = 1024;

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * How long the machine has been up, in the two coarsest units that say
 * something: "22d 22h", "3h 5m", "12m".
 * @param {number} seconds - Since boot.
 * @returns {string} The words.
 */
function uptimeWords(seconds) {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  let duration;
  if (days > 0) duration = t('{days}d {hours}h', { days, hours: hours % 24 });
  else if (hours > 0) duration = t('{hours}h {minutes}m', { hours, minutes: minutes % 60 });
  else duration = t('{minutes}m', { minutes });
  return duration;
}

/**
 * A share of a whole as a percentage in the UI language, to the whole number.
 * @param {number} share - 0 to 1.
 * @returns {string} The percentage.
 */
function percent(share) {
  return formatNumber(share, { style: 'percent', maximumFractionDigits: 0 });
}

/**
 * The words under the host name, each its own field so the line can wrap
 * between them: OS, processor, memory. A field the server could not read is
 * left out.
 * @param {import('juggler/services').MachineStatus} status - The reading.
 * @returns {import('../lib/reconcile.js').PartSpec[]} The fields.
 */
function identityFields(status) {
  /** @type {import('../lib/reconcile.js').PartSpec[]} */
  const fields = [];
  const addIdentityField = (/** @type {string} */ key, /** @type {string} */ className, /** @type {string} */ text) => {
    fields.push({ key, build: () => createElement('span', className), fill: (el) => setText(el, text) });
  };
  const os = [status.osName || status.os, status.osVersion, status.arch].filter(Boolean).join(' ');
  if (os) addIdentityField('os', 'tasks-pin__os', os);
  if (status.cpus > 0) {
    addIdentityField('cpu', 'tasks-pin__cpu', status.cpuModel
      ? t('{model}, {count, plural, one {# core} other {# cores}}', { model: status.cpuModel, count: status.cpus })
      : t('{count, plural, one {# core} other {# cores}}', { count: status.cpus }));
  }
  if (status.memoryTotal) addIdentityField('ram', 'tasks-pin__ram', t('{size} RAM', { size: formatFileSizeForDisplay(status.memoryTotal) }));
  return fields;
}

/**
 * @typedef {object} Graph
 * @property {number[][]} series - One or two lines, oldest reading first
 * @property {number} max - The value the graph's full height stands for
 */

/**
 * @typedef {object} Tile
 * @property {string} key - Which one
 * @property {string} label - What it measures
 * @property {string} value - Its headline figure
 * @property {string} detail - The line under it
 * @property {string} [hint] - More about it, on hover
 * @property {boolean} high - Past HIGH_SHARE, so drawn in the warning colour
 * @property {Graph} [graph] - Its recent history, for a figure that moves
 * @property {number} [bar] - How full it is, 0 to 1, for one that barely does
 */

/**
 * The machine's tiles, for the figures the reading has: a figure the platform
 * could not give has no tile rather than one that reads zero.
 * @param {import('juggler/services').MachineStatus} status - The latest reading.
 * @param {import('juggler/services').MachineSample[]} history - Recent readings, oldest first.
 * @returns {Tile[]} The tiles, in a fixed order.
 */
function machineTiles(status, history) {
  const recent = history.slice(-GRAPH_POINTS);
  /**
   * @param {(sample: import('juggler/services').MachineSample) => number|undefined} pick - The figure to draw.
   * @returns {number[]} That figure across the recent readings that have it.
   */
  const line = (pick) => /** @type {number[]} */ (recent.map(pick).filter((n) => typeof n === 'number'));
  const size = (/** @type {number} */ bytes) => formatFileSizeForDisplay(Math.round(bytes));
  /** @type {Tile[]} */
  const tiles = [];
  if (typeof status.cpuPercent === 'number') {
    const share = Math.min(1, Math.max(0, status.cpuPercent / 100));
    const load = status.load;
    const average = (/** @type {number} */ n) => formatNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    tiles.push({
      key: 'cpu',
      label: t('CPU'),
      value: percent(share),
      detail: t('{count, plural, one {# core} other {# cores}}', { count: status.cpus }),
      hint: load
        ? t('Load average {one}, {five}, {fifteen}', { one: average(load[0]), five: average(load[1]), fifteen: average(load[2]) })
        : undefined,
      high: share >= HIGH_SHARE,
      graph: { series: [line((s) => s.cpuPercent)], max: 100 },
    });
  }
  if (status.memoryTotal && status.memoryUsed) {
    const share = Math.min(1, status.memoryUsed / status.memoryTotal);
    tiles.push({
      key: 'memory',
      label: t('Memory'),
      value: percent(share),
      detail: t('{used} of {total}', { used: size(status.memoryUsed), total: size(status.memoryTotal) }),
      high: share >= HIGH_SHARE,
      graph: { series: [line((s) => s.memoryPercent)], max: 100 },
    });
  }
  if (status.diskTotal && typeof status.diskFree === 'number') {
    const share = Math.min(1, Math.max(0, 1 - status.diskFree / status.diskTotal));
    tiles.push({
      key: 'disk',
      label: t('Disk'),
      value: percent(share),
      detail: t('{free} free of {total}', { free: size(status.diskFree), total: size(status.diskTotal) }),
      hint: t('The volume this project is on'),
      high: share >= HIGH_SHARE,
      bar: share,
    });
  }
  if (typeof status.netRxRate === 'number' && typeof status.netTxRate === 'number') {
    const received = line((s) => s.netRxRate);
    const sent = line((s) => s.netTxRate);
    tiles.push({
      key: 'network',
      label: t('Network'),
      value: t('↓ {rate}/s', { rate: size(status.netRxRate) }),
      detail: t('↑ {rate}/s', { rate: size(status.netTxRate) }),
      high: false,
      graph: { series: [received, sent], max: Math.max(NETWORK_FLOOR, ...received, ...sent) },
    });
  }
  return tiles;
}

/**
 * The path data for one line of a graph, and for the area under it. The newest
 * reading sits at the right edge, so a graph with little history yet fills in
 * from the right rather than stretching a few points across the width.
 * @param {number[]} values - The line, oldest first.
 * @param {number} max - What the full height stands for.
 * @returns {{line: string, area: string}} Path data in a (GRAPH_POINTS - 1) by
 *   100 box; both empty for fewer than two points.
 */
function graphPaths(values, max) {
  const points = values.slice(-GRAPH_POINTS);
  if (points.length < 2 || !(max > 0)) return { line: '', area: '' };
  const right = GRAPH_POINTS - 1;
  const first = right - (points.length - 1);
  // A little headroom, so a line at full height is not cut by the edge.
  const xy = points.map((v, i) => `${first + i},${(100 - Math.min(1, Math.max(0, v / max)) * 94).toFixed(1)}`);
  return { line: `M${xy.join('L')}`, area: `M${first},100L${xy.join('L')}L${right},100Z` };
}

/**
 * One tile's element: label, headline figure, detail line, and along the
 * bottom either a graph or a bar. Which of the two is fixed per tile.
 * @param {Tile} tile - The tile.
 * @returns {HTMLElement} Its element.
 */
function buildTile(tile) {
  const el = createElement('div', 'tasks-pin__tile');
  el.append(
    createElement('div', 'tasks-pin__tile-label'),
    createElement('div', 'tasks-pin__tile-value'),
    createElement('div', 'tasks-pin__tile-detail')
  );
  if (tile.graph) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.classList.add('tasks-pin__graph');
    svg.setAttribute('viewBox', `0 0 ${GRAPH_POINTS - 1} 100`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const area = document.createElementNS(SVG_NS, 'path');
    area.classList.add('tasks-pin__graph-area');
    const first = document.createElementNS(SVG_NS, 'path');
    first.classList.add('tasks-pin__graph-line');
    const second = document.createElementNS(SVG_NS, 'path');
    second.classList.add('tasks-pin__graph-line', 'tasks-pin__graph-line--second');
    svg.append(area, first, second);
    el.appendChild(svg);
  } else {
    const bar = createElement('div', 'tasks-pin__bar');
    bar.appendChild(createElement('div', 'tasks-pin__bar-fill'));
    el.appendChild(bar);
  }
  return el;
}

/**
 * Set an attribute only when it differs, so a reading that changed nothing
 * touches nothing.
 * @param {Element} el - The element.
 * @param {string} name - The attribute.
 * @param {string} value - Its value.
 * @returns {void}
 */
function setAttr(el, name, value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * Write a tile's reading into its element.
 * @param {HTMLElement} el - The tile's element.
 * @param {Tile} tile - Its reading.
 * @returns {void}
 */
function fillTile(el, tile) {
  if (el.dataset.meter !== tile.key) el.dataset.meter = tile.key;
  el.classList.toggle('tasks-pin__tile--high', tile.high);
  setText(/** @type {HTMLElement} */ (el.querySelector('.tasks-pin__tile-label')), tile.label);
  setText(/** @type {HTMLElement} */ (el.querySelector('.tasks-pin__tile-value')), tile.value);
  setText(/** @type {HTMLElement} */ (el.querySelector('.tasks-pin__tile-detail')), tile.detail);
  if (tile.hint) {
    if (el.title !== tile.hint) el.title = tile.hint;
  } else if (el.hasAttribute('title')) {
    el.removeAttribute('title');
  }
  if (tile.graph) {
    // buildTile made all three for every tile with a graph.
    const [area, first, second] = /** @type {[Element, Element, Element]} */ (/** @type {unknown} */ (
      Array.from(el.querySelectorAll('.tasks-pin__graph path'))));
    const [main = [], other = []] = tile.graph.series;
    const drawn = graphPaths(main, tile.graph.max);
    setAttr(area, 'd', drawn.area);
    setAttr(first, 'd', drawn.line);
    setAttr(second, 'd', graphPaths(other, tile.graph.max).line);
  }
  if (typeof tile.bar === 'number') {
    const fill = /** @type {HTMLElement} */ (el.querySelector('.tasks-pin__bar-fill'));
    const width = `${(tile.bar * 100).toFixed(1)}%`;
    if (fill.style.width !== width) fill.style.width = width;
  }
}

/**
 * The machine's header: the host's name over what it is, and opposite them
 * how long it has been up.
 * @returns {HTMLElement} The header.
 */
function buildHero() {
  const hero = createElement('div', 'tasks-pin__hero');
  const text = createElement('div', 'tasks-pin__hero-text');
  text.append(createElement('div', 'tasks-pin__host'), createElement('div', 'tasks-pin__identity'));
  const uptime = createElement('div', 'tasks-pin__uptime');
  uptime.append(createElement('span', 'tasks-pin__uptime-label'), createElement('span', 'tasks-pin__uptime-value'));
  hero.append(text, uptime);
  return hero;
}

/**
 * Write a reading into the header. A host name or uptime the server could not
 * read leaves its place empty and hidden.
 * @param {HTMLElement} hero - The header.
 * @param {import('juggler/services').MachineStatus} status - The reading.
 * @returns {void}
 */
function fillHero(hero, status) {
  const host = /** @type {HTMLElement} */ (hero.querySelector('.tasks-pin__host'));
  const hostname = status.hostname || '';
  setText(host, hostname);
  if (host.title !== hostname) host.title = hostname;
  if (host.hidden === Boolean(hostname)) host.hidden = !hostname;
  reconcileParts(/** @type {HTMLElement} */ (hero.querySelector('.tasks-pin__identity')), identityFields(status));
  const uptime = /** @type {HTMLElement} */ (hero.querySelector('.tasks-pin__uptime'));
  const up = status.uptimeSeconds ? uptimeWords(status.uptimeSeconds) : '';
  setText(/** @type {HTMLElement} */ (uptime.querySelector('.tasks-pin__uptime-label')), t('Uptime'));
  setText(/** @type {HTMLElement} */ (uptime.querySelector('.tasks-pin__uptime-value')), up);
  if (uptime.hidden === Boolean(up)) uptime.hidden = !up;
}

/**
 * One task's card: the command it is running, then a line of what is known about
 * it — the tool it came from, what it was for, how long it has been at it — and
 * the way to stop it. A card rather than a line because a handful of tasks is all
 * there ever is, so there is room to say each thing in its own place instead of
 * fitting them all between two ellipses.
 *
 * The card is keyed by task id, so the id the Stop button hands back is the same
 * id the card was built for however long it stands. The task to reveal is looked
 * up by that id at click time, so a click acts on the task as it is now.
 * @param {import('juggler/pinboard-item-type').PinTask} task - The running task.
 * @param {(taskId: string) => void} reveal - Go to the action that started it.
 * @param {(taskId: string, button: HTMLButtonElement) => void} stop - Stop it.
 * @returns {HTMLElement} The card.
 */
function buildTaskRow(task, reveal, stop) {
  const row = createElement('div', 'tasks-pin__row');
  const taskId = task.taskId;

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'tasks-pin__open';
  open.append(createElement('span', 'tasks-pin__command'), createElement('div', 'tasks-pin__meta'));
  open.addEventListener('click', () => reveal(taskId));

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'tasks-pin__stop';
  stopBtn.textContent = t('Stop');
  stopBtn.addEventListener('click', () => stop(taskId, stopBtn));

  // The ports it listens on, each a way to preview it, go before the Stop.
  const actions = createElement('div', 'tasks-pin__actions');
  actions.append(createElement('div', 'tasks-pin__previews'), stopBtn);

  row.append(open, actions);
  return row;
}

/**
 * One field of the meta line, when there is something to put in it.
 * @param {string} key - Its place in the line.
 * @param {string} className - The class it is styled by.
 * @param {string} text - What it says.
 * @returns {import('../lib/reconcile.js').PartSpec} The field.
 */
function metaField(key, className, text) {
  return {
    key,
    build: () => createElement('span', className),
    fill: (el) => setText(el, text),
  };
}

/**
 * Write one task's current words into its card.
 * @param {HTMLElement} row - The card for this task.
 * @param {import('juggler/pinboard-item-type').PinTask} task - The running task.
 * @param {number} now - Unix ms, so every card in one render agrees on the time.
 * @param {number[]} ports - The loopback ports it listens on, ascending.
 * @param {(port: number) => void} preview - Pin a preview of one of them.
 * @returns {void}
 */
function fillTaskRow(row, task, now, ports, preview) {
  const open = /** @type {HTMLElement} */ (row.querySelector('.tasks-pin__open'));
  const stopBtn = /** @type {HTMLElement} */ (row.querySelector('.tasks-pin__stop'));
  const name = task.command || task.toolName || kindWord(task.kind);

  // The tick reads the start time from here, so it can redraw an elapsed time
  // without the task list in front of it.
  if (row.dataset.at !== String(task.at)) row.dataset.at = String(task.at);

  const reveals = t('Reveal the action that started {name}', { name });
  if (open.getAttribute('aria-label') !== reveals) open.setAttribute('aria-label', reveals);
  const stops = t('Stop {name}', { name });
  if (stopBtn.getAttribute('aria-label') !== stops) stopBtn.setAttribute('aria-label', stops);

  setText(
    /** @type {HTMLElement} */ (open.querySelector('.tasks-pin__command')),
    name.length > COMMAND_LIMIT ? `${name.slice(0, COMMAND_LIMIT)}…` : name
  );

  /** @type {import('../lib/reconcile.js').PartSpec[]} */
  const meta = [];
  // Which tool a command came from is worth a word, except when the command line
  // is the tool's own name and saying it twice would be the only thing said.
  // Without the transcript to name the tool, how the process runs is the word.
  if (task.command && task.toolName) meta.push(metaField('tool', 'tasks-pin__tool', task.toolName));
  else meta.push(metaField('kind', 'tasks-pin__kind', kindWord(task.kind)));
  if (task.label) meta.push(metaField('label', 'tasks-pin__label', task.label));
  const since = elapsed(task.at, now);
  if (since) meta.push(metaField('elapsed', 'tasks-pin__elapsed', since));
  reconcileParts(/** @type {HTMLElement} */ (open.querySelector('.tasks-pin__meta')), meta);

  reconcileRows(
    /** @type {HTMLElement} */ (row.querySelector('.tasks-pin__previews')),
    ports,
    (port) => String(port),
    (port) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tasks-pin__preview';
      button.append(createElement('span', 'icon-web'), createElement('span', 'tasks-pin__port'));
      button.addEventListener('click', () => preview(port));
      return button;
    },
    (button, port) => {
      // i18n-ignore: a port number, the same in every language
      setText(/** @type {HTMLElement} */ (button.querySelector('.tasks-pin__port')), `:${port}`);
      const label = t('Preview port {port} of {name}', { port: String(port), name });
      if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
      if (button.title !== label) button.title = label;
    }
  );
}

/**
 * @typedef {object} TaskGroup
 * @property {string} key - What tells it from the other groups
 * @property {string} conversationId - The conversation its tasks are of; '' for none
 * @property {string} title - That conversation's name
 * @property {boolean} terminals - It is the commands typed into terminals, which
 *   no conversation started
 * @property {import('juggler/pinboard-item-type').PinTask[]} tasks - Its tasks
 */

/**
 * The tasks, in groups by the conversation that started them, in the order the
 * list put them — the conversation being read first. Commands typed into
 * terminals are a group of their own.
 * @param {import('juggler/pinboard-item-type').PinTask[]} tasks - The running tasks.
 * @returns {TaskGroup[]} The groups.
 */
function groupByConversation(tasks) {
  /** @type {Map<string, TaskGroup>} */
  const groups = new Map();
  for (const task of tasks) {
    const terminals = !task.conversationId && task.kind === 'terminal';
    // No conversation id starts with a space.
    const key = terminals ? ' terminals' : task.conversationId;
    let group = groups.get(key);
    if (!group) {
      group = { key, conversationId: task.conversationId, title: task.conversationTitle, terminals, tasks: [] };
      groups.set(key, group);
    }
    group.tasks.push(task);
  }
  return [...groups.values()];
}

/**
 * TasksPin — the session's task manager: every command the conversations in
 * this project have running, background and foreground alike, grouped by the
 * conversation that started it.
 *
 * A live inventory, and only that. A task appears when it starts and is gone the
 * moment it ends, whether it finished, failed or was stopped — so there is no
 * retention to configure and nothing to clear. Its history is not lost by being
 * absent from here: it is on the tool action that started it, which is where the
 * output, the exit code and the approval already live, and which is exactly where
 * a row goes when clicked.
 *
 * That division is also why the pin shows no output of its own. A running
 * command's output can hold anything the command touched, and the tool action
 * already displays it under rules that already exist; a second copy on a board
 * that may be open in another window would be a new place for it to appear and no
 * new way to read it.
 *
 * It lists what Juggler started. A shell command that daemonised something, or
 * anything started outside Juggler, is not here and cannot be — nothing ties a
 * process on this machine to a conversation unless Juggler started it.
 *
 * Above the list is the machine those tasks run on — the server's, which for a
 * window on another computer is the remote one: what it is, and how busy its
 * CPU, memory, the project's disk and its network are. It is read every few
 * seconds only while the window is visible and the pin is open, or was within
 * the span its graphs cover, so a look at another pin does not wipe them.
 * @class
 * @augments PinboardItemType
 */
class TasksPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'tasks',
    name: 'Running tasks',
    version: '2.0.0',
    description: "Running commands to stop, and the machine's status",
    order: 30,
    icon: 'icon-chip',
    color: 'var(--pin-colour-tasks)',
    defaultPin: true,
    // The pin heads itself: the machine it describes, then its own list's
    // title. It holds no processes, so the board's bar would carry only a
    // repeat of the tab's name.
    toolbar: false,
  };

  /**
   * The list is the project's, so there is always something to show.
   * @returns {true} Always.
   */
  canAdd() {
    return true;
  }

  /**
   * The tasks themselves, wherever a surface offers to show them — a background
   * run's properties panel and its card's Background badge.
   * @param {import('juggler/pinboard-item-type').PinSource} source - The source to pin.
   * @returns {boolean} True for the tasks.
   */
  static canPinSource(source) {
    return source?.kind === 'tasks';
  }

  /**
   * The pin lists whatever the project is running, so a request to show it
   * carries nothing: an empty config is the whole of it.
   * @returns {Record<string, any>} The config.
   */
  static configFromSource() {
    return {};
  }

  /**
   * The name, and nothing else: each group names its own conversation.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's words.
   */
  describe() {
    return { title: t(this.name) };
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;
    const body = createElement('div', 'tasks-pin');
    container.replaceChildren(body);

    /** The last stop attempt's complaint, cleared by the next render that succeeds. */
    let stopError = '';

    /**
     * @param {string} taskId - The task to stop.
     * @param {HTMLButtonElement} button - Its Stop control, dimmed while the stop is in flight.
     */
    const stop = (taskId, button) => {
      button.disabled = true;
      Promise.resolve(context.services.tasks.stop(taskId))
        .then(() => {
          stopError = '';
        })
        .catch((err) => {
          stopError = errorText(err);
          render();
        });
    };

    /**
     * The tasks as last rendered, by id, so a click reveals the task as it is
     * rather than as it was when its card was built.
     * @type {Map<string, import('juggler/pinboard-item-type').PinTask>}
     */
    let shown = new Map();

    /**
     * @param {string} taskId - The task whose action to go to.
     * @returns {void}
     */
    const reveal = (taskId) => {
      const task = shown.get(taskId);
      if (task) context.services.tasks.reveal(task);
    };

    /**
     * The ports each background task listens on, as last read, by task id.
     * @type {Record<string, number[]>}
     */
    let ports = {};
    /** @type {ReturnType<typeof setTimeout>|null} The next ports read, while one is due. */
    let portsTimer = null;
    /** True while a ports read is out, so a slow server gets one at a time. */
    let portsReading = false;
    let tornDown = false;

    /**
     * @param {number} port - The port to show on the board.
     * @returns {void}
     */
    const preview = (port) => {
      void context.services.app?.openPin('web-preview', { port });
    };

    /**
     * Read the ports, then come back for them while a background task runs. A
     * hidden window keeps its place in the cycle without asking, and a read
     * that fails keeps the last answer: a port that did not show is a button
     * that comes a few seconds later, not something to complain about.
     * @returns {Promise<void>}
     */
    const readPorts = async () => {
      portsTimer = null;
      if (tornDown || portsReading) return;
      if (!(typeof document !== 'undefined' && document.hidden)) {
        portsReading = true;
        try {
          const next = (await context.services.tasks.ports?.()) ?? {};
          if (!tornDown && JSON.stringify(next) !== JSON.stringify(ports)) {
            ports = next;
            render();
          }
        } catch {
          // Kept as last read; the next read tries again.
        } finally {
          portsReading = false;
        }
      }
      if (!tornDown && wantsPorts() && portsTimer === null) portsTimer = setTimeout(() => { void readPorts(); }, PORTS_POLL_MS);
    };

    /** @returns {boolean} Whether any task shown could be listening. */
    const wantsPorts = () => [...shown.values()].some((task) => task.kind === 'background');

    /** @returns {void} */
    const followPorts = () => {
      if (wantsPorts()) {
        if (portsTimer === null && !portsReading) void readPorts();
        return;
      }
      if (portsTimer !== null) clearTimeout(portsTimer);
      portsTimer = null;
      if (Object.keys(ports).length) ports = {};
    };

    /** @type {ReturnType<typeof setInterval>|null} The elapsed-time clock, while anything is running. */
    let ticker = null;

    /**
     * Redraw the elapsed times, and only those. Every other word on a row comes
     * from the task list, which has not been read again.
     * @returns {void}
     */
    const tick = () => {
      const now = Date.now();
      for (const row of Array.from(body.querySelectorAll('.tasks-pin__row'))) {
        const el = row.querySelector('.tasks-pin__elapsed');
        if (!el) continue;
        setText(/** @type {HTMLElement} */ (el), elapsed(Number(/** @type {HTMLElement} */ (row).dataset.at), now));
      }
    };

    /** @returns {void} */
    const stopClock = () => {
      if (ticker === null) return;
      clearInterval(ticker);
      ticker = null;
    };

    /** @returns {void} */
    const startClock = () => {
      if (ticker === null) ticker = setInterval(tick, ELAPSED_TICK_MS);
    };

    const render = () => {
      const tasks = context.services.tasks.list();
      const error = context.services.tasks.error();
      const now = Date.now();
      const here = context.active?.conversation?.id || '';
      shown = new Map((tasks || []).map((task) => [task.taskId, task]));

      /** @type {import('../lib/reconcile.js').PartSpec[]} */
      const parts = [];

      // The machine first: on a window onto another computer it says which
      // one, and how much room it has left for what is running below.
      const machine = context.services.machine;
      const status = machine?.status() ?? null;
      const machineError = machine?.error() || '';
      if (status) {
        const history = machine?.history?.() ?? [];
        parts.push({
          key: 'machine',
          build: () => {
            const section = createElement('section', 'tasks-pin__machine');
            section.append(buildHero(), createElement('div', 'tasks-pin__tiles'));
            return section;
          },
          fill: (el) => {
            const label = t('This machine');
            if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
            fillHero(/** @type {HTMLElement} */ (el.querySelector('.tasks-pin__hero')), status);
            reconcileRows(
              /** @type {HTMLElement} */ (el.querySelector('.tasks-pin__tiles')),
              machineTiles(status, history),
              (tile) => tile.key,
              buildTile,
              fillTile
            );
          },
        });
      }
      if (machineError) {
        parts.push({
          key: 'machine-error',
          build: () => createElement('div', 'tasks-pin__error'),
          fill: (el) => setText(el, t("Couldn't read this machine's status. {error}", { error: machineError })),
        });
      }

      // The board draws no title bar for this pin, so the list names itself,
      // with how many there are once there are any.
      const count = tasks ? tasks.length : 0;
      parts.push({
        key: 'tasks-head',
        build: () => {
          const head = createElement('h2', 'tasks-pin__section-head');
          head.append(createElement('span', 'tasks-pin__section-title'), createElement('span', 'tasks-pin__count'));
          return head;
        },
        fill: (el) => {
          setText(/** @type {HTMLElement} */ (el.querySelector('.tasks-pin__section-title')), t(this.name));
          const badge = /** @type {HTMLElement} */ (el.querySelector('.tasks-pin__count'));
          setText(badge, count ? formatNumber(count) : '');
          if (badge.hidden === Boolean(count)) badge.hidden = !count;
        },
      });

      if (!tasks || !tasks.length) {
        // A null list is not the same as an empty one, and saying what the card
        // holds before anything has been asked would be a guess.
        const words = tasks === null
          ? t('Looking…')
          : t('Commands running in this project appear here.');
        parts.push({
          key: 'empty',
          build: () => pinEmpty(''),
          fill: (el) => setText(el, words),
        });
      } else {
        parts.push({
          key: 'groups',
          build: () => createElement('div', 'tasks-pin__groups'),
          fill: (el) => reconcileRows(
            el,
            groupByConversation(tasks),
            (group) => group.key,
            () => {
              const section = createElement('section', 'tasks-pin__group');
              const heading = createElement('h3', 'tasks-pin__heading');
              heading.append(createElement('span', 'tasks-pin__title'), createElement('span', 'tasks-pin__here'));
              section.append(heading, createElement('div', 'tasks-pin__list'));
              return section;
            },
            (section, group) => {
              setText(/** @type {HTMLElement} */ (section.querySelector('.tasks-pin__title')),
                group.terminals ? t('Terminals') : group.title || (group.conversationId ? t('Untitled') : t('No conversation')));
              const marker = /** @type {HTMLElement} */ (section.querySelector('.tasks-pin__here'));
              setText(marker, t('this conversation'));
              const isHere = Boolean(group.conversationId) && group.conversationId === here;
              if (marker.hidden === isHere) marker.hidden = !isHere;
              reconcileRows(
                /** @type {HTMLElement} */ (section.querySelector('.tasks-pin__list')),
                group.tasks,
                (task) => task.taskId,
                (task) => buildTaskRow(task, reveal, stop),
                (row, task) => fillTaskRow(row, task, now, ports[task.taskId] || [], preview)
              );
            }
          ),
        });
      }

      // Both failures keep the list beside them: a check that failed does not
      // mean the tasks stopped, and a stop that failed does not mean the list is
      // wrong. The underlying text is shown as it came back.
      if (error) {
        parts.push({
          key: 'error',
          build: () => createElement('div', 'tasks-pin__error'),
          fill: (el) => setText(el, t("Couldn't check what's running. {error}", { error })),
        });
      }
      if (stopError) {
        parts.push({
          key: 'stop-error',
          build: () => createElement('div', 'tasks-pin__error'),
          fill: (el) => setText(el, t("Couldn't stop it. {error}", { error: stopError })),
        });
      }

      // Always present, because it is what the list means rather than a remark
      // about it: without it an empty card reads as the whole machine.
      parts.push({
        key: 'note',
        build: () => createElement('div', 'tasks-pin__note'),
        fill: (el) => setText(el, t("Only what this project's conversations started, and only while it runs.")),
      });
      reconcileParts(body, parts);

      // Nothing on screen has an elapsed time to keep, so nothing is counting.
      if (tasks && tasks.length) startClock();
      else stopClock();
      followPorts();
    };

    const stopWatching = context.services.tasks.onChange(render);
    const stopReading = context.services.machine?.onChange(render) ?? (() => {});
    render();

    return {
      update: (next) => {
        context = next;
        render();
      },
      teardown: () => {
        tornDown = true;
        if (portsTimer !== null) clearTimeout(portsTimer);
        portsTimer = null;
        stopClock();
        stopWatching();
        stopReading();
      },
    };
  }
}

export default TasksPin;
