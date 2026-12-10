//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   AGPL-3.0-or-later - see LICENSE

/**
 * The footer meter's route to "where did my tokens go": a round-trip whose
 * input was kept draws its bar by source, and a press always opens the
 * breakdown — on a stripped round-trip, mid-turn, and before any request,
 * where the meter states the start cost — whose "Full request" reaches the
 * transaction.
 *
 * Each step fails silently: a missing breakdown just leaves the old grey bar,
 * and a popover that never opens just looks like a dead control.
 * @module unit-tests/context-breakdown-popover-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  releaseTestConversation,
  waitFor,
  assert
} from '../utilities/test-helpers.js';
import { budgetFor } from '../utilities/test-deadline.js';
import workerManager from '../../js/services/worker-manager.js';
import contextItemRegistry from '../../js/registries/context-item-registry.js';
import { estimateStartCost } from '../../js/services/start-cost.js';
import { contextBreakdown } from '../../js/services/context-breakdown.js';
import { breakdownHTML, placeBreakdown } from '../../js/components/context-breakdown-popover.js';
import providersCache from '../../js/services/providers-cache.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import '../../js/components/token-display.js';
import '../../js/components/conversation-footer.js';

/**
 * A blob for a round-trip that kept its input: one heavy MCP server, a
 * built-in, a prompt and the message.
 * @param {boolean} keepInput - Whether the input was kept.
 * @returns {Record<string, unknown>} The blob.
 */
function blob(keepInput) {
  const tool = (/** @type {string} */ name, /** @type {number} */ chars) => ({
    name, description: 'x'.repeat(chars), input_schema: { type: 'object', properties: {} },
  });
  return {
    inputTokens: 30000,
    cachedTokens: 20000,
    modelConfig: { provider: 'test-provider', model: 'test-model' },
    ...(keepInput ? {
      input: {
        systemPrompt: 's'.repeat(4000),
        tools: [tool('mcp__atlassian__a', 60000), tool('mcp__atlassian__b', 20000), tool('bash', 30000)],
        messages: [{ type: 'user', content: 'hello' }],
      },
    } : {}),
  };
}

/**
 * Run the suite.
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Pass/fail counts
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  const msg = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e));

  await initializeRegistries();
  const session = await createTestSession();
  const realGetTransaction = workerManager.getTransaction;

  /**
   * Mount a footer over a fresh conversation whose one round-trip answers with
   * `answer`, and wait for the meter to draw it.
   * @param {Record<string, unknown>} answer - The blob.
   * @param {string} tag - For the conversation's release.
   * @param {(footer: any, pill: HTMLElement) => Promise<void>} body - The checks.
   */
  const withFooter = async (answer, tag, body) => {
    const conversation = await createTestConversation(session);
    /** @type {any} */
    let footer = null;
    try {
      const thread = conversation.rootMessageThread;
      thread.addEvent({ type: 'user', content: 'hello' });
      thread.addEvent({ type: 'assistant', content: 'hi', transactionId: `txn-${tag}` });
      workerManager.getTransaction = async () => answer;
      // The window the bar measures against, as the provider list would give it.
      conversation.contextWindow = 200000;
      footer = document.createElement('conversation-footer');
      document.body.appendChild(footer);
      footer._scheduleTokenDisplayUpdate = () => {};
      footer.setMessageThread(thread);
      footer._scheduleTokenDisplayUpdate = () => {};
      const pill = /** @type {HTMLElement} */ (footer.querySelector('token-display'));
      await waitFor(() => /30k/.test(pill.textContent || ''), {
        timeoutMs: budgetFor(2000), description: 'the meter draws the round-trip',
      });
      await body(footer, pill);
    } finally {
      workerManager.getTransaction = realGetTransaction;
      document.querySelectorAll('.context-breakdown').forEach((el) => el.remove());
      footer?.remove();
      await releaseTestConversation(session, conversation.id, `context-breakdown-${tag}`);
    }
  };

  try {
    await withFooter(blob(true), 'kept', async (footer, pill) => {
      assert(!!pill.querySelector('.token-seg[data-source="mcp"]'), 'the bar should be drawn by source, MCP included');
      assert(!pill.querySelector('.token-fill-cached'), 'a bar drawn by source has no cache split');

      /** @type {string[]} */
      const asked = [];
      footer.addEventListener('show-transaction-requested', (/** @type {CustomEvent} */ e) => asked.push(e.detail.itemId));

      pill.click();
      const pop = /** @type {HTMLElement} */ (document.querySelector('.context-breakdown'));
      assert(!!pop, 'a press opens the breakdown');
      assert(asked.length === 0, 'a press no longer opens the transaction itself');
      const mcpRow = pop.querySelector('.context-breakdown-row[data-kind="mcp"]');
      assert(!!mcpRow?.textContent?.includes('atlassian'), `the MCP server is named; rows were ${pop.textContent}`);
      assert(!!pop.querySelector('.context-breakdown-manage'), 'an MCP row offers its settings');
      assert(!!pop.textContent?.includes('20k cached'), `the cache split moves into the popover: ${pop.textContent}`);

      /** @type {HTMLElement} */ (pop.querySelector('.context-breakdown-request')).click();
      assert(!document.querySelector('.context-breakdown'), 'Full request closes the popover');
      assert(asked.length === 1 && !!asked[0], `Full request opens the transaction; asked ${JSON.stringify(asked)}`);
    });
    passed++;
  } catch (e) {
    failed++;
    errors.push(`a kept input opens the breakdown: ${msg(e)}`);
  }

  try {
    await withFooter(blob(false), 'stripped', async (footer, pill) => {
      assert(!pill.querySelector('.token-seg'), 'no input means no breakdown on the bar');
      /** @type {string[]} */
      const asked = [];
      footer.addEventListener('show-transaction-requested', (/** @type {CustomEvent} */ e) => asked.push(e.detail.itemId));
      pill.click();
      const pop = /** @type {HTMLElement|null} */ (document.querySelector('.context-breakdown'));
      assert(!!pop, 'a press opens the popover even when the parts were not kept');
      if (!pop) return;
      assert(asked.length === 0, 'a press does not jump to the transaction');
      assert(!!pop?.textContent?.includes('30k'), `the popover states the total it has: ${pop?.textContent}`);
      assert(!pop?.querySelector('.context-breakdown-row'), 'with no parts kept there are no rows');
      /** @type {HTMLElement} */ (pop.querySelector('.context-breakdown-request')).click();
      assert(asked.length === 1, 'Full request still reaches the transaction');
    });
    passed++;
  } catch (e) {
    failed++;
    errors.push(`a stripped input still opens the popover: ${msg(e)}`);
  }

  // A long conversation's latest request is broken down with the provider's
  // own context as THIS conversation's first request measured it: the gap a
  // long request shows is mostly the estimate falling short of the
  // conversation, and none of it is the provider's beyond that measurement.
  try {
    const realGet = providersCache.get;
    providersCache.get = () => /** @type {any} */ ([{ name: 'test-provider', modelsWithContext: [{ id: 'test-model', contextWindow: 200000, ownContextBy: 'Test CLI' }] }]);
    const conversation = await createTestConversation(session);
    /** @type {any} */
    let footer = null;
    try {
      const first = /** @type {any} */ (blob(true));
      const history = Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? 'user' : 'assistant', content: 'w'.repeat(4000) }));
      const longInput = { ...first.input, messages: [...first.input.messages, ...history] };
      const longEstimate = contextBreakdown({ ...longInput, contextItems: [] }).total;
      const latest = { ...first, input: longInput, inputTokens: longEstimate + 60_000, cachedTokens: 0 };
      const measured = contextBreakdown({ ...first.input, contextItems: [], reportedTokens: 30000, addsOwnContext: true })
        .parts.find((p) => p.kind === 'provider')?.tokens ?? 0;
      assert(measured > 0, 'test setup: the first request measures a provider part');

      const thread = conversation.rootMessageThread;
      thread.addEvent({ type: 'user', content: 'hello' });
      thread.addEvent({ type: 'assistant', content: 'hi', transactionId: 'txn-first' });
      thread.addEvent({ type: 'user', content: 'and more' });
      thread.addEvent({ type: 'assistant', content: 'sure', transactionId: 'txn-latest' });
      workerManager.getTransaction = async (_conv, id) => (id === 'txn-first' ? first : latest);
      conversation.contextWindow = 200000;
      footer = document.createElement('conversation-footer');
      document.body.appendChild(footer);
      footer._scheduleTokenDisplayUpdate = () => {};
      footer.setMessageThread(thread);
      footer._scheduleTokenDisplayUpdate = () => {};
      /** @returns {number|null} The provider part the meter's breakdown shows, or null without one. */
      const shownProvider = () => footer._blobBreakdownCache.get('txn-latest')?.breakdown.parts
        .find((/** @type {any} */ p) => p.kind === 'provider')?.tokens ?? null;
      await waitFor(() => shownProvider() === measured, {
        timeoutMs: budgetFor(2000),
        description: `the long request's provider part to be the first request's ${measured} (shows ${shownProvider()})`,
      });
      const nudgeContext = /** @type {any} */ (footer.querySelector('juggler-nudge'))?.context;
      assert(!nudgeContext?.contextBreakdown?.atStart,
        'a conversation under way offers its setup to no hint: the time to say it was before it started');
    } finally {
      providersCache.get = realGet;
      workerManager.getTransaction = realGetTransaction;
      footer?.remove();
      await releaseTestConversation(session, conversation.id, 'context-breakdown-long');
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`a long conversation's provider part: ${msg(e)}`);
  }

  // The setup costs the same on every request; only the conversation grows.
  // A long request's gap over the estimate is the conversation's, and its MCP
  // part stays at what the conversation's first request measured — the footer
  // reads that request for the scale.
  try {
    const conversation = await createTestConversation(session);
    /** @type {any} */
    let footer = null;
    try {
      const first = /** @type {any} */ (blob(true));
      const firstEstimate = contextBreakdown({ ...first.input, contextItems: [] }).total;
      first.inputTokens = Math.round(firstEstimate * 0.7);
      const firstAtlassian = contextBreakdown({ ...first.input, contextItems: [], reportedTokens: first.inputTokens })
        .parts.find((p) => p.kind === 'mcp')?.tokens ?? 0;
      const history = Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? 'user' : 'assistant', content: 'w'.repeat(4000) }));
      const longInput = { ...first.input, messages: [...first.input.messages, ...history] };
      const longEstimate = contextBreakdown({ ...longInput, contextItems: [] }).total;
      const latest = { ...first, input: longInput, inputTokens: longEstimate + 150_000, cachedTokens: 0 };

      const thread = conversation.rootMessageThread;
      thread.addEvent({ type: 'user', content: 'hello' });
      thread.addEvent({ type: 'assistant', content: 'hi', transactionId: 'txn-setup-first' });
      thread.addEvent({ type: 'user', content: 'and more' });
      thread.addEvent({ type: 'assistant', content: 'sure', transactionId: 'txn-setup-latest' });
      workerManager.getTransaction = async (_conv, id) => (id === 'txn-setup-first' ? first : latest);
      conversation.contextWindow = 1_000_000;
      footer = document.createElement('conversation-footer');
      document.body.appendChild(footer);
      footer._scheduleTokenDisplayUpdate = () => {};
      footer.setMessageThread(thread);
      footer._scheduleTokenDisplayUpdate = () => {};
      /** @returns {number|null} The MCP part the meter's breakdown shows, or null without one. */
      const shownMcp = () => footer._blobBreakdownCache.get('txn-setup-latest')?.breakdown.parts
        .find((/** @type {any} */ p) => p.kind === 'mcp')?.tokens ?? null;
      await waitFor(() => Math.abs((shownMcp() ?? -1e9) - firstAtlassian) <= 2, {
        timeoutMs: budgetFor(2000),
        description: `the long request's MCP part to be the first request's ${firstAtlassian} (shows ${shownMcp()})`,
      });
    } finally {
      workerManager.getTransaction = realGetTransaction;
      footer?.remove();
      await releaseTestConversation(session, conversation.id, 'context-breakdown-setup-scale');
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`a long conversation's setup: ${msg(e)}`);
  }

  // Mid-turn, the meter shows a reading the turn is measuring as it goes; a
  // press opens the popover on it, never the transaction.
  try {
    const pill = /** @type {any} */ (document.createElement('token-display'));
    document.body.appendChild(pill);
    try {
      pill.setUsage({ total: 40_000, budget: 200_000, processing: true });
      /** @type {string[]} */
      const heard = [];
      for (const type of ['token-display:show-breakdown', 'token-display:show-transaction']) {
        pill.addEventListener(type, () => heard.push(type));
      }
      pill.click();
      assert(JSON.stringify(heard) === '["token-display:show-breakdown"]',
        `a press mid-turn asks for the breakdown; heard ${JSON.stringify(heard)}`);
    } finally {
      pill.remove();
    }
    const host = document.createElement('div');
    const parts = [{ kind: 'tools', toolCount: 3, tokens: 8_000, fixed: true }, { kind: 'conversation', tokens: 500, fixed: false }];
    host.innerHTML = breakdownHTML(/** @type {any} */ ({
      breakdown: { parts, total: 8_500, fixed: 8_000, approximate: false }, budget: 200_000, liveTotal: 40_000,
    }));
    assert(!!host.textContent?.includes('40k'), `the live total heads it: ${host.textContent}`);
    assert(host.querySelectorAll('.context-breakdown-row').length === 2, 'with the parts from before the turn');
    passed++;
  } catch (e) {
    failed++;
    errors.push(`mid-turn press: ${msg(e)}`);
  }

  // The start-cost estimate: before any request, the same parts, from what the
  // thread would send. A provider's own context is never guessed at: nothing
  // has measured it yet, so it has no part.
  try {
    const conversation = await createTestConversation(session);
    try {
      const thread = conversation.rootMessageThread;
      const plain = await estimateStartCost(thread);
      const kinds = plain.parts.map((p) => p.kind);
      assert(kinds.includes('tools') && kinds.includes('system'), `the thread's tools and prompt are counted: ${JSON.stringify(kinds)}`);
      assert(plain.approximate, 'nothing has been sent, so it is an estimate');
      assert(!kinds.includes('provider'), 'a provider that adds nothing has no part');

    } finally {
      await releaseTestConversation(session, conversation.id, 'context-breakdown-start');
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`start-cost estimate: ${msg(e)}`);
  }

  // Before any request, the meter states the estimate, and a press opens it.
  // What it estimates moves while the conversation is still empty — its
  // instruction files are seeded after the column first draws, and its model
  // can change — so a later change must reach the meter: an estimate worked
  // out once and kept is how the start cost went missing from a new
  // conversation until the user switched away and back.
  try {
    const conversation = await createTestConversation(session);
    /** @type {any} */
    let footer = null;
    try {
      const thread = conversation.rootMessageThread;
      conversation.contextWindow = 200000;
      footer = document.createElement('conversation-footer');
      document.body.appendChild(footer);
      footer._scheduleTokenDisplayUpdate = () => {};
      footer.setMessageThread(thread);
      const pill = /** @type {HTMLElement} */ (footer.querySelector('token-display'));
      // Every compact form formatTokens writes below a million: "~850",
      // "~8.5k", "~12k". The start cost lands either side of 10k with the
      // tools on offer, so a parse of whole thousands alone reads a smaller
      // one as no reading at all.
      /** @returns {number} The tokens the meter states, or 0 before it states any. */
      const shown = () => {
        const m = /~([\d.]+)(k?)/.exec(pill.textContent || '');
        return m ? Number(m[1]) * (m[2] ? 1000 : 1) : 0;
      };
      await waitFor(() => shown() > 0, {
        timeoutMs: budgetFor(2000), description: 'the meter to state the start cost before any request',
      });
      assert(pill.classList.contains('token-estimate'), 'the estimate is drawn as one, not as a measured reading');
      const nudgeContext = /** @type {any} */ (footer.querySelector('juggler-nudge'))?.context;
      assert(nudgeContext?.contextBreakdown?.atStart === true && nudgeContext.contextBreakdown.breakdown?.approximate === true,
        'before the first message, the heavy-setup hint is offered the start cost');
      assert(!!pill.querySelector('.token-seg[data-source="setup"]'), 'its bar is drawn by source');
      const before = shown();

      // A seeded instruction file arriving after the first draw — about 10k
      // tokens, frozen in the item so nothing reads a file. The document change
      // is what reaches the footer as conversation:changed; its debounce is
      // stubbed here, so this is the call it would make.
      thread.addContextItem(contextItemRegistry.createItem({
        id: 'FILE_START_COST', type: 'file-content',
        data: { path: 'AGENTS.md', isDirectory: false, seeded: true, content: 'x'.repeat(40_000) },
      }, session, conversation, thread));
      footer._updateTokenDisplay();
      await waitFor(() => shown() >= before + 9000, {
        timeoutMs: budgetFor(2000),
        description: `the estimate to take in the instruction file seeded after it was first drawn (was ~${before})`,
      });

      pill.click();
      const pop = /** @type {HTMLElement|null} */ (document.querySelector('.context-breakdown'));
      assert(!!pop, 'a press on the estimate opens the breakdown');
      assert(!!pop?.querySelector('.context-breakdown-row[data-kind="instructions"]'), 'the instruction file has its row');
      assert(!pop?.querySelector('.context-breakdown-request'), 'there is no request yet to open');
    } finally {
      document.querySelectorAll('.context-breakdown').forEach((el) => el.remove());
      footer?.remove();
      await releaseTestConversation(session, conversation.id, 'context-breakdown-meter-estimate');
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`the meter's start-cost estimate: ${msg(e)}`);
  }

  // An MCP row carries Manage, and must stand no taller than its neighbours,
  // with its count at the same right edge as theirs.
  try {
    const pop = document.createElement('div');
    pop.className = 'context-breakdown';
    pop.innerHTML = breakdownHTML(/** @type {any} */ ({
      breakdown: {
        parts: [
          { kind: 'mcp', server: 'atlassian', toolCount: 26, tokens: 31_000, fixed: true },
          { kind: 'tools', toolCount: 32, tokens: 14_000, fixed: true },
        ],
        total: 45_000, fixed: 45_000, approximate: false,
      },
      budget: 1_000_000, onManageMcp: () => {},
    }));
    document.body.appendChild(pop);
    try {
      const row = (/** @type {string} */ kind) => /** @type {HTMLElement} */ (
        pop.querySelector(`.context-breakdown-row[data-kind="${kind}"]`));
      const mcp = row('mcp').getBoundingClientRect();
      const tools = row('tools').getBoundingClientRect();
      assert(!!pop.querySelector('.context-breakdown-manage'), 'test setup: the MCP row carries Manage');
      assert(tools.height > 0, 'test setup: the rows are laid out');
      assert(Math.abs(mcp.height - tools.height) < 1,
        `the MCP row is ${mcp.height}px tall and the tools row ${tools.height}px: Manage must not heighten its row`);
      const right = (/** @type {string} */ kind) => /** @type {HTMLElement} */ (
        row(kind).querySelector('.context-breakdown-count')).getBoundingClientRect().right;
      assert(Math.abs(right('mcp') - right('tools')) < 1,
        `counts should share a right edge, but sit at ${right('mcp')} and ${right('tools')}`);
    } finally {
      pop.remove();
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`row geometry: ${msg(e)}`);
  }

  // Whether the model adds context of its own is the provider list's to say.
  // A round-trip loaded before that list knows the model is broken down with
  // no provider part, and that answer must not stand once the list arrives:
  // cached, it left a conversation without its Claude Code part until the
  // user switched away and back.
  try {
    const realGet = providersCache.get;
    /** @type {any[]} */
    let providers = [];
    providersCache.get = () => providers;
    try {
      await withFooter(blob(true), 'late-providers', async (footer, pill) => {
        assert(!pill.querySelector('.token-seg[data-source="provider"]'),
          'test setup: with the model unknown there is no provider part yet');
        providers = [{ name: 'test-provider', modelsWithContext: [{ id: 'test-model', contextWindow: 200000, ownContextBy: 'Test CLI' }] }];
        footer._updateTokenDisplay();
        await waitFor(() => !!pill.querySelector('.token-seg[data-source="provider"]'), {
          timeoutMs: budgetFor(2000),
          description: 'the provider part to appear once the provider list says the model adds its own context',
        });
      });
    } finally {
      providersCache.get = realGet;
    }
    passed++;
  } catch (e) {
    failed++;
    errors.push(`a provider list arriving late: ${msg(e)}`);
  }

  // The popover stays inside the window: above the meter when it fits there,
  // below it when only that side has room, and scrolled within the larger side
  // when neither does.
  try {
    const vw = 1400;
    const vh = 800;
    const above = placeBreakdown({ anchorRight: 900, anchorTop: 700, anchorBottom: 720, viewportWidth: vw, viewportHeight: vh, height: 300 });
    assert(above.top + 300 <= 700 && above.top >= 12 && above.maxHeight === null,
      `room above: it sits above the meter, whole, got ${JSON.stringify(above)}`);
    const below = placeBreakdown({ anchorRight: 900, anchorTop: 100, anchorBottom: 120, viewportWidth: vw, viewportHeight: vh, height: 300 });
    assert(below.top >= 120 && below.top + 300 <= vh - 12 && below.maxHeight === null,
      `no room above: it goes below the meter, whole, got ${JSON.stringify(below)}`);
    const squeezed = placeBreakdown({ anchorRight: 900, anchorTop: 300, anchorBottom: 320, viewportWidth: vw, viewportHeight: 500, height: 600 });
    assert(squeezed.top >= 12 && squeezed.maxHeight !== null && squeezed.top + squeezed.maxHeight <= 500 - 12,
      `room on neither side: it is held inside the window and scrolls, got ${JSON.stringify(squeezed)}`);
    const narrow = placeBreakdown({ anchorRight: 100, anchorTop: 700, anchorBottom: 720, viewportWidth: 300, viewportHeight: vh, height: 200 });
    assert(narrow.left >= 12 && narrow.left + narrow.width <= 300 - 12, `a narrow window narrows it: ${JSON.stringify(narrow)}`);
    passed++;
  } catch (e) {
    failed++;
    errors.push(`placement: ${msg(e)}`);
  }

  // en-XA: every word the popover draws is translated; the server's and the
  // provider's names and the figures are data.
  try {
    /** @type {string[]} */
    const problems = [];
    await underPseudoLocale('context-breakdown-popover-test', () => {
      const parts = [
        { kind: 'mcp', server: '7', toolCount: 2, tokens: 18_000, fixed: true },
        { kind: 'tools', toolCount: 3, tokens: 8_000, fixed: true },
        { kind: 'system', tokens: 1_000, fixed: true },
        { kind: 'instructions', tokens: 2_000, fixed: true },
        { kind: 'provider', tokens: 9_000, fixed: true },
        { kind: 'conversation', tokens: 500, fixed: false },
      ];
      const breakdown = /** @type {any} */ ({ parts, total: 38_500, fixed: 38_000, approximate: false });
      const host = document.createElement('div');
      for (const view of [
        { breakdown, budget: 200_000, cached: 30_000, ownContextBy: '8', onShowTransaction: () => {}, onManageMcp: () => {} },
        { breakdown: { ...breakdown, approximate: true }, budget: 0, beforeFirstMessage: true, ownContextBy: '8' },
        { breakdown: { ...breakdown, approximate: true }, budget: 0, cached: null, ownContextBy: '8' },
        { breakdown, budget: 200_000, liveTotal: 40_000, ownContextBy: '8' },
        { breakdown: { parts: [], total: 30_000, fixed: 0, approximate: false }, budget: 200_000, cached: null },
      ]) {
        host.innerHTML = breakdownHTML(/** @type {any} */ (view));
        for (const s of shownStrings(host, '.context-breakdown-count, .context-breakdown-group > span:last-child')) {
          if (!isPseudoLocalized(s)) problems.push(JSON.stringify(s));
        }
      }
    });
    assert(problems.length === 0, `untranslated: ${problems.join(', ')}`);
    passed++;
  } catch (e) {
    failed++;
    errors.push(`en-XA: ${msg(e)}`);
  }

  return { passed, failed, errors };
}
