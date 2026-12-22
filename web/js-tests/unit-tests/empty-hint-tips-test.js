//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The tips under the starting hint (`components/empty-hint-tips.js`): the
 * AGENTS.md tip follows the project's instruction-file fact for the
 * conversation the hint is in, shown whenever the fact says none — including
 * when the fact arrives after the element was built — and gone when there is
 * one. Its Draft one button sends /init to the hint's thread, and the card
 * follows the UI language.
 *
 * Only facts are written here, each under an id of this run's own.
 * @module unit-tests/empty-hint-tips-test
 */

import '../../js/components/empty-hint-tips.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { reportFact } from '../../js/services/guidance/facts.js';
import { assert } from '../utilities/test-helpers.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:800px;';
  document.body.appendChild(host);
  const run = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  /**
   * @param {string} conversationId
   * @returns {any} The element, mounted for that conversation.
   */
  const mount = (conversationId) => {
    const tips = /** @type {any} */ (document.createElement('empty-hint-tips'));
    host.appendChild(tips);
    tips.context = { conversationId };
    return tips;
  };
  /**
   * @param {any} tips
   * @returns {string[]} The ids of the tips on show.
   */
  const onShow = (tips) => [...tips.querySelectorAll('.empty-hint-tips__tip')].map((el) => el.getAttribute('data-tip-id') ?? '?');

  try {
    await underPseudoLocale('empty-hint-tips-test', async () => {
      reportFact('instruction-files', `xa-${run}`, 0);
      const tips = mount(`xa-${run}`);
      assert(onShow(tips).length > 0, 'test setup: the AGENTS.md tip should be on show');
      const raw = shownStrings(tips).filter((str) => !isPseudoLocalized(str));
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    });
    passed++;
  } catch (e) {
    failed++;
    errors.push(`en-XA: ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    reportFact('instruction-files', `none-${run}`, 0);
    const none = mount(`none-${run}`);
    assert(onShow(none).join() === 'instruction-file' && none.hidden === false,
      `no instruction files: the AGENTS.md tip should show, but shows [${onShow(none)}]`);

    const late = mount(`late-${run}`);
    assert(onShow(late).length === 0 && late.hidden === true, 'before the fact is known there should be no tip, and the element hidden');
    reportFact('instruction-files', `late-${run}`, 0);
    assert(onShow(late).join() === 'instruction-file', `a fact arriving after the build should show the AGENTS.md tip, showing [${onShow(late)}]`);

    /** @type {any[][]} */
    const sent = [];
    const thread = { threadItemId: null, conversation: { sendMessage: (/** @type {any[]} */ ...args) => { sent.push(args); } } };
    none.context = { conversationId: `none-${run}`, thread };
    const draft = /** @type {HTMLButtonElement|null} */ (none.querySelector('.empty-hint-tips__action'));
    if (!draft) throw new Error('the AGENTS.md tip should carry its Draft one button');
    draft.click();
    await Promise.resolve();
    assert(sent.length === 1 && sent[0]?.[0] === '/init' && sent[0]?.[2] === thread,
      `Draft one should send /init to the hint's thread, sent ${JSON.stringify(sent.map((a) => a[0]))}`);

    reportFact('instruction-files', `some-${run}`, 1);
    const some = mount(`some-${run}`);
    assert(onShow(some).length === 0 && some.hidden === true, 'a project with an AGENTS.md should show no tip');
    passed++;
  } catch (e) {
    failed++;
    errors.push(`instruction-file tip: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    host.remove();
  }

  return { passed, failed, errors };
}
