//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The help guide's port — everything the guide (the `help` pin) reads and
 * writes, composed in one place: the usage record, the probes, the situation
 * facts of the conversation in front of the person, what they told the guide,
 * and whether guidance is on. The app's nudge engine takes its feature
 * knowledge from the same composition ({@link appHelpGuide}), so the footer's
 * hints and the guide never disagree about what someone knows.
 *
 * {@link createHelpGuide} builds one over sources the caller supplies; the app
 * has one, and tests make their own over fixtures.
 * @module services/guidance/help-guide
 */

import { FEATURES, SITUATION_FACTS } from './feature-catalogue.js';
import { usageLedger, USAGE_CHANGED_EVENT } from './usage-signals.js';
import { cachedFeatureProbes, readFeatureProbes, FEATURE_PROBES_CHANGED_EVENT } from './feature-probes.js';
import { appGuideStore, GUIDE_CHANGED_EVENT } from './guide-state.js';
import { facts as appFacts, FACTS_CHANGED_EVENT } from './facts.js';
import { guidanceShown, GUIDANCE_CHANGED_EVENT } from './nudge-engine.js';
import { runningSince } from './turn-clock.js';
import { getAppSession } from '../../utils/app-session.js';
import { walkThreads } from '../../model/thread-navigation.js';
import { arrayItems } from '../../model/item-accessor.js';
import slashCommandHandler from '../slash-command-handler.js';
import { commandText, menuOrderedCommands } from '../command-manager-entry.js';

/** @typedef {import('./feature-ranker.js').RankInputs} RankInputs */
/** @typedef {import('./guide-state.js').GuideStore} GuideStore */

/**
 * @typedef {object} HelpGuide
 * @property {ReadonlyArray<import('./feature-catalogue.js').Feature>} catalogue - The features.
 * @property {(conversationId: string|null) => RankInputs} inputs - What a ranking reads now, for that conversation.
 * @property {() => Promise<void>} settle - Read whatever is not read yet (the probes); resolves once the inputs are as complete as they will get.
 * @property {GuideStore} store - What the person told the guide.
 * @property {() => boolean} guidanceOn - Whether suggestions are on (Settings › Appearance).
 * @property {(conversationId: string|null, listener: () => void) => () => void} subscribe -
 *   Call `listener` when any input may have changed; returns the unsubscribe.
 * @property {(id: string) => string} commandDescription - What a slash command
 *   does, translated, as the slash menu says it; '' for one it does not know.
 * @property {() => HelpCommand[]} commands - The slash commands there are, in
 *   the order the composer's / menu lists them; none until `settle` has read them.
 */

/**
 * A slash command as Help lists it.
 * @typedef {object} HelpCommand
 * @property {string} name - What follows the /.
 * @property {string} description - What it does, translated; '' when it says nothing.
 * @property {boolean} userDefined - A command of the user's own, not a built-in.
 */

/**
 * A guide over sources the caller supplies.
 * @param {object} opts
 * @param {ReadonlyArray<import('./feature-catalogue.js').Feature>} [opts.catalogue]
 * @param {() => any} opts.ledger - The usage record.
 * @param {() => Record<string, number>} opts.probes - The probe values read so far.
 * @param {() => Promise<unknown>} [opts.readProbes] - Read the probes not read yet.
 * @param {(conversationId: string|null) => Record<string, number>} [opts.facts] - Situation facts for a conversation.
 * @param {GuideStore} opts.store
 * @param {() => boolean} [opts.guidanceOn]
 * @param {(conversationId: string|null, listener: () => void) => () => void} [opts.subscribe]
 * @param {(id: string) => string} [opts.commandDescription]
 * @param {() => HelpCommand[]} [opts.commands]
 * @returns {HelpGuide} The guide.
 */
export function createHelpGuide({
  catalogue = FEATURES, ledger, probes, readProbes = async () => {}, facts = () => ({}),
  store, guidanceOn = () => true, subscribe = () => () => {}, commandDescription = () => '', commands = () => [],
}) {
  return {
    catalogue,
    inputs: (conversationId) => ({
      ledger: ledger(), probes: probes(), facts: conversationId ? facts(conversationId) : {}, guide: store.state(),
    }),
    settle: async () => { try { await readProbes(); } catch { /* A probe that fails stays unread. */ } },
    store,
    guidanceOn,
    subscribe,
    commandDescription,
    commands,
  };
}

/**
 * @param {any} item
 * @param {string} key
 * @returns {any} A field of a Y.Map item or a plain object.
 */
function field(item, key) {
  return typeof item?.get === 'function' ? item.get(key) : item?.[key];
}

/**
 * @param {Iterable<any>} items
 * @returns {number} The calls among them approved by hand. A refusal leaves
 *   no mark of its own (it reads as any other cancel), so it is not counted.
 */
function approvedByHand(items) {
  let n = 0;
  for (const item of items) {
    if (field(item, 'type') !== 'tool-action' || field(item, 'approvalSource') !== 'user') continue;
    const response = field(item, 'approvalResponse');
    if (response === 'yes' || response === 'yes-always') n++;
  }
  return n;
}

/**
 * How each situation fact is read for a conversation in this window: a
 * number, or null when it is not known.
 * @type {Record<string, (conversationId: string, conversation: any) => number|null>}
 */
const APP_FACT_SOURCES = {
  'instruction-files': (id) => {
    const v = appFacts.get('instruction-files', id);
    return typeof v === 'number' ? v : null;
  },
  'context-fraction': (id) => {
    const v = appFacts.get('context-fraction', id);
    return typeof v === 'number' ? v : null;
  },
  'turn-running-ms': (_id, conversation) => {
    const since = runningSince(conversation);
    return since === null ? null : Math.max(0, Date.now() - since);
  },
  'approvals': (_id, conversation) => {
    const root = conversation?.rootMessageThread?.items;
    if (!root) return null;
    const items = arrayItems(root);
    let n = approvedByHand(items);
    walkThreads(items, (thread) => { n += approvedByHand(arrayItems(thread.get('items'))); });
    return n;
  },
};

for (const name of Object.keys(SITUATION_FACTS)) {
  if (!(name in APP_FACT_SOURCES)) throw new Error(`situation fact ${name} has no source`);
}

/**
 * The situation facts of a conversation in this window. Each is left out
 * when it is not known: a rule over a missing fact never fires.
 * @param {string|null} conversationId
 * @returns {Record<string, number>} By SITUATION_FACTS name.
 */
function appSituationFacts(conversationId) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!conversationId) return out;
  const conversation = getAppSession()?.getConversation?.(conversationId) ?? null;
  for (const [name, read] of Object.entries(APP_FACT_SOURCES)) {
    const v = read(conversationId, conversation);
    if (typeof v === 'number') out[name] = v;
  }
  return out;
}

/** How often a running turn is looked at again, for a rule on how long it has run. */
const TURN_RECHECK_MS = 30_000;

/**
 * @param {string|null} conversationId
 * @param {() => void} listener
 * @returns {() => void} Unsubscribe.
 */
function appSubscribe(conversationId, listener) {
  const events = [USAGE_CHANGED_EVENT, FEATURE_PROBES_CHANGED_EVENT, GUIDE_CHANGED_EVENT, FACTS_CHANGED_EVENT, GUIDANCE_CHANGED_EVENT];
  for (const name of events) window.addEventListener(name, listener);
  const session = getAppSession();
  const busy = () => !!(conversationId && session?.getConversation?.(conversationId)?.isProcessing);
  let wasBusy = busy();
  // A status tick arrives about once a second while a turn streams; only a
  // turn starting or ending is news here.
  const stopStatus = session?.onLLMStatusChange?.((id) => {
    if (id !== conversationId) return;
    const now = busy();
    if (now === wasBusy) return;
    wasBusy = now;
    listener();
  }) ?? (() => {});
  const timer = setInterval(() => { if (wasBusy) listener(); }, TURN_RECHECK_MS);
  return () => {
    for (const name of events) window.removeEventListener(name, listener);
    stopStatus();
    clearInterval(timer);
  };
}

/**
 * @param {string} id - A command's name.
 * @returns {string} Its description as the slash menu draws it, or ''.
 */
function appCommandDescription(id) {
  const cmd = slashCommandHandler.getCommands().find((c) => c.name === id);
  return cmd?.description ? commandText(cmd, cmd.description) : '';
}

/**
 * @returns {HelpCommand[]} The slash commands, as the / menu lists them.
 */
function appCommands() {
  return menuOrderedCommands(slashCommandHandler.getCommands()).map((cmd) => ({
    name: cmd.name,
    description: cmd.description ? commandText(cmd, cmd.description) : '',
    userDefined: cmd.userDefined === true,
  }));
}

/** The app's guide. */
export const appHelpGuide = createHelpGuide({
  ledger: usageLedger,
  probes: cachedFeatureProbes,
  // The commands are read with the probes: the / menu reads them on first use.
  readProbes: () => Promise.all([readFeatureProbes(), slashCommandHandler.init()]),
  facts: appSituationFacts,
  store: appGuideStore,
  guidanceOn: guidanceShown,
  subscribe: appSubscribe,
  commandDescription: appCommandDescription,
  commands: appCommands,
});
