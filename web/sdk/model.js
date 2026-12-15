//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * `juggler/model` — the conversation data model surface: message constructors,
 * type/state enums, message predicates, the compaction lifecycle helpers a
 * strategy or command needs to read/segment a thread, a conversation's
 * usage (`getConversationUsage`), and the saved permission rules that do
 * nothing (`ineffectiveRules`).
 */

// Message constructors, enums and predicates
export {
  MESSAGE_TYPES,
  TOOL_STATES,
  RESULT_TYPES,
  ACTION_STATES,
  isUserMessage,
  isAssistantMessage,
  isThinkingMessage,
  isToolUseMessage,
  isToolResultMessage,
  isToolActionMessage,
  isGuidanceMessage,
  isSystemReminderMessage,
  isErrorMessage,
  isNoticeMessage,
  isThreadMessage,
  isConversationalItemType,
  itemField,
  createUserMessage,
  createAssistantMessage,
  createToolActionMessage,
  createContextItemMessage,
  createErrorMessage,
  createNoticeMessage,
  createGuidanceMessage,
  createSystemReminderMessage,
  createThreadMessage,
} from './lib/message.js';

// Compaction lifecycle (used by /compact-style commands)
export {
  defaultSummarizationPrompt,
  getContentMessages,
  isCompactionPending,
  startCompaction,
  endCompaction,
  compactConversation,
} from '../js/utils/compaction-utils.js';

// A conversation's running spend (tokens, and dollars where the provider
// reports them) and how full its context is
export { getConversationUsage } from '../js/model/conversation-usage.js';

// Saved permission rules no tool honours where they are kept
export { ineffectiveRules } from '../js/model/message-thread-permissions.js';
