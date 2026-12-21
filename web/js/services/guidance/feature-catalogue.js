//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The feature catalogue — every feature guidance can teach, and how to tell
 * that someone already uses it. It is the one place that says what a person
 * knows: a nudge names the feature it teaches (`feature` in
 * {@link module:services/guidance/nudge-catalogue}) and retires once that
 * feature is known, and the help guide ranks the same entries
 * ({@link module:services/guidance/feature-ranker}), so the two never disagree.
 *
 * A feature is known when any one of its `knownWhen` signals holds:
 * - `{event, days}` — the usage record ({@link module:services/guidance/usage-signals})
 *   has the event on at least `days` distinct days ({@link KNOWN_DAYS} unless
 *   given). `prefix:*` names any event under the prefix. An event seen at all,
 *   on fewer days, makes the feature "tried".
 * - `{probe, min}` — state read from the app ({@link PROBES}) is at least `min`.
 * - `{fact, min}` — something true of the moment ({@link SITUATION_FACTS}) is
 *   at least `min`.
 * - `'manual'` — nothing the app can see proves it; only the person saying so
 *   (or a level they chose) does.
 *
 * `requires` names the features it builds on: until every one is known it is
 * not suggested. A feature outside `first-steps` always requires something, so
 * a first-timer is shown first steps only. `relevantWhen` lists situations
 * that put it first, each with the reason shown for it.
 *
 * Titles, pitches and reasons are English and marked for translation; the
 * view translates them. `topic` names the guide page; `tryIt` is what its
 * "Try it" does, as data the view carries out.
 * @module services/guidance/feature-catalogue
 */

import { markForTranslation } from '../../../sdk/lib/i18n.js';

/** Distinct days of use that make a feature known, unless its signal says otherwise. */
export const KNOWN_DAYS = 2;

/**
 * Every probe, by name, and what its number counts. Read by
 * services/guidance/feature-probes.js.
 * @type {Readonly<Record<string, string>>}
 */
export const PROBES = Object.freeze({
  'conversations': 'conversations in this project',
  'user-commands': 'slash commands the person defined',
  'skills': 'Agent Skills installed',
  'user-extensions': 'extensions installed beyond the built-in ones',
  'user-hooks': 'tool hooks the person defined',
  'mcp-servers': 'MCP servers configured',
  'providers': 'model providers ready to use',
  'model-tiers': 'cheap, standard and advanced models chosen rather than left automatic',
  'workspaces': 'workspaces in this project',
});

/**
 * Every situation fact, by name, and what its number is. The surface ranking
 * features supplies them for the conversation in front of the person.
 * @type {Readonly<Record<string, string>>}
 */
export const SITUATION_FACTS = Object.freeze({
  'instruction-files': 'agent instruction files (AGENTS.md, CLAUDE.md, …) this project has',
  'turn-running-ms': 'how long the running turn has run, in ms',
  'context-fraction': 'how full the context window is, 0 to 1',
  'approvals': 'approval prompts answered in this conversation',
});

/**
 * @typedef {{event: string, days?: number}|{probe: string, min?: number}|{fact: string, min?: number}} Signal
 */

/**
 * @typedef {object} Relevance
 * @property {string} fact - A {@link SITUATION_FACTS} name.
 * @property {number} [min] - Applies at or above this.
 * @property {number} [max] - Applies at or below this.
 * @property {string} reason - English, shown as why it is suggested now.
 * @property {(value: number) => Record<string, number|string>} [params] - What fills the reason's placeholders.
 */

/**
 * What "Try it" does. It never acts for the person: it drafts, opens or shows.
 * @typedef {{kind: 'draft', text: string}|{kind: 'settings', tab: string}|{kind: 'pin', type: string}|{kind: 'command', id: string}} TryIt
 */

/**
 * @typedef {object} Feature
 * @property {string} id - Stable; what nudges and guide state name it by.
 * @property {string} title - English headline.
 * @property {string} pitch - English, one sentence: what it does for you.
 * @property {string} group - A {@link GROUPS} id.
 * @property {number} weight - How much it changes day-to-day work, 1–10.
 * @property {Signal[]|'manual'} knownWhen - Any one makes it known (see the module header).
 * @property {string[]} requires - Feature ids it builds on.
 * @property {Relevance[]} relevantWhen - Situations that put it first.
 * @property {string} topic - The guide page about it.
 * @property {TryIt} [tryIt] - What its "Try it" does.
 * @property {string} [shortcutId] - For a keyboard shortcut: its KeyShortcutManager id.
 */

/** The groups features are browsed in, in order. */
export const GROUPS = Object.freeze([
  { id: 'first-steps', title: markForTranslation('First steps') },
  { id: 'everyday', title: markForTranslation('Everyday') },
  { id: 'project', title: markForTranslation('Teaching it your project') },
  { id: 'speed', title: markForTranslation('When it is slow or stuck') },
  { id: 'customise', title: markForTranslation('Make it yours') },
  { id: 'keys', title: markForTranslation('Keyboard shortcuts') },
]);

/**
 * A turn running this long makes the slow-task features relevant ("Right
 * now" in the guide), and brings the footer's "While you wait" hint.
 */
export const LONG_TURN_MS = 3 * 60 * 1000;

/** @type {Relevance} */
const LONG_TURN = {
  fact: 'turn-running-ms',
  min: LONG_TURN_MS,
  reason: markForTranslation('This turn has run for {minutes, plural, one {# minute} other {# minutes}}.'),
  params: (ms) => ({ minutes: Math.floor(ms / 60_000) }),
};

/** @type {Relevance} */
const MANY_APPROVALS = {
  fact: 'approvals',
  min: 5,
  reason: markForTranslation('You\u2019ve answered {count, plural, one {# approval prompt} other {# approval prompts}} in this conversation.'),
  params: (n) => ({ count: n }),
};

/**
 * A feature that is a keyboard shortcut: known by pressing it once, as the
 * shortcut tips have always been learnt. Its title is the shortcut's own label.
 * @param {string} shortcutId - The KeyShortcutManager id.
 * @param {string} title - The shortcut's label, as the shortcut table has it.
 * @param {string} pitch
 * @param {string} builtOn - The feature the shortcut is a faster way into.
 * @returns {Feature} The feature, id `key-<shortcutId>`.
 */
function shortcutFeature(shortcutId, title, pitch, builtOn) {
  return {
    id: `key-${shortcutId}`, title, pitch, group: 'keys', weight: 3, shortcutId,
    knownWhen: [{ event: `shortcut:${shortcutId}`, days: 1 }],
    requires: [builtOn], relevantWhen: [], topic: 'shortcuts',
  };
}

/**
 * Every feature. Order breaks ties in ranking, so within a group the more
 * fundamental come first.
 * @type {ReadonlyArray<Feature>}
 */
export const FEATURES = Object.freeze([
  // ── First steps ──
  {
    id: 'send-message', group: 'first-steps', weight: 10,
    title: markForTranslation('Ask for something'),
    pitch: markForTranslation('Describe what you want in the message box; the agent reads the project and does the work.'),
    knownWhen: [{ event: 'composer:send' }], requires: [], relevantWhen: [], topic: 'first-message',
    tryIt: { kind: 'draft', text: markForTranslation('Explain how this project is laid out.') },
  },
  {
    id: 'approve-tools', group: 'first-steps', weight: 9,
    title: markForTranslation('Approve what the agent does'),
    pitch: markForTranslation('Before it edits a file or runs a command, the agent asks; you approve, refuse or allow it from then on.'),
    knownWhen: [{ event: 'tool:approve' }, { event: 'tool:always', days: 1 }], requires: [], relevantWhen: [], topic: 'approvals',
  },
  {
    id: 'stop-steer', group: 'first-steps', weight: 8,
    title: markForTranslation('Stop or steer a turn'),
    pitch: markForTranslation('Stop the agent at any point, or type while it works to steer it without starting over.'),
    knownWhen: [{ event: 'turn:stop' }, { event: 'composer:steer' }, { event: 'shortcut:pause-conversation', days: 1 }],
    requires: [], relevantWhen: [LONG_TURN], topic: 'stop-and-steer',
  },
  {
    id: 'context-meter', group: 'first-steps', weight: 7,
    title: markForTranslation('Watch the context meter'),
    pitch: markForTranslation('The meter shows how much the model is reading each turn; compact or clear a conversation before it fills.'),
    knownWhen: [{ event: 'slash:compact', days: 1 }, { event: 'slash:clear', days: 1 }, { event: 'slash:handoff', days: 1 }],
    requires: [], topic: 'context',
    relevantWhen: [{ fact: 'context-fraction', min: 0.6, reason: markForTranslation('This conversation has used most of its context.') }],
    tryIt: { kind: 'command', id: 'compact' },
  },

  // ── Everyday ──
  {
    id: 'conversations', group: 'everyday', weight: 9,
    title: markForTranslation('Run several conversations'),
    pitch: markForTranslation('Start another conversation for the next task and let both work at once.'),
    knownWhen: [{ event: 'conversation:new' }, { event: 'slash:new' }, { event: 'shortcut:new-conversation', days: 1 }, { probe: 'conversations', min: 5 }],
    requires: ['send-message'], relevantWhen: [LONG_TURN], topic: 'conversations',
    tryIt: { kind: 'command', id: 'new' },
  },
  {
    id: 'strategies', group: 'everyday', weight: 8,
    title: markForTranslation('Strategies'),
    pitch: markForTranslation('A strategy sets how much the agent may do without asking you, from approving everything to only reading and answering.'),
    knownWhen: [{ event: 'strategy:switch' }, { event: 'shortcut:strategy-switch', days: 1 }],
    requires: ['approve-tools'], relevantWhen: [MANY_APPROVALS], topic: 'strategies',
  },
  {
    id: 'model-choice', group: 'everyday', weight: 7,
    title: markForTranslation('Choose the model'),
    pitch: markForTranslation('Pick the model for each conversation: a fast one for small jobs, a stronger one for hard ones.'),
    knownWhen: [{ event: 'model:pick' }, { event: 'shortcut:cycle-model', days: 1 }],
    requires: ['send-message'], relevantWhen: [], topic: 'models', tryIt: { kind: 'settings', tab: 'models' },
  },
  {
    id: 'threads', group: 'everyday', weight: 8,
    title: markForTranslation('Sub-threads'),
    pitch: markForTranslation('Hand a side task to a sub-thread so it runs in its own context and reports back.'),
    knownWhen: [{ event: 'thread:open' }, { event: 'slash:thread', days: 1 }],
    requires: ['send-message'], relevantWhen: [LONG_TURN], topic: 'threads', tryIt: { kind: 'command', id: 'thread' },
  },
  {
    id: 'pinboard', group: 'everyday', weight: 6,
    title: markForTranslation('The Pinboard'),
    pitch: markForTranslation('Keep files, changes, tasks and notes beside the conversation while you work.'),
    knownWhen: [{ event: 'pin:*' }, { event: 'shortcut:toggle-pinboard' }],
    requires: ['send-message'], relevantWhen: [], topic: 'pinboard',
  },
  {
    id: 'web-preview', group: 'everyday', weight: 5,
    title: markForTranslation('Web preview'),
    pitch: markForTranslation('See the app a dev server is serving, live in a pin, even from another computer or your phone.'),
    knownWhen: [{ event: 'pin:web-preview', days: 1 }, { event: 'slash:preview', days: 1 }],
    requires: ['pinboard'], relevantWhen: [], topic: 'web-preview', tryIt: { kind: 'command', id: 'preview' },
  },
  {
    id: 'workspaces', group: 'everyday', weight: 6,
    title: markForTranslation('Workspaces'),
    pitch: markForTranslation('A workspace is a custom environment for the LLM to work in — e.g. a git worktree, or a copy to try '
      + 'something risky in. Make one at the foot of the conversation list, then start '
      + 'conversations in it or drag them across.'),
    knownWhen: [{ event: 'workspace:create', days: 1 }, { probe: 'workspaces', min: 1 }],
    requires: ['conversations'], relevantWhen: [], topic: 'workspaces',
  },
  {
    id: 'paste-images', group: 'everyday', weight: 5,
    title: markForTranslation('Paste a screenshot'),
    pitch: markForTranslation('Paste an image straight into the composer to attach it to your prompt.'),
    knownWhen: [{ event: 'attach:image', days: 1 }], requires: ['send-message'], relevantWhen: [], topic: 'attachments',
  },
  {
    id: 'attach-files', group: 'everyday', weight: 4,
    title: markForTranslation('Drop in files'),
    pitch: markForTranslation('Drop a file on the conversation to give the agent its contents with your message.'),
    knownWhen: [{ event: 'attach:file', days: 1 }], requires: ['send-message'], relevantWhen: [], topic: 'attachments',
  },
  {
    id: 'fork', group: 'everyday', weight: 4,
    title: markForTranslation('Branch a conversation'),
    pitch: markForTranslation('Branch from any message to try another direction, leaving the original as it was.'),
    knownWhen: [{ event: 'conversation:fork', days: 1 }, { event: 'slash:duplicate', days: 1 }],
    requires: ['conversations'], relevantWhen: [], topic: 'branching',
  },
  {
    id: 'transcript-detail', group: 'everyday', weight: 5,
    title: markForTranslation('Transcript detail'),
    pitch: markForTranslation('Fold the agent\u2019s working steps away, down to your messages and its answers, and open them when you want the detail.'),
    knownWhen: [{ event: 'transcript:mode', days: 1 }, { event: 'shortcut:toggle-tool-grouping', days: 1 }],
    requires: ['send-message'], relevantWhen: [LONG_TURN], topic: 'transcript',
  },

  // ── Teaching it your project ──
  {
    id: 'agents-md', group: 'project', weight: 9,
    title: markForTranslation('AGENTS.md'),
    pitch: markForTranslation('Write down how the project builds, tests and is laid out, and every conversation starts knowing it.'),
    knownWhen: [{ fact: 'instruction-files', min: 1 }, { event: 'slash:init', days: 1 }],
    requires: ['send-message'], topic: 'instruction-files', tryIt: { kind: 'command', id: 'init' },
    relevantWhen: [{ fact: 'instruction-files', max: 0, reason: markForTranslation('This project has no AGENTS.md yet.') }],
  },
  {
    id: 'memory', group: 'project', weight: 6,
    title: markForTranslation('Memory'),
    pitch: markForTranslation('Ask the agent to remember a fact about the project, and it is there in every later conversation.'),
    knownWhen: [{ event: 'pin:memory', days: 1 }], requires: ['agents-md'], relevantWhen: [], topic: 'memory',
    tryIt: { kind: 'pin', type: 'memory' },
  },
  {
    id: 'fast-tests', group: 'project', weight: 7,
    title: markForTranslation('Fast test commands'),
    pitch: markForTranslation('Tell the agent how to run one test, not the whole suite, and each check takes seconds instead of minutes.'),
    knownWhen: 'manual', requires: ['agents-md'], relevantWhen: [LONG_TURN], topic: 'fast-tests',
  },
  {
    id: 'skills', group: 'project', weight: 5,
    title: markForTranslation('Agent Skills'),
    pitch: markForTranslation('A skill is a set of instructions the agent loads only when a task needs it.'),
    knownWhen: [{ event: 'composer:skill', days: 1 }, { probe: 'skills', min: 1 }],
    requires: ['agents-md'], relevantWhen: [], topic: 'skills', tryIt: { kind: 'settings', tab: 'skills' },
  },

  // ── When it is slow or stuck ──
  {
    id: 'background-tasks', group: 'speed', weight: 6,
    title: markForTranslation('Background tasks'),
    pitch: markForTranslation('Long commands can run in the background while the agent carries on; see and stop them in the Tasks pin.'),
    knownWhen: [{ event: 'task:stop', days: 1 }, { event: 'pin:tasks', days: 1 }],
    requires: ['send-message'], relevantWhen: [LONG_TURN], topic: 'background-tasks', tryIt: { kind: 'pin', type: 'tasks' },
  },
  {
    id: 'cheaper-models', group: 'speed', weight: 5,
    title: markForTranslation('Cheaper models for side work'),
    pitch: markForTranslation('Choose which models sub-threads and background jobs use, so routine work costs less.'),
    knownWhen: [{ probe: 'model-tiers', min: 1 }],
    requires: ['threads', 'model-choice'], relevantWhen: [LONG_TURN], topic: 'model-tiers', tryIt: { kind: 'settings', tab: 'models' },
  },
  {
    id: 'hand-off', group: 'speed', weight: 6,
    title: markForTranslation('Hand off to a fresh conversation'),
    pitch: markForTranslation('Carry the task into a new conversation with a summary, instead of dragging a long history along.'),
    knownWhen: [{ event: 'slash:handoff', days: 1 }], requires: ['context-meter'], topic: 'hand-off',
    relevantWhen: [{ fact: 'context-fraction', min: 0.6, reason: markForTranslation('This conversation has used most of its context.') }],
    tryIt: { kind: 'command', id: 'handoff' },
  },
  {
    id: 'permissions', group: 'speed', weight: 6,
    title: markForTranslation('Don\u2019t ask again'),
    pitch: markForTranslation('Allow a kind of command once and for all, so the agent stops waiting on you for it.'),
    knownWhen: [{ event: 'tool:always', days: 1 }], requires: ['approve-tools'], relevantWhen: [MANY_APPROVALS], topic: 'permissions',
  },

  // ── Make it yours ──
  {
    id: 'slash-commands', group: 'customise', weight: 7,
    title: markForTranslation('Slash commands'),
    pitch: markForTranslation('Type / in the composer for commands: compact a long conversation, hand it off, start a sub-thread \u2014 or save a prompt you repeat as a command of your own.'),
    knownWhen: [{ event: 'slash:*', days: 1 }], requires: ['send-message'], relevantWhen: [], topic: 'slash-commands',
  },
  {
    id: 'custom-commands', group: 'customise', weight: 6,
    title: markForTranslation('Your own commands'),
    pitch: markForTranslation('Save a prompt you keep typing as a slash command, for you or the whole project.'),
    knownWhen: [{ event: 'command:define', days: 1 }, { probe: 'user-commands', min: 1 }],
    requires: ['slash-commands'], relevantWhen: [], topic: 'custom-commands', tryIt: { kind: 'command', id: 'commands' },
  },
  {
    id: 'mcp', group: 'customise', weight: 4,
    title: markForTranslation('MCP servers'),
    pitch: markForTranslation('Connect an MCP server to give the agent tools for other systems: issue trackers, databases, browsers.'),
    knownWhen: [{ probe: 'mcp-servers', min: 1 }, { event: 'slash:mcp', days: 1 }],
    requires: ['slash-commands'], relevantWhen: [], topic: 'mcp', tryIt: { kind: 'settings', tab: 'mcp' },
  },
  {
    id: 'providers', group: 'customise', weight: 4,
    title: markForTranslation('More providers'),
    pitch: markForTranslation('Sign in to another provider to use its models alongside the ones you have.'),
    knownWhen: [{ probe: 'providers', min: 2 }], requires: ['model-choice'], relevantWhen: [], topic: 'providers',
    tryIt: { kind: 'settings', tab: 'providers' },
  },
  {
    id: 'hooks', group: 'customise', weight: 3,
    title: markForTranslation('Tool hooks'),
    pitch: markForTranslation('Add rules around tool calls: block one, make it ask you first, or give the agent a note.'),
    knownWhen: [{ probe: 'user-hooks', min: 1 }], requires: ['custom-commands'], relevantWhen: [], topic: 'hooks',
  },
  {
    id: 'extensions', group: 'customise', weight: 3,
    title: markForTranslation('Extensions'),
    pitch: markForTranslation('Extensions add strategies, tools, pins and commands of their own.'),
    knownWhen: [{ probe: 'user-extensions', min: 1 }], requires: ['custom-commands', 'skills'], relevantWhen: [], topic: 'extensions',
    tryIt: { kind: 'settings', tab: 'extensions' },
  },

  // ── Keyboard shortcuts ──
  {
    id: 'key-show-shortcuts', group: 'keys', weight: 4, shortcutId: 'show-shortcuts',
    title: markForTranslation('Show keyboard shortcuts'),
    pitch: markForTranslation('See every shortcut, and choose what Enter and Escape do.'),
    knownWhen: [{ event: 'shortcut:show-shortcuts', days: 1 }], requires: ['send-message'], relevantWhen: [],
    topic: 'shortcuts', tryIt: { kind: 'settings', tab: 'shortcuts' },
  },
  shortcutFeature('new-conversation', markForTranslation('New conversation'),
    markForTranslation('Spin up another conversation and switch to it — run several in parallel.'), 'conversations'),
  shortcutFeature('jump-to-attention', markForTranslation('Jump to conversation needing attention'),
    markForTranslation('Jump straight to whichever conversation is waiting on you, landing on its pending approval.'), 'conversations'),
  shortcutFeature('strategy-switch', markForTranslation('Switch strategy'),
    markForTranslation('Open the strategy menu from the keyboard; press again while holding to step through, and let go to switch.'), 'strategies'),
  shortcutFeature('cycle-model', markForTranslation('Switch model'),
    markForTranslation('Open the model menu without the mouse; press again while holding to step through recent models, and let go to switch.'), 'model-choice'),
  shortcutFeature('toggle-tool-grouping', markForTranslation('Cycle transcript detail'),
    markForTranslation('Step the transcript through Detailed, Grouped and Quiet without reaching for the header.'), 'transcript-detail'),
  shortcutFeature('toggle-file-editing', markForTranslation('Toggle file edit permission'),
    markForTranslation('Flip between letting the agent edit files freely and asking you first.'), 'approve-tools'),
  shortcutFeature('pause-conversation', markForTranslation('Pause conversation'),
    markForTranslation('Pause after the current step finishes — a non-destructive stop, instead of a hard cancel.'), 'stop-steer'),
  shortcutFeature('cycle-thinking', markForTranslation('Switch thinking level'),
    markForTranslation('Open the thinking-level popover; press again while holding to step through the current model\u2019s levels, and let go to switch.'), 'model-choice'),
  shortcutFeature('find-in-conversation', markForTranslation('Find'),
    markForTranslation('Search the text of whatever you\u2019re reading — the conversation, a properties panel, a pin.'), 'send-message'),
  shortcutFeature('rename-conversation', markForTranslation('Rename conversation'),
    markForTranslation('Give the current conversation a memorable name, straight from the keyboard.'), 'conversations'),
  shortcutFeature('bin-conversation', markForTranslation('Move conversation to bin'),
    markForTranslation('Clear a conversation out of the way — you can restore it from the Bin anytime.'), 'conversations'),
]);

/** Features by id. */
export const FEATURE_BY_ID = new Map(FEATURES.map((f) => [f.id, f]));

/**
 * Evidence that the person knows the first steps, whatever the usage record
 * says: it is younger than many people's habits. Any one of these implies
 * every `first-steps` feature is known.
 * @type {ReadonlyArray<Signal>}
 */
export const BASICS_EVIDENCE = Object.freeze([
  { probe: 'conversations', min: 10 },
  { probe: 'user-commands', min: 1 },
  { probe: 'skills', min: 1 },
  { probe: 'user-extensions', min: 1 },
  { event: 'composer:send', days: 7 },
]);

/**
 * The groups a self-declared level says are known: someone who has "used it a
 * bit" knows the first steps; someone who "knows their way around" knows the
 * everyday features too.
 * @type {Readonly<Record<'new'|'some'|'expert', ReadonlyArray<string>>>}
 */
export const LEVEL_KNOWS = Object.freeze({
  new: Object.freeze([]),
  some: Object.freeze(['first-steps']),
  expert: Object.freeze(['first-steps', 'everyday']),
});
