//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Which tabs of a one-row strip to fold behind a "⋯ N" button.
 *
 * The end-most tabs go first, because the start of the row is what the eye
 * returns to. The selected tab never goes, whatever the row's width: a strip
 * that hid the tab being read would leave the window showing something nothing
 * on screen names. Once anything is folded the button takes room of its own,
 * so it is counted in.
 * @module utils/fold-tabs
 */

/**
 * @param {object} row - The row as measured.
 * @param {number[]} row.widths - Each tab's width, in display order.
 * @param {number} row.selected - The selected tab's index, or -1 for none.
 * @param {number} row.available - The room the row has.
 * @param {number} row.overflowWidth - How wide the "⋯ N" button is.
 * @param {number} row.gap - The space between neighbouring items.
 * @returns {number[]} The indices to fold, ascending.
 */
export function foldTabs({ widths, selected, available, overflowWidth, gap }) {
  /**
   * @param {number[]} shown - Indices left in the row.
   * @param {boolean} withButton - Whether "⋯ N" is in it too.
   * @returns {number} The width the row needs.
   */
  const need = (shown, withButton) => {
    const items = shown.length + (withButton ? 1 : 0);
    const width = shown.reduce((sum, i) => sum + (widths[i] || 0), 0) + (withButton ? overflowWidth : 0);
    return width + Math.max(0, items - 1) * gap;
  };
  let shown = widths.map((_, i) => i);
  if (need(shown, false) <= available) return [];
  /** @type {number[]} */
  const folded = [];
  for (let i = widths.length - 1; i >= 0 && need(shown, true) > available; i--) {
    if (i === selected) continue;
    folded.unshift(i);
    shown = shown.filter((index) => index !== i);
  }
  return folded;
}
