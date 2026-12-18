//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The repository a GitHub pin is set to, named as the git client names it: its
 * folder relative to the tree, forward-slashed, '' for the tree's own.
 *
 * The server decides which repositories exist (the github tool refuses one its
 * search does not find); this only decides what may be stored in a pin, put in
 * a request, and written into a message the agent reads. So it holds to the
 * shape of a folder name and no more: no climbing out (`..`), nothing absolute,
 * no part that could be read as an option, and nothing that could end a line.
 * Pure, with no imports: the agent descriptor loads it in the engine worker.
 * @module lib/repo-path
 */

/** One folder of a path: no leading hyphen or dot-only name, no control characters. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_. @+-]*$|^\.[A-Za-z0-9_][A-Za-z0-9_. @+-]*$/;

/** How long a repository path may be, in characters. */
const PATH_LIMIT = 256;

/**
 * A repository path as stored and sent, or null when the value is not one.
 * @param {unknown} value - What was given.
 * @returns {string|null} '' for the tree's own repository, the path for any
 *   other, or null.
 */
export function cleanRepoPath(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > PATH_LIMIT) return null;
  const path = value.replace(/\/+$/, '');
  if (path === '') return null;
  const segments = path.split('/');
  return segments.every((s) => SEGMENT.test(s) && s.trim() === s) ? path : null;
}

/**
 * The last folder of a repository path, to name it in a tab.
 * @param {string} path - A clean repository path.
 * @returns {string} Its last folder, or '' for the tree's own.
 */
export function repoName(path) {
  return path.split('/').at(-1) ?? '';
}
