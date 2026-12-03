//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import HookType from 'juggler/hook-type';

/**
 * What the model is asked. It is pointed at the decisions it made alone rather
 * than asked for a review, which would have it redo work that is already right.
 * The answer is asked for again because a run's result is its last message.
 */
const SECOND_LOOK = 'Before you finish: nobody is available to answer questions about this task, so settle ' +
  'the ones you would have asked. Find the points where the request could be read more than one way, or where ' +
  'you guessed. For each, re-read the exact wording and examples in the request and the existing code, then keep ' +
  'or change your choice to match. Undo anything you added that wasn\'t asked for. Don\'t start a general review ' +
  'or redo work that is already right. Then give your final answer again in full, because only your last message ' +
  'is passed on.';

/**
 * SecondLookHook - before a run nobody is attending ends, has the agent settle
 * the questions it would otherwise have asked.
 *
 * Only for runs that may have changed something, and never for a chat: there the
 * user is the one to ask. It costs one more model call per run, so it ships
 * switched off (`defaultDisabledPlugins`, core/config.go).
 * @augments {HookType}
 */
export default class SecondLookHook extends HookType {
  /** @type {import('juggler/hook-type').HookManifest} */
  static MANIFEST = {
    id: 'second-look',
    name: 'Second look',
    version: '1.0.0',
    description: 'Before an unattended run or sub-agent finishes, has it revisit decisions it was unsure about',
    author: 'Juggler Team',
    events: ['beforeFinish'],
    match: { runs: ['unattended', 'subagent'], tools: ['edit', 'write', 'bash', 'run_code'] }
  };

  /** @returns {import('juggler/hook-type').BeforeFinishOutcome} The hold */
  beforeFinish() {
    return { hold: SECOND_LOOK };
  }
}
