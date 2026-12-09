//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests for the context breakdown — the answer to "where did my tokens
 * go?" that the footer meter's bar, its popover (start cost included) and the
 * heavy-setup nudge all draw.
 *
 * What a wrong answer costs is silent: a part filed under the wrong source, a
 * total that does not add up to what the provider billed, or an "Added by the
 * provider" figure for a provider that added nothing all look perfectly
 * plausible on screen. These tests pin the classification, the reconciliation
 * with the reported total, and the nudge's threshold.
 * @module unit-tests/context-breakdown-test
 */

import { assert } from '../utilities/test-helpers.js';
import {
  contextBreakdown,
  notableFixedCost,
  dominantSource,
} from '../../js/services/context-breakdown.js';
import { estimateValueTokens } from '../../js/utils/token-estimate.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests
 * @property {number} failed - Number of failed tests
 * @property {string[]} errors - Error messages for failed tests
 */

/**
 * A tool definition of roughly `chars` characters on the wire.
 * @param {string} name - LLM-facing name
 * @param {number} chars - Size of its description
 * @returns {Record<string, unknown>} Tool entry
 */
function tool(name, chars) {
  return { name, description: 'x'.repeat(chars), input_schema: { type: 'object', properties: {} } };
}

/**
 * A standing context item's wire message, as the worker frames it.
 * @param {string} id - Context item id
 * @param {string} body - Rendered content
 * @returns {Record<string, unknown>} Wire message
 */
function contextMessage(id, body) {
  return { type: 'context-item', content: `=== Context: ${id} ===\n${body}` };
}

/**
 * The parts of a breakdown, by kind (and server, for MCP). A kind with no part
 * reads 0, and `has` says which are present.
 * @param {import('../../js/services/context-breakdown.js').ContextBreakdown} b
 * @returns {{get: (key: string) => number, has: (key: string) => boolean, json: string}} Tokens by key
 */
function byKey(b) {
  /** @type {Map<string, number>} */
  const out = new Map();
  for (const p of b.parts) out.set(p.kind === 'mcp' ? `mcp:${p.server}` : p.kind, p.tokens);
  return {
    get: (key) => out.get(key) ?? 0,
    has: (key) => out.has(key),
    json: JSON.stringify(Object.fromEntries(out)),
  };
}

/**
 * @param {import('../../js/services/context-breakdown.js').ContextBreakdown} b
 * @returns {number} The parts' sum
 */
const sum = (b) => b.parts.reduce((s, p) => s + p.tokens, 0);

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Test label
   * @param {() => (void | Promise<void>)} fn - Test body
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // The shape of the measured GLM "hello": one heavy MCP server, the built-ins,
  // a system prompt and one short message.
  const tools = [
    tool('mcp__atlassian__updateConfluenceContent', 40000),
    tool('mcp__atlassian__getJiraIssue', 39000),
    tool('bash', 18000),
    tool('read', 18000),
    tool('mcp__linear__list_issues', 4000),
  ];
  const systemPrompt = 's'.repeat(6000);
  const messages = [{ type: 'user', content: 'hello' }];
  const estimated = estimateValueTokens(systemPrompt)
    + tools.reduce((s, t) => s + estimateValueTokens(t), 0) + estimateValueTokens('hello');

  await run('tools are split by origin, and every part is classified', () => {
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [] });
    const keys = byKey(b);
    assert(keys.has('mcp:atlassian') && keys.has('mcp:linear'), `parts were ${keys.json}`);
    assert(keys.get('tools') > 0, 'the built-ins should be one part');
    assert(keys.get('system') > 0, 'the system prompt should be a part');
    assert(keys.get('conversation') > 0, 'the message should be a part');
    assert(!keys.has('provider'), 'a provider that adds nothing gets no part');
    const atlassian = b.parts.find((p) => p.server === 'atlassian');
    assert(atlassian?.toolCount === 2, `atlassian toolCount was ${atlassian?.toolCount}`);
  });

  await run('with no report the parts are the estimates, marked approximate', () => {
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [] });
    assert(b.approximate === true, 'no report means an estimate');
    assert(Math.abs(b.total - estimated) <= 2, `total ${b.total} vs estimate ${estimated}`);
    assert(sum(b) === b.total, `parts sum to ${sum(b)}, total ${b.total}`);
  });

  await run('a reported total below the estimate scales every part down to it', () => {
    const reported = Math.round(estimated * 0.9);
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [], reportedTokens: reported });
    assert(b.total === reported, `total was ${b.total}, reported ${reported}`);
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
    assert(b.approximate === false, 'a reported total is not an estimate');
    const share = byKey(b).get('mcp:atlassian') / reported;
    assert(share > 0.6 && share < 0.75, `atlassian's share moved to ${share}`);
  });

  await run('a provider that adds its own context gets the gap as its own part', () => {
    const reported = estimated + 15000;
    const b = contextBreakdown({
      systemPrompt, tools, messages, contextItems: [], reportedTokens: reported, addsOwnContext: true,
    });
    const keys = byKey(b);
    assert(Math.abs(keys.get('provider') - 15000) <= 2, `provider part was ${keys.get('provider')}`);
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
  });

  await run('such a provider reporting less than the estimate never gets a negative part', () => {
    const reported = Math.round(estimated * 0.8);
    const b = contextBreakdown({
      systemPrompt, tools, messages, contextItems: [], reportedTokens: reported, addsOwnContext: true,
    });
    assert(!b.parts.some((p) => p.tokens < 0), `a part went negative: ${byKey(b).json}`);
    assert(!byKey(b).has('provider'), 'no gap means no provider part');
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
  });

  await run('a provider that adds nothing never gets the gap, however large', () => {
    const reported = estimated * 2;
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [], reportedTokens: reported });
    assert(!byKey(b).has('provider'), 'the gap is spread, not attributed');
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
  });

  await run('before a first report, the provider has no part: nothing has measured it', () => {
    const b = contextBreakdown({ systemPrompt, tools, messages: [], contextItems: [], addsOwnContext: true, measuredOverhead: 14000 });
    assert(!byKey(b).has('provider'), `an unmeasured provider part was shown: ${byKey(b).json}`);
    assert(b.approximate === true, 'still an estimate');
  });

  // The gap between what was reported and what Juggler can see is the
  // provider's own context only while the conversation is too small to hide
  // anything in it. Over a long one the ~4-characters-per-token estimate
  // undercounts by tens of thousands (measured on claudecode: a gap of ~15k on
  // a first turn grew to ~99k by 256 messages), and filing all of that under
  // the provider made a new conversation start at "~97k added by Claude Code".
  await run('a first turn measures the provider\'s own context', () => {
    const reported = estimated + 15000;
    const b = contextBreakdown({
      systemPrompt, tools, messages, contextItems: [], reportedTokens: reported, addsOwnContext: true, measuredOverhead: 40000,
    });
    assert(Math.abs(byKey(b).get('provider') - 15000) <= 2, `provider part was ${byKey(b).get('provider')}`);
    assert(b.overheadMeasured === true, 'a first turn\'s gap is a measurement worth remembering');
  });

  await run('a long conversation\'s gap beyond the provider\'s own context is estimation error', () => {
    const history = [{ type: 'user', content: 'hello' },
      ...Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? 'user' : 'assistant', content: 'w'.repeat(4000) }))];
    const est = estimated + estimateValueTokens(history.slice(1).map((m) => m.content).join(''));
    const reported = est + 60000;
    const b = contextBreakdown({
      systemPrompt, tools, messages: history, contextItems: [], reportedTokens: reported, addsOwnContext: true, measuredOverhead: 15000,
    });
    const keys = byKey(b);
    assert(keys.get('provider') === 15000, `the provider keeps what it was measured adding, not the whole gap: ${keys.json}`);
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
    assert(b.overheadMeasured !== true, 'a long conversation\'s gap must not be remembered as the provider\'s');
    const unmeasured = contextBreakdown({
      systemPrompt, tools, messages: history, contextItems: [], reportedTokens: reported, addsOwnContext: true,
    });
    assert(!byKey(unmeasured).has('provider'),
      `with nothing measured the gap is not invented as the provider's: ${byKey(unmeasured).json}`);
  });

  // The setup costs the same on every request of a conversation; only the
  // conversation grows. So once it has grown, what a report shows beyond the
  // estimate is the conversation's, and the setup stays where the first
  // request measured it. Spreading that gap over every part in proportion
  // put a 300k conversation's estimation error into its MCP tools: a 19k
  // server read 35k.
  await run('a long conversation\'s gap is the conversation\'s, and the setup stays as first measured', () => {
    const first = contextBreakdown({
      systemPrompt, tools, messages, contextItems: [], reportedTokens: Math.round(estimated * 0.7),
    });
    assert(Math.abs(Number(first.fixedScale) - 0.7) < 0.01, `a first request measures its setup's scale: ${first.fixedScale}`);
    const firstAtlassian = byKey(first).get('mcp:atlassian');

    const history = [{ type: 'user', content: 'hello' },
      ...Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? 'user' : 'assistant', content: 'w'.repeat(4000) }))];
    const est = estimated + estimateValueTokens(history.slice(1).map((m) => m.content).join(''));
    const reported = est + 150_000;
    const b = contextBreakdown({
      systemPrompt, tools, messages: history, contextItems: [], reportedTokens: reported, fixedScale: first.fixedScale,
    });
    const keys = byKey(b);
    assert(Math.abs(keys.get('mcp:atlassian') - firstAtlassian) <= 2,
      `atlassian should stay at the first request's ${firstAtlassian}: ${keys.json}`);
    assert(sum(b) === reported, `parts sum to ${sum(b)}, reported ${reported}`);
    assert(b.fixedScale === undefined, 'a long conversation measures nothing about the setup');

    const unscaled = contextBreakdown({ systemPrompt, tools, messages: history, contextItems: [], reportedTokens: reported });
    const estimatedAtlassian = byKey(contextBreakdown({ systemPrompt, tools, messages, contextItems: [] })).get('mcp:atlassian');
    assert(Math.abs(byKey(unscaled).get('mcp:atlassian') - estimatedAtlassian) <= 2,
      `with no first measurement the setup stands as estimated: ${byKey(unscaled).json}`);
  });

  await run('seeded instruction files are their own part; other context items are the conversation', () => {
    const agents = 'a'.repeat(24000);
    const pinned = 'p'.repeat(4000);
    const b = contextBreakdown({
      systemPrompt,
      tools: [],
      messages: [contextMessage('FILE_1', agents), contextMessage('FILE_2', pinned), { type: 'user', content: 'hello' }],
      contextItems: [
        { id: 'FILE_1', type: 'file-content', data: { path: 'AGENTS.md', seeded: true } },
        { id: 'FILE_2', type: 'file-content', data: { path: 'notes.md' } },
      ],
    });
    const keys = byKey(b);
    assert(keys.get('instructions') >= 6000 && keys.get('instructions') <= 6010, `instructions were ${keys.get('instructions')}`);
    assert(keys.get('conversation') >= 1000 && keys.get('conversation') <= 1020, `conversation was ${keys.get('conversation')}`);
  });

  await run('fixed cost is everything sent with every message, not the conversation', () => {
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [], reportedTokens: estimated });
    const conversation = byKey(b).get('conversation');
    assert(b.fixed === b.total - conversation, `fixed ${b.fixed}, total ${b.total}, conversation ${conversation}`);
  });

  // =========================================================================
  // The threshold the nudge and the start-cost chip share.
  // =========================================================================
  await run('fixed cost is notable from 15% of the window, whatever its size', () => {
    assert(notableFixedCost({ fixed: 30000 }, 200_000), '30k of 200k is 15%');
    assert(!notableFixedCost({ fixed: 29000 }, 200_000), '29k of 200k is not');
    assert(!notableFixedCost({ fixed: 35000 }, 1_000_000), '35k of a million is not');
    assert(!notableFixedCost({ fixed: 50000 }, 0), 'an unknown window says nothing');
  });

  await run('the dominant source is an MCP server or the provider holding over half the fixed cost', () => {
    const b = contextBreakdown({ systemPrompt, tools, messages, contextItems: [], reportedTokens: estimated });
    const top = dominantSource(b);
    assert(top?.kind === 'mcp' && top.server === 'atlassian', `dominant was ${JSON.stringify(top)}`);

    const even = contextBreakdown({
      systemPrompt, tools: [tool('mcp__a__x', 8000), tool('bash', 8000)], messages, contextItems: [],
    });
    assert(dominantSource(even) === null, 'no source over half means none dominates');

    const builtins = contextBreakdown({ systemPrompt: '', tools: [tool('bash', 80000)], messages, contextItems: [] });
    assert(dominantSource(builtins) === null, 'Juggler\'s own tools are not something to act on');
  });

  return { passed, failed, errors };
}
