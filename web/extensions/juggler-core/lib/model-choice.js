//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The `model` parameter of the tools that start work elsewhere —
 * `create_thread` and `new_conversation` — and how it reads to the model.
 *
 * The model names a tier, never an id it would have to be told: the tiers are
 * the user's settings (Settings → Defaults), resolved server-side, so no list
 * of models ever enters the context. An id is accepted only for a model the
 * user named, and one that matches nothing comes back with the few that come
 * close. Both tools describe it in the same words, so the choice reads as one
 * rule.
 */

import { markUntranslated } from 'juggler/i18n';

/**
 * The JSON-schema property for a tool's `model` parameter.
 * @param {string} omitted - What happens when it is left out, as the end of a sentence ("it runs on your model").
 * @returns {{type: 'string', description: string}} The property schema
 */
export function modelChoiceProperty(omitted) {
  return {
    type: 'string',
    description: markUntranslated('Optional model to run on, chosen by the user\'s settings: "cheap" for mechanical or bulk work (searching, summarising, sweeping edits), "standard" for everyday work, "advanced" for hard reasoning or design (the same as "default" unless the user has set a more capable model), "default" for the user\'s default for new conversations. Pass a model id only when the user named that model. Unless the user has allowed more, only "cheap" is accepted: anything else is refused, and the refusal says what to pass. The result says which model it got. Omit it and ') + omitted + '.'
  };
}
