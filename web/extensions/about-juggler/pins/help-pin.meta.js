//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { FEATURES } from '../../../js/services/guidance/feature-catalogue.js';
import { isTopic } from '../lib/help-topics.js';

/**
 * The topic a request names: '' for none (home), null when it names one Help
 * does not have.
 * @param {Record<string, unknown>} parameters
 * @returns {string|null} The topic.
 */
function topicOf(parameters) {
  const topic = parameters?.topic;
  if (topic === undefined || topic === '') return '';
  return isTopic(FEATURES, topic) ? /** @type {string} */ (topic) : null;
}

/**
 * Agent descriptor for the Help pin. Loaded in the engine worker, so it reads
 * only the topic list (the feature catalogue and the topic table, both pure
 * data) and none of the pin's viewer half.
 * @type {import('juggler/pinboard-item-type').PinAgentDescriptor}
 */
export default {
  id: 'help',
  description: 'The Help guide to Juggler, which knows what the user already uses. After answering a question about Juggler, open it on the matching topic.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'A topic id from the AboutJuggler manual\u2019s list of Help topics. Omit it for the guide\u2019s home page.' },
    },
    required: [],
  },
  normalize: (parameters) => {
    const topic = topicOf(parameters);
    if (topic === null) return null;
    return topic ? { topic } : {};
  },
  // There is one guide: a request for any topic is a request for it, and any
  // Help pin on the board is that guide (MANIFEST.instances).
  identity: () => 'help',
  single: true,
  // A guide already open, the user's or the agent's, is moved to what was asked for.
  revisit: (existing, requested) => {
    const topic = topicOf(requested) ?? '';
    if (topic === (typeof existing?.topic === 'string' ? existing.topic : '')) return null;
    return topic ? { topic } : {};
  },
};
