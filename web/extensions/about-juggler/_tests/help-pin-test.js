//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Help pin tests — the guide's home page as people with different histories
 * see it, what its controls write, and where it goes when asked for again.
 *
 * Each case mounts the pin over a guide of its own (`createHelpGuide`) with a
 * fixture usage record, probes and facts, and a guide store kept in memory
 * (`createGuideStore`), so nothing reads or writes this machine's preferences.
 * @module _tests/help-pin-test
 */

import HelpPin from '../pins/help-pin.js';
import { createHelpGuide } from '../../../js/services/guidance/help-guide.js';
import { createGuideStore } from '../../../js/services/guidance/guide-state.js';
import { FEATURES, FEATURE_BY_ID, GROUPS } from '../../../js/services/guidance/feature-catalogue.js';
import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { underPseudoLocale, assertPseudoLocalized } from '../../../js-tests/utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../../sdk/lib/i18n.js';
import { allTopics, topicBody, QUICK_TOPICS } from '../lib/help-topics.js';
import { TOPIC_BODIES } from '../lib/help-topic-bodies.js';
import helpMeta from '../pins/help-pin.meta.js';
import PinToPinboardContextItem from '../../juggler-core/context-items/pin-to-pinboard-context-item.js';

/** This extension's English for the home page, standing in for its catalogue. */
const ABOUT_TEXT = [
  'Help', 'Back', 'Forward', 'Home', 'Search Help', 'Which describes you?',
  'Help uses this to choose what to show you first.', 'New to Juggler', 'I\u2019ve used it a bit',
  'I know my way around', 'Suggestions based on your use', 'Right now', 'Try it', 'I know this', 'Not now', 'Everything',
  'You use this', 'Tried', 'Show everything', 'Show suggestions', 'Reset what Help thinks I know',
  'You know this; it helps here.', 'Nothing new to suggest. Everything Juggler does is listed below.',
  'Reference', 'Keyboard shortcuts', 'Where things are stored', 'Logs', 'Fix a problem', 'What\u2019s new', 'Common questions',
  ...QUICK_TOPICS.map((q) => q.hint),
];

/**
 * The feature catalogue's English, which the pin draws through its own
 * translator: core messages, standing in here under the extension's id.
 */
const CATALOGUE_TEXT = [
  ...FEATURES.flatMap((f) => [f.title, f.pitch, ...f.relevantWhen.map((r) => r.reason)]),
  ...GROUPS.map((g) => g.title),
  'A good place to start.', 'Builds on what you already use.', 'You\u2019ve tried this. There\u2019s more to it.',
];

/** Someone who has used the app for weeks: the basics on many days, conversations aplenty. */
const VETERAN = {
  ledger: { v: 1, e: { 'composer:send': { n: 50, d: 14 }, 'conversation:new': { n: 30, d: 9 }, 'tool:approve': { n: 40, d: 9 } } },
  probes: { conversations: 25 },
};

/** Someone who has sent a few messages, on a few days, and done little else. */
const SOME = {
  ledger: { v: 1, e: { 'composer:send': { n: 6, d: 3 }, 'tool:approve': { n: 3, d: 2 } } },
  probes: { conversations: 2 },
};

/** Someone opening the app for the first time. */
const FIRST = { ledger: { v: 1, e: {} }, probes: {} };

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passing tests.
 * @property {number} failed - Number of failing tests.
 * @property {string[]} errors - Collected error messages.
 */

/**
 * @returns {Promise<TestResult>} Results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>|void} fn
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  /**
   * A guide over a fixture, its store in memory.
   * @param {{ledger: any, probes: Record<string, number>}} who
   * @param {{facts?: Record<string, number>, on?: boolean, stored?: any}} [opts]
   * @returns {{guide: any, stored: () => any}} The guide, and what its store holds.
   */
  function fixtureGuide(who, { facts = {}, on = true, stored = null } = {}) {
    let value = stored;
    /** @type {Set<() => void>} */
    const listeners = new Set();
    const store = createGuideStore({
      load: () => value,
      save: (v) => { value = v === null ? null : JSON.parse(JSON.stringify(v)); },
      onChange: () => { for (const l of [...listeners]) l(); },
    });
    const guide = createHelpGuide({
      ledger: () => who.ledger,
      probes: () => who.probes,
      facts: () => facts,
      store,
      guidanceOn: () => on,
      subscribe: (_id, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    return { guide, stored: () => value };
  }

  /**
   * Mount the pin over a guide, and let its first read settle.
   * @param {any} guide
   * @param {Record<string, unknown>} [config]
   * @param {any} [visibility] - The host's say on whether it is in sight; absent, it always is.
   * @returns {Promise<{pin: HelpPin, body: HTMLElement, controller: any, writes: any[], teardown: () => void}>} The mount.
   */
  async function mount(guide, config = {}, visibility = undefined) {
    const pin = new HelpPin(guide);
    const body = document.createElement('div');
    document.body.appendChild(body);
    const abort = new AbortController();
    /** @type {any[]} */
    const writes = [];
    const controller = /** @type {any} */ (pin.mount(body, /** @type {any} */ ({
      pin: { id: 'pin_help', type: 'help', config: pin.normalizeConfig(config) },
      active: { project: { path: '/p', displayName: 'p' }, conversation: { id: 'c1', title: 'C' }, thread: null },
      services: {},
      signal: abort.signal,
      updateConfig: async (/** @type {any} */ next) => { writes.push(next); },
      ...(visibility ? { visibility } : {}),
    })));
    // The probes settle, and the shown-note is written, a task later.
    await new Promise((r) => setTimeout(r, 0));
    return {
      pin, body, controller, writes,
      teardown: () => { controller.teardown?.(); abort.abort(); body.remove(); },
    };
  }

  /**
   * @param {HTMLElement} body
   * @returns {string[]} The feature ids "For you" suggests, in order.
   */
  const forYou = (body) => [...body.querySelectorAll('.help-pin__for-you [data-feature]')]
    .map((el) => /** @type {HTMLElement} */ (el).dataset.feature || '');

  /**
   * @param {HTMLElement} body
   * @returns {string} The feature "For you" leads with.
   */
  const leading = (body) => {
    const id = forYou(body)[0];
    if (!id) throw new Error('"For you" suggests nothing');
    return id;
  };

  // --- the ranking a person sees ---------------------------------------------

  await test('a veteran is shown no first steps', async () => {
    const m = await mount(fixtureGuide(VETERAN).guide);
    const ids = forYou(m.body);
    assert(ids.length >= 3, `expected suggestions, got ${JSON.stringify(ids)}`);
    const basics = ids.filter((id) => FEATURE_BY_ID.get(id)?.group === 'first-steps');
    assert(basics.length === 0, `a veteran was offered the basics: ${JSON.stringify(basics)}`);
    m.teardown();
  });

  await test('a first-timer is shown first steps only', async () => {
    const m = await mount(fixtureGuide(FIRST).guide);
    const ids = forYou(m.body);
    assert(ids.length > 0, 'a first-timer was offered nothing');
    const beyond = ids.filter((id) => FEATURE_BY_ID.get(id)?.group !== 'first-steps');
    assert(beyond.length === 0, `a first-timer was offered more than the first steps: ${JSON.stringify(beyond)}`);
    m.teardown();
  });

  await test('someone who has tried things is offered what builds on them', async () => {
    const m = await mount(fixtureGuide(SOME).guide);
    const ids = forYou(m.body);
    assert(!ids.includes('send-message'), `sending, used on three days, was still suggested: ${JSON.stringify(ids)}`);
    assert(ids.includes('conversations'), `the next step after sending was not offered: ${JSON.stringify(ids)}`);
    m.teardown();
  });

  // --- what the person tells it ----------------------------------------------

  await test('"I know this" is kept, and the suggestion leaves', async () => {
    const f = fixtureGuide(VETERAN);
    const m = await mount(f.guide);
    const first = leading(m.body);
    const card = /** @type {HTMLElement} */ (m.body.querySelector(`.help-pin__for-you [data-feature="${first}"]`));
    /** @type {HTMLElement} */ (card.querySelector('[data-action="known"]')).click();
    assert(typeof f.stored()?.known?.[first] === 'number', `"I know this" stored nothing for ${first}: ${JSON.stringify(f.stored())}`);
    assert(!forYou(m.body).includes(first), `${first} is still suggested after "I know this"`);
    m.teardown();
  });

  await test('"Not now" is kept, and the suggestion leaves', async () => {
    const f = fixtureGuide(VETERAN);
    const m = await mount(f.guide);
    const first = leading(m.body);
    const card = /** @type {HTMLElement} */ (m.body.querySelector(`.help-pin__for-you [data-feature="${first}"]`));
    /** @type {HTMLElement} */ (card.querySelector('[data-action="dismiss"]')).click();
    assert(typeof f.stored()?.dismissed?.[first] === 'number', `"Not now" stored nothing for ${first}`);
    assert(!forYou(m.body).includes(first), `${first} is still suggested after "Not now"`);
    m.teardown();
  });

  await test('a showing is noted once, not on every redraw', async () => {
    const f = fixtureGuide(VETERAN);
    const m = await mount(f.guide);
    const first = leading(m.body);
    assert(f.stored()?.shown?.[first] === 1, `expected one showing of ${first}, got ${JSON.stringify(f.stored()?.shown)}`);
    m.controller.update(/** @type {any} */ ({
      pin: { id: 'pin_help', type: 'help', config: {} },
      active: { project: { path: '/p', displayName: 'p' }, conversation: { id: 'c1', title: 'C' }, thread: null },
      services: {}, signal: new AbortController().signal, updateConfig: async () => {},
    }));
    await new Promise((r) => setTimeout(r, 0));
    assert(f.stored()?.shown?.[first] === 1, `a redraw counted as another showing: ${JSON.stringify(f.stored()?.shown)}`);
    m.teardown();
  });

  await test('a showing nobody can see is not noted until it is seen', async () => {
    const f = fixtureGuide(VETERAN);
    let visible = false;
    /** @type {Set<(v: boolean) => void>} */
    const watchers = new Set();
    const sight = {
      isVisible: () => visible,
      onChange: (/** @type {(v: boolean) => void} */ l) => { watchers.add(l); return () => watchers.delete(l); },
    };
    const m = await mount(f.guide, {}, sight);
    const first = leading(m.body);
    /** @returns {number} How many showings are stored. */
    const showings = () => Object.keys(f.stored()?.shown ?? {}).length;
    assert(showings() === 0, `noted while out of sight: ${JSON.stringify(f.stored()?.shown)}`);
    f.guide.store.setLevel('expert');
    await new Promise((r) => setTimeout(r, 0));
    assert(showings() === 0, `a change out of sight noted the page: ${JSON.stringify(f.stored()?.shown)}`);
    visible = true;
    for (const l of [...watchers]) l(true);
    await new Promise((r) => setTimeout(r, 0));
    const now = leading(m.body);
    assert(f.stored()?.shown?.[now] === 1, `expected one showing of ${now} once in sight, got ${JSON.stringify(f.stored()?.shown)}`);
    assert(first.length > 0, 'a suggestion was drawn');
    m.teardown();
    assert(watchers.size === 0, 'teardown left the pin watching its sight');
  });

  // --- asking who they are -----------------------------------------------------

  await test('the chooser asks only when there is no level and no evidence', async () => {
    const fresh = fixtureGuide(FIRST);
    const m = await mount(fresh.guide);
    const ask = m.body.querySelector('.help-pin__ask');
    if (!ask) throw new Error('a first-timer with no evidence was not asked');
    /** @type {HTMLElement} */ (ask.querySelector('[data-level="some"]')).click();
    assert(fresh.stored()?.level === 'some', `the choice was not kept: ${JSON.stringify(fresh.stored())}`);
    assert(!m.body.querySelector('.help-pin__ask'), 'the chooser stayed after an answer');
    const ids = forYou(m.body);
    assert(!ids.some((id) => FEATURE_BY_ID.get(id)?.group === 'first-steps'),
      `"used it a bit" still offered the first steps: ${JSON.stringify(ids)}`);
    m.teardown();

    const vet = await mount(fixtureGuide(VETERAN).guide);
    assert(!vet.body.querySelector('.help-pin__ask'), 'a veteran was asked who they are');
    vet.teardown();
    const tried = await mount(fixtureGuide(SOME).guide);
    assert(!tried.body.querySelector('.help-pin__ask'), 'someone with evidence was asked who they are');
    tried.teardown();
  });

  // --- the moment --------------------------------------------------------------

  await test('a long turn puts what helps now ahead of the suggestions, and reminds of what they know', async () => {
    const m = await mount(fixtureGuide(VETERAN, { facts: { 'turn-running-ms': 5 * 60_000 } }).guide);
    const sections = [...m.body.querySelectorAll('.help-pin__body > section')];
    const nowAt = sections.findIndex((s) => s.classList.contains('help-pin__right-now'));
    const forYouAt = sections.findIndex((s) => s.classList.contains('help-pin__for-you'));
    assert(nowAt >= 0 && nowAt < forYouAt, `"Right now" (${nowAt}) did not come before "For you" (${forYouAt})`);
    const now = [...m.body.querySelectorAll('.help-pin__right-now [data-feature]')].map((el) => /** @type {HTMLElement} */ (el).dataset.feature || '');
    assert(now.some((id) => FEATURE_BY_ID.get(id)?.relevantWhen.some((r) => r.fact === 'turn-running-ms')),
      `no feature for a long turn in "Right now": ${JSON.stringify(now)}`);
    const known = m.body.querySelector('.help-pin__right-now [data-feature="conversations"]');
    assert(!!known, `a known feature that helps now was not in "Right now":\n${m.body.querySelector('.help-pin__right-now')?.textContent}`);
    assert((known?.textContent || '').includes('You know this; it helps here.'), 'a known one was not labelled as known');
    const ids = forYou(m.body);
    assert(!ids.some((id) => now.includes(id)), `"For you" repeated what "Right now" shows: ${JSON.stringify(ids)}`);
    m.teardown();
  });

  await test('with guidance off there are no suggestions, and browse remains', async () => {
    const m = await mount(fixtureGuide(FIRST, { on: false, facts: { 'turn-running-ms': 5 * 60_000 } }).guide);
    assert(!m.body.querySelector('.help-pin__for-you'), 'suggestions were shown with guidance off');
    assert(!m.body.querySelector('.help-pin__right-now'), '"Right now" was shown with guidance off');
    assert(!m.body.querySelector('.help-pin__ask'), 'the chooser was shown with guidance off');
    assert(m.body.querySelectorAll('.help-pin__browse [data-feature]').length > 20, 'browse is missing features');
    m.teardown();
  });

  // --- where it opens ----------------------------------------------------------

  await test('asked for a topic it moves there; asked for nothing it stays', () => {
    const pin = new HelpPin(fixtureGuide(FIRST).guide);
    const moved = pin.revisit({ topic: 'threads' }, { topic: 'shortcuts' });
    assert(moved?.topic === 'shortcuts', `expected the shortcuts topic, got ${JSON.stringify(moved)}`);
    assert(pin.revisit({ topic: 'threads' }, {}) === null, 'a bare request moved the guide off where it was left');
    assert(pin.revisit({ topic: 'threads' }, { topic: 'threads' }) === null, 'the same topic is no move');
    assert(JSON.stringify(pin.revisit({ topic: 'threads' }, { topic: '' })) === '{}', 'the topic \'\' moves it home');
    assert(pin.revisit({}, { topic: '' }) === null, 'and is no move from home');
  });

  await test('an unknown topic falls back to home', async () => {
    const f = fixtureGuide(VETERAN);
    const pin = new HelpPin(f.guide);
    assert(JSON.stringify(pin.normalizeConfig({ topic: 'no-such-topic' })) === '{}', 'an unknown topic survived normalizing');
    const m = await mount(f.guide, { topic: 'no-such-topic' });
    assert(!!m.body.querySelector('.help-pin__browse'), 'an unknown topic did not land on home');
    m.teardown();
  });

  await test('a topic opens, and back returns home', async () => {
    const m = await mount(fixtureGuide(VETERAN).guide);
    /** @type {HTMLElement} */ (m.body.querySelector('.help-pin__browse [data-feature="threads"] .help-pin__title')).click();
    assert(m.body.querySelector('.help-pin__topic-title')?.textContent === 'Sub-threads', 'the topic did not open');
    assert(m.writes.at(-1)?.topic === 'threads', `the topic was not written to config: ${JSON.stringify(m.writes)}`);
    /** @type {HTMLButtonElement} */ (m.body.querySelector('.help-pin__step')).click();
    assert(!!m.body.querySelector('.help-pin__browse'), 'back did not return home');
    m.teardown();
  });

  // A click is dispatched on the text itself, not on the title: the app's press
  // feedback scales the pressed button, so an overlay hung off the title shrinks
  // to it mid-press and a real click lands on the text.
  await test('a card or row opens its page from a click on its text, its buttons keeping their own', async () => {
    const facts = { 'turn-running-ms': 5 * 60_000 };
    const probe = await mount(fixtureGuide(VETERAN, { facts }).guide);
    const ids = [...probe.body.querySelectorAll('.help-pin__right-now .help-pin__card, .help-pin__for-you .help-pin__card')]
      .map((el) => /** @type {HTMLElement} */ (el).dataset.feature || '');
    probe.teardown();
    assert(ids.length > 0, 'home drew no cards');
    for (const id of ids) {
      const m = await mount(fixtureGuide(VETERAN, { facts }).guide);
      const card = /** @type {HTMLElement} */ (m.body.querySelector(`.help-pin__card[data-feature="${id}"]`));
      const button = /** @type {HTMLElement|null} */ (card.querySelector('[data-action="known"], [data-action="dismiss"]'));
      if (button) {
        button.click();
        assert(!m.writes.some((w) => w.topic), `a click on ${id}'s button opened a page: ${JSON.stringify(m.writes)}`);
      }
      m.teardown();
      const n = await mount(fixtureGuide(VETERAN, { facts }).guide);
      /** @type {HTMLElement} */ (n.body.querySelector(`.help-pin__card[data-feature="${id}"] .help-pin__reason`)).click();
      const topic = FEATURE_BY_ID.get(id)?.topic;
      assert(n.writes.at(-1)?.topic === topic, `a click on ${id}'s text did not open ${topic}: ${JSON.stringify(n.writes)}`);
      n.teardown();
    }
    const m = await mount(fixtureGuide(VETERAN).guide);
    const meta = /** @type {HTMLElement} */ (m.body.querySelector('.help-pin__browse [data-feature="threads"] .help-pin__meta'));
    // A press dragged across the text selects it, and its click opens nothing.
    const selection = /** @type {Selection} */ (window.getSelection());
    selection.selectAllChildren(meta);
    meta.click();
    assert(m.writes.length === 0, `a click ending a selection opened a page: ${JSON.stringify(m.writes)}`);
    selection.removeAllRanges();
    meta.click();
    assert(m.writes.at(-1)?.topic === 'threads', `a click on a row's text did not open its page: ${JSON.stringify(m.writes)}`);
    m.teardown();
  });

  // --- what people come for ----------------------------------------------------

  await test('home leads with the same quick links for everyone, each opening its page', async () => {
    for (const who of [FIRST, VETERAN]) {
      const m = await mount(fixtureGuide(who).guide);
      const first = m.body.querySelector('.help-pin__body > *');
      assert(!!first?.classList.contains('help-pin__quick'), `home did not lead with the quick links: ${first?.className}`);
      const topics = [...m.body.querySelectorAll('.help-pin__quick [data-topic]')].map((el) => /** @type {HTMLElement} */ (el).dataset.topic);
      assert(JSON.stringify(topics) === JSON.stringify(QUICK_TOPICS.map((q) => q.topic)), `quick links: ${JSON.stringify(topics)}`);
      /** @type {HTMLElement} */ (m.body.querySelector('.help-pin__quick [data-topic="troubleshooting"]')).click();
      assert(m.writes.at(-1)?.topic === 'troubleshooting', `the quick link did not open its page: ${JSON.stringify(m.writes)}`);
      m.teardown();
    }
  });

  await test('search finds a page by what it says, not only by its title', async () => {
    const m = await mount(fixtureGuide(VETERAN).guide);
    try {
      const search = /** @type {HTMLInputElement} */ (m.body.querySelector('.help-pin__search'));
      /**
       * @param {string} q
       * @returns {string[]} The pages listed for it.
       */
      const pages = (/** @type {string} */ q) => {
        search.value = q;
        search.dispatchEvent(new Event('input'));
        return [...m.body.querySelectorAll('.help-pin__results [data-topic]')].map((el) => /** @type {HTMLElement} */ (el).dataset.topic || '');
      };
      assert(pages('credentials.json').includes('providers'), `a phrase in the providers page found ${JSON.stringify(pages('credentials.json'))}`);
      assert(pages('zip the logs').includes('logs'), `a phrase in a reference page found ${JSON.stringify(pages('zip the logs'))}`);
      assert(pages('qqzzxx').length === 0, 'a word on no page found one');
    } finally {
      m.teardown();
    }
  });

  // --- topic bodies --------------------------------------------------------------

  await test('every topic has a body, and every body is a topic', () => {
    const topics = allTopics(FEATURES);
    const missing = topics.filter((topic) => !topicBody(topic));
    assert(missing.length === 0, `topics with no body: ${JSON.stringify(missing)}`);
    const stray = Object.keys(TOPIC_BODIES).filter((topic) => !topics.includes(topic));
    assert(stray.length === 0, `bodies for no topic: ${JSON.stringify(stray)}`);
  });

  await test('someone who has tried a feature sees its "More" section first', async () => {
    const tried = {
      ledger: { v: 1, e: { ...VETERAN.ledger.e, 'thread:open': { n: 1, d: 1 } } },
      probes: VETERAN.probes,
    };
    const m = await mount(fixtureGuide(tried).guide, { topic: 'threads' });
    const parts = [...m.body.querySelectorAll('.help-pin__basics, .help-pin__more')];
    assert(parts.length === 2, `expected the basics and a "More" section, got ${parts.length} parts`);
    assert(/** @type {HTMLElement} */ (parts[0]).classList.contains('help-pin__more'), 'the "More" section did not come first for someone who has tried it');
    m.teardown();

    const fresh = await mount(fixtureGuide(VETERAN).guide, { topic: 'threads' });
    const folded = fresh.body.querySelector('details.help-pin__more');
    assert(!!folded && !(/** @type {HTMLDetailsElement} */ (folded)).open, 'someone new to it was not shown the "More" section folded shut');
    fresh.teardown();
  });

  // --- en-XA -------------------------------------------------------------------

  await test('en-XA: the home page is translated', async () => {
    await underPseudoLocale('help-pin-test', async () => {
      const m = await mount(fixtureGuide(FIRST, { facts: { 'turn-running-ms': 5 * 60_000 } }).guide);
      try {
        assertPseudoLocalized(m.body, { skip: '.help-pin__step', atLeast: 20, where: 'home' });
        const step = /** @type {HTMLElement} */ (m.body.querySelector('.help-pin__step'));
        assert(isPseudoLocalized(step.getAttribute('aria-label') || ''), 'the back button is named in English');
        assert(isPseudoLocalized(String(m.pin.describe().title)), 'the tab title is English');
      } finally {
        m.teardown();
      }
    }, { '@juggler/about': [...ABOUT_TEXT, ...CATALOGUE_TEXT] });
  });

  // --- the agent opening it --------------------------------------------------

  await test('the agent may name a topic Help has, and no other', () => {
    assert(helpMeta.id === 'help', 'the descriptor is for the help pin');
    const ok = helpMeta.normalize?.({ topic: 'threads' });
    assert(JSON.stringify(ok) === '{"topic":"threads"}', `a known topic is kept: ${JSON.stringify(ok)}`);
    assert(helpMeta.normalize?.({ topic: 'no-such-topic' }) === null, 'an unknown topic is refused');
    assert(helpMeta.normalize?.({ topic: 7 }) === null, 'a topic that is not a string is refused');
    assert(JSON.stringify(helpMeta.normalize?.({})) === '{}', 'no topic is the home page');
    for (const topic of allTopics(FEATURES)) {
      assert(helpMeta.normalize?.({ topic }) !== null, `every topic is accepted: ${topic}`);
    }
    assert(helpMeta.identity?.({ topic: 'threads' }) === helpMeta.identity?.({}), 'there is one guide, whatever the topic');
    assert(/after answering a question about Juggler/i.test(helpMeta.description), `the description says when: ${helpMeta.description}`);
  });

  await test('the agent moves a guide the user opened, rather than only revealing it', async () => {
    // The installed descriptors are read from the server, before the board is faked.
    await PinToPinboardContextItem.prepareToolDefinitions();
    const originalFetch = globalThis.fetch;
    /** @type {any[]} */
    let board = [{ id: 'pin_user', type: 'help', config: { topic: 'threads' } }];
    /** @type {any[]} */
    const posted = [];
    globalThis.fetch = /** @type {any} */ (async (/** @type {unknown} */ _url, /** @type {{body?: string}|undefined} */ options) => {
      const body = options?.body ? JSON.parse(options.body) : null;
      if (body) {
        posted.push(body);
        for (const op of body.operations || []) {
          if (op.op === 'add' && !board.some((pin) => pin.id === op.id)) board = [...board, { id: op.id, type: op.type, config: op.config }];
          if (op.op === 'update') board = board.map((pin) => (pin.id === op.id ? { ...pin, config: op.config } : pin));
        }
      }
      return { ok: true, json: async () => ({ pins: board }) };
    });
    try {
      const asker = new PinToPinboardContextItem(/** @type {any} */ ({
        id: 'PIN_help', session: {}, conversation: { id: 'conversation-one' }, messageThread: {},
      }));
      const result = await asker.execute({ type: 'help', parameters: { topic: 'shortcuts' } });
      const ops = posted.flatMap((body) => body.operations || []);
      assert(!ops.some((op) => op.op === 'add'), `no second guide is added: ${JSON.stringify(ops)}`);
      assert(board.length === 1 && board[0].config.topic === 'shortcuts', `the user's guide moved to the topic: ${JSON.stringify(board)}`);
      assert(result.pin === 'pin_user', `the card links to the user's guide, not ${result.pin}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await test('the agent never adds a second guide: not over a retired topic, nor one added meanwhile', async () => {
    await PinToPinboardContextItem.prepareToolDefinitions();
    const originalFetch = globalThis.fetch;
    /** @type {any[]} */
    let board = [];
    /** @type {any[]|null} What another window adds just before the agent's add arrives. */
    let meanwhile = null;
    /** @type {any[]} */
    const posted = [];
    globalThis.fetch = /** @type {any} */ (async (/** @type {unknown} */ _url, /** @type {{body?: string}|undefined} */ options) => {
      const body = options?.body ? JSON.parse(options.body) : null;
      if (body) {
        posted.push(body);
        if (meanwhile && (body.operations || []).some((/** @type {any} */ op) => op.op === 'add')) {
          board = [...board, ...meanwhile];
          meanwhile = null;
        }
        // The server's rule (core/pinboard.go): an add marked single takes no second pin of its type.
        for (const op of body.operations || []) {
          const taken = board.some((pin) => pin.id === op.id) || (op.single && board.some((pin) => pin.type === op.type));
          if (op.op === 'add' && !taken) board = [...board, { id: op.id, type: op.type, config: op.config }];
          if (op.op === 'update') board = board.map((pin) => (pin.id === op.id ? { ...pin, config: op.config } : pin));
        }
      }
      return { ok: true, json: async () => ({ pins: board }) };
    });
    try {
      const asker = new PinToPinboardContextItem(/** @type {any} */ ({
        id: 'PIN_help', session: {}, conversation: { id: 'conversation-one' }, messageThread: {},
      }));

      board = [{ id: 'pin_user', type: 'help', config: { topic: 'a-topic-help-no-longer-has' } }];
      const stale = await asker.execute({ type: 'help', parameters: { topic: 'shortcuts' } });
      assert(board.length === 1, `a guide on a retired topic got a second beside it: ${JSON.stringify(board)}`);
      assert(stale.pin === 'pin_user' && board[0].config.topic === 'shortcuts',
        `the user's guide moved to the topic: ${JSON.stringify(board)}, shown ${stale.pin}`);

      board = [];
      meanwhile = [{ id: 'pin_other_window', type: 'help', config: {} }];
      const raced = await asker.execute({ type: 'help', parameters: { topic: 'threads' } });
      assert(board.length === 1, `two guides after an add raced another: ${JSON.stringify(board)}`);
      assert(raced.pin === 'pin_other_window' && board[0].config.topic === 'threads',
        `the guide that got there first is shown, on the topic: ${JSON.stringify(board)}, shown ${raced.pin}`);
      assert(posted.flatMap((b) => b.operations || []).filter((op) => op.op === 'add').every((op) => op.single === true),
        'every add the agent makes says the type is single');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await test('every single-instance pin type tells the agent so', async () => {
    // Each descriptor sits beside its pin: `x-pin.meta.js` describes `x-pin.js`.
    const { getExtensionCapabilities } = await import('../../../js/services/extensions.js');
    const { resolveAssetUrl, importModuleUrl } = await import('../../../js/utils/asset-url.js');
    const refs = await getExtensionCapabilities('pinboard-item-meta');
    let compared = 0;
    for (const ref of refs) {
      const descriptor = /** @type {any} */ (await importModuleUrl(resolveAssetUrl(ref.path)))?.default;
      const PinClass = /** @type {any} */ (await importModuleUrl(resolveAssetUrl(ref.path.replace(/\.meta\.js$/, '.js'))))?.default;
      const manifest = PinClass?.MANIFEST;
      assert(!!descriptor && !!manifest, `${ref.path}: no descriptor, or no pin beside it`);
      compared++;
      const single = (manifest.instances ?? 'single') !== 'multiple';
      assert((descriptor.single === true) === single,
        `${descriptor.id}: the descriptor says single=${descriptor.single === true}, the manifest says instances ${single ? 'single' : 'multiple'}`);
    }
    assert(compared >= 5, `compared only ${compared} descriptor(s) with their pins`);
  });

  return { passed, failed, errors };
}
