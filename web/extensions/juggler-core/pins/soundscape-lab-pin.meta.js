//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/** The example sequences the lab plays, by id (`services/sonic/scenarios.js`). */
const SCENARIO_IDS = [
  'single-turn', 'back-and-forth', 'test-fix', 'long-build', 'question-waiting', 'approval-question', 'stall', 'retrying',
  'compacting', 'sub-threads', 'busy-room', 'call-busy', 'everyone-finishes', 'first-to-start', 'joining', 'cancelled',
];
const MODES = ['explore', 'build'];

/**
 * @param {Record<string, unknown>} parameters
 * @param {string} name
 * @returns {string} The parameter as a trimmed string, or ''.
 */
const stringOf = (parameters, name) => (typeof parameters?.[name] === 'string' ? /** @type {string} */ (parameters[name]).trim() : '');

/**
 * The lab config a request names: the soundscape, the example sequence and the tab
 * it asks for. Anything unknown is dropped.
 * @param {Record<string, unknown>} parameters
 * @returns {Record<string, string>} The config.
 */
function configOf(parameters) {
  /** @type {Record<string, string>} */
  const config = {};
  const soundscape = stringOf(parameters, 'soundscape');
  if (soundscape) config.soundscape = soundscape;
  const scenario = stringOf(parameters, 'scenario');
  if (SCENARIO_IDS.includes(scenario)) config.scenario = scenario;
  const mode = stringOf(parameters, 'mode');
  if (MODES.includes(mode)) config.mode = mode;
  return config;
}

/**
 * Agent descriptor for the Soundscape Lab. There is one lab: a request for any
 * soundscape, example sequence or tab is a request for it, and moves a lab already
 * open to what it names.
 * @type {import('juggler/pinboard-item-type').PinAgentDescriptor}
 */
export default {
  id: 'soundscape-lab',
  description: 'The Soundscape Lab: a button for every sound a soundscape (one voice of Soundscapes, the ambient activity sounds) makes, '
    + 'with what each one means, and example sequences of everyday work to play through it. Explore is for listening and learning what the sounds mean; '
    + 'Build is for tuning or writing a soundscape: each sound as an agent or a sub-thread at chosen levels and voices, level meters and a rules check. '
    + 'Open it when the user is tuning or writing a soundscape, or wants to hear what one sounds like.',
  parameters: {
    type: 'object',
    properties: {
      soundscape: {
        type: 'string',
        description: 'The soundscape to open it on, as `<extension id>/<soundscape id>` (e.g. `@juggler/core/orrery`). Omit it for the one already in the lab, or the user\u2019s.',
      },
      scenario: {
        type: 'string',
        enum: SCENARIO_IDS,
        description: 'An example sequence to have ready to play (the user presses Play): single-turn, back-and-forth, test-fix, long-build, question-waiting, '
          + 'approval-question, stall, retrying, compacting, sub-threads, busy-room, call-busy, everyone-finishes, first-to-start, joining, cancelled.',
      },
      mode: {
        type: 'string',
        enum: MODES,
        description: 'The tab: `explore` (what each sound means) or `build` (tuning a soundscape). Omit it for the one the user last chose.',
      },
    },
    required: [],
  },
  normalize: (parameters) => configOf(parameters),
  identity: () => 'soundscape-lab',
  single: true,
  revisit: (existing, requested) => {
    const asked = configOf(requested);
    const next = { ...existing, ...asked };
    return Object.keys(asked).every((k) => existing?.[k] === asked[k]) ? null : next;
  },
};
