//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a conversation's first message will cost before anything is written:
 * the same parts a round-trip's breakdown has (services/context-breakdown.js),
 * assembled the way a turn assembles them — the tools the thread is offered,
 * its system prompt, its standing context items — but before any request
 * exists to measure.
 *
 * A provider that adds context of its own (Claude Code) has no part here:
 * nothing has measured it before its first reply, and a figure carried over
 * from another conversation would be a guess presented as a measurement.
 * @module services/start-cost
 */

import { contextBreakdown } from './context-breakdown.js';
import { buildToolInventory } from './thread-tool-inventory.js';
import { assembleSystemPrompt, contextPositionOf } from './system-prompt-builder.js';
import { buildExtensionSystemPromptContributions } from './extensions.js';
import { FormattingHelpers } from '../../sdk/lib/formatting-helpers.js';

/**
 * The start cost of a thread with no history yet.
 *
 * Its standing items are rendered as a request would render them, but without
 * `forRequest`: a seeded instruction file freezes on the render that carries
 * that flag, and this one is only a look.
 * @param {any} thread - The thread (a MessageThread).
 * @returns {Promise<import('./context-breakdown.js').ContextBreakdown>} The estimate.
 */
export async function estimateStartCost(thread) {
  const conversation = thread?.conversation;
  const items = thread?.contextItems || [];
  const contextParams = {
    contextWindowSize: conversation?.contextWindow || 0,
    modelConfig: conversation?.modelConfig || null,
    helpers: FormattingHelpers,
  };
  const [inventory, extensionContributions] = await Promise.all([
    buildToolInventory(thread),
    buildExtensionSystemPromptContributions(conversation?.session ?? null),
  ]);
  const systemPrompt = await assembleSystemPrompt({ contextItems: items, contextParams, extensionContributions });

  /** @type {Array<Record<string, any>>} */
  const messages = [];
  for (const item of items) {
    if (contextPositionOf(item) !== 'prefix' || typeof item.getContextText !== 'function') continue;
    const text = await item.getContextText(contextParams);
    if (text) messages.push({ type: 'context-item', content: `=== Context: ${item.id} ===\n${text}` });
  }

  return contextBreakdown({ systemPrompt, tools: inventory.offered, messages, contextItems: items });
}
