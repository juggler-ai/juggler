//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Folding a row of tabs into "⋯ N" — the board window's title bar.
 *
 * The invariant these pin: the selected tab is never folded away, whatever the
 * row's width. A title bar that hid the tab being read would leave the window
 * showing a pin nothing on screen names, and nothing about that looks broken.
 * @module unit-tests/fold-tabs-test
 */

import { foldTabs } from '../../js/utils/fold-tabs.js';
import { assert, waitFor } from '../utilities/test-helpers.js';
import '../../js/components/pinboard-tabbar.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run fold-tabs tests.
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test name
   * @param {() => Promise<void>|void} fn - Test body
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  const four = [10, 10, 10, 10];

  await test('a row that fits folds nothing', () => {
    const folded = foldTabs({ widths: four, selected: 0, available: 40, overflowWidth: 5, gap: 0 });
    assert(folded.length === 0, `nothing to fold, got ${folded.join(',')}`);
  });

  await test('tabs fold from the end, and the overflow button is made room for', () => {
    // 40 of tabs in 35: dropping the last leaves 30, plus the 5-wide "⋯ 1" is 35.
    const folded = foldTabs({ widths: four, selected: 0, available: 35, overflowWidth: 5, gap: 0 });
    assert(folded.join(',') === '3', `the end-most tab folds, got ${folded.join(',')}`);
  });

  await test('the selected tab never folds, even when it is the last', () => {
    const folded = foldTabs({ widths: four, selected: 3, available: 25, overflowWidth: 5, gap: 0 });
    assert(!folded.includes(3), `the selected tab stays, got ${folded.join(',')}`);
    assert(folded.join(',') === '1,2', `the ones before it fold instead, from the end, got ${folded.join(',')}`);
  });

  await test('the selected tab stays even when it is wider than the row', () => {
    const folded = foldTabs({ widths: [50, 10, 10], selected: 0, available: 30, overflowWidth: 5, gap: 0 });
    assert(folded.join(',') === '1,2', `everything else folds and the selected tab stays, got ${folded.join(',')}`);
  });

  await test('the gaps between tabs count against the room', () => {
    // 4 tabs and 3 gaps of 2 is 46: too wide for 45 although the tabs alone fit.
    const folded = foldTabs({ widths: four, selected: 0, available: 45, overflowWidth: 5, gap: 2 });
    assert(folded.join(',') === '3', `a gap is room the tabs cannot use, got ${folded.join(',')}`);
  });

  await test('with no tab selected the row still folds from the end', () => {
    const folded = foldTabs({ widths: four, selected: -1, available: 25, overflowWidth: 5, gap: 0 });
    assert(folded.join(',') === '2,3', `got ${folded.join(',')}`);
  });

  await test('a title-bar row names every tab while there is room, and opens out again when room returns', async () => {
    // The row is as wide as its tabs, so the room it has is what its parent
    // leaves it. Measured from the row itself, a row that had shrunk once stayed
    // shrunk: its own width was all it ever thought it had.
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:6px;width:1000px';
    const tabbar = /** @type {any} */ (document.createElement('pinboard-tabbar'));
    tabbar.setAttribute('orientation', 'horizontal');
    const add = document.createElement('button');
    add.style.cssText = 'flex:none;width:28px';
    bar.append(tabbar, add);
    document.body.appendChild(bar);
    try {
      tabbar.setTabs([
        { id: 'a', title: 'Git changes', icon: 'icon-git', colour: '', section: '' },
        { id: 'b', title: 'Project files', icon: 'icon-folder', colour: '', section: '' },
        { id: 'c', title: 'Background tasks', icon: 'icon-terminal', colour: '', section: '' },
      ], 'a');
      const overflow = () => /** @type {HTMLElement} */ (tabbar.querySelector('.pinboard-tabbar__overflow'));
      const iconOnly = () => tabbar.querySelectorAll('.pinboard-tab.is-icon-only').length;
      const state = () => `${iconOnly()} icon-only, overflow ${overflow().hidden ? 'hidden' : `"${overflow().textContent}"`}`;

      await waitFor(() => iconOnly() === 0 && overflow().hidden,
        () => `three tabs in 1000px all keep their names, got ${state()}`);

      // A resize reaches the row through a ResizeObserver, which a lane that
      // never paints does not deliver; fit() is the refold it runs.
      bar.style.width = '120px';
      tabbar.fit();
      assert(iconOnly() > 0 || !overflow().hidden,
        `three named tabs do not fit 120px, got ${state()}`);
      assert(!tabbar.querySelector('.pinboard-tab.is-selected.is-icon-only'),
        'the selected tab keeps its name however little room there is');

      bar.style.width = '1000px';
      tabbar.fit();
      assert(iconOnly() === 0 && overflow().hidden === true,
        `widened again, every tab gets its name back, got ${state()}`);
    } finally {
      bar.remove();
    }
  });

  return { passed, failed, errors };
}
