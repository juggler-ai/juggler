//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Guidance where it is mounted, over the app's own catalogue (in an engine
 * whose usage and guidance state are the test's, not the shared User prefs):
 *   1. A real conversation footer whose meter reads 75% of the window shows the
 *      long-conversation hint, and its Compact button sends /compact on that
 *      thread — the same path as typing it.
 *   2. A running turn takes the hint away; the turn ending brings it back.
 *  2b. A turn running past LONG_TURN_MS brings the long-turn hint, from the
 *      footer's own record of when the turn began.
 *  2c. How long a turn has run is read from its runs' startedAt, which the
 *      worker keeps across status writes, never from claimedAt, which it does not.
 *   3. /init sends its prompt as an ordinary user turn on the thread it was
 *      run from.
 *
 * The footer is driven through `_setNudgeReading`, the seam the meter feeds:
 * the meter's own numbers come from transaction blobs a lane cannot cheaply
 * produce, and footer-meta-test already proves the meter.
 * @module unit-tests/guidance-surfaces-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  waitFor,
} from '../utilities/test-helpers.js';
import '../../js/components/conversation-footer.js';
import { LONG_TURN_MS } from '../../js/services/guidance/feature-catalogue.js';
import { runningSince } from '../../js/services/guidance/turn-clock.js';
import { createNudgeEngine } from '../../js/services/guidance/nudge-engine.js';
import { NUDGES } from '../../js/services/guidance/nudge-catalogue.js';
import { createUsageStore } from '../../js/services/guidance/usage-signals.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  await initializeRegistries();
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
   * @param {boolean} cond
   * @param {string} what
   */
  const check = (cond, what) => { if (!cond) throw new Error(what); };

  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:800px;';
  document.body.appendChild(host);

  try {
    const session = await createTestSession();
    const conversation = /** @type {any} */ (await createTestConversation(session));
    const thread = conversation.rootMessageThread;
    /** @type {any[][]} */
    const sent = [];
    const realSend = conversation.sendMessage;
    conversation.sendMessage = async (/** @type {any[]} */ ...args) => { sent.push(args); return null; };

    const footer = /** @type {any} */ (document.createElement('conversation-footer'));
    host.appendChild(footer);
    const nudge = /** @type {any} */ (footer.querySelector('juggler-nudge'));
    // The app's catalogue over state of this test's own. The app engine's
    // usage record and guidance state are User prefs, shared by every lane on
    // the test server, so whichever sends and dismissals the other lanes have
    // made by now would decide which later footer hint (slash commands, the
    // off-switch offer) takes the slot once the meter's hint goes.
    if (nudge) {
      const usage = createUsageStore({ save: () => {} });
      /** @type {{user: any}} */
      const store = { user: null };
      nudge.engine = createNudgeEngine({
        catalogue: NUDGES,
        usage,
        user: { load: () => store.user, save: (s) => { store.user = s; } },
        project: { load: () => null, save: () => {} },
      });
    }
    footer.setMessageThread(thread);
    footer.update({ isProcessing: false, canContinue: true });

    try {
      await run('1: a long conversation\u2019s footer offers Compact and Hand off', async () => {
        check(!!nudge, 'the footer carries a guidance slot');
        footer._setNudgeReading({ total: 75_000, budget: 100_000 });
        check(nudge.nudgeId === 'long-conversation', `the long-conversation hint, got ${nudge.nudgeId}`);
        const buttons = [...nudge.querySelectorAll('.juggler-nudge__action')];
        check(buttons.length === 3, `Compact, Hand off and Learn more, got ${buttons.length}`);
        /** @type {HTMLElement} */ (buttons[0]).click();
        await waitFor(() => sent.length > 0, { description: 'Compact to send its command' });
        check(sent[0][0] === '/compact', `sent ${JSON.stringify(sent[0][0])}`);
        check(sent[0][2] === thread, 'on the footer\u2019s thread');
        footer._setNudgeReading({ total: 10_000, budget: 100_000 });
        check(nudge.hidden === true, `a short conversation has no hint, got ${nudge.nudgeId}`);
      });

      await run('2: not while a turn runs', () => {
        footer._setNudgeReading({ total: 80_000, budget: 100_000 });
        check(nudge.hidden === false, 'shown at rest');
        footer.update({ isProcessing: true, canContinue: true });
        check(nudge.hidden === true, 'gone while a turn runs');
        footer.update({ isProcessing: false, canContinue: true });
        check(nudge.hidden === false, 'back when it ends');
      });

      await run('2b: a turn running long brings "While you wait" in the footer', () => {
        footer._setNudgeReading({ total: 10_000, budget: 100_000 });
        footer.update({ isProcessing: true, canContinue: true });
        check(typeof nudge.context.turnStartedAt === 'number', `the footer says when the turn began: ${JSON.stringify(nudge.context.turnStartedAt)}`);
        check(nudge.hidden === true, 'nothing as it starts');
        // As if the footer had seen it begin three minutes ago.
        footer._turnSeenAt = Date.now() - LONG_TURN_MS;
        footer._syncNudge();
        check(nudge.nudgeId === 'long-turn', `the long-turn hint, got ${nudge.nudgeId}`);
        footer.update({ isProcessing: false, canContinue: true });
        check(nudge.nudgeId !== 'long-turn', 'gone when the turn ends');
      });

      await run('2c: a turn runs from its startedAt, not from its latest status write', () => {
        const now = Date.now();
        const at = (/** @type {Record<string, unknown>} */ runs) => runningSince({ getMetadata: () => ({ runs }) });
        // The worker re-stamps claimedAt on every status write; startedAt is the spinner's anchor.
        check(at({ root: { claimedAt: now, startedAt: now - LONG_TURN_MS } }) === now - LONG_TURN_MS,
          'reads startedAt, whatever claimedAt says');
        check(at({ root: { claimedAt: now - 10, startedAt: now - 5000 }, t1: { claimedAt: now, startedAt: now - 9000 } }) === now - 9000,
          'the earliest of several runs');
        check(at({ root: { claimedAt: now - LONG_TURN_MS } }) === null,
          'no timer (parked on an approval) is not a running turn');
      });

      await run('3: /init sends its prompt as a user turn', async () => {
        const { default: slashCommandHandler } = await import('../../js/services/slash-command-handler.js');
        const { INIT_PROMPT } = await import('../../extensions/juggler-core/commands/init-command-type.js');
        sent.length = 0;
        const result = await slashCommandHandler.execute('/init', thread);
        check(result.handled === true && !result.error, `handled cleanly: ${JSON.stringify(result)}`);
        check(sent.length === 1, `one message sent, got ${sent.length}`);
        check(sent[0][0] === INIT_PROMPT, 'the init prompt');
        check(sent[0][2] === thread, 'on the thread it ran from');
      });
    } finally {
      conversation.sendMessage = realSend;
    }
  } finally {
    host.remove();
  }

  return { passed, failed, errors };
}
