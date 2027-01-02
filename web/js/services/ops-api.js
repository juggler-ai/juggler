//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * ops-api.js - Strictly Typed API for Backend Operations
 *
 * This module provides type-safe wrappers for all backend operations.
 * ALL code must use these functions instead of calling /api/ops/call directly.
 *
 * Benefits:
 * - Full type safety with JSDoc
 * - Autocomplete for all parameters
 * - Runtime parameter validation
 * - Centralized error handling
 * - Single source of truth for API contracts
 */

import { extractHttpErrorParts, withApiToken, withDeadline } from './http.js';
import { apiUrl, basePath } from '../utils/api-url.js';
import { base64ToBytes } from '../utils/base64.js';
import { whenLinkDrops } from './websocket.js';

// ============================================================================
// OpsError - Backend Operation Errors (not bugs)
// ============================================================================

/**
 * OpsError represents any error returned by the backend ops layer.
 * These are normal operational feedback (file not found, path issues, search failures, etc.)
 * NOT bugs - they should not be logged with stack traces.
 */
export class OpsError extends Error {
  /**
   * @param {string} message - Error message
   * @param {number} [status] - HTTP status, when the error came from an HTTP response
   * @param {{code?: string, detail?: Record<string, unknown>, serverMessage?: import('./http.js').ServerMessage}} [coded] - The op's
   *   failure code and its detail, when it gave one, and the server's message for `message`, when it sent one
   */
  constructor(message, status, coded = {}) {
    super(message);
    this.name = 'OpsError';
    /**
     * The server's message for this failure, for the UI to show translated with
     * serverText() (errorText in juggler/ui does it); undefined when the server
     * sent English alone. `message` stays English: it is what a tool result
     * tells the model.
     * @type {import('./http.js').ServerMessage|undefined}
     */
    this.serverMessage = coded.serverMessage && typeof coded.serverMessage === 'object'
      && typeof coded.serverMessage.key === 'string' && coded.serverMessage.key !== ''
      ? coded.serverMessage : undefined;
    /**
     * The op's stable code for this kind of failure (e.g. `SEARCH_NOT_FOUND`,
     * an edit whose old_str matched nothing), or undefined for a failure with
     * no code. Branch on this, never on the message.
     * @type {string|undefined}
     */
    this.code = coded.code || undefined;
    /**
     * The values the op sent with the code, e.g. the file's current
     * `contentHash` for `SEARCH_NOT_FOUND`.
     * @type {Record<string, unknown>}
     */
    this.detail = coded.detail || {};
    /**
     * The HTTP status this error was reported with, when it came from an HTTP
     * response (undefined otherwise). Lets a caller branch on the KIND of
     * failure — notably 429, a fast "busy, try again" rejection that is meant to
     * be retried — without matching on the human-readable message, which is
     * prose for the user and not a stable contract.
     * @type {number|undefined}
     */
    this.status = status;
  }
}

/**
 * Default per-command timeout, applied when the bash tool is
 * invoked without an explicit `timeout`. Single source of truth for the
 * front-end: the tool's schema description and properties-panel display are
 * both derived from this. The Go backend applies the same default
 * (defaultExecTimeoutMs in shell_exec.go). A conversation can carry a default of
 * its own (Conversation.setDefaultShellTimeout), which the bash tool sends in
 * this one's place.
 */
export const DEFAULT_EXEC_TIMEOUT_MS = 30000;

/**
 * Hard cap on any requested shell/command timeout, in milliseconds.
 * Single source of truth for the front-end timeout bound, shared by
 * shell() here and the bash tool's validate() in execute-context-item.js.
 * The Go backend enforces the same cap (maxExecTimeoutMs in shell_ops.go).
 */
export const MAX_EXEC_TIMEOUT_MS = 1200000;

/**
 * How long a TaskOutput read waits for a still-running task to end before it
 * answers, unless the model says otherwise. To a model every read is a paid
 * round trip, so a read that answers at once with nothing new invites a loop
 * of them.
 */
export const TASK_OUTPUT_DEFAULT_WAIT_MS = 30000;

/**
 * The longest one TaskOutput call may wait, spent in reads of at most the
 * default wait (task-output-context-item.js). The Go backend caps a single read
 * at the same (maxOutputWaitMs in shell_ops.go).
 */
export const TASK_OUTPUT_MAX_WAIT_MS = 600000;

/**
 * Backstop deadline on a single `/api/ops/call` request.
 *
 * This is not a policy on how long an op may take — the server owns each op's
 * real budget, and several ops (grep, tree walks, an MCP tool call) deliberately
 * have none, being bounded by the work rather than by a clock. It exists because
 * `await fetch(…)` is otherwise unbounded in BOTH directions: nothing on the
 * route imposes a request deadline (no WriteTimeout, no TimeoutHandler), and a
 * request the transport loses without erroring never settles at all. Every
 * read/grep/glob/MCP/webfetch tool ends up here, and a tool awaiting a promise
 * that never settles is the one wedge nothing else in the system can see — it
 * holds the tool at `running` forever while the engine stays perfectly healthy.
 *
 * It sits AT the largest budget any op in the system is permitted
 * ({@link MAX_EXEC_TIMEOUT_MS}, the shell/python ceiling) precisely so it can
 * never pre-empt an op that is still legitimately working; a caller whose own
 * budget reaches that ceiling passes a longer one explicitly rather than tying
 * with it. Lowering it to something that feels reasonable for a file read would
 * break a large grep on a big repo and a slow MCP server, which is a worse
 * failure than the one being fixed.
 */
const OP_CALL_TIMEOUT_MS = MAX_EXEC_TIMEOUT_MS;

/**
 * Headroom added to an op's OWN server-side budget when deriving its request
 * deadline, so the backstop always loses the race to the server's real timeout
 * and the caller gets the op's own error rather than this one.
 */
const OP_CALL_TIMEOUT_GRACE_MS = 30000;

/**
 * The live backstop, shortened by tests.
 * @type {number}
 */
let _opCallTimeoutMs = OP_CALL_TIMEOUT_MS;

/**
 * Test hook: shorten the request backstop so a deadline test need not wait out
 * the production one. Not used in production.
 * @param {number} [ms] - New backstop, or omit to restore the default
 */
export function __setOpCallTimeoutForTest(ms) {
  _opCallTimeoutMs = ms ?? OP_CALL_TIMEOUT_MS;
}

/**
 * Refuse a call missing a required parameter before it reaches the wire, so the
 * caller gets a TypeError naming the parameter rather than a backend error.
 * @param {object} params - The operation's parameters
 * @param {string} name - The parameter that must be present and non-empty
 * @param {string} [alias] - Another spelling the server also reads (the shell
 *   op's snake_case ids — see shellParamSpellings in ops/shell_ops.go)
 */
function requireParam(params, name, alias) {
  const p = /** @type {Record<string, unknown>} */ (params);
  if (!p[name] && !(alias && p[alias])) {
    throw new TypeError(`${name} is required`);
  }
}

/**
 * Read a rooted op's trailing arguments into the canonical
 * `(signal, allowedPaths, workspaceId)`, accepting the signal-less order
 * `(allowedPaths, workspaceId)` as well. That order is told apart by a grant (an
 * array) in the signal's place, or a workspace id (a string) in the grant's; the
 * canonical order never puts either there. These are public `juggler/ops`
 * exports called by position from extension code, so a call in the signal-less
 * order is honoured rather than sent with its grant as a workspace. Every rooted
 * op reads its trailing arguments through this (unit:ops-api-arguments).
 * @param {any} signal - Second argument.
 * @param {any} allowedPaths - Third argument.
 * @param {any} workspaceId - Fourth argument.
 * @returns {[AbortSignal|undefined, string[]|undefined, string|undefined]} The canonical trio.
 */
function rootedArgs(signal, allowedPaths, workspaceId) {
  if (Array.isArray(signal) || typeof allowedPaths === 'string') {
    return [undefined, signal, allowedPaths];
  }
  return [signal, allowedPaths, workspaceId];
}

// ============================================================================
// Type Definitions - Base Types
// ============================================================================

/**
 * Generic operation response wrapper
 * @template T
 * @typedef {object} OpsResponse
 * @property {boolean} success - Whether the operation succeeded
 * @property {T} [data] - Response data (present only if success=true)
 * @property {string} [error] - Error message (present only if success=false)
 * @property {string} [code] - Stable failure code, when the op gave its failure one (see OpsError#code)
 * @property {Record<string, unknown>} [detail] - Values that go with the code (see OpsError#detail)
 * @property {import('./http.js').ServerMessage} [message] - The error as a message for the UI to translate (see OpsError#serverMessage)
 */

// ============================================================================
// Type Definitions - read-file operations
// ============================================================================

/**
 * Parameters for loadFile operation
 * @typedef {object} ReadFileLoadParams
 * @property {string} path - File path relative to project root
 * @property {{start: number, end: number}} [lineRange] - Specific line range to read
 * @property {number} [tail] - Read last N lines
 * @property {number} [head] - Read first N lines
 * @property {{line: number, context: number}} [around] - Read lines around specific line
 * @property {number} [maxLines] - Line ceiling for a whole-file read; 0 means no ceiling. Omitted, the op's own default applies
 * @property {boolean} [userInitiated] - If true (a user pin), paths outside the project root are allowed, relative or absolute
 * @property {boolean} [reportDirectory] - If true, a folder answers `{exists: true, isDirectory: true}` instead of failing, so a caller need not stat first
 * @property {boolean} [raw] - If true, no line is shortened and no line ceiling applies: the text whole (still UTF-8 with LF endings), for a caller that writes it back
 */

/**
 * Result from loadFile operation
 * @typedef {object} ReadFileLoadResult
 * @property {boolean} [isDirectory] - The path is a folder; only with `reportDirectory`, and then nothing else but `path` and `exists` is set
 * @property {string} content - File content
 * @property {string} path - File path
 * @property {string} language - Detected programming language
 * @property {boolean} exists - Whether file exists
 * @property {number} size - File size in bytes
 * @property {number} totalLines - Total lines in file
 * @property {string} readMode - Description of read mode used
 * @property {number} lineOffset - Starting line number (1-indexed)
 * @property {number} lineCount - Number of lines in returned content
 * @property {string} [contentHash] - SHA-256 hash of file to detect external changes
 * @property {string} [warning] - Warning message (e.g., binary file detected)
 * @property {string} [mime] - Mime type of the file ('' when unknown)
 * @property {boolean} [isBinary] - True when the bytes are not text; reported, not judged — the file's viewer decides what can be shown
 * @property {{encoding: string, lineEndings: string}} [textFormat] - Raw reads only: how the file is laid
 *   out on disk, which `content` (UTF-8, LF) does not show and a `keepFormat` write puts back. Encoding is
 *   'utf-8', 'utf-8-bom', 'utf-16le' or 'utf-16be'; line endings 'lf', 'crlf' or 'mixed'.
 */

/**
 * Parameters for writeFile operation
 * @typedef {object} ReadFileWriteParams
 * @property {string} path - File path (relative to project root, or absolute — JS approval is the gate)
 * @property {string} content - Content to write (max 10MB)
 * @property {boolean} [dryRun] - If true, validate path/parent/writability without modifying the file (used for pre-approval feasibility check)
 * @property {string} [expectedHash] - SHA-256 the existing file's bytes must still hash to; the write is refused, with code `FILE_CHANGED` and the current `contentHash` in its detail, if the file changed since then
 * @property {boolean} [keepFormat] - The content is a raw loadFile's text of the existing file, rewritten whole: write it in that file's encoding, byte-order mark and (pure) CRLF endings
 * @property {boolean} [outOfRootApproved] - Marks a write outside the project root + allowed paths as user-approved, satisfying the backend's defence-in-depth check (set only on the modal-approved execution path)
 */

/**
 * Result from writeFile operation
 * @typedef {object} ReadFileWriteResult
 * @property {string} path - File path that was written
 * @property {boolean} created - Whether file was newly created (would be created, for dryRun)
 * @property {number} size - File size after write (length of intended content, for dryRun)
 * @property {string} [contentHash] - SHA-256 of the written bytes (freshness baseline for follow-up mutations; absent for dryRun)
 * @property {boolean} [dryRun] - Present and true when this result is from a dryRun call
 */

/**
 * Parameters for editFile operation (search and replace)
 * Standard names: old_str/new_str (industry standard from Anthropic)
 * Also accepts aliases: oldContent, old, pattern, search / newContent, new, replacement, replace
 * @typedef {object} ReadFileEditParams
 * @property {string} path - File path relative to project root
 * @property {string} [old_str] - Content to search for (standard name)
 * @property {string} [oldContent] - Content to search for (alias)
 * @property {string} [old] - Content to search for (short alias)
 * @property {string} [pattern] - Content to search for (common alias)
 * @property {string} [search] - Content to search for (alternative alias)
 * @property {string} [new_str] - Content to replace with (standard name)
 * @property {string} [newContent] - Content to replace with (alias)
 * @property {string} [new] - Content to replace with (short alias)
 * @property {string} [replacement] - Content to replace with (common alias)
 * @property {string} [replace] - Content to replace with (alternative alias)
 * @property {boolean} [dryRun] - If true, return full file content for diff preview without writing
 * @property {boolean} [replace_all] - If true, replace all exact occurrences of old_str
 * @property {string} [expectedHash] - SHA-256 the file's bytes must still hash to; the edit is refused, with code `FILE_CHANGED` and the current `contentHash` in its detail, if the file changed since the approved dryRun preview
 * @property {boolean} [outOfRootApproved] - Marks an out-of-scope edit as user-approved for the backend defence-in-depth check (set only on the modal-approved execution path)
 */

/**
 * Result from editFile operation
 * @typedef {object} ReadFileEditResult
 * @property {string} path - File path that was edited
 * @property {string} [method] - Edit method used ("exact" or "fuzzy")
 * @property {string} [matchStrategy] - Matching strategy description
 * @property {number} [oldLines] - Number of lines in old content
 * @property {number} [newLines] - Number of lines in new content
 * @property {number} [size] - File size after edit
 * @property {string} [oldContent] - Full old file content (only in dryRun mode)
 * @property {string} [newContent] - Full new file content with edits (only in dryRun mode)
 * @property {string} [contentHash] - SHA-256 of the file's bytes: current on-disk bytes for dryRun (staleness baseline), written bytes for a real edit
 * @property {boolean} [dryRun] - Whether this was a dry run
 */

/**
 * Single edit specification for batch editing
 * @typedef {object} EditSpec
 * @property {number} startLine - Starting line number (1-indexed)
 * @property {number} endLine - Ending line number (inclusive)
 * @property {string} [newText] - New content for line range
 * @property {string} [newContent] - Alias for newText
 * @property {string} [content] - Alias for newText
 * @property {string} [text] - Alias for newText
 */

/**
 * Parameters for editFileLines operation (replace line range)
 * @typedef {object} ReadFileEditLinesParams
 * @property {string} path - File path relative to project root
 * @property {number} [startLine] - Starting line number (1-indexed) - required for single edit
 * @property {number} [endLine] - Ending line number (inclusive) - required for single edit
 * @property {string} [newContent] - New content for line range - required for single edit
 * @property {EditSpec[]} [edits] - Array of edits for batch mode
 * @property {number} [contextLine] - Line number for context validation
 * @property {string} [contextText] - Expected text at context line
 * @property {boolean} [dryRun] - If true, validate but don't write (returns oldContent)
 * @property {string} [expectedHash] - SHA-256 the file's bytes must still hash to; the edit is refused, with code `FILE_CHANGED` and the current `contentHash` in its detail, if the file changed since the approved dryRun preview
 * @property {boolean} [outOfRootApproved] - Marks an out-of-scope edit as user-approved for the backend defence-in-depth check (set only on the modal-approved execution path)
 */

/**
 * Result from editFileLines operation
 * @typedef {object} ReadFileEditLinesResult
 * @property {string} path - File path that was edited
 * @property {string} [oldContent] - Full old file content (only present when dryRun=true)
 * @property {string} [newContent] - Full new file content with edits applied (only present when dryRun=true)
 * @property {boolean} [dryRun] - Whether this was a dry run (only present when dryRun=true)
 * @property {string} [method] - Edit method ("line-range" or "line-range-multi") (not present when dryRun=true)
 * @property {number} [startLine] - Starting line number (single edit only, not present when dryRun=true)
 * @property {number} [endLine] - Ending line number (single edit only, not present when dryRun=true)
 * @property {number} [editCount] - Number of edits applied (batch mode only, not present when dryRun=true)
 * @property {number} [linesReplaced] - Number of lines replaced (not present when dryRun=true)
 * @property {number} [newLines] - Number of lines in new content (not present when dryRun=true)
 * @property {number} [size] - File size after edit (not present when dryRun=true)
 * @property {string} [contentHash] - SHA-256 of the file's bytes: current on-disk bytes for dryRun (staleness baseline), written bytes for a real edit
 */

// ============================================================================
// Type Definitions - tree operations
// ============================================================================

/**
 * Parameters for getTree operation
 * @typedef {object} TreeGetTreeParams
 * @property {string} [path] - Directory path (defaults to project root)
 * @property {number} [depth] - Tree depth (1-5, default based on size)
 * @property {number} [maxTokens] - Max tokens for output (default 2000)
 * @property {string} [pattern] - Filter pattern (e.g., "*.js")
 * @property {'all'|'files'|'dirs'} [fileType] - Filter by type (default "all")
 * @property {boolean} [userInitiated] - If true (a user-pinned folder), paths outside the project root are allowed
 * @property {boolean} [noIgnore] - Include files ignored by .gitignore (default false)
 * @property {boolean} [showAll] - Include hidden files and ignored files (implies noIgnore)
 */

/**
 * Result from getTree operation
 * @typedef {object} TreeGetTreeResult
 * @property {string} content - Tree structure as text
 * @property {string} path - Tree directory path
 * @property {number} depth - Actual depth used
 * @property {number} fileCount - Number of files in tree
 * @property {number} dirCount - Number of directories in tree
 * @property {number} tokensUsed - Estimated tokens used
 * @property {number} maxTokens - Max tokens limit
 * @property {number} [totalSize] - Total size of all files (optional)
 * @property {string} [pattern] - Filter pattern if used
 * @property {string} [fileType] - File type filter if used
 * @property {boolean} [truncated] - Whether output was truncated
 */

/**
 * Parameters for expandDirectory operation
 * @typedef {object} TreeExpandDirParams
 * @property {string} path - Directory path to expand
 * @property {boolean} [detail] - Also describe each entry (every field below marked
 *   "detail"): an lstat per entry and a capped read of each subdirectory
 */

/**
 * Directory item in expandDirectory result
 * @typedef {object} TreeDirItem
 * @property {string} name - Item name
 * @property {boolean} isDir - Whether item is a directory (a symlink to one is not; see `linkDir`)
 * @property {string} path - Full path to item
 * @property {'file'|'dir'|'symlink'|'other'} [kind] - detail: what the entry itself is
 * @property {number} [size] - detail: bytes, for a file
 * @property {number} [modified] - detail: last modified, Unix ms
 * @property {string} [mode] - detail: permissions, e.g. 'rwxr-xr-x'
 * @property {boolean} [executable] - detail: a file with an execute bit set
 * @property {boolean} [hidden] - detail: a dot-file
 * @property {boolean} [ignored] - detail: gitignored (absent outside the project)
 * @property {string} [target] - detail: where a symlink points, as written
 * @property {boolean} [linkDir] - detail: a symlink whose target is a directory
 * @property {number} [entries] - detail: how many entries a directory holds, capped at 1000
 * @property {boolean} [entriesTruncated] - detail: it holds more than `entries`
 */

/**
 * Result from expandDirectory operation
 * @typedef {object} TreeExpandDirResult
 * @property {TreeDirItem[]} items - Directory contents
 * @property {string} path - Directory path that was expanded
 */

// ============================================================================
// Type Definitions - grep operations
// ============================================================================

/**
 * Parameters for grep operation
 * @typedef {object} GrepSearchParams
 * @property {string} pattern - Search pattern (regex supported)
 * @property {string} [path] - Directory path to search (default: project root)
 * @property {number} [maxResults] - Max results to return (default 100; more than 1000 gets 1000)
 * @property {string} [filePattern] - File pattern filter (e.g., "*.js")
 * @property {string} [include] - File pattern filter, winning over filePattern; a leading "!" excludes what it matches
 * @property {boolean} [ignoreCase] - Case-insensitive search (default true)
 * @property {boolean} [noIgnore] - Include files ignored by .gitignore (default false)
 * @property {number} [contextBefore] - Lines to return before each match (at most 50)
 * @property {number} [contextAfter] - Lines to return after each match (at most 50)
 */

/**
 * A line around a grep match
 * @typedef {object} GrepContextLine
 * @property {string} line - Line number (1-indexed)
 * @property {string} content - Line content
 */

/**
 * Single match result from grep
 * @typedef {object} GrepMatch
 * @property {string} file - File path where match was found
 * @property {number} line - Line number (1-indexed)
 * @property {string} content - Line content with match
 * @property {GrepContextLine[]} [before] - Lines before it, when contextBefore was asked for
 * @property {GrepContextLine[]} [after] - Lines after it, when contextAfter was asked for
 */

/**
 * Result from grep operation
 * @typedef {object} GrepSearchResult
 * @property {string} pattern - Search pattern used
 * @property {GrepMatch[]} matches - Array of matches
 * @property {number} fileCount - Number of files with matches
 * @property {number} matchCount - Total number of matches
 * @property {boolean} [truncated] - Whether results were truncated
 */

/**
 * Parameters for findSymbol operation
 * @typedef {object} GrepFindSymbolParams
 * @property {string} symbol - Symbol name to find (function, class, etc.)
 * @property {boolean} [noIgnore] - Include files ignored by .gitignore (default false)
 */

/**
 * Single symbol result
 * @typedef {object} GrepSymbolResult
 * @property {string} file - File path where symbol was found
 * @property {number} line - Line number (1-indexed)
 * @property {string} content - Line content with symbol definition
 */

/**
 * Result from findSymbol operation
 * @typedef {object} GrepFindSymbolResult
 * @property {string} symbol - Symbol name searched
 * @property {GrepSymbolResult[]} results - Array of symbol definitions
 * @property {number} count - Number of results found
 */

// ============================================================================
// Type Definitions - python (shell) operations
// ============================================================================

/**
 * Parameters for execute operation (shell command or Python code)
 * @typedef {object} ShellExecuteParams
 * @property {string} [command] - Shell command to execute (max 10000 chars)
 * @property {string} [code] - Python code to execute (alternative to command)
 * @property {number} [timeout] - Timeout in milliseconds (default 30000, max 1200000).
 *   The -1 that {@link ShellStartBackgroundParams} reads as "no deadline" is refused
 *   here: a command whose caller waits for its output must have something that ends it.
 * @property {string} [cwd] - Working directory for command
 * @property {string} [convId] - Conversation that owns this command; buckets its full-output spill file
 * @property {string} [threadId] - Thread within the conversation that ran it ('' or absent is the root thread)
 * @property {string} [toolUseId] - Tool call that ran it, so the session's process list can lead back to it
 */

/**
 * Result from execute operation
 * @typedef {object} ShellExecuteResult
 * @property {string} command - Command that was executed
 * @property {string} stdout - Standard output
 * @property {string} stderr - Standard error output
 * @property {number} exitCode - Process exit code
 * @property {boolean} success - Whether command succeeded (exitCode === 0)
 */

// ============================================================================
// Core API Functions
// ============================================================================

/**
 * Call a backend operation with type safety and error handling.
 *
 * Every exported wrapper takes its trailing arguments in this function's order:
 * `(params, signal, allowedPaths, workspaceId)` for an op rooted in a tree, and
 * `(params, signal, workspaceId)` for the shell, which takes no grant. A wrapper
 * with nothing to cancel still keeps the `signal` slot, so the grant and the
 * workspace sit in the same place in every call.
 * @template T
 * @param {string} toolId - Operation handler ID (e.g., "read-file")
 * @param {string} operation - Operation name (e.g., "loadFile")
 * @param {object} params - Operation parameters
 * @param {AbortSignal} [signal] - Abort signal; when aborted the fetch rejects
 *   with an AbortError and the server's request context is cancelled so the
 *   backend op can stop early. Long-running read tools (grep/glob/…) pass
 *   their action's signal so Escape stops the work instead of waiting it out.
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant. Carried at
 *   the TOP LEVEL of the request body (never inside params) so the server
 *   assembles it into a PathScope once, rather than re-reading it from the
 *   params map at each op callsite. Read/search/tree ops widen their
 *   containment boundary to these roots; ops that ignore it are unaffected.
 * @param {string} [workspaceId] - WHERE the operation runs: the id of the
 *   workspace the calling conversation is bound to, `''`/omitted for the
 *   project. Carried at the top level for the same reason as `allowedPaths`,
 *   and sent as an id rather than a root because the engine executes tool calls
 *   an LLM composed — an id only resolves to somewhere the user registered,
 *   where a raw path would let a prompt-injected model choose its own scope.
 *   The server refuses an id it cannot honour rather than falling back to the
 *   project (see handlers.OpsAPI.resolveWorkspace).
 * @param {number} [timeoutMs] - Backstop deadline for this request, overriding
 *   {@link OP_CALL_TIMEOUT_MS}. Passed by an op whose own server-side budget
 *   reaches that ceiling, so the backstop stays above the op's real timeout.
 * @returns {Promise<T>} Operation result of the specified type T
 * @throws {Error} If operation fails or parameters are invalid
 */
async function callOp(toolId, operation, params, signal, allowedPaths, workspaceId, timeoutMs = _opCallTimeoutMs) {
  /** @type {{toolId: string, operation: string, params: object, allowedPaths?: string[], workspaceId?: string}} */
  const requestBody = {
    toolId,
    operation,
    params
  };
  if (allowedPaths !== undefined) {
    requestBody.allowedPaths = allowedPaths;
  }
  // An empty id is the project, which is what the server assumes when the field
  // is absent — so it is left off the wire rather than sent as "".
  if (workspaceId) {
    requestBody.workspaceId = workspaceId;
  }

  const headers = withApiToken({ 'Content-Type': 'application/json' });

  // An expiry is an ordinary failure the tool reports, while the caller's abort
  // (Escape) is an AbortError that must reach it unchanged — the executor turns
  // that into a cancelled result (withDeadline).
  const deadline = withDeadline(signal, timeoutMs);

  /** @type {OpsResponse<T>} */
  let result;
  try {
    // The deadline covers the body too, not just the headers: a response whose
    // headers arrive and whose body then stalls hangs the caller just as
    // completely as one that never arrives.
    const response = await fetch(apiUrl('/ops/call'), {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: deadline.signal
    });

    // Check HTTP status
    if (!response.ok) {
      // A plain Error, not an OpsError: a request the server could not take is
      // not an op's operational feedback. It carries the server's detail and
      // message so the UI can show the detail translated (errorText).
      const { detail, serverMessage } = await extractHttpErrorParts(response);
      const failure = /** @type {Error & {detail?: string, serverMessage?: unknown}} */ (new Error(`HTTP ${response.status}: ${detail}`));
      failure.detail = detail;
      failure.serverMessage = serverMessage;
      throw failure;
    }
    result = await response.json();
  } catch (err) {
    if (deadline.expired()) {
      throw new OpsError(`Couldn't finish ${toolId}.${operation}: the backend never answered, so it was given up on after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    deadline.dispose();
  }

  if (!result.success) {
    // All backend errors are operational feedback, not bugs
    throw new OpsError(result.error || 'Operation failed', undefined, {
      code: result.code, detail: result.detail, serverMessage: result.error ? result.message : undefined,
    });
  }

  if (!result.data) {
    throw new Error('Missing data in successful response');
  }
  return result.data;
}

// Direct fetch() calls to /api/ops/call are forbidden by ESLint's
// no-restricted-syntax rule (see web/eslint.config.js).

/**
 * Make one of this module's requests that is not an op call (assets, program
 * snapshots, the out-of-band LLM calls) under the same rules {@link callOp}
 * keeps: the API token on, the {@link OP_CALL_TIMEOUT_MS} backstop over the
 * whole exchange — `read` included, since a body that stalls hangs the caller
 * as surely as headers that never come — and a failure thrown as an OpsError
 * carrying the HTTP status.
 *
 * A non-OK response's message is `"<failMessage> (HTTP <status>): <detail>"`,
 * or with `detailOnly` the server's detail alone, which then also carries the
 * server's message for the UI to translate it by.
 * @template T
 * @param {string} url - The request URL
 * @param {{method?: string, headers?: Record<string, string>, body?: BodyInit}} init - The request, less its signal
 * @param {object} how - What the call is and how to read it
 * @param {string} how.failMessage - What failed, in English: "Failed to upload image"
 * @param {(response: Response) => Promise<T>} how.read - Reads an OK response
 * @param {AbortSignal} [how.signal] - The caller's abort, which reaches it as an AbortError
 * @param {boolean} [how.detailOnly] - A non-OK response's message is the server's detail alone
 * @param {boolean} [how.nullIfMissing] - A 404 answers null rather than failing
 *   (so `T` admits null)
 * @param {number} [how.timeoutMs] - The backstop, overriding {@link OP_CALL_TIMEOUT_MS}
 * @returns {Promise<T>} What `read` gave, or null for a 404 with `nullIfMissing`
 * @throws {OpsError} On a non-OK response or the backstop expiring
 */
async function opsFetch(url, init, { failMessage, read, signal, detailOnly = false, nullIfMissing = false, timeoutMs = _opCallTimeoutMs }) {
  const deadline = withDeadline(signal, timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      headers: withApiToken({ ...init.headers }),
      signal: deadline.signal
    });
    if (nullIfMissing && response.status === 404) return /** @type {T} */ (/** @type {unknown} */ (null));
    if (!response.ok) {
      const { detail, serverMessage } = await extractHttpErrorParts(response);
      if (detailOnly) throw new OpsError(detail, response.status, { serverMessage });
      throw new OpsError(`${failMessage} (HTTP ${response.status}): ${detail}`, response.status);
    }
    return await read(response);
  } catch (err) {
    if (deadline.expired()) {
      throw new OpsError(`${failMessage}: the backend never answered, so it was given up on after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    deadline.dispose();
  }
}

// ============================================================================
// Any registered tool
// ============================================================================

/**
 * Call one operation of any tool registered on the server (Go's
 * `ops.Register`), by its id, as the agent's tool calls do: through
 * POST /api/ops/call, so a tool registered for the user's client alone is
 * refused, and the operation runs in the caller's workspace with the caller's
 * grant. It is how an extension's context item reaches operations a server
 * build registers beyond the ones this module wraps by name. A failure throws
 * an {@link OpsError} carrying the server's message.
 * @param {string} toolId - The tool, as it was registered.
 * @param {string} operation - Its operation.
 * @param {Record<string, unknown>} [params] - Its parameters, sent as JSON.
 * @param {AbortSignal} [signal] - Abort signal; it reaches the server's work.
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<any>} The operation's answer.
 */
export async function callTool(toolId, operation, params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  if (typeof toolId !== 'string' || !toolId) throw new Error('callTool needs a tool id');
  if (typeof operation !== 'string' || !operation) throw new Error('callTool needs an operation');
  return callOp(toolId, operation, params || {}, signal, allowedPaths, workspaceId);
}

// ============================================================================
// read-file Operations
// ============================================================================

/**
 * Load file content with optional line range/filtering
 * @param {ReadFileLoadParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<ReadFileLoadResult>} File content and metadata
 */
export async function readFile(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('read-file', 'loadFile', params, signal, allowedPaths, workspaceId);
}

/**
 * Parameters for followFile.
 * @typedef {object} ReadFileFollowParams
 * @property {string} path - File path
 * @property {boolean} [userInitiated] - If true (a user pin), paths outside the project root are allowed
 * @property {string} [cursor] - The cursor the last answer gave, or none for the file whole
 */

/**
 * Result from followFile: one of three answers. `reset` is the file as
 * {@link readFile} gives it with no line ceiling (or, past the size a whole read
 * returns, its end, with `tail` set and `lineOffset` saying where that starts);
 * `append` is what was added past the cursor, as `text`; `same` is nothing new.
 * `cursor` goes back with the next call; an answer without one (a missing file,
 * a folder, a binary) can only be followed by reading it whole again.
 * @typedef {Partial<ReadFileLoadResult> & {mode: 'reset'|'append'|'same', cursor?: string, text?: string, tail?: boolean, path: string, exists: boolean}} ReadFileFollowResult
 */

/**
 * Read a file for a viewer that keeps showing it, sending only what it does not
 * already have: see {@link ReadFileFollowResult}.
 * @param {ReadFileFollowParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<ReadFileFollowResult>} What changed
 */
export async function followFile(params, signal) {
  requireParam(params, 'path');
  return callOp('read-file', 'followFile', params, signal);
}

/**
 * Most paths one {@link readFiles} call may carry (the op's MaxLoadFilesPaths).
 * @type {number}
 */
export const MAX_READ_FILES_PATHS = 64;

/**
 * One path's answer from {@link readFiles}: what {@link readFile} with `{path}`
 * alone returns for it, or, where that read is refused, the refusal.
 * @typedef {(ReadFileLoadResult & {error?: undefined}) | {path: string, error: string, code?: string, detail?: Record<string, unknown>}} ReadFilesEntry
 */

/**
 * Read several files in one request: one answer per path, in the order given.
 * Each answer is what {@link readFile} with `{path}` alone would give, or
 * `{path, error}` where that read is refused — a failure of one path never fails
 * the others. Held to the caller's scope: unlike a single read, it takes no flag
 * that reaches outside it.
 * @param {{paths: string[]}} params - Up to {@link MAX_READ_FILES_PATHS} paths
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<{files: ReadFilesEntry[]}>} The answers, in order
 */
export async function readFiles(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'paths');
  return callOp('read-file', 'loadFiles', params, signal, allowedPaths, workspaceId);
}

/**
 * @typedef {object} AssetRef
 * @property {string} id - lowercase hex SHA-256 of the bytes
 * @property {string} mime - e.g. "image/png"
 * @property {string} [filename] - original/display filename
 * @property {number} bytes - size in bytes
 * @property {number} [width] - image width in px
 * @property {number} [height] - image height in px
 */

/**
 * Upload base64-encoded bytes to the conversation's content-addressed asset
 * store (the same endpoint the composer uses for pasted/dropped images) and
 * return the AssetRef. The read tool uses this to store an image it just read so
 * a multimodal model receives the actual pixels.
 * @param {string} convId - Conversation that owns the asset
 * @param {string} base64 - Base64-encoded asset bytes
 * @param {string} [mime] - Asset mime type (e.g. "image/png"); defaults to octet-stream
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<AssetRef>} The stored asset reference
 */
export async function uploadAssetBase64(convId, base64, mime, signal) {
  if (!convId) {
    throw new TypeError('convId is required');
  }
  return opsFetch(apiUrl(`/session/conversations/${encodeURIComponent(convId)}/assets`), {
    method: 'POST',
    headers: { 'Content-Type': mime || 'application/octet-stream' },
    body: /** @type {BodyInit} */ (base64ToBytes(base64))
  }, { failMessage: 'Failed to upload image', signal, read: (/** @type {Response} */ res) => /** @type {Promise<AssetRef>} */ (res.json()) });
}

/**
 * Store UTF-8 text in the conversation's content-addressed asset store and
 * return its AssetRef. Identical text gets the identical id, so storing the same
 * file twice keeps one copy. Used for the two sides of an edit's diff, which the
 * conversation then names by id instead of carrying.
 * @param {string} convId - Conversation that owns the asset
 * @param {string} text - The text; must not be empty
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<AssetRef>} The stored asset reference
 */
export async function uploadAssetText(convId, text, signal) {
  if (!convId) {
    throw new TypeError('convId is required');
  }
  return opsFetch(apiUrl(`/session/conversations/${encodeURIComponent(convId)}/assets`), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: new TextEncoder().encode(text)
  }, { failMessage: 'Failed to store text', signal, read: (/** @type {Response} */ res) => /** @type {Promise<AssetRef>} */ (res.json()) });
}

/**
 * Read back a text asset stored by {@link uploadAssetText}. The token rides in
 * the header, the credential every API call carries, so it reads wherever the
 * page can call the API at all — the desktop app, or a browser viewer.
 * @param {string} convId - Conversation that owns the asset
 * @param {string} sha - The asset id
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<string>} The text
 */
export async function fetchAssetText(convId, sha, signal) {
  if (!convId || !sha) {
    throw new TypeError('convId and sha are required');
  }
  return opsFetch(apiUrl(`/session/conversations/${encodeURIComponent(convId)}/assets/${encodeURIComponent(sha)}`), {},
    { failMessage: 'Failed to load stored text', signal, read: (/** @type {Response} */ res) => res.text() });
}

/**
 * The URL of a program's snapshot.
 * @param {string} convId - Conversation that owns the program
 * @param {string} toolUseId - The program's tool-use id
 * @returns {string} The URL
 */
function programSnapshotUrl(convId, toolUseId) {
  if (!convId || !toolUseId) {
    throw new TypeError('convId and toolUseId are required');
  }
  return apiUrl(`/session/conversations/${encodeURIComponent(convId)}/programs/${encodeURIComponent(toolUseId)}`);
}

/**
 * Keep the snapshot a program tool takes while one of its calls waits on the
 * user, beside its conversation and out of its document, replacing any earlier
 * one. Read back only by a program run again after its engine was lost.
 *
 * The program's approval card waits on this, so it ends when the link to the
 * server dies, as well as on `signal`. It has no clock of its own: a large
 * snapshot a slow disk is still writing is progress, not a hang.
 * @param {string} convId - Conversation that owns the program
 * @param {string} toolUseId - The program's tool-use id
 * @param {unknown} snapshot - Anything JSON can hold
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {{whenLinkDrops?: (onDrop: () => void) => () => void}} [options] - What ends the save besides `signal` (default {@link whenLinkDrops})
 * @returns {Promise<void>}
 * @throws {OpsError} When it is not kept: too large (past 32 MiB), or the
 *   conversation is not this project's. An AbortError when `signal` aborts or
 *   the link drops.
 */
export async function saveProgramSnapshot(convId, toolUseId, snapshot, signal, options = {}) {
  const { whenLinkDrops: watchLink = whenLinkDrops } = options;
  const attempt = new AbortController();
  const giveUp = () => attempt.abort();
  if (signal?.aborted) giveUp();
  signal?.addEventListener('abort', giveUp, { once: true });
  const stopWatching = watchLink(giveUp);
  try {
    await opsFetch(programSnapshotUrl(convId, toolUseId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot)
    }, { failMessage: "Failed to keep the program's snapshot", signal: attempt.signal, read: async () => undefined });
  } finally {
    stopWatching();
    signal?.removeEventListener('abort', giveUp);
  }
}

/**
 * A program's snapshot, if one was kept.
 * @param {string} convId - Conversation that owns the program
 * @param {string} toolUseId - The program's tool-use id
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<unknown|null>} The snapshot, or null when there is none
 */
export async function loadProgramSnapshot(convId, toolUseId, signal) {
  return opsFetch(programSnapshotUrl(convId, toolUseId), {}, {
    failMessage: "Failed to read the program's snapshot", signal, nullIfMissing: true,
    read: (/** @type {Response} */ res) => /** @type {Promise<unknown|null>} */ (res.json())
  });
}

/**
 * Drop a program's snapshot. One that is not there is not an error.
 * @param {string} convId - Conversation that owns the program
 * @param {string} toolUseId - The program's tool-use id
 * @returns {Promise<void>}
 */
export async function deleteProgramSnapshot(convId, toolUseId) {
  await opsFetch(programSnapshotUrl(convId, toolUseId), { method: 'DELETE' },
    { failMessage: "Failed to drop the program's snapshot", read: async () => undefined });
}

/**
 * Write content to a file (creates or overwrites)
 * @param {ReadFileWriteParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level
 *   transport). The backend assembles it into the write op's PathScope so a
 *   user-granted out-of-project root counts as in-scope; combined with the
 *   `outOfRootApproved` param it forms the write defence-in-depth boundary.
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<ReadFileWriteResult>} Write operation result with path and metadata
 */
export async function writeFile(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  if (params.content === undefined || params.content === null) {
    throw new TypeError('content is required');
  }
  if (typeof params.content !== 'string') {
    throw new TypeError('content must be a string');
  }
  return callOp('read-file', 'writeFile', params, signal, allowedPaths, workspaceId);
}

/**
 * Edit file using search-and-replace
 * @param {ReadFileEditParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport; see writeFile)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<ReadFileEditResult>} Edit operation result with file metadata
 * @throws {OpsError} On failure. An old_str that matches nothing throws with
 *   code `SEARCH_NOT_FOUND`, and `detail.path` and `detail.contentHash` (the
 *   file's current bytes).
 */
export async function editFile(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  // Accept old_str or any alias (backend normalizes)
  if (!params.old_str && !params.oldContent && !params.old && !params.pattern && !params.search) {
    throw new TypeError('old_str (or alias: oldContent, old, pattern, search) is required');
  }
  // Accept new_str or any alias (backend normalizes)
  if (params.new_str === undefined && params.newContent === undefined && params.new === undefined && params.replacement === undefined && params.replace === undefined) {
    throw new TypeError('new_str (or alias: newContent, new, replacement, replace) is required');
  }
  return callOp('read-file', 'editFile', params, signal, allowedPaths, workspaceId);
}

/**
 * Edit file by replacing a line range
 * @param {ReadFileEditLinesParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport; see writeFile)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<ReadFileEditLinesResult>} Line edit operation result with file metadata
 */
export async function editFileLines(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  if (params.edits !== undefined) {
    // Batch mode: validate the edits array, skip the single-edit fields.
    if (!Array.isArray(params.edits) || params.edits.length === 0) {
      throw new TypeError('edits must be a non-empty array');
    }
  } else {
    // Single-edit mode: startLine/endLine/newContent are required.
    if (typeof params.startLine !== 'number' || params.startLine < 1) {
      throw new TypeError('startLine must be a positive number');
    }
    if (typeof params.endLine !== 'number' || params.endLine < params.startLine) {
      throw new TypeError('endLine must be a number >= startLine');
    }
    if (params.newContent === undefined || params.newContent === null) {
      throw new TypeError('newContent is required');
    }
  }
  return callOp('read-file', 'editFileLines', params, signal, allowedPaths, workspaceId);
}

/**
 * Get file hash for staleness detection (lightweight, doesn't read full content)
 * @param {{path: string}} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<{path: string, exists: boolean, contentHash?: string, fileModifiedAt?: number}>} File hash and metadata for change detection
 */
export async function fileHash(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('read-file', 'getFileHash', params, signal, allowedPaths, workspaceId);
}

/**
 * Get file/directory metadata without reading content
 * @param {{path: string, userInitiated?: boolean}} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<{path: string, exists: boolean, isFile?: boolean, isDirectory?: boolean, size?: number, modified?: number}>} File/directory metadata
 */
export async function stat(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('read-file', 'stat', params, signal, allowedPaths, workspaceId);
}

/**
 * Create a directory
 * @param {{path: string, recursive?: boolean}} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<{path: string}>} Created directory path
 */
export async function mkdir(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('read-file', 'mkdir', params, signal, allowedPaths, workspaceId);
}

// ============================================================================
// tree Operations
// ============================================================================

/**
 * Get directory tree structure
 * @param {TreeGetTreeParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeGetTreeResult>} Directory tree structure and metadata
 */
export async function getTree(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  // Validate depth if provided
  if (params.depth !== undefined) {
    if (typeof params.depth !== 'number' || params.depth < 1 || params.depth > 5) {
      throw new TypeError('depth must be a number between 1 and 5');
    }
  }
  // Validate fileType if provided
  if (params.fileType !== undefined) {
    if (!['all', 'files', 'dirs'].includes(params.fileType)) {
      throw new TypeError('fileType must be "all", "files", or "dirs"');
    }
  }
  return callOp('tree', 'getTree', params, signal, allowedPaths, workspaceId);
}

/**
 * Expand directory to show contents
 * @param {TreeExpandDirParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeExpandDirResult>} Directory contents with file and folder items
 */
export async function expandDirectory(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('tree', 'expandDirectory', params, signal, allowedPaths, workspaceId);
}

/**
 * Parameters for the directorySize operation
 * @typedef {object} TreeDirectorySizeParams
 * @property {string} path - The directory to measure
 * @property {boolean} [userInitiated] - The user named it, so it may be outside the project
 */

/**
 * Result from the directorySize operation
 * @typedef {object} TreeDirectorySizeResult
 * @property {string} path - The path asked for
 * @property {number} bytes - Bytes in every regular file under it
 * @property {number} files - Regular files under it
 * @property {number} dirs - Folders under it, not counting itself
 * @property {boolean} truncated - The walk stopped at its entry limit, so the totals are a lower bound
 * @property {boolean} partial - Something in it could not be read, so the totals are a lower bound
 */

/**
 * Total what a directory holds: every file under it, hidden and ignored ones
 * included, without following symlinks. Walks the whole tree, so it takes as
 * long as the tree is big; abort the signal to stop it.
 * @param {TreeDirectorySizeParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeDirectorySizeResult>} The totals
 */
export async function directorySize(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'path');
  return callOp('tree', 'directorySize', params, signal, allowedPaths, workspaceId);
}

/**
 * Parameters for glob operation
 * @typedef {object} TreeGlobParams
 * @property {string} pattern - Glob pattern (e.g., "src/*.js" or deep patterns)
 * @property {string} [path] - Directory to search in (default: project root)
 * @property {boolean} [noIgnore] - Include files ignored by .gitignore (default false)
 */

/**
 * Result from glob operation
 * @typedef {object} TreeGlobResult
 * @property {string[]} files - Matching file paths sorted by modification time
 * @property {string} pattern - Pattern that was used
 * @property {string} path - Search path used
 * @property {number} count - Number of files found
 * @property {boolean} truncated - Whether results were truncated
 */

/**
 * Find files matching a glob pattern
 * @param {TreeGlobParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeGlobResult>} Matching files sorted by modification time
 */
export async function glob(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'pattern');
  return callOp('tree', 'glob', params, signal, allowedPaths, workspaceId);
}

/**
 * Parameters for the copy operation
 * @typedef {object} TreeCopyParams
 * @property {string} [from] - The tree to copy, relative to the root; omit it to only delete
 * @property {string} to - Where to put it
 * @property {boolean} [respectIgnore] - Leave out what .gitignore leaves out (default true)
 * @property {string[]} [paths] - Copy only these, relative to `from` (default: all of it)
 * @property {string[]} [delete] - Remove these from `to` first, relative to `to`
 */

/**
 * Result from the copy operation
 * @typedef {object} TreeCopyResult
 * @property {number} copied - Files written
 * @property {number} deleted - Paths removed first
 * @property {number} skipped - Symlinks the platform refused to recreate
 * @property {number} bytes - Bytes written
 */

/**
 * Copy one tree onto another, and remove what it is told to remove first.
 *
 * A call with no `from` is a removal — the inverse of a copy, so that whatever
 * built a tree can unbuild it without reaching for a shell.
 *
 * Both ends are contained within the root, and the ignore rules are the ones
 * every other surface uses — read from `.gitignore` directly, so they hold on a
 * machine with no git at all. A destination inside the source is skipped rather
 * than descended into, which is what makes a copy into `.juggler/…` finite.
 * @param {TreeCopyParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeCopyResult>} What was copied
 */
export async function copyTree(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'to');
  return callOp('tree', 'copy', params, signal, allowedPaths, workspaceId);
}

/**
 * Parameters for the compare operation
 * @typedef {object} TreeCompareParams
 * @property {string} left - One tree
 * @property {string} right - The other
 * @property {boolean} [respectIgnore] - Leave out what .gitignore leaves out (default true)
 */

/**
 * Result from the compare operation
 * @typedef {object} TreeCompareResult
 * @property {string[]} changed - Paths both hold and disagree about
 * @property {string[]} added - Paths only the right-hand tree holds
 * @property {string[]} removed - Paths only the left-hand tree holds
 * @property {boolean} truncated - Whether the lists were cut short
 */

/**
 * Say how two trees differ, by path.
 *
 * Same size and same modification time counts as unchanged, so comparing a tree
 * against a copy of it reads almost nothing; everything else is compared byte by
 * byte.
 * @param {TreeCompareParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<TreeCompareResult>} What differs
 */
export async function compareTrees(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  if (!params.left || !params.right) {
    throw new TypeError('left and right are required');
  }
  return callOp('tree', 'compare', params, signal, allowedPaths, workspaceId);
}

// ============================================================================
// grep Operations
// ============================================================================

/**
 * The most matches one grep returns (the op's hard cap, search_ops.go).
 * @type {number}
 */
const GREP_MAX_RESULTS = 1000;

/**
 * Search for pattern in files
 * @param {GrepSearchParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<GrepSearchResult>} Search results with matching files and lines
 */
export async function grep(params, signal, allowedPaths, workspaceId) {
  [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  requireParam(params, 'pattern');
  // A number over the cap asks for "as many as you will give", so it gets the
  // cap, as the op itself would (search_ops.go); the result's `truncated` says
  // when that cut anything off. Anything else is a caller's mistake.
  if (params.maxResults !== undefined) {
    if (typeof params.maxResults !== 'number' || Number.isNaN(params.maxResults) || params.maxResults < 1) {
      throw new TypeError(`maxResults must be a number from 1 to ${GREP_MAX_RESULTS}`);
    }
    if (params.maxResults > GREP_MAX_RESULTS) params = { ...params, maxResults: GREP_MAX_RESULTS };
  }
  return callOp('grep', 'grep', params, signal, allowedPaths, workspaceId);
}

/**
 * Find symbol definition (function, class, etc.)
 * @param {GrepFindSymbolParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @param {string[]} [allowedPaths] - Standing allowed-paths grant (top-level transport)
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<GrepFindSymbolResult>} Symbol definitions found across files
 */
export async function findSymbol(params, signal, allowedPaths, workspaceId) {
  // (params, signal, workspaceId), which carried no grant, is honoured too, so
  // a string in the grant's place is the workspace unless a grant sits in the
  // signal's — the signal-less order rootedArgs reads.
  if (Array.isArray(signal)) [signal, allowedPaths, workspaceId] = rootedArgs(signal, allowedPaths, workspaceId);
  else if (typeof allowedPaths === 'string') [allowedPaths, workspaceId] = [undefined, allowedPaths];
  requireParam(params, 'symbol');
  return callOp('grep', 'findSymbol', params, signal, allowedPaths, workspaceId);
}

// ============================================================================
// python (shell) Operations
// ============================================================================

/**
 * Execute shell command
 * @param {ShellExecuteParams} params
 * @param {AbortSignal} [signal] - Abort signal. Aborting it cancels the server's
 *   request context, and the backend kills the command's whole process group
 *   from there (`ops/shell_exec.go`, `killProcessGroup`) — so a caller that
 *   gives up on a long build stops the build, rather than stopping only its own
 *   waiting for it. Without one a command runs to completion whatever the
 *   caller does, which is indistinguishable from cancelling right up until the
 *   moment it writes something.
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp).
 *   This is the command's working directory as well as its containment boundary:
 *   the scope's root is what `ops.validateCwd` measures a requested cwd against.
 *   A shell takes no allowed-paths grant: its cwd is confined to that root.
 * @returns {Promise<ShellExecuteResult>} Command execution result with stdout, stderr, and exit code
 */
export async function shell(params, signal, workspaceId) {
  // (params, workspaceId, signal) is honoured too: a string never fills the
  // signal's place, nor an object the workspace's.
  if (typeof signal === 'string' || (typeof workspaceId === 'object' && workspaceId !== null)) {
    [signal, workspaceId] = [/** @type {any} */ (workspaceId), /** @type {any} */ (signal)];
  }
  // Must have either command or code
  if (!params.command && !params.code) {
    throw new TypeError('command or code is required');
  }
  // Validate command if provided
  if (params.command) {
    if (typeof params.command !== 'string') {
      throw new TypeError('command must be a string');
    }
    if (params.command.length > 10000) {
      throw new TypeError('command must be less than 10000 characters');
    }
  }
  // Validate code if provided
  if (params.code) {
    if (typeof params.code !== 'string') {
      throw new TypeError('code must be a string');
    }
  }
  // Validate timeout if provided
  if (params.timeout !== undefined) {
    if (typeof params.timeout !== 'number' || params.timeout < 0 || params.timeout > MAX_EXEC_TIMEOUT_MS) {
      throw new TypeError(`timeout must be a number between 0 and ${MAX_EXEC_TIMEOUT_MS}`);
    }
  }
  // This op carries its own server-side budget, and at the ceiling that budget
  // equals the request backstop. Derive the deadline from it plus headroom so
  // the server's "python timeout (exceeded …)" — which names the code and its
  // budget — always wins, and the backstop only ever catches a request that
  // never came back at all.
  const budget = params.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
  return callOp('python', 'execute', params, signal, undefined, workspaceId, budget + OP_CALL_TIMEOUT_GRACE_MS);
}

// ============================================================================
// Background Shell Operations (TaskOutput/KillShell)
// ============================================================================

/**
 * Parameters for starting a background shell
 * @typedef {object} ShellStartBackgroundParams
 * @property {string} command - The command to execute
 * @property {number} [timeout] - Optional timeout in milliseconds (max 1200000).
 *   Pass -1 for no deadline at all: the task then runs until {@link shellKill}
 *   stops it or the server goes away, which is what a long-lived local server —
 *   a dev server, a patch host an extension embeds — needs. Do not pass 0
 *   meaning "forever": 0 is a real duration and the task dies immediately.
 * @property {string} [label] - What a person is shown for the task — in the
 *   Tasks pin, and in the prompt a quit that would stop it puts up — e.g.
 *   `'808 Cmajor patch server'`. Without one, the command's first line.
 * @property {'held'|'viewed'} [lifetime] - What the running task holds up.
 *   `'held'` (the default): it keeps its project's session alive with nobody
 *   viewing it, and a quit asks before stopping it — right for anything a person
 *   started and expects to finish. `'viewed'`: it holds nothing up, running only
 *   while its project is viewed and stopped, unasked, when the session ends —
 *   right for a process that exists to feed something on screen, such as a pin's
 *   server, provided its starter starts it again when next mounted.
 * @property {string} [pinId] - The pin the task belongs to, for a pin that
 *   stops it when removed. Removing that pin asks first while a held task of
 *   its is running, and the Tasks pin reveals the pin for it.
 * @property {string} [convId] - Conversation ID for tracking ownership
 * @property {string} [threadId] - Thread within the conversation that started it ('' or absent is the root thread)
 * @property {string} [toolUseId] - Tool use ID for frontend correlation
 */

/**
 * Result from starting a background shell
 * @typedef {object} ShellStartBackgroundResult
 * @property {string} task_id - The task ID for tracking
 * @property {string} command - The command being executed
 * @property {string} status - Initial status ("running")
 */

/**
 * Start a command in the background
 *
 * Deliberately takes no `AbortSignal`, unlike {@link shell}. A background
 * shell owns its own cancellation (`shell.cancel`, `ops/shell_registry.go`) and
 * is meant to outlive the request that started it, so aborting that request
 * would abandon the reply without stopping the process — leaving a task running
 * that the caller no longer has the id of. Stopping one is `stop(taskId)`, which
 * is also what a provider pushes onto its compensation stack after starting one.
 * @param {ShellStartBackgroundParams} params
 * @param {string} [workspaceId] - Where to run it (top-level transport; see callOp)
 * @returns {Promise<ShellStartBackgroundResult>} Background task info
 */
export async function shellBackground(params, workspaceId) {
  requireParam(params, 'command');
  return callOp('shell', 'startBackground', params, undefined, undefined, workspaceId);
}

/**
 * Parameters for getting task output
 * @typedef {object} ShellGetOutputParams
 * @property {string} taskId - The task ID to get output from
 * @property {string} [convId] - The conversation the task belongs to. When given,
 *   the server refuses an id belonging to a different conversation; the project the
 *   task was started in is always checked whether this is given or not.
 * @property {number} [waitMs] - {@link shellOutputDelta} only: wait up to this
 *   long (capped at {@link TASK_OUTPUT_MAX_WAIT_MS}) for a running task to end
 *   before answering. Absent or 0 answers at once.
 */

/**
 * Result from getting task output
 * @typedef {object} ShellGetOutputResult
 * @property {string} task_id - The task ID
 * @property {string} status - Task status: "running" | "completed" | "failed" | "not_found"
 * @property {string} [output] - Task output (stdout + stderr)
 * @property {number} [exitCode] - Exit code if completed
 * @property {string} [error] - Error message if failed
 */

/**
 * Get output from a background task
 * @param {ShellGetOutputParams} params
 * @returns {Promise<ShellGetOutputResult>} Task output result
 */
export async function shellOutput(params) {
  requireParam(params, 'taskId', 'task_id');
  return callOp('shell', 'getOutput', params);
}

/**
 * Get NEW output from a background task since the previous getOutputDelta call
 * for the same task (BashOutput semantics). Advances a per-task read cursor, so
 * repeated polling returns only unseen output — never the whole accumulated log
 * again. Used by the TaskOutput tool; the cumulative {@link shellOutput} is
 * left for consumers (the Monitor live-output panel) that keep their own cursor.
 * With `waitMs` it first waits for a running task to end, for at most that long.
 * @param {ShellGetOutputParams} params
 * @param {AbortSignal} [signal] - Ends a wait early, on the server too
 * @returns {Promise<ShellGetOutputResult & {outputIsNew?: boolean}>} Delta output result
 */
export async function shellOutputDelta(params, signal) {
  requireParam(params, 'taskId', 'task_id');
  // The longest wait (TASK_OUTPUT_MAX_WAIT_MS) sits well inside the request
  // backstop, so a waiting read is never given up on as lost.
  return callOp('shell', 'getOutputDelta', params, signal);
}

/**
 * Parameters for killing a shell
 * @typedef {object} ShellKillParams
 * @property {string} shellId - The shell ID to kill
 * @property {string} [convId] - The conversation the task belongs to. When given,
 *   the server refuses an id belonging to a different conversation; the project the
 *   task was started in is always checked whether this is given or not.
 */

/**
 * Result from killing a shell
 * @typedef {object} ShellKillResult
 * @property {string} shell_id - The shell ID
 * @property {boolean} killed - Whether the shell was successfully killed
 * @property {string} [error] - Error message if kill failed
 */

/**
 * Kill a background shell process
 * @param {ShellKillParams} params
 * @returns {Promise<ShellKillResult>} Kill result
 */
export async function shellKill(params) {
  requireParam(params, 'shellId', 'shell_id');
  return callOp('shell', 'kill', params);
}

/**
 * Parameters for a task liveness probe
 * @typedef {object} ShellTaskStatusParams
 * @property {string} convId - The conversation whose tasks these are. Required:
 *   there is no way to ask what tasks exist, only whether these ones are alive.
 * @property {string[]} taskIds - The task IDs to ask about
 */

/**
 * One task's liveness
 * @typedef {object} ShellTaskLiveness
 * @property {string} task_id - The task ID that was asked about
 * @property {string} status - "running" | "completed" | "failed" | "not_found"
 * @property {boolean} running - Whether it is still running
 */

/**
 * Ask which of these tasks, all one conversation's, are still running.
 *
 * It answers only about ids the caller already holds, and carries no output,
 * command or exit code. A task belonging to another conversation or another
 * project answers exactly as an unknown id does. For everything running in the
 * session, ask {@link shellListProcesses}.
 * @param {ShellTaskStatusParams} params
 * @returns {Promise<{tasks: ShellTaskLiveness[]}>} One answer per requested ID
 */
export async function shellStatus(params) {
  requireParam(params, 'convId', 'conv_id');
  return callOp('shell', 'taskStatus', params);
}

/**
 * One shell process running in the session — the server's ops.ProcessInfo.
 * @typedef {object} ProcessInfo
 * @property {string} id - Inventory id: a background task's task_id, or a foreground command's own
 * @property {'background'|'foreground'|'python'|'terminal'} kind - How it was started;
 *   'terminal' is a command typed into a Terminal pin's shell
 * @property {string} command - The command line (for python, its first line)
 * @property {string} [convId] - Conversation that started it
 * @property {string} [threadId] - Thread within that conversation; absent is the root thread
 * @property {string} [toolUseId] - Tool call that started it
 * @property {number} startedAt - Unix milliseconds
 * @property {string} [label] - What its starter called it (a background task's `label`)
 * @property {'held'|'viewed'} [lifetime] - What it holds up, for a process that
 *   outlives the call that started it (see ShellStartBackgroundParams); absent
 *   for one a tool call waits on
 * @property {string} [pinId] - The pin it belongs to, whose removal stops it
 */

/**
 * Every shell process running for any conversation in this project. The
 * `processes-changed` socket frame carries the same list whenever it changes;
 * this is how a viewer that has seen no frame yet catches up.
 * @returns {Promise<{processes: ProcessInfo[]}>} Oldest first
 */
export async function shellListProcesses() {
  return callOp('shell', 'listProcesses', {});
}

/**
 * The TCP ports each background task in this project listens on where a
 * connection to the server's loopback reaches them, read from the system when
 * asked (on macOS and Linux; Windows answers none). Nothing pushes them: a port
 * opens some time after its task is listed.
 * @returns {Promise<{ports: Record<string, number[]>}>} By task id, each
 *   ascending; a task listening on nothing is absent
 */
export async function shellListeningPorts() {
  return callOp('shell', 'listeningPorts', {});
}

/**
 * Stop one process: a listed one by its inventory id, or the one a tool call
 * started by its conversation, thread and tool-use id. A background task is
 * killed as {@link shellKill} kills it; a foreground command ends "Killed by
 * user". A tool call is shown running before its process is listed, so a stop
 * by tool call with nothing listed yet is held, and the process is stopped as
 * it is listed.
 * @param {{id: string} | {convId: string, threadId?: string, toolUseId: string}} params
 * @returns {Promise<{id?: string, stopped: boolean, pending?: boolean}>} stopped is false for an
 *   unknown or finished id; pending is true when a tool call's stop is held for its process
 */
export async function shellStopProcess(params) {
  requireParam(params, 'id' in params ? 'id' : 'toolUseId');
  return callOp('shell', 'stopProcess', params);
}

// ============================================================================
// HTTP Operations
// ============================================================================

/**
 * Parameters for a generic server-side HTTP request.
 * @typedef {object} HTTPRequestParams
 * @property {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'} [method] - HTTP method (default GET)
 * @property {string} url - Absolute HTTP or HTTPS URL
 * @property {Record<string, string>} [headers] - Request headers
 * @property {string} [body] - Request body
 * @property {number} [timeoutMs] - Timeout in milliseconds (default 30000, max 120000)
 * @property {boolean} [followRedirects] - Follow redirects (default true)
 * @property {boolean} [allowPrivateHosts] - Permit private, loopback, and link-local targets (default false)
 */

/**
 * Result from a generic server-side HTTP request.
 * @typedef {object} HTTPRequestResult
 * @property {number} status - HTTP status code
 * @property {string} statusText - Standard HTTP status text
 * @property {Record<string, string>} headers - Response headers
 * @property {string} body - Response body, capped at 4 MiB
 * @property {boolean} truncated - Whether the response exceeded the body cap
 */

/**
 * Make a generic server-side HTTP request.
 * @param {HTTPRequestParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<HTTPRequestResult>} HTTP response
 */
export async function httpRequest(params, signal) {
  requireParam(params, 'url');
  return callOp('http', 'request', params, signal);
}

// ============================================================================
// WebFetch Operations
// ============================================================================

/**
 * Parameters for web fetch operation
 * @typedef {object} WebFetchParams
 * @property {string} url - The URL to fetch content from
 * @property {string} [prompt] - What to extract from the page. Optional: when
 *   omitted, the op returns the raw page content (the server treats prompt as
 *   optional). The web-fetch context item delegates to a sub-agent only when a
 *   prompt is present.
 */

/**
 * Result from web fetch operation
 * @typedef {object} WebFetchResult
 * @property {string} url - The URL that was fetched
 * @property {string} content - The extracted content (HTML converted to markdown)
 * @property {string} prompt - The prompt that was used
 * @property {boolean} cached - Whether the result was from cache
 * @property {boolean} [truncated] - Whether content was truncated
 * @property {boolean} [redirect] - Whether a redirect was detected
 * @property {string} [redirect_url] - The redirect URL if redirect is true
 * @property {string} [error] - Error message if redirect or failure
 */

/**
 * Fetch content from a URL and convert to markdown
 * @param {WebFetchParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<WebFetchResult>} Fetched content
 */
export async function webFetch(params, signal) {
  requireParam(params, 'url');
  // prompt is optional: without it the op returns the raw page content.
  return callOp('webfetch', 'fetch', params, signal);
}

// ============================================================================
// WebSearch Operations
// ============================================================================

/**
 * Parameters for web search operation (backend CORS proxy)
 * @typedef {object} WebSearchParams
 * @property {string} url - The URL to fetch. Must be an absolute http/https URL
 *   on a public host; private, loopback and link-local targets are refused.
 * @property {string} [method] - HTTP method (GET or POST; nothing else)
 * @property {Record<string, string>} [form_data] - Form data for POST requests
 */

/**
 * Response from web search CORS proxy
 * @typedef {object} WebSearchProxyResponse
 * @property {string} url - The URL that was fetched
 * @property {string} content - Raw response content (HTML or JSON)
 * @property {number} status - HTTP status code
 * @property {boolean} [blocked] - The engine refused the request (202, 403 or
 *   429 — how a throttled client is turned away); worth retrying after a wait
 * @property {boolean} truncated - Whether the body was cut at the size cap
 */

/**
 * Search the web via backend CORS proxy
 * Backend fetches the URL and returns raw content for frontend to parse
 * @param {WebSearchParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<WebSearchProxyResponse>} Raw response from backend proxy
 */
export async function webSearch(params, signal) {
  requireParam(params, 'url');
  return callOp('websearch', 'search', params, signal);
}

// ============================================================================
// LLM Operations
// ============================================================================

/**
 * Parameters for an out-of-band text generation.
 * @typedef {object} GenerateTextParams
 * @property {string} prompt - The user content for the single-turn completion.
 * @property {string} [system] - Optional system prompt.
 * @property {('cheap'|'default'|{provider: string, model: string, thinking?: string})} [model]
 *   Which model to use. "cheap" (default) uses the resolved cheap model,
 *   "default" the default model, or an explicit {provider, model} pair.
 * @property {number} [maxTokens] - Output cap (server-clamped to a ceiling).
 * @property {number} [timeoutMs] - Wall-clock bound on the call. Omitted leaves
 *   the server's own default; a supplied value is clamped into a sane band. Ask
 *   for less when a late answer is worth nothing (the out-of-band pool is a few
 *   slots wide and shared, so a patient call is one another task cannot have).
 */

/**
 * Token accounting for a generateText call.
 * @typedef {object} GenerateTextUsage
 * @property {number} inputTokens - Total prompt tokens sent.
 * @property {number} outputTokens - Tokens generated.
 * @property {number} cachedTokens - Prompt tokens served from cache.
 */

/**
 * Result of an out-of-band text generation.
 * @typedef {object} GenerateTextResult
 * @property {string} text - The generated text (trimmed).
 * @property {GenerateTextUsage} usage - Token accounting.
 * @property {boolean} [truncated] - The output cap ended the text before the model did.
 */

/**
 * Generate a short piece of text out-of-band — a single bounded LLM turn with
 * no tools, no conversation, and no persistence. Backed by /api/llm/complete
 * (see server/quick_complete.go): output is capped, wall-clock bounded, and
 * server-side concurrency-limited. Intended for micro-tasks (titles, labels,
 * one-line summaries), not for driving a conversation.
 *
 * A failure throws an `OpsError` carrying the HTTP status, and the status is
 * what to classify on: 429 the shared pool was momentarily saturated, 504 the
 * bound elapsed before the model answered, 400 the request or model was wrong,
 * 502 anything else. The first two are worth another attempt; the rest want a
 * human. Don't match on the message — it is prose, and it changes.
 * @param {GenerateTextParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<GenerateTextResult>} The generated text and usage
 */
export async function generateText(params, signal) {
  if (!params || !params.prompt) {
    throw new TypeError('prompt is required');
  }

  const body = {
    prompt: params.prompt,
    system: params.system,
    // Default to the cheap model when the caller doesn't specify one.
    model: params.model ?? 'cheap',
    maxTokens: params.maxTokens,
    timeoutMs: params.timeoutMs
  };

  return opsFetch(apiUrl('/llm/complete'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }, { failMessage: 'Failed to generate text', detailOnly: true, signal, read: (/** @type {Response} */ res) => /** @type {Promise<GenerateTextResult>} */ (res.json()) });
}

/**
 * What an agent's model request resolved to: the model, or the refusal to give
 * the agent instead. The refusal is English written for the model that asked.
 * @typedef {object} AgentModelResolution
 * @property {import('../model/model-config.js').ConcreteModelConfig} [model] - The model, when it resolved.
 * @property {string} [fallback] - With a model that only stands in for what was asked, the sentence that says so, written for the model that asked ("no advanced model available, staying on …").
 * @property {string} [refusal] - Why not, when it did not.
 * @property {string[]} [candidates] - With a refusal for a name that matched several models: the "provider/id" pairs it could have meant.
 */

/**
 * Resolve the model an agent asked something it starts to run on: a tier
 * ("cheap", "standard", "advanced", "default") or a model the user named, for
 * an agent running on `caller`. Backed by POST /api/models/resolve, which
 * applies the user's setting for how far agents may choose.
 * @param {string} spec - What the agent passed.
 * @param {import('../model/model-config.js').ModelConfigShape} caller - The model the asking thread runs on.
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<AgentModelResolution>} The model or the refusal
 */
export function resolveAgentModel(spec, caller, signal) {
  return resolveModel(spec, caller, false, signal);
}

/**
 * Resolve a model the user wrote themselves — a user command's `model:` — the
 * way resolveAgentModel does, but as the user's own choice: the rule for how
 * far agents may choose does not apply. Internal to the app; the SDK exports
 * only resolveAgentModel.
 * @param {string} spec - What the user wrote.
 * @param {import('../model/model-config.js').ModelConfigShape} caller - The model of the thread it runs from.
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<AgentModelResolution>} The model or the refusal
 */
export function resolveUserModel(spec, caller, signal) {
  return resolveModel(spec, caller, true, signal);
}

/**
 * POST /api/models/resolve, for resolveAgentModel and resolveUserModel.
 * @param {string} spec
 * @param {import('../model/model-config.js').ModelConfigShape} caller
 * @param {boolean} forUser - Whether the spec is the user's own.
 * @param {AbortSignal} [signal]
 * @returns {Promise<AgentModelResolution>} The model or the refusal
 */
async function resolveModel(spec, caller, forUser, signal) {
  const answer = /** @type {{refusal?: string, candidates?: string[], provider?: string, model?: string, thinking?: string, serviceTier?: string, fallback?: string}} */ (
    await opsFetch(apiUrl('/models/resolve'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec, caller: caller || {}, ...(forUser ? { forUser: true } : {}) })
    }, { failMessage: 'Failed to resolve the model', detailOnly: true, signal, read: (/** @type {Response} */ res) => res.json() }));
  if (answer.refusal) {
    return { refusal: answer.refusal, ...(answer.candidates?.length ? { candidates: answer.candidates } : {}) };
  }
  // The dials are carried only when set: their absence is the model's default
  // level and standard serving.
  /** @type {import('../model/model-config.js').ConcreteModelConfig} */
  const model = { provider: answer.provider || '', model: answer.model || '' };
  if (answer.thinking) model.thinking = answer.thinking;
  if (answer.serviceTier) model.serviceTier = answer.serviceTier;
  return answer.fallback ? { model, fallback: answer.fallback } : { model };
}

/**
 * One option of a choice question, or one level of a score question.
 * @typedef {object} DecisionOption
 * @property {string} [name] - Identifies a choice option in the answer. A score level has no name: its position in the list is its score, counting from zero.
 * @property {string} [description] - What the option means. Required for a score level; a choice option may leave it out and be understood from its name.
 */

/**
 * One question asked of a decision model.
 * @typedef {object} DecisionQuestion
 * @property {string} id - Names the question in the answers; chosen by the caller and never shown to the model.
 * @property {('yes-no'|'choice'|'score')} kind - The form of answer wanted: a probability, a pick from `options`, or a position on the ordered `options` scale.
 * @property {string} instructions - The question itself: the statement a yes-no question evaluates, or what a choice or score question decides.
 * @property {DecisionOption[]} [options] - The choices (1 to 255) or ordered score levels (2 to 10). A yes-no question has none.
 */

/**
 * Parameters for an out-of-band decision.
 * @typedef {object} DecideParams
 * @property {string} state - The text every question is asked about.
 * @property {DecisionQuestion[]} questions - At least one; all are answered about the same `state` in one call.
 * @property {('decision'|{provider: string, model: string})} [model]
 *   Which model to use. "decision" (default) uses the decision model chosen in
 *   Settings; an explicit {provider, model} pair names a decision model directly.
 * @property {number} [timeoutMs] - Wall-clock bound on the call, clamped into a
 *   sane band like generateText's.
 */

/**
 * A decision model's reply to one question. Which fields are set follows `kind`.
 * @typedef {object} DecisionAnswer
 * @property {('yes-no'|'choice'|'score')} kind - The form of this answer, matching its question's.
 * @property {number} [probability] - Chance the statement holds, 0 to 1 (yes-no).
 * @property {string} [choice] - The option picked (choice).
 * @property {number} [score] - Probability-weighted position on the scale (score).
 * @property {number} [confidence] - How settled the model is, 0 to 1 (choice, score).
 * @property {Record<string, number>} [probabilities] - Probability of each option, keyed by option name (choice) or level position (score).
 */

/**
 * Result of an out-of-band decision.
 * @typedef {object} DecideResult
 * @property {Record<string, DecisionAnswer>} answers - One answer per question, keyed by question id.
 * @property {{inputTokens: number, outputTokens: number}} usage - Token accounting.
 */

/**
 * Ask a decision model questions about some text — one bounded call that
 * answers with probabilities and picks instead of writing text. Backed by
 * /api/llm/decide (see server/quick_decide.go) and run in the same capped,
 * bounded, concurrency-limited pool as {@link generateText}. Use it where a
 * verdict would otherwise be parsed out of generated text.
 *
 * A failure throws an `OpsError` carrying the HTTP status, and the status is
 * what to classify on, as for generateText: 429 the shared pool was saturated,
 * 504 the bound elapsed (both worth another attempt), 400 the request or the
 * model was wrong, 502 anything else. One status is specific to this call: 409
 * means there is no decision model to ask — the user has chosen none, or the one
 * they chose cannot serve right now. A caller that can do without one (a task
 * that may run on the cheap model instead) treats it as "fall back", not as a
 * failure.
 * @param {DecideParams} params
 * @param {AbortSignal} [signal] - Abort signal for cancellation
 * @returns {Promise<DecideResult>} One answer per question, and token usage
 */
export async function decide(params, signal) {
  if (!params || !params.state) {
    throw new TypeError('state is required');
  }
  if (!Array.isArray(params.questions) || params.questions.length === 0) {
    throw new TypeError('questions is required');
  }

  const body = {
    state: params.state,
    questions: params.questions,
    // Default to the chosen decision model when the caller doesn't specify one.
    model: params.model ?? 'decision',
    timeoutMs: params.timeoutMs
  };

  return opsFetch(apiUrl('/llm/decide'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }, { failMessage: 'Failed to get a decision', detailOnly: true, signal, read: (/** @type {Response} */ res) => /** @type {Promise<DecideResult>} */ (res.json()) });
}

// ============================================================================
// OS Integration Operations
// ============================================================================

/**
 * Result of an OS open/reveal launch. A launch the OS refused rejects instead.
 * @typedef {object} OSLaunchResult
 * @property {boolean} opened - True only when the launcher confirmed it took the path.
 * @property {'opened'|'handed-off'} outcome - 'handed-off' when the launcher took
 *   the path but says nothing more (Windows, or a Linux launcher still running).
 * @property {boolean} reveal - True for a reveal-in-file-manager launch.
 * @property {string} path - The resolved absolute path that was acted on.
 */

/**
 * Open a path with the host OS's default handler (like double-clicking it).
 * @param {{path: string}} params - The file or directory path to open.
 * @returns {Promise<OSLaunchResult>} Launch result.
 */
export async function openPath(params) {
  requireParam(params, 'path');
  return callOp('os', 'open', params);
}

/**
 * Reveal a path in the host OS file manager (Finder / Explorer / file browser).
 * @param {{path: string}} params - The file or directory path to reveal.
 * @returns {Promise<OSLaunchResult>} Launch result.
 */
export async function revealPath(params) {
  requireParam(params, 'path');
  return callOp('os', 'reveal', params);
}

// ============================================================================
// Machine Operations
// ============================================================================

/**
 * Read what the server's machine is and how busy it is.
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('juggler/services').MachineStatus>} One reading.
 */
export async function machineStatus(signal) {
  return callOp('machine', 'status', {}, signal);
}

// ============================================================================
// Web Preview Operations
// ============================================================================

/**
 * A port on the server's machine, opened for previewing.
 * @typedef {object} PreviewStatus
 * @property {boolean} listening - Something answered on the port when it was opened.
 * @property {string} url - The server-relative URL its pages are served at,
 *   through this server, ending in a slash: a page a remote viewer can frame.
 * @property {boolean} keep - The app there is served below the preview prefix
 *   (it was started with `$JUGGLER_PREVIEW_PREFIX/<port>/` as its base), so a
 *   direct URL to the port carries that path too.
 * @property {string} prefix - `$JUGGLER_PREVIEW_PREFIX` as the server's shell
 *   commands have it.
 */

/**
 * Open a loopback port on the server's machine for previewing through this
 * server, and ask whether anything is listening there. Opening an open port
 * again only asks again.
 * @param {number} port - The TCP port.
 * @param {AbortSignal} [signal] - Abort signal.
 * @returns {Promise<PreviewStatus>} What the server found.
 */
export async function previewOpen(port, signal) {
  const response = await fetch(apiUrl(`/session/preview/${encodeURIComponent(String(port))}`), {
    method: 'POST',
    headers: withApiToken({}),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Could not open port ${port} for previewing (HTTP ${response.status})`);
  }
  const body = await response.json();
  return {
    listening: body?.listening === true,
    url: `${basePath()}/${String(body?.path || '')}`,
    keep: body?.keep === true,
    prefix: typeof body?.prefix === 'string' ? body.prefix : '',
  };
}

/**
 * Close a port opened by {@link previewOpen}: the server stops forwarding to
 * it. Closing one that is not open does nothing.
 * @param {number} port - The TCP port.
 * @returns {Promise<void>} Resolves once the server has closed it.
 */
export async function previewClose(port) {
  const response = await fetch(apiUrl(`/session/preview/${encodeURIComponent(String(port))}`), {
    method: 'DELETE',
    headers: withApiToken({}),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Could not close port ${port} (HTTP ${response.status})`);
  }
}

// ============================================================================
// Project Environment Operations
// ============================================================================

/**
 * One of the three files shell commands take variables from.
 * @typedef {object} ProjectEnvFile
 * @property {'user'|'project'|'local'} scope - Which file.
 * @property {string} path - Where it lives.
 * @property {boolean} exists - Whether it is there.
 * @property {Record<string, string>} env - Its variables, applied or not.
 * @property {string} [error] - Why it was skipped whole, when it was.
 * @property {boolean} approved - False only for a project file awaiting approval.
 */

/**
 * The variables shell commands get, and where each came from.
 * @typedef {object} ProjectEnvState
 * @property {Record<string, string>} env - The merged variables in effect.
 * @property {Record<string, 'user'|'project'|'local'>} sources - The file each came from.
 * @property {ProjectEnvFile[]} files - Every file, in merge order (user, project, local).
 * @property {boolean} pending - The project file holds variables not yet approved.
 */

/**
 * Read the environment variables shell commands get in this project.
 * @param {AbortSignal} [signal]
 * @returns {Promise<ProjectEnvState>} The files and their merged result.
 */
export async function projectEnvGet(signal) {
  return callOp('projectEnv', 'get', {}, signal);
}

/**
 * Approve the project's .juggler/env.json as it stands now. Until then, and
 * after any change to it, none of its variables apply.
 * @param {AbortSignal} [signal]
 * @returns {Promise<ProjectEnvState>} The state after approval.
 */
export async function projectEnvApprove(signal) {
  return callOp('projectEnv', 'approve', {}, signal);
}

/**
 * Replace one file's variables. An empty env removes the file. A project file
 * written here is approved as written.
 * @param {{scope: 'user'|'project'|'local', env: Record<string, string>}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<ProjectEnvState>} The state after the write.
 */
export async function projectEnvSet(params, signal) {
  requireParam(params, 'scope');
  return callOp('projectEnv', 'set', params, signal);
}

/**
 * Ask for the project's folder to be moved to `path`: absolute, or a bare
 * name for a folder beside the current one. The move is made once nothing
 * holds the session — every conversation idle, no approval waiting — by the
 * machine server, which retires this session and opens one where the project
 * went. Resolves as soon as the move is scheduled, with where it will be.
 * @param {{path: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{project: string, link: string}>} The project's new folder and link.
 */
export async function projectRelocate(params, signal) {
  requireParam(params, 'path');
  return callOp('project', 'relocate', params, signal);
}

// ============================================================================
// MCP (Model Context Protocol) Operations
// ============================================================================

/**
 * A tool discovered on an MCP server, flattened for the engine.
 * @typedef {object} McpToolInfo
 * @property {string} server - Owning server name
 * @property {string} name - Raw MCP tool name
 * @property {string} title - Display title (falls back to name)
 * @property {string} description - Server-provided description
 * @property {object} inputSchema - JSON Schema for the tool's arguments
 * @property {boolean} readOnly - annotations.readOnlyHint
 * @property {boolean} destructive - annotations.destructiveHint (when !readOnly)
 * @property {number} schemaTokens - ~chars/4 estimate of the whole definition the model is sent
 * @property {boolean} [autoApprove] - The server is pre-approved in the global MCP config
 */

/**
 * Status of one configured MCP server.
 * @typedef {object} McpServerStatus
 * @property {string} name - Configured server name
 * @property {'stopped'|'starting'|'running'|'failed'|'untrusted'|'unauthorized'} status - Live lifecycle status
 * @property {string} [error] - Last error, when failed, restarting, untrusted or unauthorized
 * @property {string} transport - Transport kind (stdio, http or sse)
 * @property {boolean} [signedIn] - A sign-in is saved for this server
 * @property {boolean} [signingIn] - A sign-in is waiting for the user in the browser
 * @property {boolean} [canSignIn] - The server offers a sign-in, or has one saved
 * @property {boolean} enabled - Whether the server is enabled in config
 * @property {number} toolCount - Number of discovered tools
 * @property {number} schemaTokens - Estimated token cost of its tools' definitions, every request
 * @property {string} [serverName] - Server-reported implementation name
 * @property {string} [serverVersion] - Server-reported implementation version
 */

/**
 * One content block returned by an MCP tool call.
 * @typedef {object} McpContentBlock
 * @property {'text'|'image'|'audio'|'resource'|'resource_link'|'unknown'} type - Block kind
 * @property {string} [text] - Text content (type=text)
 * @property {string} [data] - base64 payload for image/audio
 * @property {string} [mimeType] - MIME type for image/audio/resource
 * @property {string} [uri] - Resource URI for resource/resource_link
 * @property {string} [name] - Resource name for resource_link
 * @property {string} [title] - Resource title for resource_link
 * @property {string} [description] - Resource description for resource_link
 */

/**
 * List configured MCP servers and their live status.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Configured servers and their status
 */
export async function mcpListServers(signal) {
  return callOp('mcp', 'listServers', {}, signal);
}

/**
 * List discovered tools, optionally scoped to one server.
 * @param {{server?: string}} [params]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{tools: McpToolInfo[]}>} Discovered tools
 */
export async function mcpListTools(params, signal) {
  return callOp('mcp', 'listTools', params || {}, signal);
}

/**
 * Fetch the full discovered-tool snapshot across all running servers. Reads the
 * manager's current cache (never blocks on a live handshake) and, as a side
 * effect, reconciles the manager to the active project so enabled servers start.
 * `complete` reports whether every enabled server had published its tools, so a
 * caller that caches the result knows whether the list can still grow.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{tools: McpToolInfo[], complete: boolean}>} The current discovered-tool snapshot
 */
export async function mcpSnapshot(signal) {
  return callOp('mcp', 'snapshot', {}, signal);
}

/**
 * Invoke an MCP tool. Honors the abort signal (cancels the tools/call).
 * @param {{server: string, tool: string, args?: object}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{content: McpContentBlock[], isError: boolean}>} Tool result content blocks
 */
export async function mcpCallTool(params, signal) {
  if (!params.server || !params.tool) {
    throw new TypeError('server and tool are required');
  }
  return callOp('mcp', 'callTool', params, signal);
}

/**
 * Control a server's lifecycle. With `wait`, a start or restart answers once
 * the server is running or has given up, rather than while it is starting.
 * @param {{server: string, action: 'start'|'stop'|'restart'|'reload', wait?: boolean}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list
 */
export async function mcpServerControl(params, signal) {
  if (!params.server || !params.action) {
    throw new TypeError('server and action are required');
  }
  return callOp('mcp', 'serverControl', params, signal);
}

/**
 * Trust a project server's command (from the project's .juggler/mcp.json) as it
 * stands, and start it. A project stdio server never runs until this is called
 * or the user writes it through setConfig.
 * @param {{server: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list
 */
export async function mcpTrustServer(params, signal) {
  requireParam(params, 'server');
  return callOp('mcp', 'trustServer', params, signal);
}

/**
 * Start signing in to a remote (http) server. Answers with the address the
 * user must open to finish it; an empty `authUrl` means the server connected
 * without one. The browser returns to a listener on the server's machine; from
 * another device, pass the address it ended on to `mcpCompleteSignIn`.
 * @param {{server: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{authUrl: string, servers: McpServerStatus[]}>} The address to open, and the server list
 */
export async function mcpSignIn(params, signal) {
  requireParam(params, 'server');
  return callOp('mcp', 'signIn', params, signal);
}

/**
 * Finish a waiting sign-in with the address the browser ended on.
 * @param {{server: string, url: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list, once the server has settled
 */
export async function mcpCompleteSignIn(params, signal) {
  requireParam(params, 'server');
  requireParam(params, 'url');
  return callOp('mcp', 'completeSignIn', params, signal);
}

/**
 * Abandon a waiting sign-in.
 * @param {{server: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list
 */
export async function mcpCancelSignIn(params, signal) {
  requireParam(params, 'server');
  return callOp('mcp', 'cancelSignIn', params, signal);
}

/**
 * Forget a server's saved sign-in and reconnect without it.
 * @param {{server: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list
 */
export async function mcpSignOut(params, signal) {
  requireParam(params, 'server');
  return callOp('mcp', 'signOut', params, signal);
}

/**
 * Recent stderr for a server (diagnostics).
 * @param {{server: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{log: string}>} Recent stderr
 */
export async function mcpGetLog(params, signal) {
  requireParam(params, 'server');
  return callOp('mcp', 'getLog', params, signal);
}

/**
 * Read the merged MCP config plus the raw per-file server maps.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{merged: object, global: object, project: object, hasProject: boolean}>} Merged and per-file config
 */
export async function mcpGetConfig(signal) {
  return callOp('mcp', 'getConfig', {}, signal);
}

/**
 * Write servers to the global or project mcp.json and reconcile live.
 * @param {{scope?: 'global'|'project', servers: object}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{servers: McpServerStatus[]}>} Updated server list
 */
export async function mcpSetConfig(params, signal) {
  return callOp('mcp', 'setConfig', params, signal);
}

// ============================================================================
// ACP (Agent Client Protocol) agent configuration
// ============================================================================

/**
 * Status of one configured ACP agent. Agents are spawned per-conversation, so
 * there is no persistent process — "status" is whether the command resolves on
 * PATH right now.
 * @typedef {object} AcpAgentStatus
 * @property {string} name - Configured agent name (also its model id)
 * @property {'available'|'unavailable'|'disabled'|'untrusted'} status - Resolvability/enabled state; untrusted is a project entry the user has not trusted
 * @property {string} [error] - Why unavailable (missing/empty command) or untrusted
 * @property {boolean} enabled - Whether the agent is enabled in config
 * @property {string} [command] - The configured launch command
 */

/**
 * List configured ACP agents and their live (PATH-resolvable) status.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{agents: AcpAgentStatus[]}>} Configured agents and their status
 */
export async function acpListAgents(signal) {
  return callOp('acp', 'listAgents', {}, signal);
}

/**
 * Read the merged ACP config plus the raw per-file agent maps.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{merged: object, global: object, project: object, hasProject: boolean}>} Merged and per-file config
 */
export async function acpGetConfig(signal) {
  return callOp('acp', 'getConfig', {}, signal);
}

/**
 * Write agents to the global or project acp.json. Takes effect on the next turn
 * (the provider reads config afresh when a conversation opens).
 * @param {{scope?: 'global'|'project', agents: object}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{agents: AcpAgentStatus[]}>} Updated agent list
 */
export async function acpSetConfig(params, signal) {
  return callOp('acp', 'setConfig', params, signal);
}

/**
 * Trust a project agent (from the project's .juggler/acp.json) as its entry
 * stands. A project agent never runs until this is called or the user writes
 * it through acpSetConfig.
 * @param {{agent: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{agents: AcpAgentStatus[]}>} Updated agent list
 */
export async function acpTrustAgent(params, signal) {
  requireParam(params, 'agent');
  return callOp('acp', 'trustAgent', params, signal);
}

/**
 * A select option an ACP agent offers for its sessions.
 * @typedef {object} AcpOfferedOption
 * @property {string} id - Its id: the key it takes in an agent's `options`
 * @property {string} [label] - The agent's label for it
 * @property {string} [value] - The value a session holds once the sent options are set
 * @property {{value: string, label?: string}[]} values - Every value it takes
 */

/**
 * A sent option the agent would not take.
 * @typedef {{id: string, value: string, reason: string}} AcpRefusedOption
 */

/**
 * "Load options": run an agent as the settings form describes it, saved or
 * not, send it `options`, and report what it offers. No prompt is sent.
 * @param {{command: string, args?: string[], env?: Record<string, string>, options?: Record<string, string>}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{offered: AcpOfferedOption[], refused?: AcpRefusedOption}>} What it offers, and the first sent option it refused
 */
export async function acpLoadOptions(params, signal) {
  return callOp('acp', 'loadOptions', params, signal);
}

// ============================================================================
// Provider accounts (Settings → Providers)
// ============================================================================

/**
 * One account: a registered provider whose name is the account id, so it is
 * what conversations, the model stores and the model picker all name.
 * @typedef {object} ProviderAccount
 * @property {string} id - The account id; a type's default account has the type's bare name
 * @property {string} type - The provider type it is an account of
 * @property {string} typeDisplayName - The type's own name
 * @property {string} displayName - Its name in the model picker
 * @property {'subscription'|'api_key'|'local'|'custom'} category - Its group in the add menu
 * @property {boolean} isDefault - The type's default account, which keeps its bare id
 * @property {boolean} [detected] - A default account found on this machine (a
 *   login another app keeps, a CLI or a local server) rather than typed in
 * @property {string} [keySource] - Where its key or login comes from
 * @property {string} [envVarName] - The environment variable that may supply its key
 * @property {string} [problem] - Why it is not registered, when it should be
 * @property {object} [problemMessage] - The message problem was rendered from
 * @property {string} [accountLabel] - Who is signed in, when known
 * @property {string} [signInCommand] - What to run in a terminal to sign it in
 * @property {Record<string, any>} [settings] - The type's per-account settings
 * @property {boolean} registered - Whether it reached the provider registry
 */

/**
 * A login found on this machine that is not an account.
 * @typedef {object} AccountCandidate
 * @property {string} key - Identifies it, for adding it
 * @property {string} type - The type it would be an account of
 * @property {string} [accountId] - The id adding it gives the account, when it restores one
 * @property {string} [displayName] - The name adding it gives the account
 * @property {'removed'|'switched-off'|'found'} reason - Why it is offered
 * @property {string} [path] - Where it was found
 * @property {string} [label] - Who is signed in there, when known
 * @property {Record<string, any>} [settings] - The settings adding it writes
 */

/**
 * @typedef {object} AccountList
 * @property {ProviderAccount[]} accounts - Every account, defaults first
 * @property {AccountCandidate[]} candidates - Logins offered in "Add an account"
 */

/**
 * List the accounts, and the logins on this machine that are not accounts.
 * Every mutation below answers with the same list, so the page redraws from one
 * round trip.
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList>} The list
 */
export async function accountsList(signal) {
  return callOp('accounts', 'list', {}, signal);
}

/**
 * Look again for logins on this machine that are not accounts — which can mean
 * asking a CLI about each, so the server does it at most every half minute —
 * then list.
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList>} The list
 */
export async function accountsDiscover(signal) {
  return callOp('accounts', 'discover', {}, signal);
}

/**
 * One kind of account the "Add account" menu offers.
 * @typedef {object} AccountType
 * @property {string} name - The type id, and its default account's id
 * @property {string} displayName - Its name
 * @property {string} [description] - A one-line blurb
 * @property {object} [descriptionMessage] - The message description was rendered from
 * @property {string} category - "subscription", "api_key", "local" or "custom"
 * @property {boolean} hasDefaultAccount - Its first account takes the bare id
 * @property {boolean} acceptsExtra - It takes accounts beyond its default
 */

/**
 * List the kinds of account that can be added.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{types: AccountType[]}>} The types
 */
export async function accountsTypes(signal) {
  return callOp('accounts', 'types', {}, signal);
}

/**
 * Add an account (given a type) or edit one (given its id). Only the fields
 * sent change. Takes effect at once: the server registers the account before
 * answering.
 * @param {{id?: string, type?: string, displayName?: string, settings?: Record<string, any>, apiKey?: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList & {id: string}>} The account's id, and the list
 */
export async function accountsSave(params, signal) {
  return callOp('accounts', 'save', params, signal);
}

/**
 * Remove an account. One the user added is deleted with everything keyed to
 * it; a type's default account turns back into a candidate.
 * @param {{id: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList>} The list
 */
export async function accountsRemove(params, signal) {
  return callOp('accounts', 'remove', params, signal);
}

/**
 * Store (or, with an empty string, clear) one account's API key, whether or
 * not it is registered.
 * @param {{id: string, apiKey: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList & {id: string}>} The list
 */
export async function accountsSetKey(params, signal) {
  return callOp('accounts', 'setKey', params, signal);
}

/**
 * Count this project's conversations that use an account, for the remove
 * confirm.
 * @param {{id: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{conversations: number}>} The count
 */
export async function accountsUsage(params, signal) {
  return callOp('accounts', 'usage', params, signal);
}

/**
 * Add a candidate as an account.
 * @param {{key: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountList & {id: string}>} The new account's id, and the list
 */
export async function accountsAddCandidate(params, signal) {
  return callOp('accounts', 'addCandidate', params, signal);
}

/**
 * What adding an account would make, for the add form to show before the user
 * commits: the server allocates ids, so it is the one to ask.
 * @typedef {object} AccountPreview
 * @property {string} id - The id it would take
 * @property {string} displayName - The name it would take when given none
 * @property {boolean} isDefault - It would restore the type's default account,
 *   which takes no settings of its own
 */

/**
 * Preview an add.
 * @param {{type: string, displayName?: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<AccountPreview>} The preview
 */
export async function accountsPreview(params, signal) {
  return callOp('accounts', 'preview', params, signal);
}

/**
 * One OpenAI-compatible provider the compiled-in models.dev catalogue knows.
 * @typedef {object} CatalogProvider
 * @property {string} id - Its models.dev id
 * @property {string} name - Its display name
 * @property {string} api - Its base URL
 * @property {string} [doc] - Its documentation page
 */

/**
 * List the providers the custom-endpoint form can be given by name instead of
 * by URL. The catalogue is compiled into the server, so this asks nothing of
 * the network.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{providers: CatalogProvider[]}>} The catalogued providers, by name
 */
export async function customProvidersCatalog(signal) {
  return callOp('customProviders', 'catalog', {}, signal);
}

// ============================================================================
// Extension configuration
// ============================================================================

/**
 * Read effective extension settings. Secret values are represented by presence
 * markers and are never returned by this viewer-safe operation.
 * @param {{extId: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>} Effective values and secret presence markers
 */
export async function extensionConfigGet(params, signal) {
  if (!params?.extId) throw new TypeError('extId is required');
  return callOp('extconfig', 'get', params, signal);
}

/**
 * Update a subset of global extension settings.
 * @param {{extId: string, values: object, scope?: 'global'}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>} Effective viewer-safe values after the update
 */
export async function extensionConfigSet(params, signal) {
  if (!params?.extId) throw new TypeError('extId is required');
  if (!params.values || typeof params.values !== 'object') {
    throw new TypeError('values is required');
  }
  return callOp('extconfig', 'set', params, signal);
}

/**
 * Resolve effective extension settings for trusted extension execution,
 * including secret values.
 * @param {{extId: string}} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>} Full effective setting values
 */
export async function extensionConfigResolve(params, signal) {
  if (!params?.extId) throw new TypeError('extId is required');
  return callOp('extconfig', 'resolve', params, signal);
}
