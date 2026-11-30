//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The list of memory entries, each with its date, its text and a control that
 * deletes it — the one drawing of it, shared by the Memory pin and the memory
 * context item's properties panel.
 *
 * A deletion reads the file again before writing, so it keeps whatever changed
 * since the list was drawn, and writes only when the entry is still there to
 * remove. How the file is read and written, what is drawn afterwards and where
 * a failure is shown are the caller's.
 * @module lib/memory-list
 */

import { translator } from 'juggler/i18n';
import { createElement, errorText, injectStylesOnce } from 'juggler/ui';
import { removeEntry } from './memory-format.js';

const t = translator('@juggler/core');

injectStylesOnce('memory-list-styles', `
.memory-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.memory-entry {
  display: flex; align-items: baseline; gap: var(--space-8);
  font-size: var(--font-size-base); line-height: var(--leading-normal);
  color: var(--context-item-text, var(--text-primary));
}

.memory-date {
  flex-shrink: 0; font-family: var(--font-mono); font-size: var(--font-size-xs);
  opacity: 0.6; white-space: nowrap;
}

.memory-text {
  flex: 1;
  min-width: 0;
}

.memory-delete {
  flex-shrink: 0;
  opacity: 0.5;
  transition: opacity var(--duration-base);
}
.memory-delete:hover { opacity: 1; }
`);

/**
 * How a caller's list reads, writes, redraws and reports.
 * @typedef {object} MemoryListOptions
 * @property {() => Promise<string>} read - The file as it is now, read again for each deletion
 * @property {(content: string) => Promise<void>} write - Write the file back, entry removed
 * @property {() => Promise<void>|void} redraw - Draw the file again once a deletion is written
 * @property {(message: string) => void} showError - Show a deletion's failure, already translated
 * @property {() => boolean} [isGone] - Whether the view has gone, so a failure is no one's to see
 */

/**
 * Draw the entries as a list, for the caller to place.
 * @param {import('./memory-format.js').MemoryEntry[]} entries - The entries, in file order.
 * @param {MemoryListOptions} options - The caller's reads, writes and reports.
 * @returns {HTMLElement} The list.
 */
export function renderMemoryList(entries, { read, write, redraw, showError, isGone = () => false }) {
  const list = createElement('ul', 'memory-list');
  for (const entry of entries) {
    const li = createElement('li', 'memory-entry');
    if (entry.date) li.appendChild(createElement('span', 'memory-date', entry.date));
    li.appendChild(createElement('span', 'memory-text', entry.text));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'memory-delete icon-btn';
    del.title = t('Forget this');
    del.setAttribute('aria-label', t('Delete memory item'));
    del.innerHTML = '<span class="icon-trashcan"></span>';
    del.addEventListener('click', async (event) => {
      event.stopPropagation();
      del.disabled = true;
      try {
        const { content: next, removed } = removeEntry(await read(), entry);
        if (removed) await write(next);
        await redraw();
      } catch (error) {
        if (isGone()) return;
        del.disabled = false;
        showError(t("Couldn't delete it. {error}", { error: errorText(error) }));
      }
    });
    li.appendChild(del);
    list.appendChild(li);
  }
  return list;
}
