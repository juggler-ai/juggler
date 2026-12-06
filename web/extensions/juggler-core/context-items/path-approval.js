//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared out-of-root approval helpers for the read-family tools (read, search,
 * glob, batch_read, batch_grep). Each is approval-gated but auto-approves any
 * target inside the project
 * root or a granted allowed path (the common case), and prompts only for a
 * target outside those roots — offering to grant the folder rather than
 * hard-failing the model. This module centralises the containment check and the
 * folder-grant suggestion so all of them behave identically and one folder
 * grant widens read, write, and shell access alike.
 *
 * The write tools have their own copies of the containment/grant logic in
 * edit-base.js because they additionally gate on a boolean "allow file edits"
 * toggle; reads have no such toggle (in-root reads are always allowed), so their
 * logic is simpler and lives here.
 * @module context-items/path-approval
 */

import { isPathInsideAllowedRoots, canonicalRoot, posixNormalize } from 'juggler/utils/path-containment';

/**
 * Extract a path from a tool input, tolerating the `file_path` alias the LLM
 * commonly emits for the read tool. Returns '' when no usable path is present.
 * @param {Record<string, unknown>} toolInput - Tool input parameters
 * @param {boolean} [allowFilePathAlias] - Also accept the `file_path` alias (read tool)
 * @returns {string} The target path, or '' if none
 */
export function toolInputPath(toolInput, allowFilePathAlias = false) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  const p = toolInput.path ?? (allowFilePathAlias ? toolInput.file_path : undefined);
  return typeof p === 'string' ? p : '';
}

/**
 * Canonical absolute key for comparing file paths across tool calls. Converts
 * backslashes to forward slashes, resolves `.`/`..` segments, collapses
 * duplicate separators, strips trailing slashes, and resolves relative paths
 * against the session's project root. Recognises POSIX (`/…`), Windows drive
 * (`C:/…`), and UNC (`//server/…`) absolutes, so the same file referenced as
 * `src/a.js`, `./src/a.js`, or an absolute form all map to one key.
 * @param {object|undefined|null} session - Session (provides projectPath)
 * @param {string|undefined|null} path - File path in any form
 * @returns {string} Canonical absolute key, or '' when no path was given
 */
export function absolutePathKey(session, path) {
  if (!path) return '';
  let p = String(path).replace(/\\/g, '/');

  const isAbsolute = p.startsWith('/') || /^[A-Za-z]:(\/|$)/.test(p);
  if (!isAbsolute) {
    const root = /** @type {any} */ (session)?.projectPath;
    if (root) p = `${String(root).replace(/\\/g, '/').replace(/\/+$/, '')}/${p}`;
  }

  // Split off the absolute prefix (a drive, a UNC `//`, or `/`) and normalise
  // the rest as rooted, so `..` cannot walk above the prefix.
  const drive = /^([A-Za-z]:)(\/|$)/.exec(p)?.[1];
  const prefix = drive ? `${drive}/` : p.startsWith('//') ? '//' : p.startsWith('/') ? '/' : '';
  if (!prefix) {
    // Relative, with no root to resolve against: a leading `..` is kept.
    const rel = posixNormalize(p);
    return rel === '.' ? '' : rel;
  }
  return prefix + posixNormalize(`/${drive ? p.slice(drive.length) : p}`).slice(1);
}

/**
 * Conversation-metadata key holding the per-conversation "don't respect
 * .gitignore in file searches" flag. Yjs-backed (like the permission rules), so
 * it persists with the conversation and syncs to every peer and both realms.
 */
export const GITIGNORE_DISABLED_KEY = 'gitignoreDisabled';

/**
 * Whether a conversation has .gitignore filtering switched off for its file
 * search tools.
 * @param {{getMetadata?: (key: string) => any}|null|undefined} conversation - The conversation
 * @returns {boolean} True when filtering is disabled for this conversation
 */
export function conversationGitignoreDisabled(conversation) {
  const v = conversation?.getMetadata?.(GITIGNORE_DISABLED_KEY);
  return (v?.toJSON ? v.toJSON() : v) === true;
}

/**
 * Whether the item's conversation has .gitignore filtering switched off.
 * @param {{conversation?: {getMetadata?: (key: string) => any}}|null|undefined} item - A context item
 * @returns {boolean} True when this conversation disables gitignore filtering
 */
export function gitignoreDisabled(item) {
  return conversationGitignoreDisabled(item?.conversation);
}

/**
 * Set a conversation's gitignore-filtering state. Storing `false` (rather than
 * deleting) keeps the metadata key present so observers see the change.
 * @param {{setMetadata?: (key: string, value: any) => void}|null|undefined} conversation - The conversation
 * @param {boolean} disabled - True to disable filtering (search all files)
 * @returns {void}
 */
export function setGitignoreDisabled(conversation, disabled) {
  conversation?.setMetadata?.(GITIGNORE_DISABLED_KEY, disabled === true);
}

/**
 * Directory portion of a path, handling both `/` and `\` separators (the backend
 * reports native OS paths).
 * @param {string} p - File path
 * @returns {string} The parent directory, or '' if none
 */
export function dirname(p) {
  if (!p) return '';
  const trimmed = p.replace(/[/\\]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx <= 0 ? '' : trimmed.slice(0, idx);
}

/**
 * The home dir as a prefix to compare and join against: without its trailing
 * slash (the backend may report either).
 * @param {string} home - Backend home dir
 * @returns {string} The home dir with no trailing slash
 */
export function homeBase(home) {
  return home.endsWith('/') ? home.slice(0, -1) : home;
}

/**
 * Collapse a home-dir prefix to `~` for display (cosmetic; the persisted grant
 * is the absolute path). Shared by the read, write and shell tools, so a folder
 * grant reads the same in each.
 * @param {string} p - Absolute path
 * @param {string} home - Backend home dir (may be empty)
 * @returns {string} `~`-collapsed display path
 */
export function tildeify(p, home) {
  if (!home) return p;
  const base = homeBase(home);
  if (p === base) return '~';
  if (p.startsWith(base + '/')) return '~' + p.slice(base.length);
  return p;
}

/**
 * Expand a `~` or `~/…` path against the home dir, as the shell would — the
 * inverse of {@link tildeify}. A user editing a folder grant sees and types the
 * tilde form; the persisted grant must be absolute. Anything else (an absolute
 * or relative path, `~user`) is returned unchanged for the caller to judge, as
 * is every path when the home dir is unknown.
 * @param {string} p - Display path, possibly `~`-collapsed
 * @param {string} home - Backend home dir (may be empty)
 * @returns {string} Absolute path, or `p` unchanged if not a tilde path
 */
export function untildeify(p, home) {
  if (!p || !home) return p;
  const base = homeBase(home);
  if (p === '~' || p === '~/') return base;
  if (p.startsWith('~/')) return base + p.slice(1);
  return p;
}

/**
 * Does `path` resolve inside a root a read may reach without asking — where the
 * conversation works, the user's standing allowed-paths grant, and, for a
 * conversation working in a workspace, the project it branched from (the
 * server's read boundary includes it)? A path we can't resolve is treated as
 * out-of-root so the tool prompts. Otherwise mirrors EditBase._isPathAllowed, so
 * one folder grant widens read, write, and shell access identically.
 * @param {{messageThread?: any, session?: any}} item - The context-item instance
 * @param {string} path - Target path
 * @returns {boolean} True if the path is within a readable root
 */
export function isPathAllowed(item, path) {
  if (!path) return false;
  const mt = item.messageThread;
  if (!mt) return false;
  return isPathInsideAllowedRoots(
    path,
    mt.getReadablePaths?.() ?? mt.getAllowedPaths(),
    item.session?.home || '',
    item.session?.platform || ''
  );
}

/**
 * Build the single "don't ask again" folder-grant suggestion for an out-of-root
 * target: add `grantDir` to the conversation's allowed paths — the grant that
 * actually stops future prompts here (and, since the list is shared, widens
 * shell + write access to that folder too). Only offered when `grantDir`
 * canonicalises to a grantable absolute root ({@link canonicalRoot} returns null
 * for `~`, `$`-bearing, over-broad, relative, or Windows drive paths); otherwise
 * the user still gets a one-shot Yes / No and the caller returns `[]`.
 * @param {string} grantDir - Directory to grant (a read's parent folder, or a search/glob search dir)
 * @param {string} home - Backend home dir, for `~` display + guard
 * @returns {import('juggler/context-item').ApprovalSuggestion[]} Suggestions (0 or 1)
 */
export function folderGrantSuggestions(grantDir, home) {
  const folder = canonicalRoot(grantDir, home);
  if (!folder) return [];
  return [{
    allowedPaths: [folder],
    label: tildeify(folder, home)
  }];
}

/**
 * Strip the framework-only escape-hatch flags a model must never be able to set
 * from its raw tool arguments. `outOfRootApproved` (the backend's out-of-scope
 * admit flag) and `userInitiated` (the user-pin containment bypass) are added by
 * the JS execution path ALONE — and only after the approval gate has run. Since
 * every read/search/glob item normalizes LLM input through here before it reaches
 * `execute`, deleting these keeps the backend's "set only on the modal-approved
 * execution path" contract intact: a model that injects either flag into its tool
 * call can never smuggle it through to the backend to widen its own filesystem
 * reach. Mutates and returns `params`.
 * @param {Record<string, unknown>} params - Normalized tool params (mutated in place)
 * @returns {Record<string, unknown>} The same object, without the escape-hatch flags
 */
export function stripInjectedApprovalFlags(params) {
  if (params && typeof params === 'object') {
    delete params.outOfRootApproved;
    delete params.userInitiated;
  }
  return params;
}
