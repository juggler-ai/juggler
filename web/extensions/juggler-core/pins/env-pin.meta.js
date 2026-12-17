//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/** @type {import('juggler/pinboard-item-type').PinAgentDescriptor} */
export default {
  id: 'env',
  single: true,
  description: 'The environment variables every shell command gets in this project (from ~/.juggler/env.json, .juggler/env.json once approved, and the local env.local.json of this project), with the approval for the committed file. Show it when the user wants to set, check or approve one.',
  parameters: { type: 'object', properties: {}, required: [] },
};
