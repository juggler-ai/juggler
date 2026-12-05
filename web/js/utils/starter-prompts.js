//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What is offered in a conversation nobody has said anything in yet.
 *
 * An empty composer is a blank page, and the hardest part of a first session is
 * not running out of things to ask but thinking of the first one. These ride
 * the suggested-replies row, so they are drafted into the composer and never
 * sent — the user reads the words back before anything happens.
 *
 * Generic openers ("What can you do?") are useless after the first day, so the
 * first two are read off the state of the tree the conversation works in —
 * what someone opening a conversation there is most likely to be about to ask:
 * conflicts to resolve, uncommitted work to review, a branch to review, or the
 * recent history to pick up from. The last two are about Juggler itself, worded
 * so the agent reaches for its AboutJuggler manual: tips for anyone, and the
 * advanced features most people never find.
 *
 * The "Suggest prompts" switch in Settings › Defaults
 * (services/reply-suggestions-setting.js) turns them off along with the
 * suggested replies.
 * @module utils/starter-prompts
 */

import { markForTranslation } from '../../sdk/lib/i18n.js';

/** Branch names that are a project's main line rather than a piece of work on it. */
const MAIN_LINES = new Set(['main', 'master', 'trunk', 'develop', 'development']);

/**
 * The part of the git tool's `status` answer for one repository
 * (gitview.RepoStatus) the starters are chosen from.
 * @typedef {object} StarterRepo
 * @property {number} [total] - Files with uncommitted changes.
 * @property {number} [conflicted] - Files left in conflict.
 * @property {string} [branch] - The current branch.
 * @property {boolean} [detached] - HEAD is detached.
 * @property {boolean} [initial] - No commit yet.
 * @property {boolean} [unread] - Found, but its status could not be read.
 */

/**
 * The starter prompts for a tree, in English; translated where the row is
 * filled, so a chip drafts the prompt in the user's language.
 * @param {StarterRepo|null} [repo] - The tree's root repository, or
 *   null/undefined when it is not a git repository or has not been read yet.
 * @returns {string[]} Four prompts.
 */
export function starterPrompts(repo) {
  /** @type {string[]} */
  const project = [];
  if (repo && !repo.unread) {
    if ((repo.conflicted ?? 0) > 0) project.push(markForTranslation('Help me resolve the merge conflicts'));
    if ((repo.total ?? 0) > 0) project.push(markForTranslation('Review my uncommitted changes'));
    else if (repo.branch && !repo.detached && !repo.initial && !MAIN_LINES.has(repo.branch)) {
      project.push(markForTranslation('Review the changes on this branch'));
    }
    if (!repo.initial) project.push(markForTranslation('Look at recent commits and suggest what to do next'));
  }
  project.push(markForTranslation('Give me a tour of this project'));
  return [
    ...project.slice(0, 2),
    markForTranslation('Show me some Juggler tips'),
    markForTranslation('What advanced Juggler features should I know about?'),
  ];
}
