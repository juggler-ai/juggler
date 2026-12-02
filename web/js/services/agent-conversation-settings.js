//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Whether a conversation the agent opens (the `new_conversation` tool) starts
 * with the settings of the conversation that opened it — its strategy, model,
 * system prompt, permissions and loaded skills — or from the new-conversation
 * defaults, as the + button's do.
 *
 * Per project, in `session.metadata` beside the other new-conversation
 * defaults. On unless the user turns it off, so what is stored is the opt-out.
 * @module services/agent-conversation-settings
 */

/** Session-metadata key: true when the agent's conversations start from the defaults. */
export const AGENT_CONVERSATIONS_START_FRESH_META_KEY = 'agentConversationsStartFresh';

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
 * @param {{patchMetadata?: (patch: Record<string, any>) => any}|null|undefined} session - The active session.
 * @param {boolean} on - True to copy the opening conversation's settings.
 * @returns {void}
 */
export function setAgentConversationsCopySettings(session, on) {
  if (!session || typeof session.patchMetadata !== 'function') return;
  session.patchMetadata({ [AGENT_CONVERSATIONS_START_FRESH_META_KEY]: !on });
}
