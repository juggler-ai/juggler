//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * How a file is indented, worked out from its text, so the editor's Tab key
 * and auto-indent write what the file already uses. A wrong guess costs more
 * than a missing one: spaces typed into a Makefile recipe break the build, and
 * two-space steps in a four-space Python file break the block. So the text
 * decides when it says anything at all, and the language only when it is
 * silent (an empty file, or one with nothing indented).
 *
 * Pure: no DOM, no CodeMirror.
 * @module lib/editor-indent
 */

/**
 * How lines are indented: with tabs, shown `size` columns wide, or with `size`
 * spaces per level.
 * @typedef {object} Indentation
 * @property {boolean} tabs - Indent with tab characters rather than spaces.
 * @property {number} size - Columns per level: the width of a tab, or the spaces in a step.
 */

/** The step sizes a guess may settle on; anything else is too odd to trust. */
const STEP_SIZES = [2, 3, 4, 8];

/** How wide a tab is shown when nothing says otherwise. */
const TAB_WIDTH = 4;

/** Lines read before guessing: enough to see the pattern, bounded for a large file. */
const SAMPLE_LINES = 10000;

/**
 * Languages whose files are indented with tabs by rule or by universal habit:
 * a Makefile recipe must start with one, and gofmt writes them.
 * @type {Set<string>}
 */
const TAB_LANGUAGES = new Set(['makefile', 'go']);

/**
 * Languages whose files are usually indented two spaces a level. Everything
 * else that is not in {@link TAB_LANGUAGES} gets four.
 * @type {Set<string>}
 */
const TWO_SPACE_LANGUAGES = new Set([
  'javascript', 'typescript', 'json', 'yaml', 'html', 'xml', 'css', 'scss', 'sass',
  'markdown', 'ruby', 'toml', 'bash',
]);

/**
 * The indentation a language's files usually have, for a file whose own text
 * does not say.
 * @param {string} language - A language id from `sdk/lib/languages.js`.
 * @returns {Indentation} The usual indentation.
 */
export function defaultIndentation(language) {
  if (TAB_LANGUAGES.has(language)) return { tabs: true, size: TAB_WIDTH };
  return { tabs: false, size: TWO_SPACE_LANGUAGES.has(language) ? 2 : 4 };
}

/**
 * Guess how a file is indented. Tabs win when more indented lines start with a
 * tab than with a space. For spaces, the step is the most common increase in
 * leading spaces from one non-blank line to the next — a nested block's step,
 * which a block comment's one-space ` *` and an alignment's odd count do not
 * outvote. Ties go to the smaller step.
 * @param {string} text - The file's text.
 * @param {string} language - Its language id, for when the text says nothing.
 * @returns {Indentation & {detected: boolean}} The indentation, and whether the text decided it.
 */
export function detectIndentation(text, language) {
  let tabLines = 0;
  let spaceLines = 0;
  /** @type {Map<number, number>} */
  const steps = new Map();
  let previous = 0;
  let lineStart = 0;
  for (let n = 0; n < SAMPLE_LINES && lineStart <= text.length; n++) {
    let end = text.indexOf('\n', lineStart);
    if (end === -1) end = text.length;
    const first = text.charCodeAt(lineStart);
    if (first === 9) {
      tabLines++;
    } else {
      let spaces = 0;
      while (text.charCodeAt(lineStart + spaces) === 32) spaces++;
      const blank = lineStart + spaces >= end;
      if (!blank) {
        if (spaces > 0) spaceLines++;
        const step = spaces - previous;
        if (STEP_SIZES.includes(step)) steps.set(step, (steps.get(step) || 0) + 1);
        previous = spaces;
      }
    }
    lineStart = end + 1;
  }

  if (tabLines > spaceLines) return { tabs: true, size: TAB_WIDTH, detected: true };
  let best = 0;
  let bestCount = 0;
  for (const size of STEP_SIZES) {
    const count = steps.get(size) || 0;
    if (count > bestCount) {
      best = size;
      bestCount = count;
    }
  }
  if (best) return { tabs: false, size: best, detected: true };
  return { ...defaultIndentation(language), detected: false };
}

/**
 * An indentation as a pin's config keeps a chosen one: `tabs:4`, `spaces:2`.
 * @param {Indentation} indentation - The indentation.
 * @returns {string} Its stored form.
 */
export function formatIndentation(indentation) {
  return `${indentation.tabs ? 'tabs' : 'spaces'}:${indentation.size}`;
}

/**
 * An indentation from its stored form. Config is persisted state, so anything
 * else reads as none chosen.
 * @param {unknown} value - What the config holds.
 * @returns {Indentation|null} The indentation, or null.
 */
export function parseIndentation(value) {
  const match = typeof value === 'string' ? /^(tabs|spaces):([1-8])$/.exec(value) : null;
  return match ? { tabs: match[1] === 'tabs', size: Number(match[2]) } : null;
}
