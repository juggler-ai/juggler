//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The Search pin's model, free of the DOM: what its config may hold, what a
 * search is keyed by, the pattern it sends, and the rows its results become.
 * @module lib/search-model
 */

/** The two things the pin searches. */
export const MODES = /** @type {const} */ (['files', 'conversations']);

/**
 * What a file search is narrowed to: every file; those changed since the last
 * commit; those changed on the branch, against where it left the default
 * branch; those one conversation's edits and writes touched.
 */
export const FILE_SCOPES = /** @type {const} */ (['all', 'uncommitted', 'branch', 'edits']);

/** What a conversation search reads: every conversation, or one. */
export const CONVERSATION_SCOPES = /** @type {const} */ (['all', 'this']);

/** The longest query kept, as the server's longest accepted. */
const MAX_QUERY = 1000;

/** The longest include glob kept. */
const MAX_INCLUDE = 500;

/** The most matches a drafted question lists; the rest are counted. */
const DRAFT_MATCHES = 100;

/** The most of a matching line a drafted question quotes. */
const DRAFT_LINE = 160;

/**
 * A row of the results list: a header (a file, a conversation) or one match
 * under it.
 * @typedef {object} ResultRow
 * @property {string} key - What its element is kept by.
 * @property {boolean} header - Whether it is a header.
 * @property {'file'|'match'|'conversation'|'hit'} kind - What it is.
 * @property {string} [label] - A header's words: the file's path, the conversation's title.
 * @property {number} [count] - A header's matches.
 * @property {string} [path] - The file, relative to the tree searched.
 * @property {number} [line] - A match's line.
 * @property {string} [text] - A match's line of text.
 * @property {string} [conv] - The conversation.
 * @property {string} [item] - A hit's item.
 * @property {string} [before] - A hit's text before the match.
 * @property {string} [match] - A hit's match.
 * @property {string} [after] - A hit's text after the match.
 * @property {string} [hitKind] - What a hit matched: user, assistant, thinking, summary, thread, tool, result.
 * @property {string} [tool] - The tool, for a tool call's hit.
 * @property {string} [thread] - The goal of the sub-thread a hit is in.
 */

/**
 * @param {unknown} value - A stored value.
 * @param {number} max - The longest kept.
 * @returns {string} It, when it is a string, cut to max.
 */
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/**
 * The pin's config, cleaned. Config is persisted state, so anything unusable
 * is dropped rather than refused. `root` is left out until a search has been
 * begun somewhere: a pin that has none takes the tree in front of the user
 * when it is first shown.
 * @param {Record<string, unknown>|null|undefined} config - The stored or supplied config.
 * @returns {Record<string, unknown>} The config.
 */
export function normalizeSearchConfig(config) {
  const c = config || {};
  /** @type {Record<string, unknown>} */
  const out = {
    mode: MODES.includes(/** @type {any} */ (c.mode)) ? c.mode : 'files',
    query: text(c.query, MAX_QUERY),
    scope: FILE_SCOPES.includes(/** @type {any} */ (c.scope)) ? c.scope : 'all',
    convScope: CONVERSATION_SCOPES.includes(/** @type {any} */ (c.convScope)) ? c.convScope : 'all',
  };
  const include = text(c.include, MAX_INCLUDE).trim();
  if (include) out.include = include;
  if (c.regex === true) out.regex = true;
  if (c.caseSensitive === true) out.caseSensitive = true;
  if (c.toolOutput === true) out.toolOutput = true;
  if (typeof c.root === 'string') out.root = c.root;
  if (typeof c.conv === 'string') {
    out.conv = c.conv;
    const title = text(c.convTitle, 200);
    if (title) out.convTitle = title;
  }
  return out;
}

/**
 * What a search begun again makes of the pin: the tree, the conversation and
 * any query it was begun with, over everything else as it was. Null when that
 * changes nothing, so the pin is only revealed.
 * @param {Record<string, unknown>} existing - The pin's config, normalized.
 * @param {Record<string, unknown>} requested - The request, as asked.
 * @returns {Record<string, unknown>|null} The config to store, or null.
 */
export function revisitSearch(existing, requested) {
  /** @type {Record<string, unknown>} */
  const next = { ...existing };
  if (typeof requested?.root === 'string') next.root = requested.root;
  if (typeof requested?.conv === 'string') {
    next.conv = requested.conv;
    next.convTitle = requested.convTitle;
  }
  if (typeof requested?.query === 'string' && requested.query.trim()) next.query = requested.query;
  const before = normalizeSearchConfig(existing);
  const after = normalizeSearchConfig(next);
  return JSON.stringify(before) === JSON.stringify(after) ? null : after;
}

/**
 * What a search is: two configs with the same key would find the same things,
 * so results found for one stand for the other.
 * @param {Record<string, any>} config - The pin's config.
 * @returns {string} The key.
 */
export function searchKey(config) {
  const files = config.mode !== 'conversations';
  const conv = files ? config.scope === 'edits' : config.convScope === 'this';
  return JSON.stringify([
    config.mode, config.query || '', config.regex === true, config.caseSensitive === true,
    files ? config.root || '' : '', files ? config.scope : config.convScope, files ? config.include || '' : '',
    conv ? config.conv || '' : '', !files && config.toolOutput === true,
  ]);
}

/**
 * @param {string} s - Literal text.
 * @returns {string} A pattern matching it, in both RE2 and JavaScript.
 */
const escapePattern = (s) => s.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');

/**
 * The pattern a file search sends grep (Go's RE2): the query itself for a
 * regex search, and the query escaped otherwise.
 * @param {Record<string, any>} config - The pin's config.
 * @returns {string} The pattern.
 */
export function filePattern(config) {
  const query = config.query || '';
  return config.regex === true ? query : escapePattern(query);
}

/** What makes a term of files to include a glob rather than a name. */
const GLOB_CHARS = /[*?[{]/;

/**
 * Files to include, split at the commas between terms — not those inside a
 * glob's `{a,b}` or escaped — each trimmed, empty ones dropped.
 * @param {string} include - As typed.
 * @returns {string[]} The terms.
 */
function includeTerms(include) {
  /** @type {string[]} */
  const terms = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < include.length; i++) {
    const c = include[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      terms.push(include.slice(from, i));
      from = i + 1;
    }
  }
  terms.push(include.slice(from));
  return terms.map((term) => term.trim()).filter(Boolean);
}

/**
 * One term as globs over the path below the searched tree: a glob with no
 * folder in it at any depth, as grep matches it against a file's name; a name
 * as a file or a folder of that name at any depth; a path with no glob as that
 * file or that folder.
 * @param {string} term - A term, without its `!`.
 * @returns {string[]} Its globs.
 */
function includeForms(term) {
  let path = term.replace(/^(\.\/)+/, '');
  const glob = GLOB_CHARS.test(path);
  if (!glob) path = path.replace(/\/+$/, '');
  const inPath = path.includes('/') || path.includes('**');
  if (glob) return [inPath ? path : `**/${path}`];
  return inPath ? [path, `${path}/**`] : [`**/${path}`, `**/${path}/**`];
}

/**
 * The include glob grep is sent for the files to include as the user typed
 * them, which may be a list, as editors take it: `*.go, *.ts`, `src`,
 * `!vendor/**`. One glob is sent as it is, as grep reads it (a pattern with
 * no folder in it is matched against file names); anything else becomes one
 * glob of alternatives over the path. grep takes one `!` for the whole
 * pattern, so a list either keeps files or leaves them out.
 * @param {string} include - As typed.
 * @returns {string|null} The glob, '' for every file, or null for a list
 *   that mixes files to keep with files to leave out.
 */
export function includePattern(include) {
  const terms = includeTerms(include);
  if (!terms.length) return '';
  const excluded = terms.filter((term) => term.startsWith('!')).length;
  if (excluded && excluded !== terms.length) return null;
  const not = excluded ? '!' : '';
  const bare = terms.map((term) => (excluded ? term.slice(1).trim() : term));
  const [only] = bare;
  if (bare.length === 1 && only !== undefined && GLOB_CHARS.test(only)) return `${not}${only.replace(/^(\.\/)+/, '')}`;
  const alternatives = bare.filter(Boolean).flatMap(includeForms);
  if (!alternatives.length) return '';
  return `${not}${alternatives.length === 1 ? alternatives[0] : `{${alternatives.join(',')}}`}`;
}

/**
 * Add a page of a conversation search to what it has found. A conversation
 * read again — stored since an earlier page read it — takes the place of its
 * earlier reading, which is out of date.
 * @param {any[]} list - The conversations found so far, changed in place.
 * @param {any[]} page - The page's conversations.
 */
export function addConversationPage(list, page) {
  for (const found of page) {
    const at = list.findIndex((c) => c?.conv === found?.conv);
    if (at < 0) list.push(found);
    else list[at] = found;
  }
}

/** The most ranges marked in one line. */
const MAX_MARKS = 50;

/**
 * Where a search matches in a line of text, for marking it. A regex is RE2's
 * on the server and JavaScript's here; one JavaScript cannot read marks
 * nothing, and the line is still listed.
 * @param {Record<string, any>} config - The pin's config.
 * @returns {(line: string) => {start: number, end: number}[]} The ranges, in order.
 */
export function highlighter(config) {
  const query = config.query || '';
  if (!query) return () => [];
  let re;
  try {
    re = new RegExp(config.regex === true ? query : escapePattern(query), config.caseSensitive === true ? 'gu' : 'giu');
  } catch {
    return () => [];
  }
  const pattern = re;
  return (line) => {
    /** @type {{start: number, end: number}[]} */
    const ranges = [];
    pattern.lastIndex = 0;
    for (let m = pattern.exec(line); m && ranges.length < MAX_MARKS; m = pattern.exec(line)) {
      if (m[0] === '') {
        pattern.lastIndex++;
        continue;
      }
      ranges.push({ start: m.index, end: m.index + m[0].length });
    }
    return ranges;
  };
}

/**
 * grep's matches as rows: each file a header, in the order grep found them,
 * with its matches under it.
 * @param {{file: string, line: string|number, content: string}[]} matches - What grep found.
 * @returns {ResultRow[]} The rows.
 */
export function fileRows(matches) {
  /** @type {Map<string, {file: string, line: number, text: string}[]>} */
  const byFile = new Map();
  for (const m of matches) {
    if (!m || typeof m.file !== 'string') continue;
    let held = byFile.get(m.file);
    if (!held) {
      held = [];
      byFile.set(m.file, held);
    }
    held.push({ file: m.file, line: Number(m.line) || 0, text: typeof m.content === 'string' ? m.content : '' });
  }
  /** @type {ResultRow[]} */
  const rows = [];
  for (const [file, held] of byFile) {
    rows.push({ key: `f\u0000${file}`, header: true, kind: 'file', label: file, path: file, count: held.length });
    held.forEach((m, i) => {
      rows.push({ key: `m\u0000${file}\u0000${m.line}\u0000${i}`, header: false, kind: 'match', path: file, line: m.line, text: m.text });
    });
  }
  return rows;
}

/**
 * A conversation search's pages as rows: each conversation a header, newest
 * first, with its hits under it. A row's key holds everything it shows, so
 * a conversation read again on a later page keeps the rows that read the
 * same and builds only those that changed: the pages of one search are
 * drawn without building every row again, and so without losing the focus.
 * @param {any[]} list - The conversations found, as the pages gave them.
 * @returns {ResultRow[]} The rows.
 */
export function conversationRows(list) {
  /** @type {ResultRow[]} */
  const rows = [];
  for (const c of list) {
    if (!c || typeof c.conv !== 'string') continue;
    rows.push({
      key: JSON.stringify(['c', c.conv, c.title || '', c.count || 0]),
      header: true, kind: 'conversation', conv: c.conv, label: c.title || '', count: c.count || 0,
    });
    (Array.isArray(c.hits) ? c.hits : []).forEach((/** @type {any} */ h, /** @type {number} */ i) => {
      rows.push({
        key: JSON.stringify(['h', c.conv, i, h.item, h.kind, h.tool, h.thread, h.before, h.match, h.after]),
        header: false,
        kind: 'hit',
        conv: c.conv,
        item: h.item || '',
        before: h.before || '',
        match: h.match || '',
        after: h.after || '',
        hitKind: h.kind || '',
        tool: h.tool || '',
        thread: h.thread || '',
      });
    });
  }
  return rows;
}

/**
 * @param {any[]} list - The conversations found.
 * @returns {number} Every match counted in them.
 */
export function conversationHitCount(list) {
  return list.reduce((sum, c) => sum + (c?.count || 0), 0);
}

/**
 * A path below a root, joined with one separator.
 * @param {string} root - The root, or ''.
 * @param {string} path - The path below it.
 * @returns {string} The joined path.
 */
export function joinPath(root, path) {
  if (!root) return path;
  if (!path) return root;
  return `${root.replace(/[/\\]+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * @param {string} root - An absolute folder.
 * @returns {string} It without a trailing separator, for comparing.
 */
function rootKey(root) {
  return root.replace(/[/\\]+$/, '');
}

/**
 * @typedef {object} SearchTree
 * @property {string} id - The workspace id, '' for the project.
 * @property {string} label - What the tree picker calls it.
 * @property {string} root - Its absolute folder.
 */

/**
 * The trees a file search can be of: the project, then each workspace with a
 * folder of its own that is there now. A group sits at the project's own
 * folder, so it would be the project again under another name; a row still
 * open whose folder has gone (a worktree deleted outside Juggler) has nothing
 * to search; and a row being made has no folder yet. A folder two rows share is
 * offered once.
 * @param {{label: string, root: string}} project - The project.
 * @param {{id: string, label: string, root: string, state: string, available?: boolean}[]} rows - The workspace table.
 * @returns {SearchTree[]} The trees.
 */
export function searchTrees(project, rows) {
  const out = [{ id: '', label: project.label, root: project.root }];
  const seen = new Set([rootKey(project.root)]);
  for (const ws of rows) {
    if (!ws.root || ws.state !== 'ready' || ws.available === false) continue;
    const key = rootKey(ws.root);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: ws.id, label: ws.label || ws.id, root: ws.root });
  }
  return out;
}

/**
 * The tree a search begun in a workspace is of: the project when the
 * workspace sits at the project's folder (a group), or the workspace.
 * @param {string} id - The workspace id, '' for the project.
 * @param {string} projectRoot - The project's folder.
 * @param {{id: string, root: string}[]} rows - The workspace table.
 * @returns {string} The id to search.
 */
export function searchTreeId(id, projectRoot, rows) {
  const row = id ? rows.find((ws) => ws.id === id) : null;
  return row && row.root && rootKey(row.root) === rootKey(projectRoot) ? '' : id;
}

/**
 * The matched files as `@`-mentions, each once, in the order found.
 * @param {{file: string}[]} matches - What grep found.
 * @returns {string} The mentions, separated by spaces.
 */
export function draftMentions(matches) {
  const files = [...new Set(matches.map((m) => m.file).filter(Boolean))];
  return `${files.map((f) => `@${f}`).join(' ')} `;
}

/**
 * The matches as a message for a new conversation: a heading line, then one
 * line per match, quoting the line, and how many more there were.
 * @param {string} heading - The first line.
 * @param {{file: string, line: string|number, content: string}[]} matches - What grep found.
 * @param {(count: number) => string} more - How the leftover count is said.
 * @returns {string} The message.
 */
export function draftQuestion(heading, matches, more) {
  const lines = matches.slice(0, DRAFT_MATCHES).map((m) => {
    const quoted = (typeof m.content === 'string' ? m.content : '').trim();
    const cut = quoted.length > DRAFT_LINE ? `${quoted.slice(0, DRAFT_LINE)}…` : quoted;
    return `- \`${m.file}:${m.line}\` ${cut}`;
  });
  if (matches.length > DRAFT_MATCHES) lines.push(more(matches.length - DRAFT_MATCHES));
  return `${heading}\n\n${lines.join('\n')}\n\n`;
}
