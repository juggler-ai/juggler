//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { cleanRepoPath } from '../lib/repo-path.js';

/**
 * The item part of a config — nothing (the list), a kind (its tab), or a kind
 * and a positive whole number (that item, opened) — or null when kind and
 * number are not one of those.
 * @param {unknown} kind - The kind asked for.
 * @param {unknown} number - The number asked for.
 * @returns {Record<string, unknown>|null} The item part, or null.
 */
function itemOf(kind, number) {
  if (kind === undefined) return number === undefined ? {} : null;
  if (kind !== 'issues' && kind !== 'prs' && kind !== 'runs') return null;
  if (number === undefined) return { kind };
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return null;
  return { kind, number };
}

/**
 * The pin's config as the agent may ask for it: a repository (by its folder in
 * the project; none for the project's own), and the item part. Null for
 * anything else, including a key the pin does not know: the agent asks for
 * exactly what the pin shows, or for nothing.
 * @param {Record<string, unknown>} parameters - What was asked.
 * @returns {Record<string, unknown>|null} The config, or null when refused.
 */
function configOf(parameters) {
  const { repository, kind, number, ...rest } = parameters ?? {};
  if (Object.keys(rest).length) return null;
  const repo = cleanRepoPath(repository);
  const item = itemOf(kind, number);
  if (repo === null || item === null) return null;
  return { ...(repo ? { repo } : {}), ...item };
}

/**
 * A stored config in the same shape configOf answers, for comparing the two.
 * @param {Record<string, unknown>} config - The pin's config.
 * @returns {Record<string, unknown>} Its repository and item part.
 */
function storedOf(config) {
  const repo = cleanRepoPath(config?.repo) ?? '';
  const item = itemOf(config?.kind, config?.number) ?? {};
  return { ...(repo ? { repo } : {}), ...item };
}

/**
 * Agent descriptor for the GitHub pin. Loaded in the engine worker, so it
 * imports only the pure path check.
 * @type {import('juggler/pinboard-item-type').PinAgentDescriptor}
 */
export default {
  id: 'github',
  description: 'The open GitHub issues and pull requests, and the recent GitHub Actions workflow runs, of a repository in the visible conversation\u2019s tree, read with the user\u2019s GitHub CLI. Each has a button that starts a new conversation about it (for a run, one that has finished; an expanded run offers one per finished job too). Open it on one item to show the user that issue, pull request or run.',
  parameters: {
    type: 'object',
    properties: {
      repository: { type: 'string', description: 'The repository, as its folder relative to the project (a submodule, say). Omit it for the project\u2019s own. Each repository has a pin of its own.' },
      kind: { type: 'string', enum: ['issues', 'prs', 'runs'], description: 'Which list to show: issues (default), prs (pull requests) or runs (GitHub Actions workflow runs).' },
      number: { type: 'integer', minimum: 1, description: 'The item to open: an issue or pull request by its number, a run by its id (the number in its page\u2019s /actions/runs/<id>, or databaseId from gh run list). Needs kind.' },
    },
    required: [],
  },
  normalize: configOf,
  // A pin per repository (MANIFEST.instances): a request for one is for its pin.
  identity: (parameters) => `github:${cleanRepoPath(parameters?.repository) ?? ''}`,
  // An open pin is moved to the item asked for, unless it is already there.
  revisit: (existing, requested) => {
    const next = configOf(requested);
    if (!next) return null;
    return JSON.stringify(next) === JSON.stringify(storedOf(existing ?? {})) ? null : next;
  },
};
