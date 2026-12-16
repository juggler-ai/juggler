//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The feature catalogue (`services/guidance/feature-catalogue.js`) and the
 * ranker over it (`feature-ranker.js`): what the help guide suggests to whom.
 * A wrong answer here is silent — a veteran shown the basics, a newcomer shown
 * extensions — so each rule is pinned on the real catalogue.
 *
 *   1. The catalogue is well-formed: unique ids, known groups, every
 *      prerequisite exists and none is circular, every signal names an event
 *      the usage record keeps, a probe or a fact, every situation a fact, and
 *      everything outside the first steps builds on something.
 *   2. A first-timer is shown the first steps and nothing else.
 *   3. A veteran (the record's `veteran` flag) is shown no first steps.
 *   4. Probes stand in for a young record: many conversations or a command of
 *      their own mean the basics are known, and a probe proves its feature.
 *   5. Prerequisites gate: a feature waits until what it builds on is known.
 *   6. Relevance boosts: a situation that holds puts its feature first, with
 *      its reason.
 *   7. Tried comes after new; shown and ignored sinks; dismissed and "I know
 *      this" are gone; a manual feature is known only by being told.
 *   8. A self-declared level outranks the evidence either way.
 * @module unit-tests/feature-ranker-test
 */

import {
  FEATURES, FEATURE_BY_ID, GROUPS, PROBES, SITUATION_FACTS,
} from '../../js/services/guidance/feature-catalogue.js';
import { rankFeatures, featureStatus, SINK_AFTER_SHOWS } from '../../js/services/guidance/feature-ranker.js';
import { isUsageEvent } from '../../js/services/guidance/usage-signals.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => void|Promise<void>} fn
   */
  const run = async (label, fn) => {
    try { await fn(); passed++; }
    catch (e) { failed++; errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  /**
   * @param {any} actual
   * @param {any} expected
   * @param {string} what
   */
  const eq = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${what}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    }
  };
  /**
   * @param {boolean} cond
   * @param {string} what
   */
  const ok = (cond, what) => { if (!cond) throw new Error(what); };

  /**
   * A usage record with each event used on the given number of days.
   * @param {Record<string, number>} days
   * @param {{veteran?: boolean}} [opts]
   * @returns {any} The ledger.
   */
  const ledger = (days, { veteran = false } = {}) => ({
    v: 1, since: 0, ...(veteran ? { veteran: true } : {}),
    e: Object.fromEntries(Object.entries(days).map(([name, d]) => [name, { n: Math.max(d, 1), f: 0, d, ld: '' }])),
  });
  const empty = ledger({});
  /**
   * @param {any} l
   * @param {{probes?: Record<string, number>, facts?: Record<string, number>, guide?: any}} [opts]
   * @returns {string[]} The suggested ids, best first.
   */
  const ids = (l, { probes = {}, facts = {}, guide = null } = {}) => rankFeatures(FEATURES, l, probes, facts, guide).map((s) => s.id);
  const firstSteps = FEATURES.filter((f) => f.group === 'first-steps').map((f) => f.id);
  /**
   * @param {string} id
   * @returns {string} Its group.
   */
  const groupOf = (id) => /** @type {string} */ (FEATURE_BY_ID.get(id)?.group);

  await run('1: the catalogue is well-formed', () => {
    const groups = new Set(GROUPS.map((g) => g.id));
    const seen = new Set();
    for (const f of FEATURES) {
      ok(!seen.has(f.id), `duplicate id ${f.id}`);
      seen.add(f.id);
      ok(groups.has(f.group), `${f.id}: unknown group ${f.group}`);
      ok(typeof f.title === 'string' && f.title.length > 0 && typeof f.pitch === 'string' && f.pitch.length > 0, `${f.id}: title and pitch`);
      ok(typeof f.topic === 'string' && /^[a-z0-9-]+$/.test(f.topic), `${f.id}: topic id`);
      ok(f.weight >= 1 && f.weight <= 10, `${f.id}: weight 1–10`);
      ok(f.group === 'first-steps' ? f.requires.length === 0 : f.requires.length > 0,
        `${f.id}: first steps build on nothing, everything else on something`);
      for (const r of f.requires) ok(FEATURE_BY_ID.has(r), `${f.id}: requires unknown ${r}`);
      if (f.knownWhen !== 'manual') {
        ok(f.knownWhen.length > 0, `${f.id}: no signal; use 'manual'`);
        for (const s of f.knownWhen) {
          if ('event' in s) {
            ok(s.event.endsWith(':*') ? isUsageEvent(`${s.event.slice(0, -1)}any`) : isUsageEvent(s.event), `${f.id}: ${s.event} is not a usage event`);
          } else if ('probe' in s) {
            ok(s.probe in PROBES, `${f.id}: ${s.probe} is not a probe`);
          } else {
            ok(s.fact in SITUATION_FACTS, `${f.id}: ${s.fact} is not a fact`);
          }
        }
      }
      for (const rule of f.relevantWhen) {
        ok(rule.fact in SITUATION_FACTS, `${f.id}: situation ${rule.fact} is not a fact`);
        ok(typeof rule.reason === 'string' && rule.reason.length > 0, `${f.id}: a situation needs its reason`);
      }
    }
    // No cycles: depth-first, a feature on the current path met again is one.
    /** @type {Map<string, 'open'|'done'>} */
    const mark = new Map();
    /**
     * @param {string} id - The feature.
     * @param {string[]} path - The features on the way to it.
     */
    const visit = (id, path) => {
      if (mark.get(id) === 'done') return;
      ok(mark.get(id) !== 'open', `prerequisite cycle: ${[...path, id].join(' → ')}`);
      mark.set(id, 'open');
      for (const r of FEATURE_BY_ID.get(id)?.requires ?? []) visit(r, [...path, id]);
      mark.set(id, 'done');
    };
    for (const f of FEATURES) visit(f.id, []);
  });

  await run('2: a first-timer sees the first steps only', () => {
    const got = ids(empty);
    eq([...got].sort(), [...firstSteps].sort(), 'every first step, nothing else');
    eq(got[0], 'send-message', 'the heaviest first');
    const s = /** @type {any} */ (rankFeatures(FEATURES, empty, {}, {}, null)[0]);
    eq([s.state, s.relevant, s.reason.message], ['new', false, 'A good place to start.'], 'as new, with the starting reason');
  });

  await run('3: a veteran sees no basics', () => {
    const got = ids(ledger({}, { veteran: true }));
    ok(got.length > 0, 'something is suggested');
    eq(got.filter((id) => groupOf(id) === 'first-steps'), [], 'no first step');
    ok(got.includes('threads') && got.includes('agents-md'), 'what builds on the basics is ready');
    const habits = ledger({ 'composer:send': 14, 'conversation:new': 14, 'thread:open': 5, 'tool:approve': 9, 'turn:stop': 3 });
    const regular = ids(habits);
    ok(!regular.includes('conversations') && !regular.includes('threads'), 'what they use every day is not suggested');
    eq(regular.filter((id) => groupOf(id) === 'first-steps'), [], 'a week of sends implies the first steps too');
  });

  await run('4: probes stand in for a young record', () => {
    eq(ids(empty, { probes: { conversations: 12 } }).filter((id) => groupOf(id) === 'first-steps'), [], 'many conversations');
    const commands = ids(empty, { probes: { 'user-commands': 2 } });
    eq(commands.filter((id) => groupOf(id) === 'first-steps'), [], 'a command of their own');
    eq(featureStatus(/** @type {any} */ (FEATURE_BY_ID.get('custom-commands')), { ledger: empty, probes: { 'user-commands': 2 } }).by, 'probe',
      'and the probe proves custom commands');
    ok(!ids(empty, { probes: { conversations: 6 } }).includes('conversations'), 'five or more conversations: running several is known');
  });

  await run('5: prerequisites gate', () => {
    const sending = ledger({ 'composer:send': 2 });
    ok(!ids(ledger({ 'composer:send': 1 })).includes('threads'), 'send tried once: threads wait');
    ok(ids(sending).includes('threads'), 'send known: threads are ready');
    ok(!ids(sending).includes('custom-commands'), 'custom commands wait for slash commands');
    ok(ids(ledger({ 'composer:send': 2, 'slash:compact': 1 })).includes('custom-commands'), 'one command run: custom commands are ready');
    ok(!ids(sending, { guide: { level: 'expert' } }).includes('extensions'), 'extensions wait for commands and skills');
  });

  await run('6: relevance boosts', () => {
    const base = ledger({ 'composer:send': 2 });
    const calm = ids(base);
    const slow = /** @type {any[]} */ (rankFeatures(FEATURES, base, {}, { 'turn-running-ms': 6 * 60_000 }, null));
    ok(slow[0].relevant, 'a long turn puts a relevant feature first');
    ok(slow.filter((s) => s.relevant).every((s, i) => slow[i].relevant), 'every relevant one ahead of the rest');
    const tasks = slow.find((s) => s.id === 'background-tasks');
    eq(tasks?.relevant, true, 'background tasks fit a long turn');
    eq(tasks?.reason.params, { minutes: 6 }, 'its reason says how long');
    ok(calm.indexOf('background-tasks') > slow.findIndex((s) => s.id === 'background-tasks'), 'it moved up');
    const noAgents = /** @type {any[]} */ (rankFeatures(FEATURES, base, {}, { 'instruction-files': 0 }, null));
    eq(noAgents[0].id, 'agents-md', 'a project with no AGENTS.md leads with it');
    ok(!ids(base, { facts: { 'instruction-files': 1 } }).includes('agents-md'), 'a project with one knows it');
  });

  await run('7: tried, ignored, dismissed, told', () => {
    const l = ledger({ 'composer:send': 2, 'thread:open': 1 });
    const got = rankFeatures(FEATURES, l, {}, {}, null);
    const threads = got.find((s) => s.id === 'threads');
    eq(threads?.state, 'tried', 'opened one thread once: tried');
    ok(got.filter((s) => s.state === 'new').every((s) => got.indexOf(s) < got.indexOf(/** @type {any} */ (threads))), 'after every new one');
    const lead = /** @type {string} */ (ids(l)[0]);
    const sunk = ids(l, { guide: { shown: { [lead]: SINK_AFTER_SHOWS } } });
    eq(sunk[sunk.length - 1], lead, 'shown and ignored: it sinks to the bottom');
    ok(!ids(l, { guide: { dismissed: { [lead]: 1 } } }).includes(lead), 'dismissed: gone');
    ok(!ids(l, { guide: { known: { [lead]: 1 } } }).includes(lead), '"I know this": gone');
    const agents = ledger({ 'composer:send': 2, 'slash:init': 1 });
    ok(ids(agents).includes('fast-tests'), 'a manual feature is suggested');
    ok(ids(agents, { facts: { 'turn-running-ms': 10 * 60_000 } }).indexOf('fast-tests') < ids(agents).indexOf('fast-tests'), 'and boosted by a long turn');
    ok(!ids(agents, { guide: { known: { 'fast-tests': 1 } } }).includes('fast-tests'), 'and known only when they say so');
  });

  await run('8: a self-declared level', () => {
    const vet = ledger({}, { veteran: true });
    eq(ids(vet, { guide: { level: 'new' } }).filter((id) => groupOf(id) === 'first-steps').sort(), [...firstSteps].sort(),
      '"new to Juggler" brings the first steps back, whatever the evidence');
    eq(ids(empty, { guide: { level: 'some' } }).filter((id) => groupOf(id) === 'first-steps'), [], '"used it a bit": first steps known');
    const expert = ids(empty, { guide: { level: 'expert' } });
    eq(expert.filter((id) => ['first-steps', 'everyday'].includes(groupOf(id))), [], '"I know my way around": everyday known too');
    ok(expert.includes('agents-md') && expert.includes('cheaper-models'), 'and the deeper features are what is left');
  });

  return { passed, failed, errors };
}
