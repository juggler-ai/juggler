//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import ContextItem from 'juggler/context-item';
import { markForTranslation, markUntranslated } from 'juggler/i18n';

/**
 * FreshContextContextItem - the fresh_context tool's definition.
 *
 * The Go worker answers the call and makes the fold (worker/handoff.go); this
 * capability offers the tool and says how the fold is shown — the fold names
 * the tool in `foldedBy`, so its lozenge is this capability's name and its
 * title and result heading come from getFoldPresentation. Switching it off in
 * Settings → Extensions takes the tool, its system-prompt guidance and the
 * meter out of every request.
 * @class
 * @augments ContextItem
 */
class FreshContextContextItem extends ContextItem {
  static MANIFEST = {
    id: 'fresh-context',
    name: 'Fresh Context',
    version: '1.0.0',
    description: 'Lets the model replace its context with a note to itself and carry on in the same conversation',
    author: 'Juggler',
    requiresApproval: false,
    workerManaged: true, // Answered by the Go worker, not the browser
    // Answered as the model's response is read, never as an item a program runs.
    composable: false
  };

  /**
   * A handoff fold reads as the model's own note, not a summary.
   * @override
   * @returns {{title: string, resultLabel: string}} The fold's presentation
   */
  static getFoldPresentation() {
    return {
      title: markForTranslation('Replaced its history with a note to itself'),
      resultLabel: markForTranslation('Note to self')
    };
  }

  /**
   * Get the fresh_context tool definition.
   * @returns {Array<{name: string, category: string, description: string, input_schema: import('juggler/strategy-type').JSONObjectSchema}>} Tool definitions
   */
  static getToolDefinitions() {
    return [
      {
        name: 'fresh_context',
        category: 'meta',
        description: markUntranslated('Replaces your context with a note you write to yourself, and carries on from it in this same conversation. Everything up to this call folds away except standing context (system prompt, AGENTS files, memory, rules, pinned files) and, in a sub-thread, the message that started the current run. Earlier user messages fold too, so put in the note everything that still matters from them. Threads and sessions you started before this call fold away as well and cannot be continued afterwards. Call it on its own, with no other tool calls in the same response. The user can still see the folded history.'),
        input_schema: {
          type: 'object',
          properties: {
            note: {
              type: 'string',
              description: markUntranslated('Your whole new prompt: the task, what is done, what is left, decisions and constraints, and the files and facts you will need.')
            }
          },
          required: ['note']
        }
      }
    ];
  }
}

export default FreshContextContextItem;
