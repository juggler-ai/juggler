//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Does this path already name a location on its own? A leading `/` everywhere,
 * and on Windows a drive path (`C:\\…`, `C:/…`) or a UNC share
 * (`\\\\server\\share`).
 * @param {string} path - The path to judge.
 * @returns {boolean} True when the path names its own location.
 */
function isAbsolutePath(path) {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:([\\/]|$)/.test(path);
}

/**
 * Is this a Windows path — a drive path or a UNC share, in either separator?
 * Only such a path has its backslashes read as separators: elsewhere a
 * backslash is an ordinary filename character.
 * @param {string} path - The path to judge.
 * @returns {boolean} True for a drive or UNC path.
 */
function isWindowsPath(path) {
  return /^[A-Za-z]:([\\/]|$)/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
}

/**
 * Split a forward-slashed path into the root it stands on and the rest. The root
 * is spelled one way: `/`, an upper-case drive (`C:/`), or a UNC share
 * (`//server/share`), so the same location never hashes two ways.
 * @param {string} path - A path whose separators are already `/`.
 * @returns {{root: string, rest: string}} The root ('' for a relative path) and the rest.
 */
function splitRoot(path) {
  const unc = /^\/\/([^/]+)\/([^/]+)/.exec(path);
  if (unc) return { root: `//${unc[1]}/${unc[2]}`, rest: path.slice(unc[0].length) };
  const drive = /^([A-Za-z]):(\/|$)/.exec(path);
  if (drive) return { root: `${drive[1]?.toUpperCase()}:/`, rest: path.slice(drive[0].length) };
  if (path.startsWith('/')) return { root: '/', rest: path };
  return { root: '', rest: path };
}

/**
 * Collapse a path to one spelling: one separator, no `.` or empty segments,
 * `..` folded where it can be, and a Windows root spelled as {@link splitRoot}
 * spells it. Purely textual — symlinks and case are the filesystem's business —
 * and a relative path stays relative.
 * @param {string} path - The path as it arrived.
 * @returns {string} The normalized path, or '' when there was nothing to normalize.
 */
function normalizePathText(path) {
  const trimmed = String(path || '').trim();
  if (!trimmed) return '';
  const { root, rest } = splitRoot(isWindowsPath(trimmed) ? trimmed.replace(/\\/g, '/') : trimmed);
  /** @type {string[]} */
  const segments = [];
  for (const segment of rest.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      const last = segments[segments.length - 1];
      if (last && last !== '..') {
        segments.pop();
        continue;
      }
      if (root) continue;
    }
    segments.push(segment);
  }
  const joined = segments.join('/');
  if (!root) return joined;
  if (root.endsWith('/')) return `${root}${joined}`;
  return joined ? `${root}/${joined}` : root;
}

/**
 * A path in the one spelling File pins are stored in, for comparing it with a
 * path from elsewhere: the backend reports native, and on Windows sometimes mixed,
 * separators (`C:\proj/src\a.md`), which a plain string comparison never matches.
 * @param {string} path - A path in any spelling.
 * @returns {string} Its normalized spelling, or '' for none.
 */
export function comparablePath(path) {
  return normalizePathText(path);
}

/**
 * A path made absolute against the root it was named from, when it is relative
 * and there is one. A relative path joined to a Windows root takes that root's
 * separators, so `scratch\notes.md` there is the same file as `scratch/notes.md`.
 * @param {string} path - The trimmed path as it arrived.
 * @param {string} root - The asking conversation's root, or ''.
 * @returns {string} The path to normalize.
 */
function resolveAgainst(path, root) {
  if (!root || isAbsolutePath(path)) return path;
  const relative = isWindowsPath(root) ? path.replace(/\\/g, '/') : path;
  return `${root.replace(/[/\\]+$/, '')}/${relative}`;
}

/**
 * Validate and normalize the parameters that identify a File pin. This module is
 * DOM-free because both the viewer-side pin type and the engine-side pin tool use
 * the same spelling before config is persisted.
 *
 * Given an `origin` with a `root`, a relative path is resolved against it, so the
 * same file named relative and absolute is one pin. Without one — the viewer
 * normalizing a stored config — a relative path stays relative and is resolved
 * against the project when it is read.
 *
 * `follow` marks a file read from its end, as a log is: it opens at the end and
 * stays there as the file grows. A folder has no end, so it never carries it.
 * @param {Record<string, unknown>} parameters - The parameters to check.
 * @param {import('juggler/pinboard-item-type').PinRequestOrigin} [origin] - Who is asking, when the agent is.
 * @returns {{path: string, isDirectory?: boolean, agentRequested?: boolean, follow?: boolean}|null} Normalized config, or null.
 */
export function normalizeFilePinParameters(parameters, origin) {
  const raw = typeof parameters?.path === 'string' ? parameters.path.trim() : '';
  if (!raw) return null;
  const path = normalizePathText(resolveAgainst(raw, origin?.root || ''));
  if (!path) return null;
  const trailing = isWindowsPath(raw) || isWindowsPath(origin?.root || '') ? /[\\/]$/ : /\/$/;
  const isDirectory = parameters?.isDirectory === true || (raw.length > 1 && trailing.test(raw));
  return {
    path,
    ...(isDirectory ? { isDirectory: true } : {}),
    ...(parameters?.agentRequested === true ? { agentRequested: true } : {}),
    ...(parameters?.follow === true && !isDirectory ? { follow: true } : {}),
  };
}

/**
 * A File pin's path as stored. Config is persisted state, so a path that is not
 * a string reads as no path at all.
 * @param {Record<string, unknown>|null|undefined} config - The pin's config.
 * @returns {string} The path, or '' when there is none.
 */
export function filePinPath(config) {
  const path = config?.path;
  return typeof path === 'string' ? path : '';
}

/**
 * Resolve a File pin's path against the open project when it is relative.
 * @param {Record<string, unknown>} config - The pin's config.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} active - Active context.
 * @returns {string} An absolute path, or the config path without a project.
 */
export function absoluteFilePinPath(config, active) {
  const path = filePinPath(config);
  if (!path || isAbsolutePath(path)) return path;
  const root = (active?.project?.path || '').replace(/\/+$/, '');
  return root ? `${root}/${path}` : path;
}
