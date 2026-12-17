//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The line under the File pin's editor: where the caret is, and the settings
 * that decide what typing writes and how the text is laid out — indentation,
 * line endings, encoding, wrapping. Each setting is shown where it can be
 * changed, so what the editor is doing is never a guess: the indentation opens
 * a menu, and Wrap is a toggle that says whether it is on.
 *
 * The bar holds no state of its own; the session hands it the whole picture on
 * every change and hears back what the reader picked.
 * @module lib/editor-status-bar
 */

import {
  attachMenuKeyboard, attachMenuTrigger, createElement, focusMenuChoice, injectStylesOnce,
  isMac, presentPopup, shortcutTableForPlatform,
} from 'juggler/ui';
import { translator } from 'juggler/i18n';

const t = translator('@juggler/core');

/** The app's tick (Material Symbols "check"), painted in the row's colour. */
const CHECK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z"/></svg>';

injectStylesOnce('editor-status-bar-styles', `
.editor-status-menu__item {
  display: flex;
  align-items: center;
  gap: var(--space-6);
}

.editor-status-menu__check {
  display: inline-flex;
  flex: none;
  width: 0.875rem;
}

.editor-status-menu__check svg {
  width: 0.875rem;
  height: 0.875rem;
}

.editor-status {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-2) 0 0;
  border-top: 1px solid var(--border-divider);
  color: var(--text-tertiary);
  font-size: var(--font-size-meta);
  white-space: nowrap;
}

.editor-status__cursor {
  flex: 1 1 auto;
  min-width: 0;
  padding: var(--space-2) var(--space-6);
  overflow: hidden;
  text-overflow: ellipsis;
}

.editor-status__item {
  flex: none;
  padding: var(--space-2) var(--space-6);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
}

button.editor-status__item {
  cursor: pointer;
}

button.editor-status__item:hover,
button.editor-status__item[aria-expanded="true"] {
  background: var(--wash-1);
  color: var(--text-secondary);
}

.editor-status__item[aria-pressed="true"] {
  color: var(--text-primary);
}

.editor-status__item--warn {
  color: var(--warning);
}
`);

/**
 * What the bar shows.
 * @typedef {object} EditorStatus
 * @property {import('./code-editor.js').CodeEditorCursor} cursor - Where the caret is.
 * @property {import('./editor-indent.js').Indentation} indentation - How the editor indents.
 * @property {boolean} indentationChosen - The reader picked it, rather than the file's text deciding it.
 * @property {boolean} whitespace - Spaces and tabs are marked.
 * @property {boolean} wrap - Long lines wrap.
 * @property {{encoding: string, lineEndings: string}|null} format - How the file is laid out on disk; null when it is not there to say.
 */

/**
 * @typedef {object} EditorStatusBar
 * @property {HTMLElement} element - The bar.
 * @property {(status: EditorStatus) => void} update - Show this.
 * @property {() => void} close - Close the menu, if it is open.
 */

/**
 * A shortcut's keys as this platform writes them, for a tooltip.
 * @param {string} id - The command.
 * @returns {string} Its first key, or '' when it has none here.
 */
export function shortcutKeys(id) {
  for (const group of shortcutTableForPlatform(isMac())) {
    const found = group.shortcuts.find((shortcut) => shortcut.id === id);
    if (found) return found.keys[0] || '';
  }
  return '';
}

/**
 * A label and its keys, for a tooltip.
 * @param {string} label - What the control does.
 * @param {string} id - Its command.
 * @returns {string} The tooltip.
 */
export function withShortcut(label, id) {
  const keys = shortcutKeys(id);
  return keys ? t('{label} ({keys})', { label, keys }) : label;
}

/**
 * @param {object} handlers - What the reader's picks do.
 * @param {(wrap: boolean) => void} handlers.onWrap - Wrap was switched.
 * @param {(indentation: import('./editor-indent.js').Indentation|null) => void} handlers.onIndentation - An
 *   indentation was picked; null to go back to the one the file's text says.
 * @param {(show: boolean) => void} handlers.onWhitespace - Marking whitespace was switched.
 * @returns {EditorStatusBar} The bar.
 */
export function createEditorStatusBar(handlers) {
  const element = createElement('div', 'editor-status');
  const cursor = createElement('span', 'editor-status__cursor');
  cursor.setAttribute('aria-live', 'off');
  const indent = /** @type {HTMLButtonElement} */ (createElement('button', 'editor-status__item editor-status__indent'));
  indent.type = 'button';
  indent.setAttribute('aria-haspopup', 'menu');
  indent.setAttribute('aria-expanded', 'false');
  const endings = createElement('span', 'editor-status__item editor-status__endings');
  const encoding = createElement('span', 'editor-status__item editor-status__encoding');
  const wrap = /** @type {HTMLButtonElement} */ (createElement('button', 'editor-status__item editor-status__wrap'));
  wrap.type = 'button';
  element.append(cursor, indent, endings, encoding, wrap);

  /** @type {EditorStatus|null} */
  let shown = null;
  /** @type {(() => void)|null} */
  let release = null;

  const close = () => {
    const was = release;
    release = null;
    indent.setAttribute('aria-expanded', 'false');
    was?.();
  };

  wrap.addEventListener('click', () => {
    if (shown) handlers.onWrap(!shown.wrap);
  });

  /**
   * One row of the menu.
   * @param {HTMLElement} menu - The menu.
   * @param {string} label - What it says.
   * @param {boolean} checked - Whether it is the current choice.
   * @param {'menuitemradio'|'menuitemcheckbox'} role - Its kind.
   * @param {() => void} run - What picking it does.
   */
  const row = (menu, label, checked, role, run) => {
    // Several rows are on at once (a kind, a size, a switch), so each says so
    // by its check rather than by a filled row.
    const item = createElement('li', 'menu-item editor-status-menu__item');
    item.setAttribute('role', role);
    item.setAttribute('aria-checked', String(checked));
    item.tabIndex = -1;
    // A fixed gutter for the tick keeps the rows without one in line.
    const tick = createElement('span', 'editor-status-menu__check');
    tick.setAttribute('aria-hidden', 'true');
    if (checked) tick.innerHTML = CHECK_SVG;
    item.append(tick, createElement('span', 'text-truncate', label));
    item.addEventListener('click', () => {
      close();
      run();
    });
    menu.appendChild(item);
  };

  /**
   * @param {HTMLElement} menu - The menu.
   * @param {string} label - The header's words.
   */
  const header = (menu, label) => {
    const item = createElement('li', 'menu-header menu-header-plain caps-label', label);
    item.setAttribute('role', 'none');
    menu.appendChild(item);
  };

  const open = () => {
    if (release) {
      close();
      return;
    }
    const status = shown;
    if (!status) return;
    const current = status.indentation;
    const menu = createElement('menu', 'dropdown-menu is-open editor-status-menu');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', t('Indentation'));

    header(menu, t('Indent with'));
    row(menu, t('Tabs'), current.tabs, 'menuitemradio', () => handlers.onIndentation({ ...current, tabs: true }));
    row(menu, t('Spaces'), !current.tabs, 'menuitemradio', () => handlers.onIndentation({ ...current, tabs: false }));
    header(menu, current.tabs ? t('Tab width') : t('Spaces per level'));
    for (const size of [2, 4, 8]) {
      row(menu, String(size), current.size === size, 'menuitemradio', () => handlers.onIndentation({ ...current, size }));
    }
    const divider = createElement('li', 'menu-divider');
    divider.setAttribute('role', 'separator');
    menu.appendChild(divider);
    row(menu, t('Detect from the file'), !status.indentationChosen, 'menuitemcheckbox', () => handlers.onIndentation(null));
    row(menu, t('Show whitespace'), status.whitespace, 'menuitemcheckbox', () => handlers.onWhitespace(!status.whitespace));

    release = presentPopup({
      surface: menu,
      anchor: indent,
      id: 'editor-status-menu',
      gap: 4,
      onClose: () => {
        if (release) close();
      },
      insideSelectors: [menu],
    });
    indent.setAttribute('aria-expanded', 'true');
    attachMenuKeyboard(menu, { close, autoFocus: false });
    focusMenuChoice(menu);
  };
  attachMenuTrigger(indent, open);

  return {
    element,
    close,
    update(status) {
      shown = status;
      const { line, column, selected, carets } = status.cursor;
      cursor.textContent = carets > 1
        ? t('{carets} cursors', { carets })
        : selected > 0
          ? t('Ln {line}, Col {column} ({selected} selected)', { line, column, selected })
          : t('Ln {line}, Col {column}', { line, column });

      const { tabs, size } = status.indentation;
      indent.textContent = tabs ? t('Tabs: {size}', { size }) : t('Spaces: {size}', { size });
      indent.title = status.indentationChosen
        ? t('Indentation, as you chose it. Click to change.')
        : t('Indentation, as detected from the file. Click to change.');

      const format = status.format;
      endings.hidden = !format;
      encoding.hidden = !format;
      if (format) {
        const mixed = format.lineEndings === 'mixed';
        // i18n-ignore: the names of line endings, written the same in every language
        const named = format.lineEndings === 'crlf' ? 'CRLF' : 'LF';
        endings.textContent = mixed ? t('Mixed') : named;
        endings.classList.toggle('editor-status__item--warn', mixed);
        endings.title = mixed
          ? t('Some lines end in CRLF and some in LF. Saving makes them all LF.')
          : format.lineEndings === 'crlf'
            ? t('Lines end in CRLF (Windows). Saving keeps them.')
            : t('Lines end in LF.');
        /** @type {Record<string, string>} */
        const names = { 'utf-8-bom': t('UTF-8 with BOM'), 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE' };
        // i18n-ignore: an encoding's name, written the same in every language
        const plain = 'UTF-8';
        encoding.textContent = names[format.encoding] || plain;
        encoding.title = t('The file is saved in this encoding.');
      }

      wrap.textContent = t('Wrap');
      wrap.setAttribute('aria-pressed', String(status.wrap));
      wrap.title = withShortcut(status.wrap ? t('Stop wrapping long lines') : t('Wrap long lines'), 'file-toggle-wrap');
    },
  };
}
