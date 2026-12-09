//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Where a request's input tokens went, by who put them there: each MCP
 * server's tools, Juggler's own tools, the system prompt, the project's
 * instruction files, the provider's own additions, and the conversation.
 *
 * One answer for every surface that gives it — the footer meter's bar and
 * popover, the heavy-setup nudge, the meter's start-cost estimate — so they cannot come
 * to disagree. It works from what a request carried (a transaction blob's
 * input, or the same parts assembled before a first message), never from a
 * fetch of its own.
 * @module services/context-breakdown
 */

import { estimateValueTokens } from '../utils/token-estimate.js';
import { parseMcpToolName } from '../utils/mcp-tool-name.js';
import { itemField } from '../../sdk/lib/message.js';

/**
 * Who put a part of the request there.
 * @typedef {'mcp'|'tools'|'system'|'instructions'|'conversation'|'provider'} BreakdownKind
 */

/**
 * One source's share of a request.
 * @typedef {object} BreakdownPart
 * @property {BreakdownKind} kind - Who put it there.
 * @property {number} tokens - Its share of the total.
 * @property {boolean} fixed - Initial context: there before anything was said.
 * @property {string|null} [server] - For `mcp`: the server's name.
 * @property {number} [toolCount] - For `mcp` and `tools`: how many tools.
 */

/**
 * A whole request, by source.
 * @typedef {object} ContextBreakdown
 * @property {BreakdownPart[]} parts - In display order; a source with nothing in it has no part.
 * @property {number} total - The parts' sum.
 * @property {number} fixed - The fixed parts' sum.
 * @property {boolean} approximate - No provider report stands behind `total`.
 * @property {boolean} [overheadMeasured] - The provider part is a measurement of the provider's own context, worth remembering.
 * @property {number} [fixedScale] - What the report scaled the setup's estimates by, on a request whose conversation is too small to hide a gap: a measurement worth remembering. Absent otherwise.
 */

/**
 * What a breakdown is worked out from.
 * @typedef {object} BreakdownInput
 * @property {string} [systemPrompt] - As sent.
 * @property {Array<Record<string, any>>} [tools] - Tool definitions, as sent.
 * @property {Array<Record<string, any>>} [messages] - Wire messages, as sent.
 * @property {Array<{id: string, type: string, data?: any}>} [contextItems] - The thread's standing context items.
 * @property {number} [reportedTokens] - The provider's input count; absent or 0 when none.
 * @property {boolean} [addsOwnContext] - The provider adds context of its own that Juggler never sees.
 * @property {number} [measuredOverhead] - What that provider was measured adding of its own on this conversation's first request: the most a report's gap is credited to it once the conversation has grown. Never a part without a report.
 * @property {number} [fixedScale] - What this conversation's first request measured the setup's estimates to be off by (its `fixedScale`): what a later request's setup is scaled by. Absent or 0 when unmeasured; the setup then stands as estimated.
 */

/**
 * A fixed cost taking this share of the context window is worth pointing out.
 * A count alone says nothing: 35k is most of a small window and a rounding
 * error in a million.
 */
const NOTABLE_FIXED_FRACTION = 0.15;

/**
 * A conversation this small cannot hide a gap: what is reported beyond the
 * estimate is then the provider's own context, measured. Past it the gap is
 * mostly the estimate falling short of the conversation (measured on
 * claudecode: ~15k on a first turn, ~99k by 256 messages, the provider's own
 * context unchanged throughout).
 */
const MEASURABLE_CONVERSATION_TOKENS = 2_000;

/** The `=== Context: <id> ===` header the worker frames a standing item with (`contextItemMessageContent`). */
const CONTEXT_HEADER = /^=== Context: (.+?) ===\n/;

/**
 * The text a wire message costs: its content when that is text, otherwise the
 * whole message (a tool call's arguments, a result's blocks).
 * @param {Record<string, any>} message - A wire message.
 * @returns {number} Estimated tokens.
 */
function messageTokens(message) {
  return typeof message?.content === 'string'
    ? estimateValueTokens(message.content)
    : estimateValueTokens(message);
}

/**
 * Whether a wire message is one of the instruction files the conversation
 * seeded itself with (AGENTS.md and kin), rather than anything a person or the
 * model put there.
 * @param {Record<string, any>} message - A wire message.
 * @param {Map<string, {type: string, data?: any}>} items - Standing context items by id.
 * @returns {boolean} True for a seeded instruction file.
 */
function isInstructionFile(message, items) {
  if (typeof message?.content !== 'string') return false;
  const id = CONTEXT_HEADER.exec(message.content)?.[1];
  const item = id ? items.get(id) : undefined;
  return item?.type === 'file-content' && itemField(item.data, 'seeded') === true;
}

/**
 * Round a set of shares to whole tokens that still add up to `total`: each is
 * floored, and the tokens that leaves over go to the largest remainders.
 * @param {number[]} shares - Non-negative real shares.
 * @param {number} total - The whole they must add up to.
 * @returns {number[]} Whole-token shares, in the same order.
 */
function apportion(shares, total) {
  const floors = shares.map(Math.floor);
  let left = total - floors.reduce((s, n) => s + n, 0);
  const order = shares.map((s, i) => ({ i, r: s - Math.floor(s) })).sort((a, b) => b.r - a.r);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) {
    const at = /** @type {{i: number}} */ (order[k]).i;
    floors[at] = (floors[at] ?? 0) + 1;
  }
  return floors;
}

/**
 * Break a request down by who put each part of it there.
 *
 * Every part is first estimated at the shared ~4 characters per token. With a
 * provider report, the estimates are then reconciled with it, so the parts add
 * up to exactly what was billed:
 * - A provider that adds context of its own (`addsOwnContext`), on a
 *   conversation too small to hide anything, gets whatever it reported beyond
 *   the estimate as a part of its own, and the rest stand as estimated: that
 *   is a measurement of its own context (`overheadMeasured`). Once the
 *   conversation has grown, it gets no more than it was last measured adding
 *   (`measuredOverhead`). Reporting less than the estimate shows it added
 *   nothing measurable.
 * - Every other difference is estimation error. Attributing it to the
 *   provider would invent a source that is not there. On a conversation too
 *   small to hide anything it is the setup's, and is spread across the parts
 *   in proportion; what that scaled the setup by is a measurement
 *   (`fixedScale`). Once the conversation has grown, the setup is what it was
 *   then (scaled by the remembered `fixedScale`, or as estimated without one)
 *   and the conversation takes the rest: the setup is the same on every
 *   request, and only the conversation grows.
 * @param {BreakdownInput} input - The request.
 * @returns {ContextBreakdown} The request by source.
 */
export function contextBreakdown(input) {
  const items = new Map((input.contextItems || []).map((it) => [String(it.id), it]));

  /** @type {BreakdownPart[]} */
  const parts = [];
  /** @type {Map<string|null, {tokens: number, count: number}>} */
  const origins = new Map();
  for (const tool of input.tools || []) {
    const server = parseMcpToolName(String(tool?.name || ''))?.server ?? null;
    const origin = origins.get(server) || { tokens: 0, count: 0 };
    origin.tokens += estimateValueTokens(tool);
    origin.count++;
    origins.set(server, origin);
  }
  const servers = /** @type {string[]} */ ([...origins.keys()].filter((k) => k !== null)).sort();
  for (const server of servers) {
    const o = /** @type {{tokens: number, count: number}} */ (origins.get(server));
    parts.push({ kind: 'mcp', server, toolCount: o.count, tokens: o.tokens, fixed: true });
  }
  const builtins = origins.get(null);
  if (builtins) parts.push({ kind: 'tools', toolCount: builtins.count, tokens: builtins.tokens, fixed: true });

  parts.push({ kind: 'system', tokens: estimateValueTokens(input.systemPrompt || ''), fixed: true });

  let instructions = 0;
  let conversation = 0;
  for (const message of input.messages || []) {
    if (isInstructionFile(message, items)) instructions += messageTokens(message);
    else conversation += messageTokens(message);
  }
  parts.push({ kind: 'instructions', tokens: instructions, fixed: true });
  parts.push({ kind: 'conversation', tokens: conversation, fixed: false });

  const estimated = parts.reduce((s, p) => s + p.tokens, 0);
  const reported = Math.max(0, Number(input.reportedTokens) || 0);
  const remembered = Math.max(0, Math.round(Number(input.measuredOverhead) || 0));
  let provider = 0;
  let overheadMeasured = false;
  /** @type {number|undefined} */
  let fixedScale;
  if (reported > 0) {
    const measurable = conversation <= MEASURABLE_CONVERSATION_TOKENS;
    if (input.addsOwnContext && reported > estimated) {
      overheadMeasured = measurable;
      provider = measurable ? reported - estimated : Math.min(reported - estimated, remembered);
    }
    const rest = reported - provider;
    if (estimated > 0 && (measurable || !settleSetup(parts, rest, Number(input.fixedScale) || 1))) {
      spread(parts, rest, estimated);
    }
    if (measurable && estimated > 0) fixedScale = rest / estimated;
  }
  if (provider > 0) parts.splice(parts.length - 1, 0, { kind: 'provider', tokens: provider, fixed: true });

  const kept = parts.filter((p) => p.tokens > 0);
  return {
    parts: kept,
    total: kept.reduce((s, p) => s + p.tokens, 0),
    fixed: kept.reduce((s, p) => s + (p.fixed ? p.tokens : 0), 0),
    approximate: reported <= 0,
    overheadMeasured,
    ...(fixedScale !== undefined ? { fixedScale } : {}),
  };
}

/**
 * Scale every part in proportion so they add up to `rest`.
 * @param {BreakdownPart[]} parts - The estimated parts, changed in place.
 * @param {number} rest - What they must add up to.
 * @param {number} estimated - Their estimated sum (non-zero).
 */
function spread(parts, rest, estimated) {
  if (rest === estimated) return;
  const scaled = apportion(parts.map((p) => (p.tokens * rest) / estimated), rest);
  parts.forEach((p, i) => { p.tokens = scaled[i] ?? 0; });
}

/**
 * Set the setup at its estimate times `scale` and give the conversation what
 * is left of `rest`. Declines, changing nothing, when the setup alone would
 * exceed `rest`: no conversation is negative.
 * @param {BreakdownPart[]} parts - The estimated parts, changed in place; the conversation is the one not fixed.
 * @param {number} rest - What they must add up to.
 * @param {number} scale - What the setup's estimates are scaled by.
 * @returns {boolean} Whether it settled them.
 */
function settleSetup(parts, rest, scale) {
  const setup = parts.filter((p) => p.fixed);
  const setupTotal = Math.round(setup.reduce((s, p) => s + p.tokens, 0) * scale);
  const conversation = parts.find((p) => !p.fixed);
  if (!conversation || setupTotal > rest) return false;
  const scaled = apportion(setup.map((p) => p.tokens * scale), setupTotal);
  setup.forEach((p, i) => { p.tokens = scaled[i] ?? 0; });
  conversation.tokens = rest - setupTotal;
  return true;
}

/**
 * Whether the initial context is big enough to point out: the
 * heavy-setup nudge's threshold.
 * @param {{fixed: number}} breakdown - A breakdown (only its fixed cost is read).
 * @param {number} window - The model's context window; 0 when unknown, which is never notable.
 * @returns {boolean} True when it is worth saying.
 */
export function notableFixedCost(breakdown, window) {
  const fixed = Number(breakdown?.fixed) || 0;
  return window > 0 && fixed / window >= NOTABLE_FIXED_FRACTION;
}

/**
 * The one source someone could act on that holds over half the fixed cost: an
 * MCP server (they can turn it off) or the provider's own context (they can
 * pick another). Juggler's tools and prompt are not offered, since there is
 * nothing to do about them from here.
 * @param {ContextBreakdown} breakdown - A breakdown.
 * @returns {BreakdownPart|null} That part, or null when no such source dominates.
 */
export function dominantSource(breakdown) {
  const half = (Number(breakdown?.fixed) || 0) / 2;
  return (breakdown?.parts || [])
    .filter((p) => (p.kind === 'mcp' || p.kind === 'provider') && p.tokens > half)
    .sort((a, b) => b.tokens - a.tokens)[0] || null;
}
