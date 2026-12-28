//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The nudge catalogue — every piece of guidance the app can show, in one list.
 *
 * Guidance comes in four kinds, and the kind decides the rules the engine
 * ({@link module:services/guidance/nudge-engine}) applies:
 * - `tip` — something about this project worth doing before the first
 *   message, shown under a new conversation's starting hint while its `when`
 *   holds. A tip may carry `actions` (a `command` only); it never has a ×.
 *   Features to discover are not tips: the starting hint sends people to the
 *   help guide for those.
 * - `teach` — a hint about the person ("you haven't found X"). At most one new
 *   one a day, it lapses after a few days, never shown to someone who used the
 *   app before usage was recorded, and silenced by the off switch.
 * - `situational` — a hint about the state in front of them ("this conversation
 *   is long"). Useful to experts too, so the off switch only strips its copy and
 *   leaves its action buttons; `compactWhen` does the same for someone who
 *   plainly knows already.
 * - `offer` — the engine's own question, after two teaching hints have been
 *   closed, whether to switch them off.
 *
 * ## Adding guidance
 *
 * Add an entry here, and nothing anywhere else:
 * 1. Pick a `surface` (see `NudgeEntry`): where the user is when the hint
 *    is true, and where its action belongs.
 * 2. Write `when(ctx, usage, facts)` over what that surface passes in `ctx`
 *    (see {@link NudgeContext}), the read-only usage record and the page's
 *    facts (services/guidance/facts.js) — never a fetch, a DOM query or a timer
 *    of its own. A fact nothing reports yet is reported, once, by the code that
 *    already knows it, with `reportFact`.
 * 3. Name the feature it teaches in `feature` (services/guidance/feature-catalogue.js):
 *    once that feature is known the hint retires, with no code at all, and the
 *    help guide agrees about it. A feature knows how it is recognised; if the
 *    usage it needs is not recorded yet, add it at its choke point with
 *    `recordUsage` (services/guidance/usage-signals.js).
 * 4. Give it actions that do the thing: a `command` (run exactly as if typed,
 *    so it records its own use) or a `run` the view knows (see
 *    components/juggler-nudge.js). {@link learnMore} adds a link to the help
 *    guide's page on a feature; the buttons-only form of a hint drops it.
 *
 * Feature code never shows, hides or retires guidance itself;
 * `TestGuidanceStaysCentral` (cmd/juggler/server) fails if it starts to.
 *
 * Strings are English and marked for translation; the view translates them.
 * @module services/guidance/nudge-catalogue
 */

import { markForTranslation } from '../../../sdk/lib/i18n.js';
import { notableFixedCost, dominantSource } from '../context-breakdown.js';
import { formatTokens } from '../../utils/format.js';
import { FEATURES, FEATURE_BY_ID, LONG_TURN_MS } from './feature-catalogue.js';

/** How long closing the long-turn hint keeps it away: time for what the guide suggests to change. */
const LONG_TURN_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The features the guide puts first while a turn runs long. Once every one is
 * known the guide has nothing new for a slow turn, and the long-turn hint retires.
 */
const LONG_TURN_FEATURES = FEATURES
  .filter((f) => f.relevantWhen.some((r) => r.fact === 'turn-running-ms'))
  .map((f) => f.id);

/**
 * A conversation counts as long at this fraction of its context window, or at
 * {@link LONG_CONVERSATION_TOKENS}, whichever comes first: on a million-token
 * window 70% is 700k, far past where every turn has become slow and costly.
 */
const LONG_CONVERSATION_FRACTION = 0.7;

/** A conversation this size counts as long whatever its window. */
const LONG_CONVERSATION_TOKENS = 400_000;

/**
 * Whether a thread's context meter reads long, by the rule above.
 * @param {{total: number, budget: number}|undefined} tokens - The meter's reading.
 * @returns {boolean} True when it is long.
 */
function isLong(tokens) {
  return !!tokens && (tokens.total >= LONG_CONVERSATION_TOKENS
    || (tokens.budget > 0 && tokens.total / tokens.budget >= LONG_CONVERSATION_FRACTION));
}

/**
 * A conversation whose saved document is this many megabytes counts as large:
 * every load, save and viewer sync handles the whole of it, and on older
 * hardware each one is felt well before here.
 */
const LARGE_CONVERSATION_MB = 25;

/**
 * The saved size of the conversation on screen when it counts as large (see
 * {@link LARGE_CONVERSATION_MB}), otherwise null.
 * @param {NudgeContext} ctx
 * @param {import('./facts.js').FactsView} facts
 * @returns {number|null} Its size in whole megabytes, or null.
 */
function largeSize(ctx, facts) {
  const mb = facts.get('conversation-size-mb', ctx.conversationId);
  return typeof mb === 'number' && mb >= LARGE_CONVERSATION_MB ? mb : null;
}

/**
 * The one source someone could act on that holds most of a big setup — the
 * initial context, before anything is written — when the footer's reading
 * has one and the conversation is still at its start; otherwise null. Once a
 * conversation is under way its setup is old news and a small share of it: the
 * time to say so is before it starts. The threshold is notableFixedCost's
 * (services/context-breakdown.js).
 * @param {NudgeContext} ctx - The footer's context.
 * @returns {import('../context-breakdown.js').BreakdownPart|null} That source, or null.
 */
function heavySource(ctx) {
  const b = ctx.contextBreakdown?.atStart ? ctx.contextBreakdown.breakdown : null;
  if (!b || !notableFixedCost(b, ctx.tokens?.budget ?? 0)) return null;
  return dominantSource(b);
}

/**
 * What a surface tells the rules about where it is.
 * @typedef {object} NudgeContext
 * @property {string} [conversationId] - The conversation on screen.
 * @property {any} [thread] - Its MessageThread, which actions run against.
 * @property {boolean} [turnActive] - A turn is running there; only entries with `turnLongerThan` are shown.
 * @property {number} [turnStartedAt] - When that turn started (services/guidance/turn-clock.js), epoch ms.
 * @property {{total: number, budget: number}} [tokens] - The context meter's reading (footer).
 * @property {{breakdown: import('../context-breakdown.js').ContextBreakdown, ownContextBy: string, atStart?: boolean}} [contextBreakdown] - Where
 *   the meter's reading went, by source, and who adds the provider's own context (footer). `atStart`: the
 *   conversation has not got going — the start cost before a first message, or a first reply that
 *   measured the provider's own context.
 * @property {Record<string, any>} [facts] - Anything else the surface knows. The footer sets
 *   `runsOwnTools` when the thread's model runs tools of its own (an ACP agent).
 */

/**
 * A button on a hint.
 * @typedef {object} NudgeAction
 * @property {string} label - English; the view translates it.
 * @property {string} [command] - A slash command id, run against `ctx.thread`.
 * @property {'turn-off-guidance'|'keep-guidance'|'dismiss'|'open-slash-menu'|'open-mcp-settings'|'show-context-breakdown'|'open-help'|'open-pairing-password'} [run] - A built-in action.
 * @property {string} [topic] - For `open-help`: the help guide's topic to open, '' for its home.
 * @property {boolean} [dismisses] - Following it also closes the hint, as × would: the hint only pointed at it.
 */

/**
 * One entry.
 * @typedef {object} NudgeEntry
 * @property {string} id - Stable; the key its dismissal is stored under.
 * @property {'tip'|'teach'|'situational'|'offer'} kind - Which rules apply (see the module header).
 * @property {'empty-hint'|'footer'} surface - Where it is shown, each one `<juggler-nudge>` mount:
 *   the starting hint of a conversation with no history yet, or the footer of a
 *   conversation's thread, beside the context meter.
 * @property {string} [title] - English headline.
 * @property {string} body - English, one or two sentences.
 * @property {(ctx: NudgeContext, facts: import('./facts.js').FactsView) => Record<string, string|number>} [bodyParams] - What
 *   fills the body's placeholders, read off the context it was shown for and the page's facts.
 * @property {string|string[]} [feature] - The feature-catalogue id it teaches; once that is known (every one, for a
 *   list) it retires for good.
 * @property {number} [turnLongerThan] - Shown only while a turn is running there and has run this long (ms);
 *   every other entry waits for the turn to end. The engine says when one becomes due (`nextChangeIn`).
 * @property {boolean} [hiddenWhenOff] - For a situational hint: with guidance off it is not shown at all, rather
 *   than as its buttons, because it has nothing to offer but a pointer.
 * @property {(ctx: NudgeContext, usage: import('./usage-signals.js').UsageView, facts: import('./facts.js').FactsView) => boolean} [when] - Whether it applies now.
 * @property {(usage: import('./usage-signals.js').UsageView) => boolean} [compactWhen] - Show only the actions.
 * @property {'user'|'project'|'conversation'|'thread'} [scope] - What a dismissal covers (default `user`).
 * @property {number} [cooldownMs] - A dismissal lapses after this long; absent, it is for good.
 * @property {NudgeAction[]} [actions] - Its buttons, in order.
 */

/**
 * The pitch of a feature, which a tip teaching it says as its body.
 * @param {string} featureId
 * @returns {string} English.
 */
function pitchOf(featureId) {
  const feature = FEATURE_BY_ID.get(featureId);
  if (!feature) throw new Error(`nudge names unknown feature ${featureId}`);
  return feature.pitch;
}

/**
 * A link to the help guide's page on a feature.
 * @param {string} featureId
 * @returns {NudgeAction} The action.
 */
function learnMore(featureId) {
  const feature = FEATURE_BY_ID.get(featureId);
  if (!feature) throw new Error(`nudge names unknown feature ${featureId}`);
  return { label: markForTranslation('Learn more'), run: 'open-help', topic: feature.topic };
}

/**
 * Every entry. Order is priority: the starting hint shows its tips in this
 * order, and a surface shows the first nudge whose rules allow it.
 * @type {ReadonlyArray<NudgeEntry>}
 */
export const NUDGES = Object.freeze([
  // A project with no agent instruction file at all (none of AGENTS.md,
  // CLAUDE.md, … found) says how to get one under the starting hint, in every
  // new conversation there, until it has one — that file existing is the only
  // thing that takes it away. Never retired: /init in one project says nothing
  // about the next.
  {
    id: 'instruction-file',
    kind: 'tip',
    surface: 'empty-hint',
    title: markForTranslation('This project has no AGENTS.md'),
    body: markForTranslation('Let the agent draft one: it reads the project and writes down how it builds, tests and is laid out.'),
    when: (ctx, usage, facts) => facts.get('instruction-files', ctx.conversationId) === 0,
    actions: [{ label: markForTranslation('Draft one'), command: 'init' }],
  },

  // A conversation whose saved document has grown huge is slow to load, save
  // and sync whatever its context reads: compacting folds turns into a
  // sub-thread but keeps them in the document, so only a fresh conversation
  // helps. Ahead of long-conversation, and in its place while it applies (see
  // there): both end in a hand-off, and one hint about it is enough. About this
  // conversation, so its dismissal is too; on the root thread, where /handoff
  // belongs.
  {
    id: 'large-conversation',
    kind: 'situational',
    surface: 'footer',
    scope: 'conversation',
    title: markForTranslation('This conversation is very large.'),
    body: markForTranslation('This conversation is {mb} MB, which makes it slow to load, save and sync. Hand off to a fresh conversation to keep going quickly.'),
    when: (ctx, usage, facts) => !ctx.thread?.threadItemId && largeSize(ctx, facts) !== null,
    bodyParams: (ctx, facts) => ({ mb: largeSize(ctx, facts) ?? 0 }),
    compactWhen: (usage) => usage.count('slash:handoff') > 0,
    actions: [{ label: markForTranslation('Hand off'), command: 'handoff' }],
  },

  // A long conversation costs more every turn and the model reads it less
  // well, auto-compaction or not. About this conversation, so its dismissal is
  // too; never retired, because knowing about /compact does not make a
  // conversation short — once they have compacted or handed off, the buttons
  // stand alone. On the root thread; a sub-thread has its own twin below. Not
  // while large-conversation applies, which already offers the hand-off: closing
  // that one is not to bring this one up in its place.
  {
    id: 'long-conversation',
    kind: 'situational',
    surface: 'footer',
    scope: 'conversation',
    title: markForTranslation('This conversation is getting long.'),
    body: markForTranslation('Compact it to fold the older turns into a summary, or hand off, which continues the task in a fresh conversation.'),
    when: (ctx, usage, facts) => !ctx.thread?.threadItemId && isLong(ctx.tokens) && largeSize(ctx, facts) === null,
    compactWhen: (usage) => usage.count('slash:compact') > 0 || usage.count('slash:handoff') > 0,
    actions: [
      { label: markForTranslation('Compact'), command: 'compact' },
      { label: markForTranslation('Hand off'), command: 'handoff' },
      learnMore('context-meter'),
    ],
  },

  // The same, for a sub-thread's own context: /compact typed there folds that
  // sub-thread's history. No hand-off — it takes the whole conversation, not the
  // thread on screen. About this one sub-thread, so its dismissal is too.
  {
    id: 'long-subthread',
    kind: 'situational',
    surface: 'footer',
    scope: 'thread',
    title: markForTranslation('This sub-thread is getting long.'),
    body: markForTranslation('Compact it to fold its older turns into a summary.'),
    when: (ctx) => !!ctx.thread?.threadItemId && isLong(ctx.tokens),
    compactWhen: (usage) => usage.count('slash:compact') > 0,
    actions: [{ label: markForTranslation('Compact'), command: 'compact' }],
  },

  // Most of the initial context is one MCP server's tools — the surprise
  // of a 28k-token "hello" on a small window. Said before the first message,
  // from the start cost, while turning the server off still saves something;
  // once per project: the server is a project's choice, and the breakdown
  // stays one click away on the meter after.
  {
    id: 'mcp-heavy',
    kind: 'situational',
    surface: 'footer',
    scope: 'project',
    title: markForTranslation('Most of the initial context is MCP tools.'),
    body: markForTranslation('{server}’s {count, plural, one {# tool adds} other {# tools add}} {tokens} tokens to the initial context, before anything you write.'),
    when: (ctx) => heavySource(ctx)?.kind === 'mcp',
    bodyParams: (ctx) => {
      const part = heavySource(ctx);
      return { server: part?.server ?? '', count: part?.toolCount ?? 0, tokens: `~${formatTokens(part?.tokens ?? 0)}` };
    },
    actions: [
      { label: markForTranslation('Manage MCP servers'), run: 'open-mcp-settings' },
      { label: markForTranslation('See breakdown'), run: 'show-context-breakdown' },
    ],
  },

  // The same, when it is the provider's own context: Claude Code puts its own
  // preamble, instruction files and memory in front of every request. Nothing
  // measures it before the first reply, so this one is said at that reply.
  // Nothing here can trim it, so the hint only says so and shows where.
  {
    id: 'provider-overhead',
    kind: 'situational',
    surface: 'footer',
    scope: 'project',
    title: markForTranslation('Your provider adds to the initial context.'),
    body: markForTranslation('{provider} adds {tokens} tokens of its own to the initial context, which Juggler can’t trim.'),
    when: (ctx) => heavySource(ctx)?.kind === 'provider',
    bodyParams: (ctx) => ({
      provider: ctx.contextBreakdown?.ownContextBy ?? '',
      tokens: `~${formatTokens(heavySource(ctx)?.tokens ?? 0)}`,
    }),
    actions: [{ label: markForTranslation('See breakdown'), run: 'show-context-breakdown' }],
  },

  // The thread's model is an agent with tools of its own (an ACP agent): what
  // it edits and runs with them happens inside its process, so none of it
  // reaches diffs or checkpoints, and the user would otherwise find out by
  // looking for a change that is not there. Said once, the first time such a
  // model runs; with guidance off, not at all, since it has no button to keep.
  {
    id: 'runs-own-tools',
    kind: 'situational',
    surface: 'footer',
    scope: 'user',
    hiddenWhenOff: true,
    title: markForTranslation('This agent also uses its own tools.'),
    body: markForTranslation('Edits and commands it makes with its own tools don’t appear in Juggler’s diffs or checkpoints.'),
    when: (ctx) => ctx.facts?.runsOwnTools === true,
    actions: [{ label: markForTranslation('Got it'), run: 'dismiss' }],
  },

  // The owner has let devices in by hand twice — approved a request, or made a
  // code — on a machine with no pairing password: one would let devices join
  // without them. Said once, on the root thread's footer, and only where this
  // window has read that no password is set (Settings → Connectivity, on this
  // machine); following it or closing it ends it, and setting a password
  // stands it down. Situational rather than teaching, so an owner who used
  // the app before usage was recorded hears it too; with guidance off, not at all.
  {
    id: 'pairing-password',
    kind: 'situational',
    surface: 'footer',
    hiddenWhenOff: true,
    title: markForTranslation('Let devices join without you'),
    body: markForTranslation('Set a pairing password so devices can join without you.'),
    when: (ctx, usage, facts) => !ctx.thread?.threadItemId
      && facts.get('pairing-password', 'machine') === false
      && usage.count('pair:approve') + usage.count('pair:code') >= 2,
    actions: [{ label: markForTranslation('Set a password'), run: 'open-pairing-password', dismisses: true }],
  },

  // Someone who has been using the app for a while and has never once run a
  // command has not found the / menu. Any command at all makes the feature known.
  {
    id: 'slash-commands',
    kind: 'teach',
    surface: 'footer',
    title: markForTranslation('Slash commands'),
    body: pitchOf('slash-commands'),
    feature: 'slash-commands',
    when: (ctx, usage) => !ctx.thread?.threadItemId
      && usage.count('composer:send') >= 10 && usage.days('composer:send') >= 2,
    actions: [{ label: markForTranslation('Show commands'), run: 'open-slash-menu' }, learnMore('slash-commands')],
  },

  // A turn has run long enough that the guide's "Right now" leans towards
  // making slow work faster (the same LONG_TURN_MS). Said while the person is
  // waiting with nothing else to do, on the root thread's footer; with guidance
  // off, not at all. Closing it, or following it, snoozes it everywhere for a
  // week; it retires once the guide has nothing new to say about a slow turn.
  {
    id: 'long-turn',
    kind: 'situational',
    surface: 'footer',
    scope: 'user',
    cooldownMs: LONG_TURN_SNOOZE_MS,
    turnLongerThan: LONG_TURN_MS,
    hiddenWhenOff: true,
    feature: LONG_TURN_FEATURES,
    title: markForTranslation('While you wait\u2026'),
    body: markForTranslation('See what Help suggests for long runs.'),
    when: (ctx) => !ctx.thread?.threadItemId,
    actions: [{ label: markForTranslation('Open Help'), run: 'open-help', topic: '', dismisses: true }],
  },

  {
    id: 'guidance-off-offer',
    kind: 'offer',
    surface: 'footer',
    title: markForTranslation('Fewer hints?'),
    body: markForTranslation('You\u2019ve closed a couple of hints. Switch them off? You can turn them back on in Settings \u203a Appearance.'),
    actions: [
      { label: markForTranslation('Switch hints off'), run: 'turn-off-guidance' },
      { label: markForTranslation('Keep them'), run: 'keep-guidance' },
    ],
  },
]);
