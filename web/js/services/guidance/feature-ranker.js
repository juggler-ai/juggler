//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The feature ranker — what to suggest to this person now, from the feature
 * catalogue ({@link module:services/guidance/feature-catalogue}). Pure: it
 * reads only what it is given, so the guide, the nudge engine and the tests all
 * get the same answer from the same inputs.
 *
 * The rules:
 * - **Known features are not suggested.** Known: the person said so ("I know
 *   this"), a level they chose or the evidence for the basics covers its group
 *   (see {@link impliedGroups}), or one of its `knownWhen` signals holds.
 * - **Tried features come back last**, as "more with X": used, but not on
 *   enough days to be known.
 * - **Not ready is not suggested**: a feature waits until everything in its
 *   `requires` is known.
 * - **Relevant now goes first**: a `relevantWhen` situation holds, and its
 *   reason is the one given.
 * - **Ignored sinks**: shown {@link SINK_AFTER_SHOWS} times and still not
 *   known, it goes below everything else.
 * - **Dismissed is gone.**
 *
 * Order: relevant, then new, then tried; within each, heavier `weight` first,
 * then catalogue order.
 * @module services/guidance/feature-ranker
 */

import { markForTranslation } from '../../../sdk/lib/i18n.js';
import { KNOWN_DAYS, BASICS_EVIDENCE, LEVEL_KNOWS } from './feature-catalogue.js';

/** @typedef {import('./feature-catalogue.js').Feature} Feature */
/** @typedef {import('./feature-catalogue.js').Signal} Signal */

/** Times a suggestion may be shown without being taken up before it sinks. */
export const SINK_AFTER_SHOWS = 3;

/**
 * The usage record, as usage-signals.js keeps it (only the parts read here).
 * @typedef {{veteran?: boolean, e?: Record<string, {n: number, d: number}>}} Ledger
 */

/**
 * What the person has told the guide. Stored by guide-state.js.
 * @typedef {object} GuideState
 * @property {'new'|'some'|'expert'} [level] - How they described themselves.
 * @property {Record<string, number>} known - Feature id → when they said "I know this".
 * @property {Record<string, number>} dismissed - Feature id → when they said "Not now".
 * @property {Record<string, number>} shown - Feature id → times it was suggested.
 */

/**
 * Everything a ranking reads.
 * @typedef {object} RankInputs
 * @property {Ledger|null} [ledger] - The usage record.
 * @property {Record<string, number>} [probes] - By {@link module:services/guidance/feature-catalogue.PROBES} name.
 * @property {Record<string, number>} [facts] - By SITUATION_FACTS name, for the moment in front of the person.
 * @property {Partial<GuideState>|null} [guide] - What the person told the guide.
 */

/**
 * @typedef {object} FeatureStatus
 * @property {boolean} known - Whether it is known.
 * @property {boolean} tried - Used, but not on enough days to be known.
 * @property {'user'|'level'|'evidence'|'usage'|'probe'|'fact'|null} by - What made it known.
 */

/**
 * One suggestion.
 * @typedef {object} Suggestion
 * @property {string} id - The feature's id.
 * @property {Feature} feature - Its catalogue entry.
 * @property {'new'|'tried'} state - Never used, or tried.
 * @property {boolean} relevant - A situation it fits holds now.
 * @property {{message: string, params: Record<string, number|string>}} reason - English; the view translates it.
 */

const REASON_START = markForTranslation('A good place to start.');
const REASON_NEXT = markForTranslation('Builds on what you already use.');
const REASON_MORE = markForTranslation('You\u2019ve tried this. There\u2019s more to it.');

/**
 * @param {Ledger|null|undefined} ledger
 * @param {string} event - An event name, or `prefix:*`.
 * @returns {{n: number, d: number}} Its count and distinct days (the most of any, for a prefix).
 */
function counter(ledger, event) {
  const e = ledger?.e ?? {};
  if (!event.endsWith(':*')) return { n: e[event]?.n ?? 0, d: e[event]?.d ?? 0 };
  const prefix = event.slice(0, -1);
  let n = 0;
  let d = 0;
  for (const [name, c] of Object.entries(e)) {
    if (!name.startsWith(prefix)) continue;
    n = Math.max(n, c?.n ?? 0);
    d = Math.max(d, c?.d ?? 0);
  }
  return { n, d };
}

/**
 * @param {Signal} signal
 * @param {RankInputs} inputs
 * @returns {boolean} Whether it holds.
 */
function holds(signal, inputs) {
  if ('event' in signal) return counter(inputs.ledger, signal.event).d >= (signal.days ?? KNOWN_DAYS);
  if ('probe' in signal) return (inputs.probes?.[signal.probe] ?? 0) >= (signal.min ?? 1);
  const v = inputs.facts?.[signal.fact];
  return typeof v === 'number' && v >= (signal.min ?? 1);
}

/**
 * The groups known as a whole: those a self-declared level covers, or, with
 * no level, the first steps when the record began for a returning user or any
 * {@link BASICS_EVIDENCE} holds. A level is the person's own word and so
 * outranks the evidence either way.
 * @param {RankInputs} inputs
 * @returns {{groups: Set<string>, by: 'level'|'evidence'}} The groups, and why.
 */
export function impliedGroups(inputs) {
  const level = inputs.guide?.level;
  if (level && LEVEL_KNOWS[level]) return { groups: new Set(LEVEL_KNOWS[level]), by: 'level' };
  const basics = inputs.ledger?.veteran === true || BASICS_EVIDENCE.some((s) => holds(s, inputs));
  return { groups: new Set(basics ? ['first-steps'] : []), by: 'evidence' };
}

/**
 * Whether one feature is known, or tried.
 * @param {Feature} feature
 * @param {RankInputs} inputs
 * @param {{groups: Set<string>, by: 'level'|'evidence'}} [implied] - {@link impliedGroups}, when already worked out.
 * @returns {FeatureStatus} Its status.
 */
export function featureStatus(feature, inputs, implied = impliedGroups(inputs)) {
  if (typeof inputs.guide?.known?.[feature.id] === 'number') return { known: true, tried: false, by: 'user' };
  if (implied.groups.has(feature.group)) return { known: true, tried: false, by: implied.by };
  if (feature.knownWhen === 'manual') return { known: false, tried: false, by: null };
  for (const signal of feature.knownWhen) {
    if (holds(signal, inputs)) {
      return { known: true, tried: false, by: 'event' in signal ? 'usage' : 'probe' in signal ? 'probe' : 'fact' };
    }
  }
  const tried = feature.knownWhen.some((s) => 'event' in s && counter(inputs.ledger, s.event).n > 0);
  return { known: false, tried, by: null };
}

/**
 * Whether a feature is known.
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {string} id
 * @param {RankInputs} inputs
 * @returns {boolean} False for an id the catalogue lacks.
 */
export function isFeatureKnown(catalogue, id, inputs) {
  const feature = catalogue.find((f) => f.id === id);
  return !!feature && featureStatus(feature, inputs).known;
}

/**
 * The first situation of a feature that holds now, or null.
 * @param {Feature} feature
 * @param {Record<string, number>|undefined} facts
 * @returns {import('./feature-catalogue.js').Relevance|null} It.
 */
function relevance(feature, facts) {
  for (const rule of feature.relevantWhen) {
    const v = facts?.[rule.fact];
    if (typeof v !== 'number') continue;
    if (rule.min !== undefined && v < rule.min) continue;
    if (rule.max !== undefined && v > rule.max) continue;
    return rule;
  }
  return null;
}

/**
 * Order two sort keys, element by element.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number} Negative, zero or positive, as `Array.prototype.sort` wants.
 */
export function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * @param {import('./feature-catalogue.js').Relevance} rule
 * @param {Record<string, number>|undefined} facts
 * @returns {{message: string, params: Record<string, number|string>}} The reason it gives.
 */
function relevanceReason(rule, facts) {
  return { message: rule.reason, params: rule.params ? rule.params(facts?.[rule.fact] ?? 0) : {} };
}

/**
 * One feature that fits the moment.
 * @typedef {object} RelevantFeature
 * @property {string} id - The feature's id.
 * @property {Feature} feature - Its catalogue entry.
 * @property {boolean} known - Whether the person already uses it.
 * @property {{message: string, params: Record<string, number|string>}} reason - English; the view translates it.
 */

/**
 * The features a situation that holds now makes worth a look, whatever the
 * person knows: the guide's "Right now". Unknown features come first and only
 * once ready (everything they require is known); known ones follow, as a
 * reminder. Dismissed features are left out. Within each, heavier first.
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {Ledger|null} ledger
 * @param {Record<string, number>} probes
 * @param {Record<string, number>} facts
 * @param {Partial<GuideState>|null} guideState
 * @returns {RelevantFeature[]} The features, best first.
 */
export function relevantFeatures(catalogue, ledger, probes, facts, guideState) {
  /** @type {RankInputs} */
  const inputs = { ledger, probes, facts, guide: guideState };
  const implied = impliedGroups(inputs);
  const status = new Map(catalogue.map((f) => [f.id, featureStatus(f, inputs, implied)]));
  const dismissed = guideState?.dismissed ?? {};
  /** @type {Array<RelevantFeature & {key: number[]}>} */
  const found = [];
  catalogue.forEach((feature, index) => {
    if (typeof dismissed[feature.id] === 'number') return;
    const rule = relevance(feature, facts);
    if (!rule) return;
    const known = status.get(feature.id)?.known === true;
    if (!known && !feature.requires.every((id) => status.get(id)?.known === true)) return;
    found.push({ id: feature.id, feature, known, reason: relevanceReason(rule, facts), key: [known ? 1 : 0, -feature.weight, index] });
  });
  found.sort((a, b) => compareKeys(a.key, b.key));
  return found.map(({ id, feature, known, reason }) => ({ id, feature, known, reason }));
}

/**
 * Whether the guide should ask the person how they would describe themselves:
 * they have not said, and nothing shows they know anything — no basics
 * evidence, and no feature known by what they did, set up or told the guide.
 * A project fact (an AGENTS.md, say) is about the project, not the person, so
 * it is no evidence.
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {RankInputs} inputs
 * @returns {boolean} True to ask.
 */
export function askForLevel(catalogue, inputs) {
  if (inputs.guide?.level) return false;
  const implied = impliedGroups(inputs);
  if (implied.groups.size > 0) return false;
  return !catalogue.some((f) => {
    const s = featureStatus(f, inputs, implied);
    return s.known && s.by !== 'fact';
  });
}

/**
 * The features to suggest now, best first.
 * @param {ReadonlyArray<Feature>} catalogue
 * @param {Ledger|null} ledger - The usage record.
 * @param {Record<string, number>} probes
 * @param {Record<string, number>} facts
 * @param {Partial<GuideState>|null} guideState
 * @returns {Suggestion[]} The suggestions.
 */
export function rankFeatures(catalogue, ledger, probes, facts, guideState) {
  /** @type {RankInputs} */
  const inputs = { ledger, probes, facts, guide: guideState };
  const implied = impliedGroups(inputs);
  /** @type {Map<string, FeatureStatus>} */
  const status = new Map(catalogue.map((f) => [f.id, featureStatus(f, inputs, implied)]));
  const dismissed = guideState?.dismissed ?? {};
  const shown = guideState?.shown ?? {};

  /** @type {Array<Suggestion & {key: number[]}>} */
  const ranked = [];
  catalogue.forEach((feature, index) => {
    const s = status.get(feature.id);
    if (!s || s.known || typeof dismissed[feature.id] === 'number') return;
    if (!feature.requires.every((id) => status.get(id)?.known === true)) return;
    const rule = relevance(feature, facts);
    const state = s.tried ? 'tried' : 'new';
    const reason = rule
      ? relevanceReason(rule, facts)
      : { message: state === 'tried' ? REASON_MORE : feature.requires.length ? REASON_NEXT : REASON_START, params: {} };
    const sunk = (shown[feature.id] ?? 0) >= SINK_AFTER_SHOWS ? 1 : 0;
    const tier = rule ? 0 : state === 'new' ? 1 : 2;
    ranked.push({ id: feature.id, feature, state, relevant: !!rule, reason, key: [sunk, tier, -feature.weight, index] });
  });
  ranked.sort((a, b) => compareKeys(a.key, b.key));
  return ranked.map((r) => ({ id: r.id, feature: r.feature, state: r.state, relevant: r.relevant, reason: r.reason }));
}
