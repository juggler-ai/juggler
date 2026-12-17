//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The help guide's topics. A topic is a page; its id is what the help pin's
 * config names. Every feature in the catalogue names its topic, and several
 * may share one (both ways of attaching something are `attachments`); a topic
 * shared like that needs a title of its own in {@link TOPIC_TITLES}, and one
 * with a single feature takes that feature's title.
 *
 * A topic's body is markdown written for people, keyed by topic id in
 * {@link TOPIC_BODIES} (`help-topic-bodies.js`), and English: unlike
 * titles and pitches it is not a translated message, so it is plain string
 * data the i18n extractor never sees. A topic without one shows its features
 * alone. The bodies follow `REGEN-CORPUS.md`'s rules for the corpus: no
 * backtick characters (they are template literals; paths and commands are
 * plain text), and a backslash the page must show is doubled.
 *
 * Two depths. A body may end with a section for someone who has tried the
 * feature: everything from its first `### More` heading line (for example
 * `### More with sub-threads`) on is that section ({@link splitBody}). The pin
 * shows it first to someone who has tried the feature, folded shut after the
 * basics to someone new to it, and in place to someone who knows it.
 *
 * A body acts on the app through links in the `juggler:` scheme
 * (`help-actions.js` has the grammar), written as ordinary markdown links at
 * the first natural mention of what they act on, in the basics rather than
 * the "More" section, which a new reader sees folded shut:
 * `[Settings › Providers](juggler:settings/providers)`,
 * `[/compact](juggler:command/compact)`, `[strategy picker](juggler:show/strategy-picker)`.
 * A cross-reference to another topic is a link too: `(see [Logs](juggler:help/logs))`,
 * with `#<section slug>` for a heading in it. The pin carries them out and
 * never follows them; every one must resolve, which the help-links test checks.
 * HTML comments are notes for authors, and {@link stripMarkers} removes them
 * before rendering.
 *
 * Reference topics ({@link REFERENCE_TOPICS}) are pages no feature names:
 * `shortcuts`, where the pin draws the live shortcut table, `troubleshooting`,
 * which sends each common problem to the page that fixes it, `whats-new`, a
 * hand-picked list of highlights revised before each release, and the pages
 * that say where things are kept.
 * @module about-juggler/lib/help-topics
 */

import { markForTranslation } from 'juggler/i18n';
import { TOPIC_BODIES } from './help-topic-bodies.js';

/** @typedef {import('../../../js/services/guidance/feature-catalogue.js').Feature} Feature */

/** Titles of topics that more than one feature shares, and of reference topics. English; the view translates them. */
const TOPIC_TITLES = Object.freeze({
  attachments: markForTranslation('Attachments'),
  shortcuts: markForTranslation('Keyboard shortcuts'),
  troubleshooting: markForTranslation('Fix a problem'),
  'whats-new': markForTranslation('What’s new'),
  storage: markForTranslation('Where things are stored'),
  logs: markForTranslation('Logs'),
});

/** The reference topic the live shortcut table is drawn on. */
export const SHORTCUTS_TOPIC = 'shortcuts';

/** The topic the live list of slash commands is drawn on. */
export const SLASH_COMMANDS_TOPIC = 'slash-commands';

/** Topics no feature names, in the order Help lists them. */
export const REFERENCE_TOPICS = Object.freeze([SHORTCUTS_TOPIC, 'troubleshooting', 'whats-new', 'storage', 'logs']);

/**
 * What most people press ? for, at the top of Help's home in this order for
 * everyone, so it is where they learned it was: each a topic, and a line on
 * what they find there, with the glyph (an `icon-*` class) it wears and the
 * tone (the tile's `data-tone`) the glyph is drawn in. English; the view
 * translates the lines.
 * @type {ReadonlyArray<{topic: string, hint: string, icon: string, tone: string}>}
 */
export const QUICK_TOPICS = Object.freeze([
  { topic: SHORTCUTS_TOPIC, hint: markForTranslation('Every key, and what Enter and Escape do'), icon: 'icon-terminal', tone: 'blue' },
  { topic: SLASH_COMMANDS_TOPIC, hint: markForTranslation('What you can type after /'), icon: 'icon-slash', tone: 'purple' },
  { topic: 'stop-and-steer', hint: markForTranslation('When it heads the wrong way'), icon: 'icon-thread', tone: 'green' },
  { topic: 'troubleshooting', hint: markForTranslation('No answer, slow, stuck, or asking too often'), icon: 'icon-live-help', tone: 'orange' },
  { topic: 'whats-new', hint: markForTranslation('Highlights, new and older'), icon: 'icon-auto-awesome', tone: 'yellow' },
]);

/** The heading line that starts a body's section for someone who has tried the feature. */
const MORE_HEADING = /^### More\b.*$/m;

/**
 * @param {ReadonlyArray<Feature>} catalogue
 * @returns {string[]} Every topic: those the catalogue names, in its order, then the reference topics.
 */
export function allTopics(catalogue) {
  const topics = new Set(catalogue.map((f) => f.topic));
  for (const t of REFERENCE_TOPICS) topics.add(t);
  return [...topics];
}

/**
 * @param {string} md - A topic body.
 * @returns {{basics: string, more: string|null, moreTitle: string|null}} The body
 *   before its `### More` heading, and the section from that heading on (with
 *   the heading's text apart), or null when it has none.
 */
export function splitBody(md) {
  const m = MORE_HEADING.exec(md);
  if (!m) return { basics: md, more: null, moreTitle: null };
  return {
    basics: md.slice(0, m.index).trimEnd(),
    more: md.slice(m.index + m[0].length).trim(),
    moreTitle: m[0].replace(/^###\s*/, '').trim(),
  };
}

/**
 * @param {string} md
 * @returns {string} It without its HTML-comment markers.
 */
export function stripMarkers(md) {
  return md.replace(/[ \t]*<!--[\s\S]*?-->[ \t]*\n?/g, '');
}

/**
 * @param {string} text - A heading's text.
 * @returns {string} Its section id: lower case, words joined by hyphens.
 */
export function sectionSlug(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {string} topic
 * @returns {Feature[]} The features the topic is about, in catalogue order.
 */
export function topicFeatures(catalogue, topic) {
  return catalogue.filter((f) => f.topic === topic);
}

/**
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {unknown} topic
 * @returns {boolean} Whether it names a topic.
 */
export function isTopic(catalogue, topic) {
  return typeof topic === 'string' && allTopics(catalogue).includes(topic);
}

/**
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {string} topic
 * @returns {string} Its English title.
 */
export function topicTitle(catalogue, topic) {
  const own = /** @type {Record<string, string>} */ (TOPIC_TITLES)[topic];
  if (own) return own;
  const features = topicFeatures(catalogue, topic);
  if (features.length !== 1) throw new Error(`help topic ${topic} is shared by ${features.length} features and has no title`);
  return /** @type {Feature} */ (features[0]).title;
}

/**
 * @param {string} topic
 * @returns {string|null} Its markdown body, or null when it has none.
 */
export function topicBody(topic) {
  return /** @type {Record<string, string>} */ (TOPIC_BODIES)[topic] ?? null;
}

/** How much of a page around a match a search result shows, in characters, each side. */
const SNIPPET_REACH = 70;

/**
 * @param {string} md - A topic body.
 * @returns {string} Its text as a reader sees it: no markers, link targets or markup.
 */
function plainText(md) {
  return stripMarkers(md)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|^#+\s*|^-\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The topics whose page says something, for a search: what Help finds beyond
 * the features' names. Pages are English, so a search in another language
 * finds them only by the words they share.
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {string} query - What was typed.
 * @returns {{topic: string, snippet: string}[]} Each topic whose page has it, in
 *   topic order, and the stretch of the page around its first mention.
 */
export function searchTopics(catalogue, query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  /** @type {{topic: string, snippet: string}[]} */
  const out = [];
  for (const topic of allTopics(catalogue)) {
    const md = topicBody(topic);
    if (!md) continue;
    const text = plainText(md);
    const at = text.toLowerCase().indexOf(q);
    if (at < 0) continue;
    const from = Math.max(0, at - SNIPPET_REACH);
    const to = Math.min(text.length, at + q.length + SNIPPET_REACH);
    out.push({ topic, snippet: `${from > 0 ? '\u2026' : ''}${text.slice(from, to).trim()}${to < text.length ? '\u2026' : ''}` });
  }
  return out;
}
