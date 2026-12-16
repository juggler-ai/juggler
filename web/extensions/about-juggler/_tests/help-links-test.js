//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Help link integrity — every `juggler:` link in every topic body, and every
 * catalogue "Try it", leads somewhere real. A broken one fails silently in
 * use (the click does nothing, or says it could not), so it fails here:
 * a Settings tab the strip has, a command the registry has (built-ins
 * included), a pin type the board has, an anchor the spotlight knows (that the
 * anchors are on real markup is `TestHelpAnchorsOnMarkup`'s), and a topic,
 * with its section, that the guide has. The topic ids the corpus lists for the
 * model are exactly the guide's.
 * @module _tests/help-links-test
 */

import { parseAction, tryItAction } from '../lib/help-actions.js';
import { TOPIC_BODIES } from '../lib/help-topic-bodies.js';
import { isTopic, allTopics, splitBody, sectionSlug } from '../lib/help-topics.js';
import CORPUS from '../corpus.js';
import { FEATURES } from '../../../js/services/guidance/feature-catalogue.js';
import { SETTINGS_TABS } from '../../../js/components/settings-panel-shell.js';
import { HELP_ANCHORS } from '../../../js/services/spotlight.js';
import commandRegistry from '../../../js/registries/command-registry.js';
import pinboardItemRegistry from '../../../js/registries/pinboard-item-registry.js';
import { assert } from '../../../js-tests/utilities/test-helpers.js';

/** A markdown link's target, `juggler:` scheme only. */
const LINK = /\]\((juggler:[^)\s]*)\)/g;

/**
 * @param {string} md - A topic body.
 * @returns {string[]} The slugs of its headings, the "More" heading's included.
 */
function sections(md) {
  const { moreTitle } = splitBody(md);
  const slugs = [...md.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => sectionSlug(m[1] ?? ''));
  if (moreTitle) slugs.push(sectionSlug(moreTitle));
  return slugs;
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Results.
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

  if (!commandRegistry.isInitialized()) await commandRegistry.init();
  if (!pinboardItemRegistry.isInitialized()) await pinboardItemRegistry.init();
  const tabs = new Set(SETTINGS_TABS.map((tab) => tab.id));

  /**
   * Why an action leads nowhere, or '' when it leads somewhere.
   * @param {import('../lib/help-actions.js').HelpAction} action
   * @returns {string} The problem.
   */
  const problem = (action) => {
    switch (action.kind) {
      case 'settings': return tabs.has(action.tab) ? '' : `no Settings tab "${action.tab}"`;
      case 'command': return commandRegistry.hasByNameOrAlias(action.id) ? '' : `no command "/${action.id}"`;
      case 'pin': return pinboardItemRegistry.getType(action.type) ? '' : `no pin type "${action.type}"`;
      case 'show': return Object.hasOwn(HELP_ANCHORS, action.anchor) ? '' : `no anchor "${action.anchor}"`;
      case 'help': {
        if (!isTopic(FEATURES, action.topic)) return `no topic "${action.topic}"`;
        const md = /** @type {Record<string, string>} */ (TOPIC_BODIES)[action.topic] ?? '';
        return !action.section || sections(md).includes(action.section) ? '' : `no section "${action.section}" in "${action.topic}"`;
      }
      case 'draft': return action.text.trim() ? '' : 'an empty draft';
      default: return 'an unknown kind';
    }
  };

  await test('every link in every topic body leads somewhere', () => {
    /** @type {string[]} */
    const broken = [];
    let count = 0;
    for (const [topic, md] of Object.entries(TOPIC_BODIES)) {
      for (const m of md.matchAll(LINK)) {
        count++;
        const href = m[1] ?? '';
        const action = parseAction(href);
        const why = action ? problem(action) : 'not a well-formed action link';
        if (why) broken.push(`${topic}: ${href} — ${why}`);
      }
    }
    assert(count >= 16, `expected the bodies' links, found ${count}`);
    assert(broken.length === 0, `broken links:\n${broken.join('\n')}`);
  });

  await test('every catalogue "Try it" leads somewhere', () => {
    const broken = FEATURES.filter((f) => f.tryIt).map((f) => {
      const action = tryItAction(f.tryIt);
      const why = action ? problem(action) : 'an unknown kind';
      return why ? `${f.id}: ${JSON.stringify(f.tryIt)} — ${why}` : '';
    }).filter(Boolean);
    assert(broken.length === 0, `broken "Try it"s:\n${broken.join('\n')}`);
  });

  // The model opens the guide with pin_to_pinboard on a topic id it reads from
  // the corpus. A renamed or added topic drifts from that list silently: the
  // model names one the pin refuses, or never learns of a page.
  await test('the corpus lists every Help topic, and only Help topics', () => {
    const section = /^### Help guide topics\n([\s\S]*?)(?=\n#)/m.exec(CORPUS)?.[1] ?? '';
    const listed = [...section.matchAll(/^- (\S+) \u2014 /gm)].map((m) => m[1] ?? '');
    assert(listed.length > 0, 'the corpus has no "### Help guide topics" list');
    const unknown = listed.filter((id) => !isTopic(FEATURES, id));
    assert(unknown.length === 0, `the corpus lists topics Help does not have: ${unknown.join(', ')}`);
    const missing = allTopics(FEATURES).filter((id) => !listed.includes(id));
    assert(missing.length === 0, `the corpus leaves out topics: ${missing.join(', ')}`);
  });

  return { passed, failed, errors };
}
