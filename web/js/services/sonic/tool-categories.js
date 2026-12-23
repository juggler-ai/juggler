//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What kind of work a tool is, as ambient sound hears it. The activity feed
 * names tools as the agent calls them; a soundscape plays categories, so a new
 * tool, an extension's or an MCP server's, sounds as `other` until it is named
 * here.
 * @module services/sonic/tool-categories
 */

/** @type {Readonly<Record<string, string>>} Tool name to category. */
const CATEGORIES = Object.freeze({
  read: 'read',
  batch_read: 'read',
  query_code: 'read',
  grep: 'search',
  glob: 'search',
  Glob: 'search',
  batch_grep: 'search',
  Search: 'search',
  edit: 'edit',
  write: 'edit',
  bash: 'run',
  run_code: 'run',
  Monitor: 'run',
  WebFetch: 'web',
  WebSearch: 'web',
  create_thread: 'delegate',
  Explore: 'delegate',
  Research: 'delegate',
  AskUserQuestion: 'ask',
});

/**
 * @param {string|undefined} name - The tool's name as the agent calls it.
 * @returns {string} Its category: read, search, edit, run, web, delegate, ask or other.
 */
export function toolCategory(name) {
  return (name && Object.hasOwn(CATEGORIES, name) ? CATEGORIES[name] : undefined) ?? 'other';
}
