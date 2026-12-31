//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a conversation the agent opens (the `new_conversation` tool) takes from
 * the conversation that opened it. Three independent per-project choices:
 *
 *  - **Settings** — its system prompt, permissions and loaded skills, or the
 *    new-conversation defaults, as the + button's get. On unless the user
 *    turns it off, so what is stored is the opt-out.
 *  - **Model** — the opener's, or the default model for new conversations.
 *    Inherited unless the user chooses otherwise. Until a choice is stored it
 *    follows the settings switch, so a project with that switch off starts
 *    them on the default model.
 *  - **Strategy** — the opener's, or the project's default strategy, as the +
 *    button's get. The default unless the user opts in, so what is stored is
 *    the opt-in: an opened conversation runs on its own, on a message the
 *    model wrote, and never reports back, so an approval-free strategy such
 *    as YOLO is not carried into it unless the user asked for that.
 *
 * All live in `session.metadata` beside the other new-conversation defaults.
 * @module services/agent-conversation-settings
 */

/** Session-metadata key: true when the agent's conversations start from the defaults. */
export const AGENT_CONVERSATIONS_START_FRESH_META_KEY = 'agentConversationsStartFresh';

/** Session-metadata key: true when the agent's conversations start on the opener's strategy. */
export const AGENT_CONVERSATIONS_INHERIT_STRATEGY_META_KEY = 'agentConversationsInheritStrategy';

/** Session-metadata key: true/false once the user has chosen whether the agent's conversations start on the opener's model. */
export const AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY = 'agentConversationsInheritModel';

/**
 * Whether the agent's new conversations copy the opening conversation's settings.
 * @param {{getMetadata?: (key: string) => any}|null|undefined} session - The active session.
 * @returns {boolean} True unless the user has turned it off for this project.
 */
export function agentConversationsCopySettings(session) {
  return !(session && session.getMetadata && session.getMetadata(AGENT_CONVERSATIONS_START_FRESH_META_KEY));
}

/**
 * Persist the per-project choice, through {@link session.patchMetadata}, so it
 * survives restarts and reaches other windows on the same project.
 * @param {{patchMetadata?: (patch: Record<string, any>) => any, getMetadata?: (key: string) => any}|null|undefined} session - The active session.
 * @param {boolean} on - True to copy the opening conversation's settings.
 * @returns {void}
 */
export function setAgentConversationsCopySettings(session, on) {
  if (!session || typeof session.patchMetadata !== 'function') return;
  /** @type {Record<string, any>} */
  const patch = { [AGENT_CONVERSATIONS_START_FRESH_META_KEY]: !on };
  // The model follows this switch only until it has a choice of its own, and
  // the switch does not govern the model, so flipping it pins the model where
  // it stood.
  if (typeof session.getMetadata?.(AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY) !== 'boolean') {
    patch[AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY] = agentConversationsInheritModel(session);
  }
  session.patchMetadata(patch);
}

/**
 * Whether the agent's new conversations start on the opening thread's strategy.
 * @param {{getMetadata?: (key: string) => any}|null|undefined} session - The active session.
 * @returns {boolean} True only if the user has turned it on for this project.
 */
export function agentConversationsInheritStrategy(session) {
  return !!(session && session.getMetadata && session.getMetadata(AGENT_CONVERSATIONS_INHERIT_STRATEGY_META_KEY));
}

/**
 * Persist the per-project strategy choice, as {@link setAgentConversationsCopySettings} does.
 * @param {{patchMetadata?: (patch: Record<string, any>) => any}|null|undefined} session - The active session.
 * @param {boolean} on - True to start on the opener's strategy, false for the project's default.
 * @returns {void}
 */
export function setAgentConversationsInheritStrategy(session, on) {
  if (!session || typeof session.patchMetadata !== 'function') return;
  session.patchMetadata({ [AGENT_CONVERSATIONS_INHERIT_STRATEGY_META_KEY]: !!on });
}

/**
 * Whether the agent's new conversations start on the opening thread's model.
 * @param {{getMetadata?: (key: string) => any}|null|undefined} session - The active session.
 * @returns {boolean} The stored choice; with none, whether settings are copied.
 */
export function agentConversationsInheritModel(session) {
  const stored = session && session.getMetadata ? session.getMetadata(AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY) : undefined;
  if (typeof stored === 'boolean') return stored;
  return agentConversationsCopySettings(session);
}

/**
 * Persist the per-project model choice, as {@link setAgentConversationsCopySettings} does.
 * @param {{patchMetadata?: (patch: Record<string, any>) => any}|null|undefined} session - The active session.
 * @param {boolean} on - True to start on the opener's model, false for the default model.
 * @returns {void}
 */
export function setAgentConversationsInheritModel(session, on) {
  if (!session || typeof session.patchMetadata !== 'function') return;
  session.patchMetadata({ [AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY]: !!on });
}
