//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { translator, formatList } from 'juggler/i18n';
import {
  createElement, injectStylesOnce, renderMarkdownWrapped, shortcutTableForPlatform, onShortcutsChanged, isMac, copyToClipboard,
} from 'juggler/ui';
import { appHelpGuide } from '../../../js/services/guidance/help-guide.js';
import { rankFeatures, relevantFeatures, askForLevel, featureStatus, impliedGroups, compareKeys } from '../../../js/services/guidance/feature-ranker.js';
import { GROUPS } from '../../../js/services/guidance/feature-catalogue.js';
import {
  isTopic, topicFeatures, topicTitle, topicBody, splitBody, stripMarkers, sectionSlug, searchTopics,
  SHORTCUTS_TOPIC, SLASH_COMMANDS_TOPIC, REFERENCE_TOPICS, QUICK_TOPICS,
} from '../lib/help-topics.js';
import { parseAction, runAction, tryItAction, draftText } from '../lib/help-actions.js';

const t = translator('@juggler/about');

/** @typedef {import('../../../js/services/guidance/help-guide.js').HelpGuide} HelpGuide */
/** @typedef {import('../../../js/services/guidance/feature-catalogue.js').Feature} Feature */
/** @typedef {import('../../../js/services/guidance/feature-ranker.js').RankInputs} RankInputs */
/** @typedef {import('../../../js/services/guidance/feature-ranker.js').FeatureStatus} FeatureStatus */
/** @typedef {import('../lib/help-actions.js').HelpAction} HelpAction */

/**
 * A draft on offer in the guide, and how far it has got: `ask` shows what
 * would go in the message box, `done` where it went, `refused` why it didn't.
 * @typedef {object} Offer
 * @property {string} key - What asked for it: `feature:<id>` or `link:<href>`.
 * @property {HelpAction} action - A draft or a command.
 * @property {string} text - What goes in the box.
 * @property {'ask'|'done'|'refused'} phase - How far it has got.
 * @property {import('juggler/services').DraftResult} [result] - What the app said, once asked.
 * @property {boolean} triedNew - Whether a new conversation has been tried.
 * @property {boolean} [copied] - Whether a copy worked, once one was asked for.
 */

/** How many suggestions the home page shows. */
const FOR_YOU = 5;

/** Back and forward steps kept for a reader. */
const HISTORY_LIMIT = 50;

// One rhythm, widest first: the page's sections stand --space-24 apart, and the
// groups of a long list too, so each group reads as its own block; inside a
// section, its heading and its cards are --stack-gap apart, and a list of groups
// --space-12 below its heading; a group's heading sits --stack-gap over its
// panel; inside a card, its lines are --stack-gap-tight apart and its buttons
// --stack-gap below them. Only gaps space things: no child adds a margin to its
// parent's gap. The page ends --space-24 below its last line, so the last
// buttons never touch the board's edge.
//
// Width: the page fills the board, but nothing in it runs wider than a
// readable measure (--help-pin-measure). Home lays its tiles, cards and groups
// out in as many columns as fit, so a wide board shows more at once instead of
// longer lines; a topic page, which is reading, keeps to one column of that
// measure, as do search results and the head line.
injectStylesOnce('help-pin-styles', `
.help-pin {
  --help-pin-measure: 48rem;
  --help-pin-column: 22rem;

  display: flex;
  flex-direction: column;
  gap: var(--section-gap);
  padding-bottom: var(--space-24);
}

/* The head line stands in for the host's item toolbar: the pin's name, its
   glyph in the type's colour and the home glyph as one button home, in one
   tight group with back and forward, then the search taking the rest. The
   button's end padding matches the blank inside an arrow's square, so home
   sits as far from back as back from forward. */
.help-pin__head {
  display: flex;
  align-items: center;
  gap: var(--space-12);
  max-width: var(--help-pin-measure);
}

.help-pin__home.btn-icon {
  gap: var(--space-6);
  width: auto;
  padding-inline: var(--space-6);
  margin-inline-start: calc(-1 * var(--space-6));
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
  white-space: nowrap;
}

.help-pin__home-glyph {
  display: inline-flex;
  color: var(--text-secondary);
}

.help-pin__home:hover .help-pin__home-glyph {
  color: var(--text-primary);
}

.help-pin__name-glyph {
  display: inline-flex;
  color: var(--info);
}

.help-pin__name-glyph > span {
  width: 1.125rem;
  height: 1.125rem;
}

.help-pin__nav {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-2);
}

.help-pin[data-page="topic"] .help-pin__body > *,
.help-pin__results,
.help-pin__off,
.help-pin__ask {
  max-width: var(--help-pin-measure);
}

.help-pin__search {
  flex: 1;
  min-width: 0;
}

.help-pin__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-24);
}

/* What most people press ? for, as a row of tiles that wraps as the board
   narrows. The tracks fill the row whether or not a tile is in them, so on a
   wide board the tiles keep their width instead of stretching across it. */
.help-pin__quick {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
  gap: var(--stack-gap);
}

/* On home, a section of cards and the list of groups go into columns; a
   section's heading and notes span them. (Two classes, to outrank the
   section's own flex column.) */
.help-pin__section.help-pin__right-now,
.help-pin__section.help-pin__for-you,
.help-pin__groups {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(var(--help-pin-column), 100%), 1fr));
}

.help-pin__right-now > :not(.help-pin__card),
.help-pin__for-you > :not(.help-pin__card) {
  grid-column: 1 / -1;
}

.help-pin__groups {
  gap: var(--space-24) var(--section-gap);
  align-items: start;
}

/* A tile is flat and quiet: a hairline border on the lighter surface, and its
   glyph, level with the title's first line, the one thing in colour — its own
   tone (data-tone, from QUICK_TOPICS). Hover only deepens the surface and the
   border; nothing moves or casts a shadow. */
.help-pin__tile {
  --help-pin-tone: var(--accent-blue);

  all: unset;

  /* Back to the app's keyboard focus ring, which "all: unset" took away: these
     styles sit outside every layer, so they would otherwise win over it. */
  outline: revert-layer;
  outline-offset: revert-layer;
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: var(--space-10);
  padding: var(--pane-inset);
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.help-pin__tile[data-tone="purple"] { --help-pin-tone: var(--accent-purple); }
.help-pin__tile[data-tone="green"] { --help-pin-tone: var(--accent-green); }
.help-pin__tile[data-tone="orange"] { --help-pin-tone: var(--accent-orange); }
.help-pin__tile[data-tone="yellow"] { --help-pin-tone: var(--accent-yellow); }

.help-pin__tile:hover {
  border-color: var(--border-color);
  background: linear-gradient(var(--wash-1), var(--wash-1)), var(--bg-secondary);
}

@media (prefers-reduced-motion: reduce) {
  .help-pin__tile,
  .help-pin__card {
    transition: none;
  }
}

.help-pin__tile-glyph {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  height: calc(var(--font-size-body) * var(--leading-snug));
  color: var(--help-pin-tone);
}

.help-pin__tile-glyph > span {
  width: 1.125rem;
  height: 1.125rem;
}

.help-pin__tile-words {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.help-pin__tile-title {
  font-size: var(--font-size-body);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

.help-pin__tile-hint {
  font-size: var(--font-size-meta);
  line-height: var(--leading-tight);
  color: var(--text-secondary);
}

.help-pin__command {
  font-family: var(--font-mono);
}

.help-pin__section {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
}

.help-pin__heading {
  margin: 0;
  color: var(--text-secondary);
}

.help-pin__shortcuts {
  display: flex;
  flex-direction: column;
  gap: var(--space-24);
}

.help-pin__section:has(> .help-pin__groups) {
  gap: var(--space-12);
}

.help-pin__group {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
}

.help-pin__group-heading {
  margin: 0;
  font-size: var(--font-size-body);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

/* A group's heading in a list of groups sits over its panel of rows, in the
   accent, on the same left edge as the section's heading and the panel. */
.help-pin__groups > .help-pin__group > .help-pin__group-heading,
.help-pin__shortcuts > .help-pin__group > .help-pin__group-heading {
  font-size: var(--font-size-meta);
  color: var(--accent-blue-strong);
}

/* A card stands off the page on the lighter surface; on hover its border takes
   the section's accent: blue for a suggestion, purple for what fits right now. */
.help-pin__card {
  --help-pin-accent: var(--accent-blue);

  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
  padding: var(--pane-inset);
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-xl);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-sm);
  transition: box-shadow var(--transition-base), border-color var(--transition-base);
}

.help-pin__card:hover {
  border-color: color-mix(in srgb, var(--help-pin-accent) 35%, transparent);
  box-shadow: var(--shadow-md);
}

.help-pin__right-now .help-pin__card {
  --help-pin-accent: var(--accent-purple);
}

.help-pin__card.help-pin__ask {
  --help-pin-accent: var(--accent-green);
}

.help-pin__card .help-pin__title {
  font-size: var(--font-size-title);
}

/* A card or row that leads with a title link opens it from a click anywhere on
   it (the pin's delegated click handler), as a row does. */
.help-pin__card:has(.help-pin__title),
.help-pin__row:has(.help-pin__title) {
  cursor: pointer;
}

.help-pin__card:hover .help-pin__title {
  color: var(--accent-blue);
  text-decoration: underline;
}

.help-pin__card--known {
  border-style: dashed;
  border-color: var(--border-color);
  background: transparent;
  box-shadow: none;
}

.help-pin__card--known:hover {
  box-shadow: none;
}

.help-pin__card-text {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--stack-gap-tight);
}

.help-pin__title {
  all: unset;
  cursor: pointer;
  font-size: var(--font-size-body);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

.help-pin__title:hover,
.help-pin__title:focus-visible,
.help-pin__row:hover .help-pin__title {
  color: var(--accent-blue);
  text-decoration: underline;
}

.help-pin__label {
  font-size: var(--font-size-body);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

.help-pin__pitch,
.help-pin__reason,
.help-pin__status,
.help-pin__note,
.help-pin__meta {
  margin: 0;
  line-height: var(--leading-tight);
}

.help-pin__pitch {
  font-size: var(--font-size-body);
  color: var(--text-primary);
}

/* Why it is suggested, as a chip under the pitch. */
.help-pin__reason {
  padding: var(--space-2) var(--space-8);
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--info) 12%, transparent);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-medium);
  color: var(--accent-blue-strong);
}

.help-pin__right-now .help-pin__reason {
  background: color-mix(in srgb, var(--accent-purple) 14%, transparent);
  color: var(--accent-purple);
}

.help-pin__status,
.help-pin__note,
.help-pin__meta {
  font-size: var(--font-size-meta);
  color: var(--text-secondary);
}

/* What the last link or "Try it" could not do, said where the reader looks. */
.help-pin__notice {
  margin: 0;
  font-size: var(--font-size-meta);
  line-height: var(--leading-tight);
  color: var(--warning);
}

/* What a "Try it" or a link would put in the message box, shown before it goes
   there, and then where it went or why it didn't. */
.help-pin__offer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--stack-gap-tight);
  padding: var(--pane-inset);
  border: 0.0625rem solid var(--border-color);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
}

.help-pin__offer-text {
  margin: 0;
  font-family: var(--font-mono);
  font-size: var(--font-size-body);
  line-height: var(--leading-snug);
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.help-pin__offer .help-pin__actions {
  padding-top: var(--stack-gap-tight);
}

.help-pin__done {
  margin: 0;
  font-size: var(--font-size-meta);
  line-height: var(--leading-tight);
  color: var(--success);
}

.help-pin__actions,
.help-pin__chooser {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--toolbar-gap);
}

/* A list is one panel on the lighter surface, its rows split by hairlines and
   lit on hover. */
.help-pin__list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: var(--space-4);
  list-style: none;
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-xl);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-sm);
}

.help-pin__row {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--stack-gap) var(--space-10);
  border-radius: var(--radius-lg);
  transition: background var(--transition-fast);
}

.help-pin__row:hover {
  background: var(--wash-1);
}

.help-pin__row + .help-pin__row::before {
  content: "";
  position: absolute;
  inset: 0 var(--space-10) auto;
  border-top: 0.0625rem solid var(--border-subtle);
}

.help-pin__row:hover::before,
.help-pin__row:hover + .help-pin__row::before {
  border-top-color: transparent;
}

.help-pin__row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--stack-gap-tight) var(--stack-gap);
}

/* What the reader already does, as a small chip: green for in use, blue for tried. */
.help-pin__mark {
  padding: 0 var(--space-6);
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--success) 14%, transparent);
  font-size: var(--font-size-2xs);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-tight);
  color: var(--accent-green-strong);
  white-space: nowrap;
}

.help-pin__mark--tried {
  background: color-mix(in srgb, var(--info) 14%, transparent);
  color: var(--accent-blue-strong);
}

/* A shortcut whose keys the reader chose: a fact about the key, not about
   their use of it, so it wears no colour of its own. */
.help-pin__mark--changed {
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.help-pin__topic-head {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap-tight);
}

.help-pin__crumbs {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-4);
  font-size: var(--font-size-meta);
  line-height: var(--leading-snug);
  color: var(--text-secondary);
}

.help-pin__crumb {
  all: unset;
  cursor: pointer;
  color: var(--text-secondary);
}

.help-pin__crumb:hover,
.help-pin__crumb:focus-visible {
  color: var(--accent-blue);
  text-decoration: underline;
}

.help-pin__topic-title {
  margin: 0;
  font-size: var(--font-size-2xl);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
}

.help-pin__prose {
  font-size: var(--font-size-body);
  line-height: var(--leading-normal);
}

.help-pin__prose .markdown > :first-child {
  margin-top: 0;
}

.help-pin__prose .markdown > :last-child {
  margin-bottom: 0;
}

/* A body's section for someone who has tried the feature, folded shut for
   someone new to it. */
.help-pin__more {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
}

.help-pin__more-title {
  cursor: pointer;
  font-size: var(--font-size-body);
  font-weight: var(--font-weight-semibold);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

/* A shortcut row is two columns: its name and description, then its keys,
   which stand the height of both lines, centred, at the row's right edge so
   they line up down the table. */
.help-pin__row--shortcut {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-2) var(--section-gap);
  align-items: center;
}

.help-pin__row--shortcut > .help-pin__keys {
  grid-column: 2;
  grid-row: 1 / span 2;
}

.help-pin__keys {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-6);
}

.help-pin__key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.25rem;
  height: 2.25rem;
  padding: 0 var(--space-10);
  background: var(--bg-primary);
  border: 0.0625rem solid var(--border-color);
  border-radius: var(--radius-lg);
  box-shadow: 0 0.125rem 0 var(--border-color);
  color: var(--text-primary);
  font-family: -apple-system, system-ui, var(--font-ui), sans-serif;
  font-size: var(--font-size-lg);
  line-height: 1;
  letter-spacing: 0.05em;
}

.help-pin__footer {
  display: flex;
  flex-wrap: wrap;
  gap: var(--toolbar-gap);
  padding-top: var(--stack-gap);
  border-top: 0.0625rem solid var(--border-divider);
}
`);

/**
 * How deep a topic page starts, from the reader's status for its features:
 * `tried` when they have tried one and know none, `new` when they have tried
 * none, else `known` (a reference topic, with no features, reads as known).
 * @param {FeatureStatus[]} statuses
 * @returns {'new'|'tried'|'known'} It.
 */
function topicDepth(statuses) {
  if (statuses.length === 0 || statuses.some((s) => s.known)) return 'known';
  return statuses.some((s) => s.tried) ? 'tried' : 'new';
}

/**
 * @param {string} md - Markdown, its markers still in.
 * @returns {HTMLElement} It rendered, each heading given its section id
 *   (`help-<slug>`, the slug also in `data-section`).
 */
function prose(md) {
  const el = createElement('div', 'help-pin__prose');
  el.innerHTML = renderMarkdownWrapped(stripMarkers(md));
  for (const h of el.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const slug = sectionSlug(h.textContent || '');
    if (!slug) continue;
    h.id = `help-${slug}`;
    /** @type {HTMLElement} */ (h).dataset.section = slug;
  }
  return el;
}

/**
 * A topic's body at the reader's depth (see `help-topics.js`): its "More"
 * section first for someone who has tried the feature, folded shut after the
 * basics for someone new to it, in place for someone who knows it.
 * @param {string} md
 * @param {'new'|'tried'|'known'} depth
 * @returns {HTMLElement[]} The body's parts, in order.
 */
function bodyNodes(md, depth) {
  const { basics, more, moreTitle } = splitBody(md);
  const first = prose(basics);
  first.classList.add('help-pin__basics');
  if (more === null || moreTitle === null) return [first];
  if (depth === 'new') {
    const details = /** @type {HTMLDetailsElement} */ (createElement('details', 'help-pin__more'));
    const slug = sectionSlug(moreTitle);
    if (slug) {
      details.id = `help-${slug}`;
      details.dataset.section = slug;
    }
    details.append(createElement('summary', 'help-pin__more-title', moreTitle), prose(more));
    return [first, details];
  }
  const rest = prose(`### ${moreTitle}\n\n${more}`);
  rest.classList.add('help-pin__more');
  return depth === 'tried' ? [rest, first] : [first, rest];
}

/**
 * @param {string} label
 * @param {() => void} onClick
 * @param {string} [variant]
 * @returns {HTMLButtonElement} A small button.
 */
function button(label, onClick, variant = 'btn-secondary') {
  const b = /** @type {HTMLButtonElement} */ (createElement('button', `btn btn-sm ${variant}`, label));
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * @param {string} icon - The glyph's `icon-*` class (patterns/icons.css).
 * @param {() => void} onClick
 * @param {string} variant - The button's own class.
 * @returns {HTMLButtonElement} A square button holding the glyph; the caller names it.
 */
function iconButton(icon, onClick, variant) {
  const b = button('', onClick, `btn-icon btn-icon-lg ${variant}`);
  b.append(createElement('span', icon));
  return b;
}

/**
 * @param {string} text
 * @returns {HTMLElement} A section heading.
 */
function heading(text) {
  return createElement('h3', 'help-pin__heading caps-label-lg', text);
}

/**
 * @param {...(Node|null)} nodes
 * @returns {HTMLElement} A card's lines, kept closer together than its buttons.
 */
function cardText(...nodes) {
  const text = createElement('div', 'help-pin__card-text');
  for (const node of nodes) if (node) text.append(node);
  return text;
}

/**
 * @param {string} title
 * @param {HTMLElement} list
 * @returns {HTMLElement} A titled group of rows.
 */
function rowGroup(title, list) {
  const g = createElement('div', 'help-pin__group');
  g.append(createElement('h4', 'help-pin__group-heading', title), list);
  return g;
}

/**
 * The reader's place, as `saveViewState` hands it back. Untrusted.
 * @param {unknown} raw
 * @returns {{at: string|null, back: string[], forward: string[], query: string, everything: boolean}} It.
 */
function readViewState(raw) {
  const r = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
  /**
   * @param {unknown} v
   * @returns {string[]} The topic ids in it, the latest kept.
   */
  const topics = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(-HISTORY_LIMIT) : []);
  return {
    at: typeof r.at === 'string' ? r.at : null,
    back: topics(r.back),
    forward: topics(r.forward),
    query: typeof r.query === 'string' ? r.query : '',
    everything: r.everything === true,
  };
}

/**
 * HelpPin — the guide to Juggler that knows what the person already uses.
 *
 * Home leads with what most people press ? for ({@link QUICK_TOPICS}), the
 * same for everyone so it stays where they found it. Then what fits the
 * conversation in front of them now ("Right now"), then what the feature
 * ranker suggests from their use ("Suggestions based on your use"), then
 * every feature by group, which hides nothing. A first visit with no evidence
 * of what they know is asked that before the suggestions. Search finds features by name and pages by what
 * they say. Topics are pages; the one showing is the
 * pin's config (`{topic}`, none for home), so another viewer of the board, or
 * a request to open Help somewhere, lands on the same page. Back and forward
 * are the reader's own, kept in view state.
 *
 * What it reads and writes comes through one port, `services/guidance/help-guide.js`;
 * the app's is the default, and a test passes its own.
 * @class
 * @augments PinboardItemType
 */
class HelpPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'help',
    name: 'Help',
    version: '1.0.0',
    description: 'A guide to Juggler that knows what you already use',
    instances: 'single',
    // Last of the starting tabs, on the guide's home page.
    order: 90,
    defaultPin: true,
    toolbar: false,
    icon: 'icon-question',
    color: 'var(--info)',
  };

  /**
   * @param {HelpGuide} [guide] - What the guide reads and writes.
   */
  constructor(guide = appHelpGuide) {
    super();
    /** @private */
    this._guide = guide;
  }

  /**
   * @param {Record<string, unknown>} config
   * @returns {Record<string, unknown>} `{topic}` for a topic it has, else `{}` (home).
   */
  normalizeConfig(config) {
    return isTopic(this._guide.catalogue, config?.topic) ? { topic: config.topic } : {};
  }

  /** @returns {boolean} Always: there is one guide. */
  isSameConfig() {
    return true;
  }

  /**
   * Asked for again: a request naming a topic moves the guide there, and one
   * naming the topic '' moves it home; one naming none reveals it where the
   * reader left it.
   * @param {Record<string, unknown>} existing
   * @param {Record<string, unknown>} requested
   * @returns {Record<string, unknown>|null} The config to store, or null.
   */
  revisit(existing, requested) {
    if (requested?.topic === '') return existing?.topic ? {} : null;
    const next = this.normalizeConfig(requested ?? {});
    if (!next.topic || next.topic === existing?.topic) return null;
    return next;
  }

  /**
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's word.
   */
  describe() {
    return { title: t(this.name) };
  }

  /**
   * @param {HTMLElement} container
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    const guide = this._guide;
    const catalogue = guide.catalogue;
    let context = pinContext;
    const saved = readViewState(context.viewState);
    let at = /** @type {string} */ (this.normalizeConfig(context.pin.config).topic ?? '');
    const back = saved.back;
    let forward = saved.forward;
    // Moved here from elsewhere while this viewer was away: where it was is a step back.
    if (saved.at !== null && saved.at !== at) {
      back.push(saved.at);
      forward = [];
    }
    let query = saved.query;
    let everything = saved.everything;
    /** Whether the probes have been read, so the absence of evidence means something. */
    let settled = false;
    /** Suggestions noted as shown since the reader last arrived at home. */
    let noted = new Set();
    /** The suggestions on the page as last drawn: none unless it is home. */
    /** @type {string[]} */
    let showing = [];
    /** Whether the guide changed while out of sight, and the page waits to be drawn again. */
    let stale = false;
    /** @returns {boolean} Whether anyone can see the pin now. */
    const inSight = () => context.visibility?.isVisible() ?? true;
    /**
     * Note the suggestions on the page as shown, once each per arrival at home,
     * and only while someone can see them: a suggestion shown often enough
     * without being taken up sinks (feature-ranker.js).
     */
    const noteShowing = () => {
      if (context.signal.aborted || !inSight()) return;
      const fresh = showing.filter((id) => !noted.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) noted.add(id);
      guide.store.noteShown(fresh);
    };
    /** What the body last drew, so an unchanged page is not rebuilt. */
    let drawn = '';
    /**
     * The draft on offer: what a "Try it" or a link would put in the message
     * box, drawn under the card or the paragraph it came from, and what became
     * of it. One at a time; gone when the page changes.
     * @type {Offer|null}
     */
    let offer = null;

    const root = createElement('div', 'help-pin');
    const head = createElement('div', 'help-pin__head');
    const backButton = iconButton('icon-arrow-back', () => step(-1), 'help-pin__step');
    const forwardButton = iconButton('icon-arrow-forward', () => step(1), 'help-pin__step');
    const search = /** @type {HTMLInputElement} */ (createElement('input', 'help-pin__search field-input field-input-sm'));
    search.type = 'search';
    search.value = query;
    search.addEventListener('input', () => {
      query = search.value;
      if (at !== '') go('');
      else render();
    });
    // The pin draws no host toolbar (MANIFEST.toolbar), so its own head line
    // names it: the type's glyph and word with the home glyph, all one button
    // that goes home, then back, forward and the search. On home it stays
    // enabled (going home there only redraws), so the name is never dimmed.
    const homeButton = button('', () => go(''), 'btn-icon btn-icon-lg help-pin__home');
    const nameGlyph = createElement('span', 'help-pin__name-glyph');
    nameGlyph.setAttribute('aria-hidden', 'true');
    nameGlyph.append(createElement('span', 'icon-question'));
    const nameText = createElement('span', 'help-pin__name-text');
    const homeGlyph = createElement('span', 'help-pin__home-glyph');
    homeGlyph.setAttribute('aria-hidden', 'true');
    homeGlyph.append(createElement('span', 'icon-home'));
    homeButton.append(nameGlyph, nameText, homeGlyph);
    const nav = createElement('div', 'help-pin__nav');
    nav.append(homeButton, backButton, forwardButton);
    head.append(nav, search);
    const notice = createElement('p', 'help-pin__notice');
    notice.setAttribute('role', 'status');
    notice.hidden = true;
    const body = createElement('div', 'help-pin__body');
    root.append(head, notice, body);
    container.replaceChildren(root);

    const conversationId = () => context.active?.conversation?.id ?? null;

    /** @param {string} text - What to say; '' clears it. */
    const say = (text) => {
      notice.textContent = text;
      notice.hidden = !text;
    };

    /** @param {string} topic */
    const moveTo = (topic) => {
      at = topic;
      offer = null;
      say('');
      if (topic === '') noted = new Set();
      void context.updateConfig(topic ? { topic } : {}, { inPlace: true });
      render();
      for (let el = /** @type {HTMLElement|null} */ (container); el; el = el.parentElement) {
        if (el.scrollTop > 0) { el.scrollTop = 0; break; }
      }
    };
    /** @param {string} topic */
    const go = (topic) => {
      if (topic === at) { render(); return; }
      back.push(at);
      if (back.length > HISTORY_LIMIT) back.shift();
      forward = [];
      moveTo(topic);
    };
    /** @param {-1|1} dir */
    const step = (dir) => {
      const from = dir < 0 ? back : forward;
      const to = dir < 0 ? forward : back;
      const topic = from.pop();
      if (topic === undefined) return;
      to.push(at);
      moveTo(topic);
    };

    /**
     * Go to a topic, at a section of it: a section folded into a shut "More"
     * is opened.
     * @param {string} topic
     * @param {string} section - A section slug, or '' for the top.
     * @returns {boolean} Whether the topic, and the section if named, are here.
     */
    const goTo = (topic, section) => {
      if (!isTopic(catalogue, topic)) return false;
      go(topic);
      if (!section) return true;
      const el = /** @type {HTMLElement|null} */ (body.querySelector(`[data-section="${section}"]`));
      if (!el) return false;
      for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) {
        /** @type {HTMLDetailsElement} */ (d).open = true;
      }
      el.scrollIntoView?.({ block: 'start' });
      return true;
    };

    /**
     * @param {HelpAction} action
     * @returns {string} What to tell the reader when it did not happen.
     */
    const failure = (action) => {
      switch (action.kind) {
        case 'show': return t('That isn\u2019t on screen right now. It may be folded into a menu, or not shown in this window.');
        case 'help': return t('That part of Help isn\u2019t there.');
        default: return t('That can\u2019t be opened from here.');
      }
    };

    /**
     * Offer a draft: show what would go in the message box, under what asked
     * for it, and put nothing there yet.
     * @param {string} key - Where it is drawn: `feature:<id>` for a card, `link:<href>` for a link.
     * @param {HelpAction} action - A draft or a command.
     * @param {string} text - What would go in the box.
     */
    const openOffer = (key, action, text) => {
      say('');
      offer = { key, action, text, phase: 'ask', triedNew: false };
      render();
      /** @type {HTMLElement|null} */ (body.querySelector('.help-pin__offer [data-action="put"]'))?.focus();
    };

    /**
     * Put the draft on offer in a message box: the one being read, or a new
     * conversation's. The app refuses a box with text in it or a thread with a
     * turn running, and the offer then says why and what else there is.
     * @param {boolean} fresh - Whether to put it in a new conversation's box.
     */
    const putOffer = async (fresh) => {
      const o = offer;
      if (!o) return;
      const app = context.services?.app;
      /** @type {import('juggler/services').DraftResult} */
      let result = { drafted: false, reason: 'no-box' };
      try {
        if (app) result = await app.draft(o.text, fresh ? { newConversation: true } : undefined);
      } catch (err) {
        console.error('[Help] A draft failed:', err);
      }
      if (context.signal.aborted || offer !== o) return;
      offer = { ...o, phase: result.drafted ? 'done' : 'refused', result, triedNew: o.triedNew || fresh, copied: undefined };
      render();
    };

    /** Copy the draft on offer to the clipboard, for wherever the user wants it. */
    const copyOffer = async () => {
      const o = offer;
      if (!o) return;
      let copied = true;
      try {
        await copyToClipboard(o.text.trim());
      } catch (err) {
        console.error('[Help] Copying a draft failed:', err);
        copied = false;
      }
      if (context.signal.aborted || offer !== o) return;
      offer = { ...o, copied };
      render();
    };

    /**
     * Carry out a link's or a "Try it"'s action, and say so if it could not be
     * done. A draft or a command is offered first rather than carried out.
     * @param {HelpAction} action
     * @param {string} key - Where an offered draft is drawn (see {@link openOffer}).
     * @param {boolean} [translated] - Whether a draft's text is a catalogue message, to translate.
     */
    const act = (action, key, translated = false) => {
      const text = draftText(action, translated ? (s) => t(s) : undefined);
      if (text !== null) {
        openOffer(key, action, text);
        return;
      }
      say('');
      void runAction(action, { app: context.services?.app, go: goTo })
        .then((ok) => { if (!ok && !context.signal.aborted) say(failure(action)); })
        .catch((err) => {
          console.error('[Help] An action failed:', err);
          if (!context.signal.aborted) say(failure(action));
        });
    };

    /**
     * The draft on offer, drawn: in turn what it would put in the box, where it
     * went, or why it didn't go and what else the user can do with it.
     * @param {Offer} o
     * @returns {HTMLElement} The panel.
     */
    const offerPanel = (o) => {
      const panel = createElement('div', 'help-pin__offer');
      panel.dataset.offer = o.key;
      panel.dataset.phase = o.phase;
      panel.append(createElement(o.action.kind === 'command' ? 'code' : 'p', 'help-pin__offer-text', o.text.trim()));
      const actions = createElement('div', 'help-pin__actions');
      /**
       * @param {string} label
       * @param {string} name - Its `data-action`.
       * @param {() => void} onClick
       * @param {string} [variant]
       */
      const offerButton = (label, name, onClick, variant) => {
        const b = button(label, onClick, variant);
        b.dataset.action = name;
        actions.append(b);
      };
      const cancel = () => { offer = null; render(); };

      if (o.phase === 'ask') {
        const what = o.action.kind === 'command'
          ? (guide.commandDescription(o.action.id) || t('A slash command. It runs only when you send it.'))
          : t('A prompt to start from. You can change it before you send it.');
        panel.append(
          createElement('p', 'help-pin__pitch', what),
          createElement('p', 'help-pin__note', t('Nothing is sent until you send it yourself.')),
        );
        offerButton(t('Put it in the message box'), 'put', () => { void putOffer(false); }, 'btn-primary');
        offerButton(t('Cancel'), 'cancel', cancel, 'btn-ghost');
      } else if (o.phase === 'done') {
        const r = o.result;
        // Relayed, it is only handed over: the window it went to checks the box
        // again, and nothing comes back to say what it found.
        const where = r?.relayed
          ? (r.newConversation
            ? t('Handed to the window this board came from, to put in a new conversation\u2019s message box. Nothing was sent.')
            : t('Handed to the window this board came from, for its message box: it goes in only if that box is empty and no turn is running. Nothing was sent.'))
          : (r?.newConversation
            ? t('Put in a new conversation\u2019s message box. Nothing was sent.')
            : t('Put in this conversation\u2019s message box. Nothing was sent.'));
        const done = createElement('p', 'help-pin__done', where);
        done.setAttribute('role', 'status');
        panel.append(done);
      } else {
        const reason = o.result?.reason ?? 'no-box';
        const why = reason === 'busy'
          ? t('A turn is running in this conversation. Sent now, this would join that turn instead of starting its own, so it wasn\u2019t put in the message box.')
          : reason === 'not-empty'
            ? t('The message box already has text in it, so this wasn\u2019t added to it.')
            : o.triedNew
              ? t('Couldn\u2019t open a new conversation to put it in.')
              : t('There\u2019s no message box here to put it in.');
        const said = createElement('p', 'help-pin__notice', why);
        said.setAttribute('role', 'status');
        panel.append(said);
        if (o.copied !== undefined) {
          panel.append(o.copied
            ? createElement('p', 'help-pin__done', t('Copied. Paste it wherever you want it.'))
            : createElement('p', 'help-pin__notice', t('Couldn\u2019t copy it.')));
        }
        if (!o.triedNew) offerButton(t('Put it in a new conversation'), 'put-new', () => { void putOffer(true); }, 'btn-primary');
        offerButton(t('Copy'), 'copy', () => { void copyOffer(); });
        offerButton(t('Cancel'), 'cancel', cancel, 'btn-ghost');
      }
      if (actions.childElementCount) panel.append(actions);
      return panel;
    };

    /**
     * Draw the draft on offer, if any, under what asked for it on this page:
     * at the foot of its card, or after the paragraph or list item of its link.
     * @param {HTMLElement} page - The page being drawn.
     */
    const placeOffer = (page) => {
      if (!offer) return;
      const o = offer;
      if (o.key.startsWith('command:')) {
        const name = o.key.slice('command:'.length);
        const row = [...page.querySelectorAll('.help-pin__commands [data-command]')].find((el) => /** @type {HTMLElement} */ (el).dataset.command === name);
        row?.append(offerPanel(o));
        return;
      }
      if (o.key.startsWith('feature:')) {
        const id = o.key.slice('feature:'.length);
        const card = [...page.querySelectorAll('.help-pin__card')].find((el) => /** @type {HTMLElement} */ (el).dataset.feature === id);
        card?.append(offerPanel(o));
        return;
      }
      const href = o.key.slice('link:'.length);
      const link = [...page.querySelectorAll('a[href]')].find((a) => a.getAttribute('href') === href);
      const block = link?.closest('li, p, blockquote, h1, h2, h3, h4, h5, h6');
      if (!block) return;
      if (block.tagName === 'LI') block.append(offerPanel(o));
      else block.after(offerPanel(o));
    };

    // A topic body's links: an action link is carried out here, never followed.
    root.addEventListener('click', (e) => {
      const link = /** @type {Element|null} */ (e.target instanceof Element ? e.target.closest('a[href]') : null);
      const href = link?.getAttribute('href') ?? '';
      if (!href.startsWith('juggler:')) return;
      e.preventDefault();
      e.stopPropagation();
      const action = parseAction(href);
      if (action) act(action, `link:${href}`);
      else say(t('That link doesn\u2019t lead anywhere.'));
    });

    // A card or row with a title link opens it from a click anywhere on it, so
    // its whole area is the target while the title stays the one stop the
    // keyboard makes. Its own controls keep their clicks, and a press that
    // dragged out a selection was for the text, not the link.
    root.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const area = target?.closest('.help-pin__row, .help-pin__card');
      if (!target || !area || !root.contains(area)) return;
      if (target.closest('button, a, input, summary, .help-pin__offer')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && area.contains(selection.anchorNode)) return;
      /** @type {HTMLElement|null} */ (area.querySelector('.help-pin__title'))?.click();
    });

    /**
     * What "Try it" does: the feature's own action, else its topic unless that
     * is the page showing.
     * @param {Feature} feature
     * @returns {(() => void)|null} The handler, or null when there is nothing for it to do.
     */
    const tryIt = (feature) => {
      const action = tryItAction(feature.tryIt);
      if (action) return () => act(action, `feature:${feature.id}`, true);
      if (feature.topic !== at) return () => go(feature.topic);
      return null;
    };

    /**
     * @param {Feature} feature
     * @param {FeatureStatus} status
     * @returns {HTMLElement|null} The quiet mark a known or tried feature wears.
     */
    const mark = (feature, status) => {
      if (status.known) return createElement('span', 'help-pin__mark', t('You use this'));
      if (status.tried) return createElement('span', 'help-pin__mark help-pin__mark--tried', t('Tried'));
      return null;
    };

    /**
     * @param {Feature} feature
     * @returns {HTMLButtonElement} Its title, opening its topic.
     */
    const titleLink = (feature) => {
      const b = /** @type {HTMLButtonElement} */ (createElement('button', 'help-pin__title', t(feature.title)));
      b.type = 'button';
      b.addEventListener('click', () => go(feature.topic));
      return b;
    };

    /**
     * @param {Feature} feature
     * @param {FeatureStatus} status
     * @param {boolean} [withGroup]
     * @returns {HTMLElement} A browse row.
     */
    const row = (feature, status, withGroup = false) => {
      const li = createElement('li', 'help-pin__row');
      li.dataset.feature = feature.id;
      const top = createElement('div', 'help-pin__row-head');
      top.append(titleLink(feature));
      const m = mark(feature, status);
      if (m) top.append(m);
      li.append(top);
      const group = GROUPS.find((g) => g.id === feature.group);
      const meta = withGroup && group ? `${t(group.title)} \u00b7 ${t(feature.pitch)}` : t(feature.pitch);
      li.append(createElement('div', 'help-pin__meta', meta));
      return li;
    };

    /**
     * @param {string} topic
     * @returns {HTMLElement} A row for a topic no one feature stands for: its title, opening it.
     */
    const topicRow = (topic) => {
      const li = createElement('li', 'help-pin__row');
      li.dataset.topic = topic;
      const link = /** @type {HTMLButtonElement} */ (createElement('button', 'help-pin__title', t(topicTitle(catalogue, topic))));
      link.type = 'button';
      link.addEventListener('click', () => go(topic));
      li.append(link);
      return li;
    };

    /**
     * The slash commands there are, as the / menu lists them: each name offers
     * to put it in the message box, as a link to a command does.
     * @returns {HTMLElement} The list.
     */
    const commandList = () => {
      const section = createElement('section', 'help-pin__section help-pin__commands');
      section.append(heading(t('Every command')));
      const commands = guide.commands();
      if (commands.length === 0) {
        section.append(createElement('p', 'help-pin__note', t('Type / in the message box to see them.')));
        return section;
      }
      const list = createElement('ul', 'help-pin__list');
      for (const cmd of commands) {
        const li = createElement('li', 'help-pin__row');
        li.dataset.command = cmd.name;
        const top = createElement('div', 'help-pin__row-head');
        const name = /** @type {HTMLButtonElement} */ (createElement('button', 'help-pin__title help-pin__command', `/${cmd.name}`));
        name.type = 'button';
        name.addEventListener('click', () => act({ kind: 'command', id: cmd.name }, `command:${cmd.name}`));
        top.append(name);
        if (cmd.userDefined) top.append(createElement('span', 'help-pin__mark', t('Yours')));
        li.append(top);
        if (cmd.description) li.append(createElement('div', 'help-pin__meta', cmd.description));
        list.append(li);
      }
      section.append(list);
      return section;
    };

    /**
     * @param {RankInputs} inputs
     * @returns {HTMLElement[]} Home.
     */
    const home = (inputs) => {
      const implied = impliedGroups(inputs);
      const status = (/** @type {Feature} */ f) => featureStatus(f, inputs, implied);
      /** @type {HTMLElement[]} */
      const out = [];

      const q = query.trim().toLowerCase();
      if (q) {
        const matches = catalogue.filter((f) => {
          const group = GROUPS.find((g) => g.id === f.group);
          return [t(f.title), t(f.pitch), group ? t(group.title) : ''].some((s) => s.toLowerCase().includes(q));
        });
        // Then the pages that say it, beyond those of the features found.
        const found = new Set(matches.map((f) => f.topic));
        const pages = searchTopics(catalogue, q).filter((p) => !found.has(p.topic));
        const section = createElement('section', 'help-pin__section help-pin__results');
        if (matches.length === 0 && pages.length === 0) {
          section.append(createElement('p', 'help-pin__note', t('Nothing in Help matches \u201c{query}\u201d.', { query: query.trim() })));
        } else {
          const list = createElement('ul', 'help-pin__list');
          for (const f of matches) list.append(row(f, status(f), true));
          for (const p of pages) {
            const li = topicRow(p.topic);
            li.append(createElement('div', 'help-pin__meta', p.snippet));
            list.append(li);
          }
          section.append(list);
        }
        return [section];
      }

      // What most people press ? for, first and in the same place for everyone.
      const quick = createElement('nav', 'help-pin__quick');
      quick.setAttribute('aria-label', t('Common questions'));
      for (const { topic, hint, icon, tone } of QUICK_TOPICS) {
        const tile = /** @type {HTMLButtonElement} */ (createElement('button', 'help-pin__tile'));
        tile.type = 'button';
        tile.dataset.topic = topic;
        tile.dataset.tone = tone;
        const glyph = createElement('span', 'help-pin__tile-glyph');
        glyph.setAttribute('aria-hidden', 'true');
        glyph.append(createElement('span', icon));
        const words = createElement('span', 'help-pin__tile-words');
        words.append(
          createElement('span', 'help-pin__tile-title', t(topicTitle(catalogue, topic))),
          createElement('span', 'help-pin__tile-hint', t(hint)),
        );
        tile.append(glyph, words);
        tile.addEventListener('click', () => go(topic));
        quick.append(tile);
      }
      out.push(quick);

      const on = guide.guidanceOn();
      if (!on) {
        const note = createElement('section', 'help-pin__section help-pin__off');
        note.append(createElement('p', 'help-pin__note', t('Suggestions are off. Turn them on in Settings \u203a Appearance.')));
        note.append(createElement('div', 'help-pin__actions'));
        note.lastElementChild?.append(button(t('Open Settings'), () => act({ kind: 'settings', tab: 'appearance', query: {} }, '')));
        out.push(note);
      } else if (!everything) {
        // What fits the moment they pressed ? comes before what they might try
        // some day, and the suggestions leave out what it already shows.
        const now = relevantFeatures(catalogue, inputs.ledger ?? null, inputs.probes ?? {}, inputs.facts ?? {}, inputs.guide ?? null);
        if (now.length > 0) {
          const rightNow = createElement('section', 'help-pin__section help-pin__right-now');
          rightNow.append(heading(t('Right now')));
          for (const r of now) {
            const card = createElement('div', `help-pin__card${r.known ? ' help-pin__card--known' : ''}`);
            card.dataset.feature = r.id;
            card.append(cardText(
              titleLink(r.feature),
              createElement('p', 'help-pin__reason', t(r.reason.message, r.reason.params)),
              r.known ? createElement('p', 'help-pin__status', t('You know this; it helps here.')) : null,
            ));
            const tryHandler = tryIt(r.feature);
            if (tryHandler) {
              const actions = createElement('div', 'help-pin__actions');
              actions.append(button(t('Try it'), tryHandler));
              card.append(actions);
            }
            rightNow.append(card);
          }
          out.push(rightNow);
        }

        if (settled && askForLevel(catalogue, inputs)) {
          const chooser = createElement('section', 'help-pin__card help-pin__ask');
          chooser.append(cardText(
            heading(t('Which describes you?')),
            createElement('p', 'help-pin__note', t('Help uses this to choose what to show you first.')),
          ));
          const choices = createElement('div', 'help-pin__chooser');
          /** @type {Array<['new'|'some'|'expert', string]>} */
          const levels = [['new', t('New to Juggler')], ['some', t('I\u2019ve used it a bit')], ['expert', t('I know my way around')]];
          for (const [level, label] of levels) {
            const b = button(label, () => guide.store.setLevel(level));
            b.dataset.level = level;
            choices.append(b);
          }
          chooser.append(choices);
          out.push(chooser);
        }

        const inNow = new Set(now.map((r) => r.id));
        const suggestions = rankFeatures(catalogue, inputs.ledger ?? null, inputs.probes ?? {}, inputs.facts ?? {}, inputs.guide ?? null)
          .filter((s) => !inNow.has(s.id))
          .slice(0, FOR_YOU);
        const forYou = createElement('section', 'help-pin__section help-pin__for-you');
        forYou.append(heading(t('Suggestions based on your use')));
        if (suggestions.length === 0) {
          forYou.append(createElement('p', 'help-pin__note', t('Nothing new to suggest. Everything Juggler does is listed below.')));
        }
        for (const s of suggestions) {
          const card = createElement('div', 'help-pin__card');
          card.dataset.feature = s.id;
          card.append(cardText(
            titleLink(s.feature),
            createElement('p', 'help-pin__pitch', t(s.feature.pitch)),
            createElement('p', 'help-pin__reason', t(s.reason.message, s.reason.params)),
          ));
          const actions = createElement('div', 'help-pin__actions');
          const tryHandler = tryIt(s.feature);
          if (tryHandler) actions.append(button(t('Try it'), tryHandler, 'btn-primary'));
          const knows = button(t('I know this'), () => guide.store.markKnown(s.id));
          knows.dataset.action = 'known';
          const later = button(t('Not now'), () => guide.store.dismiss(s.id), 'btn-ghost');
          later.dataset.action = 'dismiss';
          actions.append(knows, later);
          card.append(actions);
          forYou.append(card);
        }
        out.push(forYou);

        showing = suggestions.map((s) => s.id);
        // After the page is drawn: the note is a write, and its echo redraws.
        queueMicrotask(noteShowing);
      }

      const browse = createElement('section', 'help-pin__section help-pin__browse');
      browse.append(heading(t('Everything')));
      const groups = createElement('div', 'help-pin__groups');
      for (const g of GROUPS) {
        const features = catalogue.filter((f) => f.group === g.id);
        if (features.length === 0) continue;
        const list = createElement('ul', 'help-pin__list');
        for (const f of features) list.append(row(f, status(f)));
        groups.append(rowGroup(t(g.title), list));
      }
      const reference = createElement('ul', 'help-pin__list');
      for (const topic of REFERENCE_TOPICS) reference.append(topicRow(topic));
      groups.append(rowGroup(t('Reference'), reference));
      browse.append(groups);
      out.push(browse);

      const footer = createElement('div', 'help-pin__footer');
      if (on) {
        footer.append(button(everything ? t('Show suggestions') : t('Show everything'), () => {
          everything = !everything;
          render();
        }, 'btn-ghost'));
      }
      footer.append(button(t('Reset what Help thinks I know'), () => guide.store.reset(), 'btn-ghost'));
      out.push(footer);
      return out;
    };

    /**
     * @param {RankInputs} inputs
     * @returns {HTMLElement[]} The page for the topic `at`.
     */
    const topicPage = (inputs) => {
      const implied = impliedGroups(inputs);
      const status = (/** @type {Feature} */ f) => featureStatus(f, inputs, implied);
      const features = topicFeatures(catalogue, at);
      /** @type {HTMLElement[]} */
      const out = [];

      const topicHead = createElement('header', 'help-pin__topic-head');
      const crumbs = createElement('nav', 'help-pin__crumbs');
      const homeCrumb = /** @type {HTMLButtonElement} */ (createElement('button', 'help-pin__crumb', t('Help')));
      homeCrumb.type = 'button';
      homeCrumb.addEventListener('click', () => go(''));
      crumbs.append(homeCrumb);
      const group = at === SHORTCUTS_TOPIC ? null : GROUPS.find((g) => g.id === features[0]?.group);
      if (group) crumbs.append(createElement('span', '', '\u203a'), createElement('span', '', t(group.title)));
      topicHead.append(crumbs, createElement('h2', 'help-pin__topic-title', t(topicTitle(catalogue, at))));
      out.push(topicHead);

      const md = topicBody(at);
      if (md) out.push(...bodyNodes(md, topicDepth(features.map(status))));

      if (at === SHORTCUTS_TOPIC) {
        out.push(shortcutTable(inputs));
      } else {
        for (const f of features) {
          const s = status(f);
          const card = createElement('section', 'help-pin__card');
          card.dataset.feature = f.id;
          const missing = f.requires.map((id) => catalogue.find((c) => c.id === id)).filter((c) => c && !status(c).known);
          const line = s.known
            ? (s.by === 'user' ? t('You told Help you know this.') : t('You use this.'))
            : s.tried ? t('You\u2019ve tried this.')
              : missing.length ? t('Builds on {features}.', { features: formatList(missing.map((c) => t(/** @type {Feature} */ (c).title))) })
                : t('New to you.');
          card.append(cardText(
            features.length > 1 ? createElement('h3', 'help-pin__group-heading', t(f.title)) : null,
            createElement('p', 'help-pin__pitch', t(f.pitch)),
            createElement('p', 'help-pin__status', line),
          ));
          const actions = createElement('div', 'help-pin__actions');
          const tryHandler = tryIt(f);
          if (tryHandler) actions.append(button(t('Try it'), tryHandler, 'btn-primary'));
          if (!s.known) actions.append(button(t('I know this'), () => guide.store.markKnown(f.id)));
          else if (s.by === 'user') actions.append(button(t('Forget that I know this'), () => guide.store.markKnown(f.id, false), 'btn-ghost'));
          if (actions.childElementCount) card.append(actions);
          out.push(card);
        }
      }
      if (at === SLASH_COMMANDS_TOPIC) out.push(commandList());

      // Related: what it builds on and what builds on it, the ones the reader
      // could take up next first.
      const own = new Set(features.map((f) => f.id));
      const related = catalogue.filter((c) => !own.has(c.id)
        && (c.requires.some((id) => own.has(id)) || features.some((f) => f.requires.includes(c.id))));
      if (related.length > 0 && at !== SHORTCUTS_TOPIC) {
        const ranked = related.map((c, index) => {
          const s = status(c);
          const ready = c.requires.every((id) => {
            const r = catalogue.find((x) => x.id === id);
            return !r || status(r).known;
          });
          return { c, s, key: [s.known ? 2 : ready ? 0 : 1, -c.weight, index] };
        }).sort((a, b) => compareKeys(a.key, b.key));
        const section = createElement('section', 'help-pin__section help-pin__related');
        section.append(heading(t('Related')));
        const list = createElement('ul', 'help-pin__list');
        for (const { c, s } of ranked) list.append(row(c, s));
        section.append(list);
        out.push(section);
      }
      return out;
    };

    /**
     * The live shortcut table, with the reader's own keys, each shortcut they
     * have used marked and each whose keys they changed saying so.
     * @param {RankInputs} inputs
     * @returns {HTMLElement} It.
     */
    const shortcutTable = (inputs) => {
      const implied = impliedGroups(inputs);
      const section = createElement('section', 'help-pin__shortcuts');
      const actions = createElement('div', 'help-pin__actions');
      actions.append(button(t('Open keyboard settings'), () => act({ kind: 'settings', tab: 'shortcuts', query: {} }, '')));
      section.append(actions);
      for (const group of shortcutTableForPlatform(isMac())) {
        const list = createElement('ul', 'help-pin__list');
        for (const def of group.shortcuts) {
          const li = createElement('li', 'help-pin__row help-pin__row--shortcut');
          const top = createElement('div', 'help-pin__row-head');
          top.append(createElement('span', 'help-pin__label', def.labelText));
          const feature = catalogue.find((f) => f.shortcutId === def.id);
          const m = feature ? mark(feature, featureStatus(feature, inputs, implied)) : null;
          if (m) top.append(m);
          if (def.customised) top.append(createElement('span', 'help-pin__mark help-pin__mark--changed', t('Your key')));
          const keys = createElement('span', 'help-pin__keys');
          for (const combo of def.keys) keys.append(createElement('kbd', 'help-pin__key', combo));
          li.append(top, createElement('div', 'help-pin__meta', def.descriptionText), keys);
          list.append(li);
        }
        section.append(rowGroup(t(group.category), list));
      }
      return section;
    };

    const render = () => {
      if (context.signal.aborted) return;
      stale = false;
      showing = [];
      const inputs = guide.inputs(conversationId());
      backButton.disabled = back.length === 0;
      forwardButton.disabled = forward.length === 0;
      if (at === '') homeButton.setAttribute('aria-current', 'page');
      else homeButton.removeAttribute('aria-current');
      root.dataset.page = at === '' ? 'home' : 'topic';
      const nodes = at === '' ? home(inputs) : topicPage(inputs);
      const holder = document.createElement('div');
      holder.append(...nodes);
      placeOffer(holder);
      // The same page drawn again is left alone, so a reader's place, focus
      // and selection survive the inputs ticking over.
      if (holder.innerHTML === drawn) return;
      drawn = holder.innerHTML;
      body.replaceChildren(...nodes);
    };

    const localiseChrome = () => {
      nameText.textContent = t('Help');
      backButton.setAttribute('aria-label', t('Back'));
      backButton.title = t('Back');
      forwardButton.setAttribute('aria-label', t('Forward'));
      forwardButton.title = t('Forward');
      homeButton.title = t('Home');
      search.placeholder = t('Search Help');
      search.setAttribute('aria-label', t('Search Help'));
    };
    localiseChrome();

    // Out of sight (another board tab, the board put away, the window in the
    // background) the guide's changes only mark the page stale, and it is drawn
    // again on coming back. Nothing counts as suggested until it is in sight.
    const sight = context.visibility;
    const stopWatchingSight = sight?.onChange((visible) => {
      if (!visible || context.signal.aborted) return;
      if (stale) render();
      else noteShowing();
    }) ?? null;
    /** Draw the page again now if it is in sight, or else on its return. */
    const refresh = () => {
      if (inSight()) render();
      else stale = true;
    };

    let subscribedTo = conversationId();
    let unsubscribe = guide.subscribe(subscribedTo, refresh);
    // The shortcuts page lists the reader's keys, which change from Settings.
    const stopWatchingShortcuts = onShortcutsChanged(() => { if (at === SHORTCUTS_TOPIC) refresh(); });
    render();
    void guide.settle().then(() => {
      settled = true;
      render();
    });

    return {
      update(next) {
        context = next;
        if (conversationId() !== subscribedTo) {
          unsubscribe();
          subscribedTo = conversationId();
          unsubscribe = guide.subscribe(subscribedTo, refresh);
        }
        render();
      },
      teardown() {
        unsubscribe();
        stopWatchingShortcuts();
        stopWatchingSight?.();
      },
      focus() {
        search.focus();
      },
      saveViewState() {
        return { at, back: back.slice(-HISTORY_LIMIT), forward: forward.slice(-HISTORY_LIMIT), query, everything };
      },
    };
  }
}

export default HelpPin;
