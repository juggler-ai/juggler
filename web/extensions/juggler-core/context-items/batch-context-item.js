//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import ContextItem from 'juggler/context-item';
import { createTextBlock, formatFileContentForLLM } from 'juggler/item-utils';
import { translator, markUntranslated } from 'juggler/i18n';
import { formatGrepResults } from './search/grep-format.js';
import { creditProgramRead } from './read-history.js';
import { absolutePathKey, isPathAllowed, folderGrantSuggestions, dirname } from './path-approval.js';
import { extractErrorMessage } from 'juggler/ui';

const t = translator('@juggler/core');

/**
 * Wrap a value as markdown inline code, widening the fence when the value
 * itself contains a backtick — a grep pattern very often does.
 * @param {string} value - Raw value from the tool input
 * @returns {string} The value as an inline code span
 */
function code(value) {
  const text = String(value ?? '');
  if (!text) return '';
  const fence = '`'.repeat(Math.max(...[0, ...text.match(/`+/g)?.map(r => r.length) || []]) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * @typedef {object} BatchReadFile
 * @property {string} file_path - Absolute file path
 * @property {number} [offset] - Line number to start reading from (1-indexed)
 * @property {number} [limit] - Number of lines to read
 */

/**
 * @typedef {object} BatchGrepSearch
 * @property {string} pattern - Regex pattern to search for
 * @property {string} [path] - Directory to search in
 * @property {string} [glob] - File glob filter
 * @property {string} [output_mode] - "content" | "files_with_matches" | "count"
 */

/**
 * BatchContextItem - Batch read and grep operations
 *
 * Provides batch_read and batch_grep tools that combine multiple operations
 * into a single tool call, reducing context overhead.
 * @class
 * @augments ContextItem
 */
class BatchContextItem extends ContextItem {
  /** @returns {{color: string, icon?: string}} Badge options */
  static getBadgeOptions() {
    return { color: 'search', icon: 'icon-search' };
  }

  static MANIFEST = {
    id: 'batch',
    name: 'Batch Operations',
    version: '1.0.0',
    description: 'Batch read and grep operations for context efficiency',
    author: 'Juggler Team',
    // Gated like read and search: isPermitted auto-approves a batch whose every
    // path is inside the project or a granted folder, so only a batch reaching
    // outside them asks — and, once approved, execute() tells the backend so.
    requiresApproval: true
  };

  /**
   * Get tool definitions for batch operations
   * @returns {Array<{name: string, category: string, description: string, input_schema: import('juggler/strategy-type').JSONObjectSchema}>} Tool definitions
   */
  static getToolDefinitions() {
    return [
      {
        name: 'batch_read',
        category: 'read',
        description: markUntranslated('Read up to 10 files in a single call. Returns combined content with file separators. More efficient than multiple read calls.'),
        input_schema: {
          type: 'object',
          properties: {
            files: {
              type: 'array',
              description: markUntranslated('Array of files to read (max 10)'),
              items: {
                type: 'object',
                properties: {
                  file_path: {
                    type: 'string',
                    description: markUntranslated('Absolute file path')
                  },
                  offset: {
                    type: 'number',
                    description: markUntranslated('Line number to start from (1-indexed)')
                  },
                  limit: {
                    type: 'number',
                    description: markUntranslated('Number of lines to read')
                  }
                },
                required: ['file_path']
              },
              maxItems: 10
            }
          },
          required: ['files']
        }
      },
      {
        name: 'batch_grep',
        category: 'read',
        description: markUntranslated('Run up to 10 grep searches in a single call. Returns combined results with search separators. More efficient than multiple grep calls.'),
        input_schema: {
          type: 'object',
          properties: {
            searches: {
              type: 'array',
              description: markUntranslated('Array of searches to run (max 10)'),
              items: {
                type: 'object',
                properties: {
                  pattern: {
                    type: 'string',
                    description: markUntranslated('Regex pattern to search for')
                  },
                  path: {
                    type: 'string',
                    description: markUntranslated('Directory to search in')
                  },
                  glob: {
                    type: 'string',
                    description: markUntranslated('File glob filter')
                  },
                  output_mode: {
                    type: 'string',
                    enum: ['content', 'files_with_matches', 'count'],
                    description: markUntranslated('Output format (default: files_with_matches)')
                  }
                },
                required: ['pattern']
              },
              maxItems: 10
            }
          },
          required: ['searches']
        }
      }
    ];
  }

  /**
   * Coerce a value that should be an array. Some models double-encode array
   * arguments as a JSON string (e.g. searches: "[{...}]"); parse those back
   * into an array. Anything that isn't a JSON-string-of-an-array is returned
   * unchanged so the caller's array/length validation reports the real error.
   * @param {unknown} value - Raw argument value
   * @returns {unknown} The array if coercible, otherwise the original value
   * @private
   */
  static _coerceArray(value) {
    if (typeof value !== 'string') {
      return value;
    }
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : value;
    } catch {
      return value;
    }
  }

  /**
   * The paths a batch reaches outside the readable roots, each paired with the
   * folder that would grant it: a read's parent folder, a search's directory.
   * A search with no path or a glob path stays in the project (the backend
   * confines a glob), so it reaches nothing outside.
   * @param {Record<string, unknown>} toolInput - Raw tool input
   * @returns {Array<{path: string, folder: string}>} Out-of-root targets, in input order
   * @private
   */
  _outOfRootTargets(toolInput) {
    const files = BatchContextItem._coerceArray(toolInput?.files);
    const searches = BatchContextItem._coerceArray(toolInput?.searches);
    /** @type {Array<{path: string, folder: string}>} */
    const targets = [];
    if (Array.isArray(files)) {
      for (const f of files) {
        const p = f?.file_path;
        if (typeof p === 'string' && p && !isPathAllowed(this, p)) targets.push({ path: p, folder: dirname(p) });
      }
    } else if (Array.isArray(searches)) {
      for (const s of searches) {
        const p = s?.path;
        if (typeof p === 'string' && p && !BatchContextItem._isGlobPath(p) && !isPathAllowed(this, p)) {
          targets.push({ path: p, folder: p });
        }
      }
    }
    return targets;
  }

  /**
   * Whether a search path is a glob pattern rather than a concrete directory.
   * @param {string} p - Search path
   * @returns {boolean} True when it holds glob metacharacters
   * @private
   */
  static _isGlobPath(p) {
    return /[*?[]/.test(p);
  }

  /**
   * A batch is auto-approved when every path in it is inside the project or a
   * granted folder. One path outside them puts the whole call to approval.
   * @override
   * @param {Record<string, unknown>} toolInput - Tool input parameters
   * @returns {boolean} True if the batch is auto-approved
   */
  isPermitted(toolInput) {
    if (!this.messageThread) return false;
    return this._outOfRootTargets(toolInput).length === 0;
  }

  /**
   * Offer one "don't ask again" grant covering every folder the batch reaches
   * outside the roots, each once. Folders that can't safely be granted are left
   * out; with none left the user still gets a one-shot Yes / No.
   * @override
   * @param {Record<string, unknown>} toolInput - Tool input parameters
   * @returns {import('juggler/context-item').ApprovalSuggestion[]} Suggestions (0 or 1)
   */
  getApprovalSuggestions(toolInput) {
    if (!this.messageThread) return [];
    const home = this.session?.home || '';
    /** @type {import('juggler/context-item').ApprovalSuggestion[]} */
    const grants = [];
    for (const { folder } of this._outOfRootTargets(toolInput)) {
      const grant = folderGrantSuggestions(folder, home)[0];
      if (grant && !grants.some(g => g.allowedPaths?.[0] === grant.allowedPaths?.[0])) grants.push(grant);
    }
    if (grants.length <= 1) return grants;
    return [{
      allowedPaths: grants.flatMap(g => g.allowedPaths || []),
      label: grants.map(g => g.label).join(', ')
    }];
  }

  /**
   * Validate input parameters
   * @override
   * @param {Record<string, unknown>} toolInput - Raw parameters from LLM
   * @returns {Promise<import('juggler/context-item').ValidationResult>} Validation result
   */
  async validate(toolInput) {
    // Determine which batch tool this is
    if (toolInput.files) {
      const files = /** @type {BatchReadFile[]} */ (BatchContextItem._coerceArray(toolInput.files));
      if (!Array.isArray(files) || files.length === 0) {
        return { valid: false, error: 'files must be a non-empty array' };
      }
      if (files.length > 10) {
        return { valid: false, error: 'Maximum 10 files per batch_read call' };
      }
      for (const f of files) {
        if (!f.file_path || typeof f.file_path !== 'string') {
          return { valid: false, error: 'Each file must have a file_path string' };
        }
      }
      return { valid: true, params: { _batchType: 'read', files } };
    }

    if (toolInput.searches) {
      const searches = /** @type {BatchGrepSearch[]} */ (BatchContextItem._coerceArray(toolInput.searches));
      if (!Array.isArray(searches) || searches.length === 0) {
        return { valid: false, error: 'searches must be a non-empty array' };
      }
      if (searches.length > 10) {
        return { valid: false, error: 'Maximum 10 searches per batch_grep call' };
      }
      for (const s of searches) {
        if (!s.pattern || typeof s.pattern !== 'string') {
          return { valid: false, error: 'Each search must have a pattern string' };
        }
      }
      return { valid: true, params: { _batchType: 'grep', searches } };
    }

    return { valid: false, error: 'Must provide either "files" (batch_read) or "searches" (batch_grep)' };
  }

  /**
   * Execute batch operation
   * @param {Record<string, unknown>} params - Validated params
   * @returns {Promise<Record<string, unknown>>} Combined results
   */
  async execute(params) {
    if (params._batchType === 'read') {
      return this._executeBatchRead(/** @type {BatchReadFile[]} */ (params.files));
    }
    return this._executeBatchGrep(/** @type {BatchGrepSearch[]} */ (params.searches));
  }

  /**
   * Execute batch file reads
   * @param {BatchReadFile[]} files - Files to read
   * @returns {Promise<Record<string, unknown>>} Combined results
   * @private
   */
  async _executeBatchRead(files) {
    const results = await Promise.all(
      files.map(async (f) => {
        try {
          /** @type {Record<string, unknown>} */
          const readParams = { path: f.file_path };
          // Reaching execute() means an out-of-root path was approved with the
          // rest of the batch; the backend admits it only with this flag.
          if (!isPathAllowed(this, f.file_path)) readParams.outOfRootApproved = true;
          if (f.offset !== undefined || f.limit !== undefined) {
            const offset = f.offset || 1;
            const limit = f.limit || 2000;
            readParams.lineRange = { start: offset, end: offset + limit - 1 };
          }
          const result = await this.ops.readFile(/** @type {any} */ (readParams), this.signal);
          // A program reading through this tool saw the bytes, as through its `fs`.
          if (result?.exists !== false) creditProgramRead(this.conversation, this.toolUseId, f.file_path, result?.contentHash);
          return { file: f.file_path, success: true, result };
        } catch (err) {
          return { file: f.file_path, success: false, error: extractErrorMessage(err) };
        }
      })
    );
    return { _batchType: 'read', results };
  }

  /**
   * Execute batch grep searches
   * @param {BatchGrepSearch[]} searches - Searches to run
   * @returns {Promise<Record<string, unknown>>} Combined results
   * @private
   */
  async _executeBatchGrep(searches) {
    const results = await Promise.all(
      searches.map(async (s) => {
        try {
          /** @type {Record<string, unknown>} */
          const searchParams = { pattern: s.pattern };
          if (s.path) searchParams.path = s.path;
          if (s.path && !BatchContextItem._isGlobPath(s.path) && !isPathAllowed(this, s.path)) {
            searchParams.outOfRootApproved = true;
          }
          if (s.glob) searchParams.include = s.glob;
          const result = await this.ops.grep(/** @type {any} */ (searchParams), this.signal);
          return { pattern: s.pattern, success: true, result, outputMode: s.output_mode || 'files_with_matches' };
        } catch (err) {
          return { pattern: s.pattern, success: false, error: extractErrorMessage(err) };
        }
      })
    );
    return { _batchType: 'grep', results };
  }

  /**
   * Format batch results for LLM
   * @param {import('juggler/context-item').Outcome} outcome - Action outcome
   * @returns {import('juggler/context-item').ItemSummary} Formatted result
   */
  getSummary(outcome) {
    if (!outcome.success) {
      return this.failureSummary(outcome.error || 'Batch operation failed');
    }

    const result = /** @type {Record<string, unknown>} */ (outcome.result);
    let content;

    if (result._batchType === 'read') {
      content = this._formatBatchReadResults(/** @type {any[]} */ (result.results));
    } else {
      content = this._formatBatchGrepResults(/** @type {any[]} */ (result.results));
    }

    return this.successSummary(this.truncateForLLM(content));
  }

  /**
   * Format batch read results
   * @param {Array<{file: string, success: boolean, result?: any, error?: string}>} results
   * @returns {string} Formatted output
   * @private
   */
  _formatBatchReadResults(results) {
    // Every file gets its own share of the budget and its own footer. Sharing
    // one budget across the joined text spends it in reading order, so a file
    // in the middle disappears entirely and gets read again on its own; a file
    // that is merely short says where to pick it up. The margin leaves room for
    // the separators and error lines, which are outside the per-file shares.
    const rendersContent = (/** @type {{success: boolean, result?: any}} */ r) =>
      r.success && r.result?.exists !== false && !r.result?.warning;
    const readable = results.filter(rendersContent).length;
    const perFile = Math.floor((this.truncationBudget() * 0.9) / Math.max(1, readable));

    /** @type {string[]} */
    const parts = [];
    for (const r of results) {
      if (!r.success) {
        parts.push(`=== file: ${r.file} ===`);
        parts.push(`Error: ${r.error}`);
      } else if (r.result.exists === false) {
        // Worded as read_file words it: the trailing instruction is what stops
        // the model re-reading a path that will not appear.
        parts.push(`=== file: ${r.file} ===`);
        parts.push(`File does not exist: ${r.file}. Do not attempt to read it again.`);
      } else if (r.result.warning) {
        parts.push(`=== file: ${r.file} ===`);
        parts.push(r.result.warning);
      } else {
        // The shared helper supplies the <file> wrapper and its own path, so
        // this branch needs no === header — and the model now sees one file
        // format whether it read via read_file or batch_read.
        parts.push(formatFileContentForLLM({
          content: r.result.extracted?.text || r.result.content || '',
          path: r.file,
          lineOffset: r.result.lineOffset || 1,
          totalLines: r.result.totalLines,
          maxChars: perFile
        }));
      }
      parts.push('');
    }
    return parts.join('\n').trim();
  }

  /**
   * Format batch grep results
   * @param {Array<{pattern: string, success: boolean, result?: any, error?: string, outputMode?: string}>} results
   * @returns {string} Formatted output
   * @private
   */
  _formatBatchGrepResults(results) {
    /** @type {string[]} */
    const parts = [];
    for (const r of results) {
      parts.push(`=== grep: ${r.pattern} ===`);
      if (!r.success) {
        parts.push(`Error: ${r.error}`);
      } else {
        // The same renderer the search tool uses. batch passes no
        // head_limit/offset (its schema has neither), so the pagination
        // footers stay inert and only the three output modes apply.
        parts.push(formatGrepResults(r.result, {
          pattern: r.pattern,
          output_mode: r.outputMode || 'files_with_matches'
        }));
      }
      parts.push('');
    }
    return parts.join('\n').trim();
  }

  /**
   * Get status UI configuration
   * @override
   * @param {import('../../../js/services/action-executor.js').ActionStatus|null} actionStatus - Status
   * @param {Record<string, unknown>} toolInput - Original tool input
   * @returns {import('juggler/context-item').ResultStatusMessage|null} Status config
   */
  getStatusUI(actionStatus, toolInput) {
    const files = BatchContextItem._coerceArray(toolInput?.files);
    const searches = BatchContextItem._coerceArray(toolInput?.searches);
    const isBatchRead = Array.isArray(files);
    const count = isBatchRead
      ? /** @type {any[]} */ (files).length
      : /** @type {any[]} */ (Array.isArray(searches) ? searches : []).length;

    return this.buildStatusUI(actionStatus, {
      typeName: isBatchRead ? t('BatchRead') : t('BatchGrep'),
      pending: isBatchRead
        ? t('{count, plural, one {{count} file...} other {{count} files...}}', { count })
        : t('{count, plural, one {{count} search...} other {{count} searches...}}', { count }),
      success: isBatchRead
        ? t('{count, plural, one {{count} file completed} other {{count} files completed}}', { count })
        : t('{count, plural, one {{count} search completed} other {{count} searches completed}}', { count }),
      failurePrefix: t('failed')
    });
  }

  /**
   * @override
   * @param {string} toolName
   * @returns {string} Section label
   */
  static getResultSectionLabel(toolName) {
    if (toolName === 'batch_grep') return t('Matches');
    if (toolName === 'batch_read') return t('Content');
    return t('Result');
  }

  /**
   * @override
   * @param {string} toolName
   * @returns {boolean} True for batch_read, which hands back the files themselves
   */
  static resultIsFileContent(toolName) {
    return toolName === 'batch_read';
  }

  /**
   * @override
   * @param {HTMLElement} wrapper
   * @param {import('juggler/context-item').ToolActionRenderContext} ctx
   * @returns {{ skipResultSection?: boolean } | void} Render result; set skipResultSection when output is rendered inline
   */
  renderToolActionDetails(wrapper, ctx) {
    const { toolName, input, helpers } = ctx;

    // One subsection for the whole batch rather than one per entry: a batch is
    // a list of like things, and ten "File" headings would bury the list.
    const isGrep = toolName === 'batch_grep';
    const coerced = BatchContextItem._coerceArray(isGrep ? input.searches : input.files);
    const entries = Array.isArray(coerced) ? coerced : [];
    if (entries.length === 0) return;

    const count = entries.length;
    const section = helpers.labeledSubsection(isGrep
      ? t('{count, plural, =1 {Search} other {Searches ({count})}}', { count })
      : t('{count, plural, =1 {File} other {Files ({count})}}', { count }));

    if (isGrep) {
      const lines = entries.map((/** @type {any} */ e, /** @type {number} */ i) =>
        `${i + 1}. ${BatchContextItem._grepLine(e)}`
      );
      section.appendChild(createTextBlock(lines.join('\n') + '\n'));
    } else {
      // Each file is the shared path row, so it offers the same open, copy,
      // reveal and pin controls — and right-click menu — as a path anywhere
      // else. The row and its range annotation share a box so the subsection's
      // gap falls between files rather than between a path and its range.
      const outcomes = BatchContextItem._readOutcomes(ctx.toolAction);
      entries.forEach((/** @type {any} */ e, /** @type {number} */ i) => {
        const filePath = String(e.file_path || '');
        const absolute = absolutePathKey(ctx.session, filePath);
        const outcome = outcomes?.[i];
        const unreadable = outcome && (!outcome.success || outcome.result?.exists === false);
        const entry = document.createElement('div');
        helpers.addFilePath(entry, absolute || filePath, BatchContextItem._readRange(e),
          unreadable ? {} : { pin: absolute });
        section.appendChild(entry);
      });
    }
    wrapper.appendChild(section);
  }

  /**
   * The per-file outcomes of a finished batch_read, in input order, or null
   * while it has none to give.
   * @param {any} toolAction - The tool action (a Y.Map, a plain object, or absent)
   * @returns {Array<{success: boolean, result?: any}>|null} Outcomes, or null
   * @private
   */
  static _readOutcomes(toolAction) {
    const result = toolAction?.get ? toolAction.get('result') : toolAction?.result;
    const full = result?.get ? result.get('fullResult') : result?.fullResult;
    const obj = full?.toJSON ? full.toJSON() : full;
    const results = obj?.success ? obj.result?.results : null;
    return Array.isArray(results) ? results : null;
  }

  /**
   * A batch_read's per-file outcomes are kept for whether each read succeeded and
   * the hash of what it saw — what the panel and the staleness guard read back —
   * but not each file's text, which the result content already carries.
   * @override
   * @param {unknown} result - The raw result
   * @param {{toolName: string, content: string}} _context - Unused
   * @returns {unknown} The result to store
   */
  static storedResult(result, _context) {
    const raw = /** @type {any} */ (result);
    if (raw?._batchType !== 'read' || !Array.isArray(raw.results)) return result;
    const results = raw.results.map((/** @type {any} */ entry) => {
      const fileResult = entry?.result;
      if (!fileResult || typeof fileResult !== 'object') return entry;
      const { content: _content, extracted, ...rest } = fileResult;
      const kept = /** @type {Record<string, unknown>} */ (rest);
      if (extracted && typeof extracted === 'object') {
        const { text: _text, ...extractedRest } = extracted;
        if (Object.keys(extractedRest).length > 0) kept.extracted = extractedRest;
      }
      return { ...entry, result: kept };
    });
    return { ...raw, results };
  }

  /**
   * One search as a markdown line: the pattern, then whatever narrows it.
   * @param {{pattern?: string, path?: string, glob?: string}} search - A batch_grep entry
   * @returns {string} Markdown for a single list item
   * @private
   */
  static _grepLine(search) {
    const params = { pattern: code(search.pattern || ''), path: code(search.path || ''), glob: code(search.glob || '') };
    if (search.path && search.glob) return t('{pattern} — in {path}, matching {glob}', params);
    if (search.path) return t('{pattern} — in {path}', params);
    if (search.glob) return t('{pattern} — matching {glob}', params);
    return params.pattern;
  }

  /**
   * The line range of a batch_read entry, or undefined when it is read whole.
   * @param {{offset?: number, limit?: number}} file - A batch_read entry
   * @returns {string|undefined} e.g. "lines 10–14" or "from line 10"
   * @private
   */
  static _readRange(file) {
    if (file.offset === undefined && file.limit === undefined) return undefined;
    const start = file.offset || 1;
    return file.limit ? `lines ${start}–${start + file.limit - 1}` : `from line ${start}`;
  }

  /**
   * Test seam for {@link BatchContextItem._coerceArray}.
   * @param {unknown} value - Raw argument value
   * @returns {unknown} The array if coercible, otherwise the original value
   */
  static __coerceArrayForTests(value) {
    return BatchContextItem._coerceArray(value);
  }

  /**
   * Test seam for {@link BatchContextItem._grepLine}.
   * @param {{pattern?: string, path?: string, glob?: string}} search - A batch_grep entry
   * @returns {string} Markdown for a single list item
   */
  static __grepLineForTests(search) {
    return BatchContextItem._grepLine(search);
  }
}

export default BatchContextItem;
