//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Git pin tests for its sizes: which mode a size puts it in, the Refs sidebar
 * a full-width pin shows beside Changes and History, and the chip's commit
 * popover. The fake services are git-pin-helpers'.
 * @module _tests/git-layout-test
 */

import GitPin from '../pins/git-pin.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { changesOf, manifestOf, mountPin, patchOf, refsOf, shaOf, treeOf } from './git-pin-helpers.js';

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test label.
   * @param {() => Promise<void>|void} fn - Test body.
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    } finally {
      for (const pop of document.querySelectorAll('.git-pop, .juggler-context-menu')) pop.remove();
    }
  }

  const pin = new GitPin();
  const staged = { path: 'a.js', index: 'M', worktree: '.', staged: { added: 1, removed: 0 } };

  /**
   * @param {any} m - The mounted pin.
   * @returns {HTMLElement} The pin's root.
   */
  const rootOf = (m) => /** @type {HTMLElement} */ (m.body.querySelector('.git-pin'));
  /**
   * @param {any} m - The mounted pin.
   * @returns {HTMLElement} The Refs place.
   */
  const refsPlace = (m) => /** @type {HTMLElement} */ (m.body.querySelector('.git-pin__place--refs'));

  await test('each size puts the pin in its mode, and only a full or column one shows the Refs sidebar', async () => {
    /** @type {[string, string, string, number?][]} */
    const sizes = [
      ['20rem', '30rem', 'stack'], ['20rem', '40rem', 'stack'], ['48rem', '30rem', 'split'], ['48rem', '36rem', 'column'],
      // Full only once the room beside the sidebar holds two panes of 24rem:
      // short of that, two columns are too narrow to read.
      ['60rem', '40rem', 'column'], ['60rem', '30rem', 'split'], ['63rem', '30rem', 'full'], ['70rem', '40rem', 'full'],
      // A sidebar widened to 20rem takes that room.
      ['66rem', '40rem', 'column', 20], ['70rem', '40rem', 'full', 20],
      ['30rem', '4rem', 'chip'],
    ];
    for (const [width, height, mode, sidebarRem] of sizes) {
      // The mode, and the styles it decides, are the pin's at mount: no read
      // has to land first.
      const config = sidebarRem ? { splits: { sidebar: sidebarRem } } : undefined;
      const m = mountPin(pin, { place: 'changes', changes: changesOf([staged]), width, height, ...(config ? { config } : {}) });
      try {
        const at = `${width}×${height}${sidebarRem ? ` with a ${sidebarRem}rem sidebar` : ''}`;
        assert(rootOf(m).dataset.mode === mode, `${at} is ${mode}: ${rootOf(m).dataset.mode}`);
        const sidebar = getComputedStyle(refsPlace(m)).display !== 'none';
        const withSidebar = mode === 'full' || mode === 'column';
        assert(sidebar === withSidebar, `${mode}: the Refs sidebar is ${sidebar ? 'shown' : 'hidden'}`);
        if (withSidebar) {
          const detail = /** @type {HTMLElement} */ (refsPlace(m).querySelector('.git-refs__detail'));
          assert(getComputedStyle(detail).display === 'none', 'the sidebar is the Refs list alone');
          const tab = /** @type {HTMLElement} */ (m.body.querySelector('.git-pin__place-btn[data-place="refs"]'));
          assert(getComputedStyle(tab).display === 'none', 'and the Refs tab gives way to it');
        }
        const places = /** @type {HTMLElement} */ (m.body.querySelector('.git-pin__places'));
        assert((getComputedStyle(places).display === 'none') === (mode === 'chip'), `${mode}: the switcher only goes in a chip`);
      } finally {
        m.teardown();
      }
    }
  });

  await test('Review stays inside the pin at every size, with a long diff, many or few files and comments: its panes scroll', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => ({ kind: 'add', newLine: i + 1, text: `line ${i}` }));
    /** @type {[string, string, number][]} */
    const cases = [];
    // A short list (review-panel's SHORT_LIST_UP_TO, ten) is drawn above the
    // diff whole; a short pin has less room than ten rows and the footer.
    for (const width of ['20rem', '48rem', '70rem']) {
      for (const height of ['30rem', '16rem']) {
        for (const count of [40, 10]) cases.push([width, height, count]);
      }
    }
    // A column: the sidebar beside a panel of under 34rem.
    for (const count of [40, 10]) cases.push(['46rem', '40rem', count]);
    for (const [width, height, count] of cases) {
      const files = Array.from({ length: count }, (_, i) => ({ path: `src/f${i}.js`, index: 'M', worktree: '.', added: 1, removed: 0 }));
      const at = `${width}×${height}, ${count} files`;
      const m = mountPin(pin, {
        place: 'review',
        width,
        height,
        manifest: manifestOf(files),
        patch: (/** @type {string} */ _repo, /** @type {string} */ path) => patchOf(path, {
          added: 400, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 400, heading: '', lines }],
        }),
        draft: { version: 1, base: 'head', comments: [{
          id: 'c1', group: '', path: 'src/f0.js', side: 'file', lineText: [], body: 'x', revision: 'rev1', createdAt: 1, updatedAt: 1,
        }] },
        refs: refsOf({ branches: Array.from({ length: 80 }, (_, i) => ({ name: `b${i}`, sha: shaOf(i), subject: 'S' })) }),
      });
      try {
        await waitFor(() => m.body.querySelector('.review-panel diff-viewer .diff-line'), `${at}: the diff drawn`);
        // With the Refs sidebar: full, or a column.
        const full = width === '70rem' || width === '46rem';
        if (full) await waitFor(() => m.body.querySelector('.git-refs__row[data-key="br:b79"]'), `${at}: the sidebar drawn`);
        const root = /** @type {HTMLElement} */ (m.body.querySelector('.git-pin'));
        const bottom = m.body.getBoundingClientRect().bottom;
        const boxes = ['.git-pin', '.git-pin__place--review', '.review-panel', '.review-panel__main', '.review-panel__rail',
          '.review-panel__diff', '.review-panel__footer', ...(full ? ['.git-refs'] : [])];
        for (const selector of boxes) {
          const box = m.body.querySelector(selector)?.getBoundingClientRect();
          assert(box !== undefined && box.bottom <= bottom + 1, `${at}: ${selector} ends at ${box?.bottom}, past the pin's ${bottom}`);
        }
        assert(root.scrollHeight <= root.clientHeight + 1, `${at}: the pin itself grew: ${root.scrollHeight} > ${root.clientHeight}`);
        const panelEl = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel'));
        // A rail above the diff that never yields its rows leaves the diff no
        // room, and pushes the diff's head out of the bottom of the panel.
        const parts = [...panelEl.children].map((c) => `${c.className} ${Math.round(c.getBoundingClientRect().height)}px`).join(', ');
        assert(panelEl.scrollHeight <= panelEl.clientHeight + 1, `${at}: the panel's content overflows it: ${panelEl.scrollHeight} > ${panelEl.clientHeight} (${parts})`);
        // At 16rem the scope row and the footer leave the rail and the diff
        // together under 6rem: staying inside is all that can be asked there.
        const viewer = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel__diff diff-viewer'));
        assert(height !== '30rem' || viewer.clientHeight >= 48, `${at}: the diff is left ${viewer.clientHeight}px (${parts})`);
      } finally {
        m.teardown();
      }
    }
  });

  await test('a full pin never shows Refs as a place or a tab: Refs chosen is History with the sidebar', async () => {
    for (const place of ['refs', 'review']) {
      const m = mountPin(pin, { place, changes: changesOf([staged]), width: '70rem' });
      try {
        const tab = /** @type {HTMLElement} */ (m.body.querySelector('.git-pin__place-btn[data-place="refs"]'));
        assert(getComputedStyle(tab).display === 'none', `${place}: no Refs tab`);
        const shown = rootOf(m).dataset.place;
        assert(shown === (place === 'refs' ? 'history' : 'review'), `${place} shows ${shown}`);
        assert(getComputedStyle(refsPlace(m)).display !== 'none', `${place}: with the Refs sidebar beside it`);
        if (place === 'refs') {
          // Chosen, not shown: a narrower pin goes back to the Refs place.
          assert(m.configWrites().every((/** @type {any} */ w) => w.config.place !== 'history'), 'and Refs stays the place chosen');
        }
      } finally {
        m.teardown();
      }
    }
  });

  await test('a full pin reads the Refs sidebar beside Changes; a split one leaves Refs unread', async () => {
    const wide = mountPin(pin, { place: 'changes', changes: changesOf([staged]), width: '70rem' });
    const narrow = mountPin(pin, { place: 'changes', changes: changesOf([staged]), width: '48rem' });
    try {
      // A read is asked as it is requested, so mounting is the whole of it.
      const kinds = (/** @type {any} */ m) => m.reads().map((/** @type {any} */ r) => r.kind);
      assert(kinds(wide).includes('refs') && kinds(wide).includes('worktrees'), `full reads the sidebar: ${JSON.stringify(kinds(wide))}`);
      assert(!kinds(narrow).includes('refs'), `split does not: ${JSON.stringify(kinds(narrow))}`);
      // The project's lone checkout is no row of its own: the section is empty.
      await waitFor(() => wide.body.querySelector('.git-refs__sect[data-section="worktrees"][data-empty]'), 'the sidebar drawn');
    } finally {
      wide.teardown();
      narrow.teardown();
    }
  });

  await test('a click in the sidebar shows a branch in History, views a worktree, and reviews a stash', async () => {
    const tip = shaOf(7);
    const stash = shaOf(8);
    const m = mountPin(pin, {
      place: 'changes',
      changes: changesOf([staged]),
      width: '70rem',
      refs: refsOf({ branches: [{ name: 'feat', sha: tip, subject: 'Feat' }], stashes: [{ sha: stash, message: 'wip' }] }),
      worktrees: { repo: '', trees: [treeOf({ main: true, current: true }), treeOf({ path: '/tmp/wt', branch: 'other', tree: 'ws1' })] },
    });
    try {
      const row = (/** @type {string} */ key) => /** @type {HTMLElement|null} */ (m.body.querySelector(`.git-refs__row[data-key="${key}"]`));
      const click = (/** @type {string} */ key) => {
        const name = row(key)?.querySelector('.git-refs__name');
        if (!(name instanceof HTMLElement)) throw new Error(`no row ${key}`);
        name.click();
      };
      await waitFor(() => row('br:feat') && row('wt:/tmp/wt') && row(`st:${stash}`), 'the sidebar rows');
      click('br:feat');
      assert(rootOf(m).dataset.place === 'history', `a branch brings History forward: ${rootOf(m).dataset.place}`);
      await waitFor(() => m.reads().some((/** @type {any} */ r) => r.kind === 'commit' && r.options.commit === tip), 'its tip shown');

      click('wt:/tmp/wt');
      const write = m.configWrites().at(-1);
      assert(write?.config.workspace === 'ws1' && write.options.inPlace === true, `a worktree is viewed, in place: ${JSON.stringify(write)}`);

      // The tree it now views is read afresh, sidebar and all.
      await waitFor(() => row(`st:${stash}`), 'the new tree\'s sidebar');
      click(`st:${stash}`);
      assert(rootOf(m).dataset.place === 'review', `a stash opens Review: ${rootOf(m).dataset.place}`);
      assert(getComputedStyle(refsPlace(m)).display !== 'none' && row(`st:${stash}`)?.getAttribute('aria-selected') === 'true',
        'beside the sidebar, the stash marked as the one shown');
      // Its changes, by its message, as a visit: the pin's own comparison is
      // not changed, and Back returns to the place the stash was clicked beside.
      await waitFor(() => m.reviewOptions().some((/** @type {any} */ o) => o.scope === `${stash}^1..${stash}`), 'the stash read');
      assert(!m.configWrites().some((/** @type {any} */ w) => w.config.scope), `the pin keeps its comparison: ${JSON.stringify(m.configWrites())}`);
      const named = m.body.querySelector('.git-pin__scope-select')?.textContent || '';
      assert(named.includes('Stash “wip”'), `named by its message, not git's notation: ${named}`);
      // Once, by the control: the words beside it do not say it again.
      const beside = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.review-panel__scope-text'), 'the stash drawn'));
      assert(!(beside.textContent || '').includes('wip'), `the scope row repeats the control: ${beside.textContent}`);
      const back = /** @type {HTMLElement} */ (m.body.querySelector('.git-pin__scope-back'));
      assert(!back.hidden && back.textContent === '‹ Back to History', `the way back: ${back.textContent}`);
      back.click();
      assert(rootOf(m).dataset.place === 'history', `Back returns to History: ${rootOf(m).dataset.place}`);
    } finally {
      m.teardown();
    }
  });

  await test('a split keeps where it was left, moves with the arrow keys, is saved, and goes back on a double-click', async () => {
    // Stored past its bound, which it is held to.
    const m = mountPin(pin, { place: 'changes', changes: changesOf([staged]), width: '48rem', config: { splits: { changes: 0.95, nonsense: 3 } } });
    try {
      const list = /** @type {HTMLElement} */ (m.body.querySelector('.git-changes__list'));
      const handle = /** @type {HTMLElement} */ (m.body.querySelector('.git-changes__body > .git-split'));
      assert(getComputedStyle(handle).display !== 'none', 'a split shows its handle');
      const body = /** @type {HTMLElement} */ (m.body.querySelector('.git-changes__body'));
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      // 85% of the body, less the 16rem the detail keeps.
      const widest = body.clientWidth - 16 * rem;
      assert(Math.abs(list.offsetWidth - widest) <= 1, `the list as wide as the detail lets it be: ${list.offsetWidth} vs ${widest}`);
      const before = Math.round(body.clientWidth * 0.42);
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      assert(Math.abs(list.offsetWidth - before) <= 1, `a double-click puts it back: ${list.offsetWidth} vs ${before}`);
      assert(!('splits' in (m.configWrites().at(-1)?.config || {})), `and forgets it: ${JSON.stringify(m.configWrites().at(-1)?.config)}`);
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const write = m.configWrites().at(-1);
      assert(write?.config.splits?.changes === 0.44 && write.options.inPlace === true, `saved in place: ${JSON.stringify(write)}`);
      assert(list.offsetWidth > before, `the list grew: ${list.offsetWidth} > ${before}`);
    } finally {
      m.teardown();
    }
  });

  await test('widening the sidebar of a full pin past the room for two panes makes it a column', async () => {
    const m = mountPin(pin, { place: 'history', changes: changesOf([staged]), width: '64.5rem', height: '40rem' });
    try {
      assert(rootOf(m).dataset.mode === 'full', `64.5rem with a 14rem sidebar is full: ${rootOf(m).dataset.mode}`);
      const handle = /** @type {HTMLElement} */ (m.body.querySelector('.git-refs > .git-split--sidebar'));
      // 64.5 - 16 leaves the 48rem two panes need; 64.5 - 17 does not.
      for (let i = 0; i < 2; i++) handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      assert(rootOf(m).dataset.mode === 'full', `a 16rem sidebar leaves it full: ${rootOf(m).dataset.mode}`);
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      assert(m.configWrites().at(-1)?.config.splits?.sidebar === 17, `the sidebar saved at 17rem: ${JSON.stringify(m.configWrites().at(-1)?.config)}`);
      assert(rootOf(m).dataset.mode === 'column', `a 17rem sidebar makes it a column, there and then: ${rootOf(m).dataset.mode}`);
    } finally {
      m.teardown();
    }
  });

  await test('a column puts each list above its detail beside the sidebar, with a split of its own', async () => {
    for (const place of ['changes', 'history']) {
      const m = mountPin(pin, { place, changes: changesOf([staged]), width: '46rem', height: '40rem', config: { splits: { [place]: 0.7 } } });
      try {
        assert(rootOf(m).dataset.mode === 'column', `46rem×40rem is a column: ${rootOf(m).dataset.mode}`);
        const body = /** @type {HTMLElement} */ (m.body.querySelector(`.git-${place}__body`));
        const list = /** @type {HTMLElement} */ (m.body.querySelector(`.git-${place}__list`));
        const detail = /** @type {HTMLElement} */ (m.body.querySelector(`.git-${place}__detail`));
        const l = list.getBoundingClientRect();
        const d = detail.getBoundingClientRect();
        assert(l.bottom <= d.top + 1 && Math.abs(l.width - d.width) <= 1, `${place}: the list above the detail, as wide: list ${l.top}-${l.bottom} ×${l.width}, detail ${d.top}-${d.bottom} ×${d.width}`);
        assert(d.height > l.height, `${place}: the detail has the most of the height: ${d.height} vs ${l.height}`);
        assert(refsPlace(m).getBoundingClientRect().right <= l.left + 1, `${place}: beside the sidebar`);
        // The side-by-side split, stored at 70%, is not this one's.
        const shown = [...body.querySelectorAll(':scope > .git-split')].filter((h) => getComputedStyle(h).display !== 'none');
        const handle = /** @type {HTMLElement} */ (shown[0]);
        assert(shown.length === 1 && handle.getAttribute('data-split') === `${place}-rows`, `${place}: the rows handle alone: ${shown.map((h) => h.getAttribute('data-split'))}`);
        const h = handle.getBoundingClientRect();
        assert(Math.abs((h.top + h.height / 2) - l.bottom) <= 2 && h.width >= l.width - 1, `${place}: the handle lies along the line between them: ${h.top}+${h.height} vs ${l.bottom}`);
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        const write = m.configWrites().at(-1);
        const start = place === 'changes' ? 0.3 : 0.35;
        assert(write?.config.splits?.[`${place}-rows`] === Math.round((start + 0.02) * 1000) / 1000 && write.config.splits?.[place] === 0.7, `${place}: saved apart from the side-by-side one: ${JSON.stringify(write?.config.splits)}`);
        assert(list.getBoundingClientRect().height > l.height, `${place}: the list grew downwards`);
      } finally {
        m.teardown();
      }
    }
  });

  await test('Review\'s list above its diff has a split of its own, kept with the pin\'s; beside the diff it has none', async () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: `src/f${i}.js`, index: 'M', worktree: '.', added: 1, removed: 0 }));
    // A stack, and a split, whose panel is wide enough for the list beside the diff.
    for (const [width, height, above] of /** @type {const} */ ([['20rem', '36rem', true], ['48rem', '30rem', false]])) {
      const m = mountPin(pin, {
        place: 'review', width, height, manifest: manifestOf(files),
        config: { splits: { 'review-rows': 0.5, changes: 0.6 } },
      });
      try {
        await waitFor(() => m.body.querySelector('.review-panel__rail .review-panel__file'), `${width}: the list drawn`);
        const handle = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel__main > .review-panel__split'));
        const shown = getComputedStyle(handle).display !== 'none';
        assert(shown === above, `${width}: the handle is ${shown ? 'shown' : 'hidden'}`);
        if (!above) continue;
        const main = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel__main'));
        const rail = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel__rail'));
        const before = rail.getBoundingClientRect().height;
        assert(Math.abs(before - main.clientHeight * 0.5) <= 1, `the list is the share it was left at: ${before} of ${main.clientHeight}`);
        const h = handle.getBoundingClientRect();
        const r = rail.getBoundingClientRect();
        const d = /** @type {HTMLElement} */ (m.body.querySelector('.review-panel__diff')).getBoundingClientRect();
        assert(h.top >= r.bottom - 1 && h.bottom <= d.top + 1 && h.height > 0, `the handle lies between the list and the diff: ${r.bottom} ≤ ${h.top}-${h.bottom} ≤ ${d.top}`);
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        const write = m.configWrites().at(-1);
        assert(write?.config.splits?.['review-rows'] === 0.52 && write.config.splits?.changes === 0.6 && write.options.inPlace === true,
          `saved in place beside the others: ${JSON.stringify(write)}`);
        assert(rail.getBoundingClientRect().height > before, 'the list grew downwards');
        handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        const reset = m.configWrites().at(-1)?.config.splits;
        assert(reset && !('review-rows' in reset) && reset.changes === 0.6, `a double-click forgets it alone: ${JSON.stringify(reset)}`);
      } finally {
        m.teardown();
      }
    }
  });

  await test('a chip commits from a popover holding the commit box itself, which goes back when it closes', async () => {
    const m = mountPin(pin, { place: 'changes', changes: changesOf([staged]), width: '30rem', height: '4rem' });
    try {
      const primary = /** @type {HTMLButtonElement} */ (m.body.querySelector('.git-pin__primary'));
      await waitFor(() => primary.dataset.kind === 'commit', 'the Commit primary');
      const inList = () => Boolean(m.body.querySelector('.git-changes__list > .git-commit'));
      const popped = () => /** @type {HTMLTextAreaElement|null} */ (document.querySelector('.git-pop .git-commit .git-commit__msg'));
      assert(inList(), 'the box starts in the list');

      primary.click();
      assert(Boolean(popped()) && !inList(), 'Commit with no message opens the box on a popover');
      assert(/develop/.test(document.querySelector('.git-pop')?.textContent || ''), 'saying which branch it commits to');
      popped()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      assert(!popped() && inList(), 'Escape puts it back');

      primary.click();
      const field = popped();
      if (!field) throw new Error('no popover the second time');
      field.value = 'From the chip';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      const op = m.runs()[0]?.op;
      assert(op?.kind === 'commit' && op.message === 'From the chip', `⌘↵ commits what was typed there: ${JSON.stringify(op)}`);
      await waitFor(() => !popped() && inList(), 'the popover closed, the box home');
    } finally {
      m.teardown();
    }
  });

  return { passed, failed, errors };
}
