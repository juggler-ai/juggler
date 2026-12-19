//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * A code editor over the vendored CodeMirror: a document, whether it differs
 * from the text last saved, and a save key. What a save does, and where the
 * text comes from, is the caller's.
 *
 * Coloured with CodeMirror's class highlighter (`tok-*`), whose classes are
 * mapped below onto the same `--syntax-*` variables the Prism theme uses, so a
 * file reads in the same colours in the editor as in the viewer, in both themes,
 * with no theme of CodeMirror's own.
 * @module lib/code-editor
 */

import { injectStylesOnce } from 'juggler/ui';
import { translator } from 'juggler/i18n';
import { languageExtension, loadCodeMirror } from './code-editor-languages.js';

const t = translator('@juggler/core');

// The editor draws no box of its own: the caller puts it in whatever frame
// its read-only twin sits in. The text and the gutter are the line-numbered
// viewer's (`.ci-line`, `.ci-code-gutter` in the host's context-items sheet):
// the same face, size and leading, the numbers in the same colour beside the
// same hairline, so swapping one for the other moves nothing on screen.
// Selectors carry `.cm-editor` so they outrank CodeMirror's base theme, which
// is unlayered too and injected after these.
injectStylesOnce('code-editor-styles', `
/* CodeMirror stacks its own parts on bare numbers (its panels at 300); its own
   stacking context keeps them from reaching the host's chrome. */
.code-editor {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  isolation: isolate;
}

.code-editor .cm-editor {
  flex: 1 1 auto;
  min-height: 0;
  color: var(--text-primary);
}

.code-editor .cm-editor.cm-focused {
  outline: none;
}

.code-editor .cm-editor .cm-scroller {
  font-family: var(--font-mono);
  font-size: var(--font-size-base);
  line-height: var(--leading-relaxed);
}

.code-editor .cm-editor .cm-content {
  padding: 0;
  caret-color: var(--text-primary);
}

.code-editor .cm-editor .cm-line {
  padding: 0 0 0 var(--space-6);
}

.code-editor .cm-cursor {
  border-left-color: var(--text-primary);
}

.code-editor .cm-selectionBackground,
.code-editor .cm-editor.cm-focused .cm-selectionBackground,
.code-editor .cm-content ::selection {
  background: var(--selection-bg);
}

.code-editor .cm-editor .cm-gutters {
  border-right: 0.0625rem solid var(--border-divider);
  background: transparent;
  color: var(--line-number-text);
}

.code-editor .cm-editor .cm-lineNumbers .cm-gutterElement {
  min-width: 0;
  padding: 0 var(--space-6) 0 0;
}

/* Where the caret is: its line washed faintly, and its number lit rather than
   banded, so the gutter keeps the viewer's look. */
.code-editor .cm-editor .cm-activeLine {
  background: var(--wash-1);
}

.code-editor .cm-editor .cm-activeLineGutter {
  background: transparent;
  color: var(--text-tertiary);
}

.code-editor .cm-matchingBracket {
  background: color-mix(in srgb, var(--accent-blue) 25%, transparent);
}

.code-editor .cm-searchMatch {
  background: color-mix(in srgb, var(--accent-yellow) 30%, transparent);
}

.code-editor .cm-searchMatch-selected {
  background: color-mix(in srgb, var(--accent-yellow) 55%, transparent);
}

.code-editor .cm-panels {
  border-color: var(--border-subtle);
  background: var(--bg-secondary);
  color: var(--text-primary);
}

.code-editor .cm-panel input,
.code-editor .cm-panel button {
  font: inherit;
  font-size: var(--font-size-sm);
}

.code-editor .cm-foldPlaceholder {
  border: 1px solid var(--border-subtle);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.code-editor .tok-comment,
.code-editor .tok-meta {
  color: var(--syntax-comment);
}

.code-editor .tok-punctuation {
  color: var(--syntax-punctuation);
}

.code-editor .tok-keyword,
.code-editor .tok-typeName,
.code-editor .tok-heading {
  color: var(--syntax-keyword);
}

.code-editor .tok-definition {
  color: var(--syntax-function);
}

.code-editor .tok-number,
.code-editor .tok-bool,
.code-editor .tok-atom {
  color: var(--syntax-number);
}

.code-editor .tok-className,
.code-editor .tok-propertyName,
.code-editor .tok-namespace,
.code-editor .tok-macroName,
.code-editor .tok-labelName {
  color: var(--syntax-property);
}

.code-editor .tok-string,
.code-editor .tok-string2,
.code-editor .tok-literal {
  color: var(--syntax-string);
}

.code-editor .tok-operator,
.code-editor .tok-url,
.code-editor .tok-link {
  color: var(--syntax-operator);
}

.code-editor .tok-inserted {
  color: var(--diff-added-text);
}

.code-editor .tok-deleted {
  color: var(--diff-removed-text);
}

.code-editor .tok-invalid {
  color: var(--danger);
}

.code-editor .tok-heading,
.code-editor .tok-strong {
  font-weight: var(--font-weight-bold);
}

.code-editor .tok-emphasis {
  font-style: italic;
}
`);

/**
 * Where the caret is, for a status line.
 * @typedef {object} CodeEditorCursor
 * @property {number} line - The caret's line, from 1.
 * @property {number} column - Its column, from 1, with tabs counted at their shown width.
 * @property {number} selected - Characters selected, over every selection.
 * @property {number} carets - How many selections there are (multiple cursors).
 */

/**
 * @typedef {object} CodeEditor
 * @property {HTMLElement} element - The editor, to put in the page.
 * @property {() => string} getText - The document, with LF line endings.
 * @property {(text: string) => void} setText - Replace the document and call it saved: undo starts afresh, the cursor stays where it was as far as the new text allows.
 * @property {() => boolean} isDirty - Whether the document differs from the text last saved.
 * @property {() => void} markClean - Call the document as it stands saved.
 * @property {() => {anchor: number, head: number, scrollTop: number}} getPosition - Where the reader is, to hand to a later editor of the same file.
 * @property {(position: {anchor?: number, head?: number, scrollTop?: number}) => void} setPosition - Go back to a place {@link getPosition} gave.
 * @property {() => CodeEditorCursor} getCursor - Where the caret is.
 * @property {(wrap: boolean) => void} setWrap - Wrap long lines at the editor's edge, or scroll them sideways.
 * @property {(indentation: import('./editor-indent.js').Indentation) => void} setIndentation - What Tab and auto-indent write, and how wide a tab is shown.
 * @property {(show: boolean) => void} setWhitespace - Mark spaces and tabs, or leave them blank.
 * @property {() => void} focus - Put the caret in the editor.
 * @property {() => void} destroy - Release the editor.
 */

/**
 * CodeMirror's own words, in the user's language. The keys are the English
 * CodeMirror says them in; each must be in the catalogue.
 * @returns {Record<string, string>} The phrases.
 */
function phrases() {
  return {
    'Find': t('Find'),
    'Replace': t('Replace'),
    'next': t('next'),
    'previous': t('previous'),
    'all': t('all'),
    'match case': t('match case'),
    'by word': t('by word'),
    'regexp': t('regexp'),
    'replace': t('replace'),
    'replace all': t('replace all'),
    'close': t('close'),
    'current match': t('current match'),
    'on line': t('on line'),
    'replaced match on line $': t('replaced match on line $'),
    'replaced $ matches': t('replaced $ matches'),
    'Go to line': t('Go to line'),
    'go': t('go'),
    'Folded lines': t('Folded lines'),
    'Unfolded lines': t('Unfolded lines'),
    'to': t('to'),
    'folded code': t('folded code'),
    'unfold': t('unfold'),
    'Fold line': t('Fold line'),
    'Unfold line': t('Unfold line'),
    'Control character': t('Control character'),
  };
}

/**
 * Make an editor for a document.
 * @param {object} options - What to edit.
 * @param {string} options.text - The document to start from.
 * @param {string} [options.saved] - The document as last saved, when `text` is
 *   unsaved work carried over from an earlier editor; absent, `text` is saved.
 * @param {string} options.language - Its language id, from `sdk/lib/languages.js`.
 * @param {string} options.label - What the editor is, for a screen reader: usually the file's name.
 * @param {() => void} [options.onChange] - Heard after every change to the document.
 * @param {() => void} [options.onCursor] - Heard after the caret or selection moves, or the document changes.
 * @param {() => void} [options.onSave] - Heard on the save key (Ctrl/Cmd-S).
 * @param {string} [options.className] - A class for the editor's element, beside `code-editor`.
 * @param {boolean} [options.wrap] - Wrap long lines; absent, they scroll sideways.
 * @param {import('./editor-indent.js').Indentation} [options.indentation] - How to indent; absent, two spaces.
 * @param {boolean} [options.whitespace] - Mark spaces and tabs.
 * @returns {Promise<CodeEditor>} The editor.
 */
export async function createCodeEditor(options) {
  const cm = await loadCodeMirror();
  const language = await languageExtension(cm, options.language);

  const element = document.createElement('div');
  element.className = 'code-editor';
  if (options.className) element.classList.add(options.className);

  // The settings a reader changes while editing, each in a compartment of its
  // own so it can be swapped without a new state. The values are kept here
  // too, because `setText` builds a new state and must build it as they are.
  let wrap = options.wrap === true;
  let indentation = options.indentation || { tabs: false, size: 2 };
  let whitespace = options.whitespace === true;
  const wrapping = new cm.Compartment();
  const indenting = new cm.Compartment();
  const marking = new cm.Compartment();
  const wrapExtension = () => (wrap ? cm.EditorView.lineWrapping : []);
  const indentExtension = () => [
    cm.EditorState.tabSize.of(indentation.size),
    cm.indentUnit.of(indentation.tabs ? '\t' : ' '.repeat(indentation.size)),
  ];
  const whitespaceExtension = () => (whitespace ? cm.highlightWhitespace() : []);

  /**
   * Tab with nothing selected puts one level of indentation at the caret, as
   * every editor does; with a selection it indents the lines selected. A
   * space-indented file gets spaces to the next stop, not a fixed count.
   * @param {any} view - The editor.
   * @returns {boolean} True: the key was used.
   */
  const insertIndent = (view) => {
    const { state } = view;
    if (state.readOnly) return false;
    if (state.selection.ranges.some((/** @type {any} */ range) => !range.empty)) return cm.indentMore(view);
    view.dispatch(state.changeByRange((/** @type {any} */ range) => {
      const line = state.doc.lineAt(range.head);
      const column = cm.countColumn(line.text.slice(0, range.head - line.from), indentation.size);
      const insert = indentation.tabs ? '\t' : ' '.repeat(indentation.size - (column % indentation.size));
      return { changes: { from: range.head, insert }, range: cm.EditorSelection.cursor(range.head + insert.length) };
    }), { scrollIntoView: true, userEvent: 'input.indent' });
    return true;
  };

  const extensions = () => [
    cm.lineNumbers(),
    cm.highlightActiveLineGutter(),
    cm.highlightSpecialChars(),
    cm.history(),
    // No fold gutter: the viewer has none, and the fold keys still work.
    cm.drawSelection(),
    cm.dropCursor(),
    cm.EditorState.allowMultipleSelections.of(true),
    cm.indentOnInput(),
    cm.syntaxHighlighting(cm.classHighlighter),
    cm.bracketMatching(),
    cm.closeBrackets(),
    cm.rectangularSelection(),
    cm.crosshairCursor(),
    cm.highlightActiveLine(),
    cm.highlightSelectionMatches(),
    cm.EditorState.phrases.of(phrases()),
    cm.EditorView.contentAttributes.of({ 'aria-label': options.label }),
    cm.keymap.of([
      { key: 'Mod-s', run: () => { options.onSave?.(); return true; }, preventDefault: true },
      ...cm.closeBracketsKeymap,
      ...cm.defaultKeymap,
      ...cm.searchKeymap,
      ...cm.historyKeymap,
      ...cm.foldKeymap,
      { key: 'Tab', run: insertIndent, shift: cm.indentLess },
    ]),
    cm.EditorView.updateListener.of((/** @type {any} */ update) => {
      if (update.docChanged) options.onChange?.();
      if (update.docChanged || update.selectionSet) options.onCursor?.();
    }),
    wrapping.of(wrapExtension()),
    indenting.of(indentExtension()),
    marking.of(whitespaceExtension()),
    ...language,
  ];

  /**
   * @param {string} text - The document.
   * @returns {any} A fresh editor state holding it.
   */
  const stateFor = (text) => cm.EditorState.create({ doc: text, extensions: extensions() });

  const view = new cm.EditorView({ state: stateFor(options.text), parent: element });
  /** The document as last saved; compared by identity first, since that is the usual answer. */
  let clean = options.saved === undefined || options.saved === options.text
    ? view.state.doc
    : cm.Text.of(options.saved.split('\n'));

  return {
    element,
    getText: () => view.state.doc.toString(),
    setText(text) {
      const { anchor, head } = view.state.selection.main;
      const scrollTop = view.scrollDOM.scrollTop;
      view.setState(stateFor(text));
      const length = view.state.doc.length;
      view.dispatch({ selection: { anchor: Math.min(anchor, length), head: Math.min(head, length) } });
      view.scrollDOM.scrollTop = scrollTop;
      clean = view.state.doc;
    },
    isDirty: () => view.state.doc !== clean && !view.state.doc.eq(clean),
    markClean() {
      clean = view.state.doc;
    },
    getPosition() {
      const { anchor, head } = view.state.selection.main;
      return { anchor, head, scrollTop: view.scrollDOM.scrollTop };
    },
    setPosition(position) {
      const length = view.state.doc.length;
      const anchor = Math.min(position.anchor ?? 0, length);
      const head = Math.min(position.head ?? anchor, length);
      view.dispatch({ selection: { anchor, head } });
      if (typeof position.scrollTop === 'number') view.scrollDOM.scrollTop = position.scrollTop;
    },
    getCursor() {
      const { selection, doc } = view.state;
      const head = selection.main.head;
      const line = doc.lineAt(head);
      return {
        line: line.number,
        column: cm.countColumn(line.text.slice(0, head - line.from), indentation.size) + 1,
        selected: selection.ranges.reduce((/** @type {number} */ sum, /** @type {any} */ range) => sum + range.to - range.from, 0),
        carets: selection.ranges.length,
      };
    },
    setWrap(next) {
      wrap = next;
      view.dispatch({ effects: wrapping.reconfigure(wrapExtension()) });
    },
    setIndentation(next) {
      indentation = next;
      view.dispatch({ effects: indenting.reconfigure(indentExtension()) });
      options.onCursor?.();
    },
    setWhitespace(next) {
      whitespace = next;
      view.dispatch({ effects: marking.reconfigure(whitespaceExtension()) });
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
