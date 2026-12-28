//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The nudge engine (`services/guidance/nudge-engine.js`): every rule deciding
 * whether a hint is shown, driven here over a fake catalogue, a fake clock and
 * fake usage counts so each rule is seen on its own.
 *
 *   1. Retirement: an entry whose `feature` is known never shows.
 *   2. One at a time: a surface gets the first eligible entry, nothing during a
 *      running turn, and only entries for that surface.
 *   3. Dismissal, by scope: user (everywhere), project (this project only),
 *      conversation (this conversation, this page) — and a cooldown that lets a
 *      dismissed entry come back.
 *   4. The teaching budget: one new teaching hint a day, and a started one
 *      lapses after its lifetime.
 *   5. Returning users are never taught.
 *   6. Back-off: two dismissed teaching hints bring the offer to switch them off.
 *   7. The off switch silences tips and teaching, and leaves situational hints
 *      as their bare actions.
 *   8. The off state migrates from the legacy tips preference.
 *   9. The real catalogue is well-formed: unique ids, features the feature
 *      catalogue has, commands that exist.
 *  14. long-turn: due once a running turn passes LONG_TURN_MS, with the engine
 *      saying when; never with guidance off; snoozed by ×; retired once the
 *      guide's long-turn features are known; absent when Help cannot open.
 *  15. "Learn more" links a hint's feature topic, but not in its buttons-only form.
 *  16. large-conversation: from 25 MB, on the root thread, saying the size, and
 *      in place of long-conversation while it applies.
 *  13. The real catalogue retires through the feature catalogue: usage, a
 *      probe or "I know this" in the guide each retire the hints teaching it. (Its kinds and surfaces are `NudgeEntry`'s
 *      types, so the type checker holds those.)
 * @module unit-tests/nudge-engine-test
 */

import { createNudgeEngine, migrateLegacyGuidance, TEACH_GAP_MS, TEACH_LIFETIME_MS } from '../../js/services/guidance/nudge-engine.js';
import { NUDGES } from '../../js/services/guidance/nudge-catalogue.js';
import { FEATURES, FEATURE_BY_ID, LONG_TURN_MS } from '../../js/services/guidance/feature-catalogue.js';
import { isFeatureKnown } from '../../js/services/guidance/feature-ranker.js';

/**
 * A usage record, as the ledger keeps it, from counts and day counts.
 * @param {Record<string, number>} counts
 * @param {Record<string, number>} days - Distinct days; an event counted but not listed here was used on one day.
 * @returns {{e: Record<string, {n: number, d: number}>}} The ledger.
 */
function ledgerOf(counts, days) {
  /** @type {Record<string, {n: number, d: number}>} */
  const e = {};
  for (const name of new Set([...Object.keys(counts), ...Object.keys(days)])) {
    const n = counts[name] ?? 0;
    e[name] = { n, d: days[name] ?? (n > 0 ? 1 : 0) };
  }
  return { e };
}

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

  const HOUR = 3600_000;

  /** @type {any[]} */
  const CATALOGUE = [
    { id: 'tip-a', kind: 'tip', surface: 'empty-hint', title: 'A', body: 'a', feature: 'fa' },
    { id: 'situ', kind: 'situational', surface: 'footer', title: 'Long', body: 'long', scope: 'conversation',
      when: (/** @type {any} */ ctx) => ctx.long === true, compactWhen: (/** @type {any} */ u) => u.any('slash:compact'),
      actions: [{ label: 'Compact', command: 'compact' }] },
    { id: 'proj', kind: 'situational', surface: 'empty-hint', title: 'P', body: 'p', scope: 'project',
      when: () => true, actions: [{ label: 'Do', command: 'compact' }] },
    { id: 'teach-1', kind: 'teach', surface: 'footer', title: 'T1', body: 't1', feature: 'fx',
      when: () => true, actions: [] },
    { id: 'teach-2', kind: 'teach', surface: 'footer', title: 'T2', body: 't2', feature: 'fy',
      when: () => true, actions: [] },
    { id: 'offer', kind: 'offer', surface: 'footer', title: 'Off?', body: 'off?',
      actions: [{ label: 'Turn off', run: 'turn-off-guidance' }, { label: 'Keep', run: 'keep-guidance' }] },
    { id: 'cooled', kind: 'situational', surface: 'side', title: 'C', body: 'c', scope: 'user', cooldownMs: 10 * HOUR,
      when: () => true, actions: [] },
  ];

  /**
   * A fresh engine over in-memory state.
   * @param {{counts?: Record<string, number>, veteran?: boolean, user?: any, project?: any}} [opts]
   * @returns {{engine: ReturnType<typeof createNudgeEngine>, clock: {t: number}, counts: Record<string, number>, store: {user: any, project: any}}} The rig.
   */
  const make = ({ counts = {}, veteran = false, user = null, project = null } = {}) => {
    const clock = { t: Date.UTC(2026, 9, 1, 9) };
    const store = { user, project };
    const usage = {
      count: (/** @type {string} */ e) => counts[e] ?? 0,
      any: (/** @type {string} */ p) => Object.entries(counts).some(([k, n]) => k.startsWith(p) && n > 0),
      isVeteran: () => veteran,
    };
    /** @type {Record<string, string>} */
    const featureEvent = { fa: 'shortcut:a', fx: 'slash:x', fy: 'slash:y' };
    const engine = createNudgeEngine({
      catalogue: CATALOGUE,
      usage,
      known: (featureId) => (counts[featureEvent[featureId]] ?? 0) > 0,
      now: () => clock.t,
      user: { load: () => store.user, save: (/** @type {any} */ s) => { store.user = JSON.parse(JSON.stringify(s)); } },
      project: { load: () => store.project, save: (/** @type {any} */ s) => { store.project = JSON.parse(JSON.stringify(s)); } },
    });
    return { engine, clock, counts, store };
  };

  /**
   * @param {any} n - What nudgeFor returned.
   * @returns {string|null} Its id, or null.
   */
  const id = (n) => n?.id ?? null;

  await run('1: retirement', () => {
    const { engine, counts } = make();
    eq(id(engine.nudgeFor('footer', {})), 'teach-1', 'the first teaching hint');
    counts['slash:x'] = 1;
    eq(id(engine.nudgeFor('footer', {})), 'teach-2', 'teach-1 retired by its usage, the next one is up');
  });

  await run('2: one per surface, none mid-turn, priority order', () => {
    const { engine } = make();
    eq(id(engine.nudgeFor('footer', { long: true })), 'situ', 'the first eligible entry wins');
    eq(engine.nudgeFor('footer', { long: true, turnActive: true }), null, 'nothing while a turn runs');
    eq(id(engine.nudgeFor('empty-hint', {})), 'proj', 'tips are not nudges; the empty hint gets its situational');
    eq(engine.nudgeFor('nowhere', {}), null, 'an unknown surface');
  });

  await run('3: dismissal by scope, and cooldown', () => {
    const rig = make();
    rig.engine.dismiss('situ', { conversationId: 'c1' });
    eq(id(rig.engine.nudgeFor('footer', { long: true, conversationId: 'c1' })), 'teach-1', 'dismissed in c1');
    eq(id(rig.engine.nudgeFor('footer', { long: true, conversationId: 'c2' })), 'situ', 'but not in c2');
    eq(rig.store.user?.dismissed?.situ, undefined, 'a conversation dismissal is not persisted');

    rig.engine.dismiss('proj', {});
    eq(rig.engine.nudgeFor('empty-hint', {}), null, 'a project dismissal holds');
    eq(typeof rig.store.project?.dismissed?.proj, 'number', 'and is stored in the project realm');
    eq(rig.store.user?.dismissed?.proj, undefined, 'not the user realm');

    rig.engine.dismiss('cooled', {});
    eq(rig.engine.nudgeFor('side', {}), null, 'cooling down');
    rig.clock.t += 11 * HOUR;
    eq(id(rig.engine.nudgeFor('side', {})), 'cooled', 'back after its cooldown');
  });

  await run('4: one new teaching hint a day; a started one lapses', () => {
    const { engine, clock, counts } = make();
    eq(id(engine.nudgeFor('footer', {})), 'teach-1', 'first');
    engine.noteShown('teach-1');
    counts['slash:x'] = 1; // learnt it
    eq(id(engine.nudgeFor('footer', {})), null, 'teach-2 waits for the gap');
    clock.t += TEACH_GAP_MS + 1;
    eq(id(engine.nudgeFor('footer', {})), 'teach-2', 'after the gap');
    engine.noteShown('teach-2');
    clock.t += TEACH_LIFETIME_MS + 1;
    eq(engine.nudgeFor('footer', {}), null, 'a hint shown past its lifetime lapses');
  });

  await run('5: returning users are not taught', () => {
    const { engine } = make({ veteran: true });
    eq(engine.nudgeFor('footer', {}), null, 'no teaching');
    eq(id(engine.nudgeFor('footer', { long: true })), 'situ', 'situational still shows');
  });

  await run('6: two teaching dismissals bring the offer', () => {
    const { engine, clock } = make();
    engine.noteShown('teach-1');
    engine.dismiss('teach-1', {});
    clock.t += TEACH_GAP_MS + 1;
    eq(id(engine.nudgeFor('footer', {})), 'teach-2', 'one dismissal: carry on');
    engine.noteShown('teach-2');
    engine.dismiss('teach-2', {});
    eq(id(engine.nudgeFor('footer', {})), 'offer', 'two: offer to switch off');
    engine.runAction({ run: 'keep-guidance' });
    eq(engine.nudgeFor('footer', {}), null, 'kept: the offer goes, and is not made again');
    eq(engine.shown(), true, 'guidance still on');
  });

  await run('7: the off switch', () => {
    const { engine } = make();
    engine.setShown(false);
    eq(engine.shown(), false, 'off');
    eq(engine.nudgeFor('footer', {}), null, 'no teaching');
    const n = engine.nudgeFor('footer', { long: true });
    eq(id(n), 'situ', 'situational still there');
    eq(n?.compact, true, 'as bare actions');
    engine.setShown(true);
    eq(engine.nudgeFor('footer', { long: true })?.compact, false, 'on again: with its copy');
  });

  await run('7b: compactWhen drops the copy for someone who knows', () => {
    const { engine } = make({ counts: { 'slash:compact': 1 } });
    eq(engine.nudgeFor('footer', { long: true })?.compact, true, 'they have compacted before');
  });

  await run('8: legacy off migrates', () => {
    eq(migrateLegacyGuidance({ off: true, seen: [] })?.off, true, 'off carried over');
    eq(migrateLegacyGuidance({ seen: ['x'] })?.off, undefined, 'on stays on');
    eq(migrateLegacyGuidance(null), null, 'nothing to migrate');
    const { engine } = make({ user: migrateLegacyGuidance({ off: true }) });
    eq(engine.shown(), false, 'an engine over migrated state is off');
  });

  /**
   * An engine over the real catalogue.
   * @param {{counts?: Record<string, number>, days?: Record<string, number>, veteran?: boolean, facts?: Record<string, Record<string, any>>, probes?: Record<string, number>, guide?: any}} [opts]
   * @returns {ReturnType<typeof createNudgeEngine>} The engine.
   */
  const real = ({ counts = {}, days = {}, veteran = false, facts = {}, probes = {}, guide = null, now = Date.now, canRun = undefined } = {}) => {
    /** @type {any} */
    let user = null;
    /** @type {any} */
    let project = null;
    return createNudgeEngine({
      catalogue: NUDGES,
      usage: {
        count: (e) => counts[e] ?? 0,
        any: (p) => Object.entries(counts).some(([k, n]) => k.startsWith(p) && n > 0),
        isVeteran: () => veteran,
        days: (/** @type {string} */ e) => days[e] ?? 0,
      },
      facts: { get: (name, key) => (key === undefined ? undefined : facts[name]?.[key]) },
      known: (featureId) => isFeatureKnown(FEATURES, featureId, { ledger: ledgerOf(counts, days), probes, facts: {}, guide }),
      user: { load: () => user, save: (s) => { user = s; } },
      project: { load: () => project, save: (s) => { project = s; } },
      now,
      ...(canRun ? { canRun } : {}),
    });
  };
  const root = { threadItemId: null, conversation: { id: 'c1' } };
  const sub = { threadItemId: 'msg_1', conversation: { id: 'c1' } };

  await run('10: long-conversation', () => {
    const e = real();
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 100_000 } })), 'long-conversation', 'at 75%');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 50_000, budget: 100_000 } })), null, 'not at 50%');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 450_000, budget: 1_000_000 } })), 'long-conversation',
      'at 450k of a million: long whatever the fraction');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 350_000, budget: 1_000_000 } })), null, 'not at 350k of a million');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 0 } })), null, 'not with no known window');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: sub, tokens: { total: 75_000, budget: 100_000 } })), 'long-subthread', 'its sub-thread twin on a sub-thread');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, turnActive: true, tokens: { total: 75_000, budget: 100_000 } })), null, 'not mid-turn');
    const n = e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 100_000 } });
    eq(n?.actions.map((a) => a.command ?? a.run), ['compact', 'handoff', 'open-help'], 'compact, hand off, and learn more');
    eq(n?.compact, false, 'with its copy, for someone who has not compacted');
    eq(real({ counts: { 'slash:handoff': 1 } }).nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 100_000 } })?.compact,
      true, 'buttons only once they have');
    e.dismiss('long-conversation', { conversationId: 'c1' });
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 100_000 } })), null, 'dismissed for c1');
    eq(id(e.nudgeFor('footer', { conversationId: 'c2', thread: root, tokens: { total: 75_000, budget: 100_000 } })), 'long-conversation', 'not for c2');
  });

  await run('16: large-conversation', () => {
    /**
     * @param {number|undefined} mb - The c1 document's size fact.
     * @returns {ReturnType<typeof createNudgeEngine>} An engine over it.
     */
    const sized = (mb) => real({ facts: mb === undefined ? {} : { 'conversation-size-mb': { c1: mb } } });
    const c1 = { conversationId: 'c1', thread: root };
    const long = { ...c1, tokens: { total: 75_000, budget: 100_000 } };
    eq(id(sized(25).nudgeFor('footer', c1)), 'large-conversation', 'at 25 MB');
    eq(id(sized(24).nudgeFor('footer', c1)), null, 'not at 24 MB');
    eq(id(sized(undefined).nudgeFor('footer', c1)), null, 'not before a size is known');
    eq(id(sized(40).nudgeFor('footer', { ...c1, thread: sub })), null, 'not on a sub-thread');
    const n = sized(40).nudgeFor('footer', c1);
    eq(n?.params, { mb: 40 }, 'says the size');
    eq(n?.actions.map((a) => a.command ?? a.run), ['handoff'], 'hand off');
    const both = sized(40);
    eq(id(both.nudgeFor('footer', long)), 'large-conversation', 'ahead of long-conversation, which compacting would not cure');
    both.dismiss('large-conversation', { conversationId: 'c1' });
    eq(id(both.nudgeFor('footer', long)), null, 'and closing it stands long-conversation down too: one hint about the same remedy');
    eq(id(sized(24).nudgeFor('footer', long)), 'long-conversation', 'long-conversation as before below the size');
  });

  // A heavy setup: most of what every message sends is one source someone can
  // act on. The numbers are the measured GLM "hello" (Atlassian's 26 tools) and
  // its claudecode twin.
  /**
   * @param {Array<{kind: any, tokens: number, fixed: boolean, server?: string, toolCount?: number}>} parts
   * @param {string} [ownContextBy]
   * @returns {{breakdown: any, ownContextBy: string}} A breakdown as the footer reports it.
   */
  const setup = (parts, ownContextBy = '') => ({
    breakdown: {
      parts,
      total: parts.reduce((s, p) => s + p.tokens, 0),
      fixed: parts.reduce((s, p) => s + (p.fixed ? p.tokens : 0), 0),
      approximate: false,
    },
    ownContextBy,
    atStart: true,
  });
  const juggler = [
    { kind: 'tools', toolCount: 32, tokens: 8_500, fixed: true },
    { kind: 'system', tokens: 1_400, fixed: true },
    { kind: 'conversation', tokens: 50, fixed: false },
  ];
  const atlassian = { kind: 'mcp', server: 'atlassian', toolCount: 26, tokens: 18_600, fixed: true };
  const window128k = { total: 0, budget: 128_000 };

  await run('10c: heavy setup', () => {
    const e = real();
    const heavy = { conversationId: 'c1', thread: root, tokens: window128k, contextBreakdown: setup([atlassian, ...juggler]) };
    const n = e.nudgeFor('footer', heavy);
    eq(id(n), 'mcp-heavy', 'one MCP server holding most of a 28k setup on a 128k window');
    eq([n?.params?.server, n?.params?.count], ['atlassian', 26], 'names the server and its tool count');
    eq(n?.actions.map((a) => a.run), ['open-mcp-settings', 'show-context-breakdown'], 'manage it, or see the breakdown');

    eq(id(e.nudgeFor('footer', { ...heavy, contextBreakdown: setup([{ ...atlassian, tokens: 4_000 }, ...juggler]) })), null,
      'not below the threshold');
    eq(id(e.nudgeFor('footer', { ...heavy, tokens: { total: 0, budget: 100_000 }, contextBreakdown: setup([{ ...atlassian, tokens: 9_000 }, ...juggler]) })), null,
      'not when the server is under half of it');
    eq(id(e.nudgeFor('footer', { ...heavy, turnActive: true })), null, 'not mid-turn');
    eq(id(e.nudgeFor('footer', { ...heavy, contextBreakdown: undefined })), null, 'not without a breakdown');
    eq(id(e.nudgeFor('footer', { ...heavy, tokens: { total: 0, budget: 1_000_000 } })), null,
      'not when the setup is a small share of the window');
    eq(id(e.nudgeFor('footer', { ...heavy, contextBreakdown: { ...setup([atlassian, ...juggler]), atStart: false } })), null,
      'not once the conversation is under way: the time to say it is before it starts');

    const cc = { ...heavy, contextBreakdown: setup([{ kind: 'provider', tokens: 15_000, fixed: true }, ...juggler], 'Claude Code') };
    const p = e.nudgeFor('footer', cc);
    eq(id(p), 'provider-overhead', 'the provider\'s own context holding most of it');
    eq(p?.params?.provider, 'Claude Code', 'names who adds it');

    e.dismiss('mcp-heavy', heavy);
    eq(id(e.nudgeFor('footer', { ...heavy, conversationId: 'c2' })), null, 'dismissed for the whole project');
  });

  await run('10b: long-subthread', () => {
    const e = real();
    const at75 = { conversationId: 'c1', thread: sub, tokens: { total: 75_000, budget: 100_000 } };
    const n = e.nudgeFor('footer', at75);
    eq(id(n), 'long-subthread', 'at 75% of a sub-thread');
    eq(id(e.nudgeFor('footer', { ...at75, tokens: { total: 50_000, budget: 100_000 } })), null, 'not at 50%');
    eq(id(e.nudgeFor('footer', { ...at75, tokens: { total: 450_000, budget: 1_000_000 } })), 'long-subthread', 'at 450k of a million');
    eq(id(e.nudgeFor('footer', { ...at75, thread: root })), 'long-conversation', 'not on the root');
    eq(n?.actions.map((a) => a.command), ['compact'], 'compact only: a hand-off takes the whole conversation');
    eq(n?.compact, false, 'with its copy, for someone who has not compacted');
    eq(real({ counts: { 'slash:compact': 1 } }).nudgeFor('footer', at75)?.compact, true, 'buttons only once they have');
    eq(real({ counts: { 'slash:handoff': 1 } }).nudgeFor('footer', at75)?.compact, false, 'a hand-off teaches nothing about compacting here');
    const sibling = { threadItemId: 'msg_2', conversation: { id: 'c1' } };
    e.dismiss('long-subthread', at75);
    eq(id(e.nudgeFor('footer', at75)), null, 'dismissed for this sub-thread');
    eq(id(e.nudgeFor('footer', { ...at75, thread: sibling })), 'long-subthread', 'not for a sibling sub-thread');
  });

  await run('11: slash-commands', () => {
    const used = { counts: { 'composer:send': 12 }, days: { 'composer:send': 3 } };
    eq(id(real(used).nudgeFor('footer', { conversationId: 'c1', thread: root })), 'slash-commands', 'a regular who has never used one');
    eq(id(real({ counts: { 'composer:send': 3 }, days: { 'composer:send': 1 } }).nudgeFor('footer', { thread: root })), null, 'not on the first day');
    eq(id(real({ ...used, counts: { ...used.counts, 'slash:clear': 1 } }).nudgeFor('footer', { thread: root })), null, 'retired by any command');
    eq(id(real({ ...used, veteran: true }).nudgeFor('footer', { thread: root })), null, 'never for a returning user');
  });

  await run('12: instruction-file', () => {
    const regular = { days: { 'composer:send': 2 } };
    const none = { 'instruction-files': { c1: 0 } };
    const newcomer = real({ days: { 'composer:send': 0 }, facts: none });
    eq(newcomer.tips({ conversationId: 'c1' })[0]?.id, 'instruction-file', 'only a file existing takes it away: even on the first day');
    const c1 = { conversationId: 'c1' };
    /**
     * @param {ReturnType<typeof createNudgeEngine>} e
     * @param {any} ctx
     * @returns {boolean} Whether the AGENTS.md tip applies.
     */
    const has = (e, ctx) => e.tips(ctx).some((tip) => tip.id === 'instruction-file');
    const e = real({ ...regular, facts: none });
    eq(e.tips(c1).map((tip) => tip.id), ['instruction-file'], 'none found: it is the tip');
    eq(has(real({ ...regular, facts: { 'instruction-files': { c1: 1 } } }), c1), false, 'one found');
    eq(has(real({ ...regular }), c1), false, 'not before the seeder has looked');
    eq(has(e, {}), false, 'not without a conversation to ask about');
    eq(id(e.nudgeFor('empty-hint', c1)), null, 'a tip, never a nudge');
  });

  await run('9: the real catalogue is well-formed', async () => {
    const ids = new Set();
    const { default: slashCommandHandler } = await import('../../js/services/slash-command-handler.js');
    const { default: commandRegistry } = await import('../../js/registries/command-registry.js');
    await slashCommandHandler.init();
    for (const entry of NUDGES) {
      if (ids.has(entry.id)) throw new Error(`duplicate id ${entry.id}`);
      ids.add(entry.id);
      for (const f of [entry.feature ?? []].flat()) {
        if (!FEATURE_BY_ID.has(f)) throw new Error(`${entry.id}: feature ${f} is not in the feature catalogue`);
      }
      for (const action of entry.actions ?? []) {
        if (action.run === 'open-help' && action.topic !== '' && !FEATURES.some((f) => f.topic === action.topic)) {
          throw new Error(`${entry.id}: opens Help on ${action.topic}, which is no topic`);
        }
      }
      if (entry.kind !== 'offer' && typeof entry.when !== 'function') {
        throw new Error(`${entry.id}: a nudge needs a when()`);
      }
      for (const action of entry.actions ?? []) {
        if (action.command && !commandRegistry.getByNameOrAlias(action.command)) {
          throw new Error(`${entry.id}: action runs /${action.command}, which is not a command`);
        }
      }
    }
    if (!NUDGES.some((e) => e.kind === 'offer')) throw new Error('the catalogue needs the off-switch offer');
  });

  await run('13: retirement through the feature catalogue', () => {
    /**
     * @param {string} feature
     * @param {{counts?: Record<string, number>, probes?: Record<string, number>}} [opts]
     * @returns {boolean} Whether the feature counts as known, as the engine and the guide judge it.
     */
    const knows = (feature, { counts = {}, probes = {} } = {}) =>
      isFeatureKnown(FEATURES, feature, { ledger: ledgerOf(counts, {}), probes, facts: {}, guide: null });
    eq(knows('key-cycle-model'), false, 'a shortcut never pressed');
    eq(knows('key-cycle-model', { counts: { 'shortcut:cycle-model': 1 } }), true, 'pressed once: its key feature is known');
    eq(knows('workspaces'), false, 'workspaces, never used');
    eq(knows('workspaces', { counts: { 'workspace:create': 1 } }), true, 'one workspace made');
    eq(knows('workspaces', { probes: { workspaces: 2 } }), true, 'or a project that has workspaces');
    eq(knows('paste-images', { counts: { 'attach:image': 1 } }), true, 'one image attached');
    const regular = { counts: { 'composer:send': 12 }, days: { 'composer:send': 3 } };
    eq(id(real(regular).nudgeFor('footer', { conversationId: 'c1', thread: root })), 'slash-commands', 'the slash-commands hint is up');
    eq(id(real({ ...regular, guide: { known: { 'slash-commands': 1 } } }).nudgeFor('footer', { conversationId: 'c1', thread: root })), null,
      '"I know this" in the guide retires it');
    eq(id(real({ ...regular, probes: { 'user-commands': 1 } }).nudgeFor('footer', { conversationId: 'c1', thread: root })), 'slash-commands',
      'a command of their own proves custom commands, not that they found the menu');
  });

  // A turn running past the threshold, with nothing else changing: the engine
  // says when to ask again, and at that moment the hint is due.
  await run('14: long-turn', () => {
    const clock = { t: Date.UTC(2026, 9, 1, 9) };
    const started = clock.t;
    const e = real({ now: () => clock.t });
    const running = { conversationId: 'c1', thread: root, turnActive: true, turnStartedAt: started };
    eq(id(e.nudgeFor('footer', running)), null, 'not as the turn starts');
    eq(e.nextChangeIn('footer', running), LONG_TURN_MS, 'due when the turn passes the threshold');
    clock.t = started + LONG_TURN_MS - 1;
    eq(id(e.nudgeFor('footer', running)), null, 'not just before it');
    eq(e.nextChangeIn('footer', running), 1, 'a millisecond to go');
    clock.t = started + LONG_TURN_MS;
    const n = e.nudgeFor('footer', running);
    eq(id(n), 'long-turn', 'at the threshold, with nothing else changed');
    eq(n?.actions.map((a) => ({ run: a.run, topic: a.topic, dismisses: a.dismisses })),
      [{ run: 'open-help', topic: '', dismisses: true }], 'opens the guide on its home, and following it closes the hint');
    eq(e.nextChangeIn('footer', running), null, 'nothing more to wait for');
    eq(id(e.nudgeFor('footer', { ...running, turnActive: false })), null, 'gone once the turn ends');
    eq(id(e.nudgeFor('footer', { ...running, thread: sub })), null, 'on the root thread only');
    eq(id(e.nudgeFor('footer', { ...running, turnStartedAt: undefined })), null, 'not when the start is unknown');
    eq(e.nextChangeIn('footer', { ...running, turnActive: false }), null, 'nothing to wait for between turns');

    e.setShown(false);
    eq(e.nudgeFor('footer', running), null, 'never with guidance off, not even as a bare button');
    eq(e.nextChangeIn('footer', { ...running, turnStartedAt: clock.t }), null, 'nor waited for');
    e.setShown(true);

    e.dismiss('long-turn', running);
    eq(id(e.nudgeFor('footer', { ...running, conversationId: 'c2' })), null, 'dismissed: snoozed everywhere');
    clock.t += 8 * 24 * HOUR;
    eq(id(e.nudgeFor('footer', { ...running, turnStartedAt: clock.t - LONG_TURN_MS })), 'long-turn', 'back a week later');

    const slow = FEATURES.filter((f) => f.relevantWhen.some((r) => r.fact === 'turn-running-ms')).map((f) => f.id);
    const allKnown = { known: Object.fromEntries(slow.map((f) => [f, 1])) };
    eq(id(real({ now: () => clock.t, guide: allKnown }).nudgeFor('footer', { ...running, turnStartedAt: clock.t - LONG_TURN_MS })), null,
      'retired once every feature the guide suggests for a long turn is known');
    eq(id(real({ now: () => clock.t, canRun: (a) => a.run !== 'open-help' }).nudgeFor('footer', { ...running, turnStartedAt: clock.t - LONG_TURN_MS })),
      null, 'not when Help cannot be opened');
  });

  await run('15: "Learn more" opens the feature\'s topic, and not for someone who knows', () => {
    const regular = { counts: { 'composer:send': 12 }, days: { 'composer:send': 3 } };
    const n = real(regular).nudgeFor('footer', { conversationId: 'c1', thread: root });
    const learn = n?.actions.find((a) => a.run === 'open-help');
    eq(learn?.topic, FEATURE_BY_ID.get('slash-commands')?.topic, 'slash-commands links its topic');
    const long = { conversationId: 'c1', thread: root, tokens: { total: 75_000, budget: 100_000 } };
    eq(real().nudgeFor('footer', long)?.actions.some((a) => a.run === 'open-help'), true, 'long-conversation links its topic');
    eq(real({ counts: { 'slash:compact': 1 } }).nudgeFor('footer', long)?.actions.some((a) => a.run === 'open-help'), false,
      'buttons-only form drops it');
    eq(real({ canRun: (a) => a.run !== 'open-help' }).nudgeFor('footer', long)?.actions.map((a) => a.command), ['compact', 'handoff'],
      'without Help, the hint keeps its other buttons');
  });

  // An agent with tools of its own: said once, wherever such a model runs.
  await run('16: runs-own-tools', () => {
    const e = real();
    const acp = { conversationId: 'c1', thread: root, facts: { runsOwnTools: true } };
    eq(id(e.nudgeFor('footer', acp)), 'runs-own-tools', 'the thread\'s model runs its own tools');
    eq(id(e.nudgeFor('footer', { conversationId: 'c1', thread: root })), null, 'not for a model whose every action is Juggler\'s');
    eq(id(e.nudgeFor('footer', { ...acp, thread: sub })), 'runs-own-tools', 'a sub-thread on such a model too');
    e.setShown(false);
    eq(e.nudgeFor('footer', acp), null, 'never with guidance off');
    e.setShown(true);
    e.dismiss('runs-own-tools', acp);
    eq(id(e.nudgeFor('footer', { ...acp, conversationId: 'c2' })), null, 'dismissed once, for good');
  });

  return { passed, failed, errors };
}
