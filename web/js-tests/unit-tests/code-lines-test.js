//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Line-numbered code rendering tests.
 *
 * A short file renders every line. A long one renders only what its scroller
 * can show, between spacers standing in for the rest — the whole file is still
 * there to scroll through, and the last line is the last line.
 * @module unit-tests/code-lines-test
 */

import { createFileContentBlock } from '../../sdk/lib/context-item-utils.js';
import { EAGER_LINE_LIMIT, renderLineNumberedCode } from '../../sdk/lib/code-lines.js';
import { assert, waitFor } from '../utilities/test-helpers.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * A line that names its own number, except every seventh, which is blank: an
 * empty block would collapse to no height without `.ci-line`'s min-height, and
 * the row arithmetic would drift. Seven so it never coincides with a round line
 * count under test.
 * @param {number} number - 1-based line number
 * @returns {string} That line's text
 */
function lineText(number) {
  return number % 7 === 0 ? '' : `const line${number} = ${number};`;
}

/**
 * @param {number} lines - How many lines
 * @returns {string} Source whose every line names its own number
 */
function makeSource(lines) {
  /** @type {string[]} */
  const out = [];
  for (let i = 1; i <= lines; i++) out.push(lineText(i));
  return out.join('\n');
}

/**
 * @param {HTMLElement} el - Rendered block
 * @returns {number[]} Line numbers currently in the DOM
 */
function renderedNumbers(el) {
  return [...el.querySelectorAll('.ci-line')]
    .map((line) => Number(/** @type {HTMLElement} */ (line).dataset.line));
}

/**
 * @param {HTMLElement} row - A rendered row
 * @param {number} offset - Character offset into its text
 * @returns {[Text, number]} The text node and offset within it
 */
function pointIn(row, offset) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let left = offset;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = /** @type {Text} */ (node).data.length;
    if (left <= length) return [/** @type {Text} */ (node), left];
    left -= length;
  }
  throw new Error(`row ${row.dataset.line} is shorter than ${offset}`);
}

/**
 * @param {HTMLElement} el - Rendered block
 * @param {number} number - A line number
 * @returns {HTMLElement} That line's row, which must be drawn
 */
function rowOf(el, number) {
  const row = /** @type {HTMLElement|null} */ (el.querySelector(`.ci-line[data-line="${number}"]`));
  if (!row) throw new Error(`line ${number} is not drawn (drawn: ${renderedNumbers(el)[0]}..${renderedNumbers(el).at(-1)})`);
  return row;
}

/**
 * Select from `fromOffset` into line `from` to `toOffset` into line `to`, as a
 * reader dragging down the block would, and describe the selection so a later
 * one can be compared with it.
 * @param {HTMLElement} el - Rendered block
 * @param {number} from - First line number
 * @param {number} fromOffset - Offset into its text
 * @param {number} to - Last line number
 * @param {number} toOffset - Offset into its text
 * @returns {() => string} Reads the selection now: its endpoints and text
 */
function selectLines(el, from, fromOffset, to, toOffset) {
  const selection = /** @type {Selection} */ (document.getSelection());
  selection.removeAllRanges();
  selection.setBaseAndExtent(...pointIn(rowOf(el, from), fromOffset), ...pointIn(rowOf(el, to), toOffset));
  // An endpoint as its line and the offset into that line's text, which a row
  // drawn again with the same text keeps, however its markup splits it.
  const point = (/** @type {Node|null} */ node, /** @type {number} */ offset) => {
    const row = /** @type {HTMLElement|null|undefined} */ (
      (node instanceof Element ? node : node?.parentElement)?.closest('.ci-line'));
    if (!node || !row) return null;
    const before = document.createRange();
    before.setStart(row, 0);
    before.setEnd(node, offset);
    return [row.dataset.line, before.toString().length, node.isConnected];
  };
  return () => JSON.stringify({
    anchor: point(selection.anchorNode, selection.anchorOffset),
    focus: point(selection.focusNode, selection.focusOffset),
    text: selection.toString(),
  });
}

/**
 * Every rendered line has its number in the gutter, at exactly its height, and
 * the gutter shows no number without its line.
 * @param {HTMLElement} el - Rendered block
 */
function assertNumbersLevel(el) {
  const rows = /** @type {HTMLElement[]} */ ([...el.querySelectorAll('.ci-line')]);
  const numbers = /** @type {HTMLElement[]} */ ([...el.querySelectorAll('.ci-line-number')]);
  assert(numbers.length === rows.length,
    `${numbers.length} numbers in the gutter for ${rows.length} rendered lines`);
  rows.forEach((row, i) => {
    const number = /** @type {HTMLElement} */ (numbers[i]);
    assert(number.textContent === row.dataset.line,
      `gutter reads ${number.textContent} beside line ${row.dataset.line}`);
    const drift = number.getBoundingClientRect().top - row.getBoundingClientRect().top;
    assert(Math.abs(drift) < 1, `number ${row.dataset.line} sits ${drift.toFixed(1)}px off its line`);
  });
}

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Case name
   * @param {() => Promise<void>} fn - Case body
   * @returns {Promise<void>} Resolves once the case has been recorded
   */
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e?.message ?? e}`);
    }
  };

  const scroller = document.createElement('div');
  scroller.style.cssText = 'position:absolute;left:-9999px;top:0;width:60rem;height:25rem;overflow:auto;';
  document.body.appendChild(scroller);

  /**
   * Scroll the enclosing box and let the block react to it.
   *
   * Assigning `scrollTop` moves the scroller at once, but the scroll event it
   * owes is fired in the rendering update step, which a hidden page defers for
   * as long as it likes — so the event is announced here rather than waited
   * for. It is the listener's response that is under test, not the browser's
   * bookkeeping about when to run it. The block listens for it on the window,
   * in the capture phase, and redraws inside the dispatch, so it has redrawn by
   * the time this returns.
   * @param {number} top - Offset to scroll to
   */
  const scrollTo = (top) => {
    scroller.scrollTop = top;
    // Named separately from what the block did with it, so a fixture that
    // cannot scroll never reads as a window that failed to move.
    const want = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    assert(Math.abs(scroller.scrollTop - want) < 2,
      `the scroller would not move: asked for ${top}, sits at ${scroller.scrollTop}, want ${want}`);
    scroller.dispatchEvent(new Event('scroll'));
  };

  /** @type {Array<() => void>} */
  const cleanups = [];

  /**
   * @param {number} lines - Line count
   * @returns {Promise<HTMLElement>} The attached, settled block
   */
  const mount = async (lines) => {
    const block = createFileContentBlock({
      content: makeSource(lines),
      language: 'javascript',
      lineNumberStart: 1,
    });
    scroller.replaceChildren(block);
    scroller.scrollTop = 0;
    const destroy = /** @type {any} */ (block).destroy;
    if (typeof destroy === 'function') cleanups.push(destroy);
    if (block.querySelector('.ci-line-spacer')) await measured(block);
    return block;
  };

  /**
   * A windowed block draws a provisional window, then measures a row once it
   * has landed and redraws to fit the scroller, setting the spacer below the
   * window to stand in for the rest of the file. That spacer taking a height is
   * the measurement having happened.
   * @param {HTMLElement} block - A windowed block in the document
   * @returns {Promise<unknown>} Once it has measured
   */
  const measured = (block) => waitFor(() => [...block.querySelectorAll('.ci-line-spacer')]
    .some((spacer) => parseFloat(/** @type {HTMLElement} */ (spacer).style.height) > 0),
  'the windowed block to measure a row and size its spacers');

  try {
    await test('a short file renders every line', async () => {
      const lines = 200;
      const block = await mount(lines);
      const numbers = renderedNumbers(block);
      assert(numbers.length === lines, `rendered ${numbers.length} of ${lines} lines`);
      assert(numbers[0] === 1 && numbers[lines - 1] === lines,
        `numbered ${numbers[0]}..${numbers[lines - 1]}, want 1..${lines}`);
      assert(!block.querySelector('.ci-line-spacer'),
        'a fully rendered block should not be windowed');
    });

    // WebKit paints a selection over the whole box of every row it crosses, so
    // a number drawn anywhere inside a row (padding, ::before) is painted over
    // and copied with it. The numbers live in a column of their own.
    await test('line numbers sit outside the selectable code, level with their lines', async () => {
      const block = await mount(20);
      const pre = /** @type {HTMLElement} */ (block.querySelector('pre'));
      const gutter = block.querySelector('.ci-code-gutter');
      assert(!!gutter, 'no gutter column');
      assert(!pre.contains(gutter), 'the gutter is inside the <pre>, where a selection reaches it');
      assert(getComputedStyle(/** @type {Element} */ (gutter)).userSelect === 'none'
        || getComputedStyle(/** @type {Element} */ (gutter)).webkitUserSelect === 'none',
      'the gutter can be selected');
      for (const row of block.querySelectorAll('.ci-line')) {
        const { paddingLeft } = getComputedStyle(row);
        assert(parseFloat(paddingLeft) === 0 && getComputedStyle(row, '::before').content === 'none',
          `line ${/** @type {HTMLElement} */ (row).dataset.line} keeps a gutter inside its own box`);
      }
      assertNumbersLevel(block);
    });

    await test('copying rows copies their text, not their line numbers', async () => {
      const block = await mount(20);
      const rows = /** @type {HTMLElement[]} */ ([...block.querySelectorAll('.ci-line')]);
      // From partway into line 3 to the end of line 5.
      const range = document.createRange();
      range.setStart(...pointIn(/** @type {HTMLElement} */ (rows[2]), 6));
      range.setEnd(...pointIn(/** @type {HTMLElement} */ (rows[4]), lineText(5).length));
      const selection = /** @type {Selection} */ (document.getSelection());
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        const clipboardData = new window.DataTransfer();
        const event = new window.ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
        /** @type {HTMLElement} */ (rows[2]).dispatchEvent(event);
        const want = [lineText(3).slice(6), lineText(4), lineText(5)].join('\n');
        const got = clipboardData.getData('text/plain');
        assert(event.defaultPrevented && got === want,
          `copied ${JSON.stringify(got)}, want ${JSON.stringify(want)} (the selection reads ${JSON.stringify(selection.toString())})`);
      } finally {
        selection.removeAllRanges();
      }
    });

    await test('a file at the eager limit is still rendered whole', async () => {
      const block = await mount(EAGER_LINE_LIMIT);
      assert(renderedNumbers(block).length === EAGER_LINE_LIMIT,
        `rendered ${renderedNumbers(block).length} of ${EAGER_LINE_LIMIT}`);
    });

    await test('a long file renders only a window', async () => {
      const lines = 10000;
      const block = await mount(lines);
      const numbers = renderedNumbers(block);
      assert(numbers.length > 0, 'rendered nothing at all');
      assert(numbers.length < lines / 10,
        `rendered ${numbers.length} of ${lines} lines — that is not a window`);
      assert(numbers[0] === 1, `window starts at ${numbers[0]}, want line 1`);
      // Contiguous, so nothing is silently missing from what is on screen.
      const gap = numbers.findIndex((n, i) => i > 0 && n !== (numbers[i - 1] ?? 0) + 1);
      assert(gap === -1, `window is not contiguous at index ${gap} (${numbers[gap]})`);
    });

    await test('the scrollbar describes the whole file, not the window', async () => {
      const lines = 10000;
      const block = await mount(lines);
      const rowHeight = block.querySelector('.ci-line')?.getBoundingClientRect().height ?? 0;
      assert(rowHeight > 0, 'could not measure a row');
      const want = lines * rowHeight;
      // Padding on the enclosing boxes adds a little; the window itself must not.
      const drift = Math.abs(scroller.scrollHeight - want);
      assert(drift < rowHeight * 2,
        `scrollHeight ${scroller.scrollHeight} vs ${want} for ${lines} rows — drift ${drift.toFixed(1)}px`);
    });

    await test('a scroller the provisional window exactly fills still sizes the spacers', async () => {
      const lines = 10000;
      // Measure the fixture: a row, how far the code sits below the scroller's
      // top, how many rows a block draws beyond the visible ones, and how many it
      // draws before it has measured anything.
      const probe = await mount(lines);
      const rowHeight = probe.querySelector('.ci-line')?.getBoundingClientRect().height ?? 0;
      assert(rowHeight > 0, 'could not measure a row');
      const codeTop = /** @type {HTMLElement} */ (probe.querySelector('.ci-code-lines')).getBoundingClientRect().top
        - scroller.getBoundingClientRect().top;
      const overscan = renderedNumbers(probe).length - Math.ceil((scroller.clientHeight - codeTop) / rowHeight);
      const detached = createFileContentBlock({ content: makeSource(lines), language: 'javascript', lineNumberStart: 1 });
      const provisional = renderedNumbers(detached).length;
      /** @type {any} */ (detached).destroy?.();

      // A scroller whose measured window is exactly the provisional one.
      const height = scroller.style.height;
      scroller.style.height = `${(provisional - overscan - 0.5) * rowHeight + codeTop}px`;
      try {
        const block = await mount(lines);
        const numbers = renderedNumbers(block);
        assert(numbers.length === provisional,
          `test setup: the measured window should be the provisional ${provisional} rows, got ${numbers.length}`);
        const drift = Math.abs(scroller.scrollHeight - lines * rowHeight);
        assert(drift < rowHeight * 2,
          `scrollHeight ${scroller.scrollHeight} vs ${lines * rowHeight} for ${lines} rows — drift ${drift.toFixed(1)}px`);
      } finally {
        scroller.style.height = height;
      }
    });

    await test('scrolling to the end shows the last line', async () => {
      const lines = 10000;
      const block = await mount(lines);
      scrollTo(scroller.scrollHeight);
      const numbers = renderedNumbers(block);
      assert(numbers[numbers.length - 1] === lines,
        `last rendered line is ${numbers[numbers.length - 1]}, want ${lines}`);
      assert(numbers.length < lines / 10,
        `rendered ${numbers.length} lines at the end — the window should not have grown`);
      const last = block.querySelectorAll('.ci-line')[numbers.length - 1];
      assert(last?.textContent === lineText(lines),
        `last line reads ${JSON.stringify(last?.textContent)}, want ${JSON.stringify(lineText(lines))}`);
    });

    await test('scrolling to the middle shows the middle', async () => {
      const lines = 10000;
      const block = await mount(lines);
      scrollTo(Math.floor(scroller.scrollHeight / 2));
      const numbers = renderedNumbers(block);
      const middle = lines / 2;
      assert(numbers[0] !== undefined && Math.abs(numbers[0] - middle) < lines / 20,
        `window starts at ${numbers[0]}, expected near ${middle}`);
      const first = block.querySelector('.ci-line');
      assert(first?.textContent === lineText(numbers[0] ?? 0),
        `line ${numbers[0]} reads ${JSON.stringify(first?.textContent)}, want ${JSON.stringify(lineText(numbers[0] ?? 0))}`);
    });

    await test('a rendered line sits exactly where its number says', async () => {
      const lines = 10000;
      const block = await mount(lines);
      scrollTo(Math.floor(scroller.scrollHeight / 2));

      const code = /** @type {HTMLElement} */ (block.querySelector('.ci-code-lines'));
      const rowHeight = block.querySelector('.ci-line')?.getBoundingClientRect().height ?? 0;
      const codeTop = code.getBoundingClientRect().top;

      // The spacer standing in for the lines above the window has to be exactly
      // as tall as those lines would have been, or every rendered line is drawn
      // at the wrong offset and the scrollbar lies about where you are.
      for (const el of [...block.querySelectorAll('.ci-line')].slice(0, 3)) {
        const number = Number(/** @type {HTMLElement} */ (el).dataset.line);
        const want = (number - 1) * rowHeight;
        const got = el.getBoundingClientRect().top - codeTop;
        assert(Math.abs(got - want) < 1,
          `line ${number} is ${got.toFixed(1)}px down the block, want ${want.toFixed(1)}px`);
      }
      assertNumbersLevel(block);
    });

    // A live file that grew is shown its new lines in place: the rows already
    // drawn stay (so a selection in them, and the reader's place, survive) and
    // only what is new is drawn.
    await test('text that extends a short block adds rows and keeps the ones drawn', async () => {
      const block = await mount(10);
      const before = block.querySelectorAll('.ci-line')[3];
      /** @type {any} */ (block).updateText(`${makeSource(10)}tail\n${lineText(11)}`);
      const numbers = renderedNumbers(block);
      assert(numbers.length === 11 && numbers[10] === 11, `numbered ${numbers.join(',')}, want 1..11`);
      assert(block.querySelectorAll('.ci-line')[3] === before, 'a row that did not change was drawn again');
      assert(block.querySelectorAll('.ci-line')[9]?.textContent === `${lineText(10)}tail`,
        `the last line grew in place, got ${JSON.stringify(block.querySelectorAll('.ci-line')[9]?.textContent)}`);
      assertNumbersLevel(block);
    });

    await test('text that changes a short block draws it again, whole', async () => {
      const block = await mount(10);
      /** @type {any} */ (block).updateText('changed\nshorter');
      const rows = [...block.querySelectorAll('.ci-line')].map((row) => row.textContent);
      assert(JSON.stringify(rows) === JSON.stringify(['changed', 'shorter']), `rows read ${JSON.stringify(rows)}`);
      assertNumbersLevel(block);
    });

    await test('a short block that grows past the eager limit is windowed at once, at its full height', async () => {
      const block = await mount(EAGER_LINE_LIMIT - 10);
      scrollTo(scroller.scrollHeight);
      /** @type {any} */ (block).updateText(makeSource(EAGER_LINE_LIMIT * 3));
      assert(!!block.querySelector('.ci-line-spacer'), 'a block past the eager limit is not windowed');
      const rowHeight = block.querySelector('.ci-line')?.getBoundingClientRect().height ?? 0;
      const drift = Math.abs(scroller.scrollHeight - EAGER_LINE_LIMIT * 3 * rowHeight);
      assert(drift < rowHeight * 2,
        `the scrollbar describes ${scroller.scrollHeight}px for ${EAGER_LINE_LIMIT * 3} rows of ${rowHeight}px at once — drift ${drift.toFixed(1)}px`);
      const numbers = renderedNumbers(block);
      assert(numbers.length < EAGER_LINE_LIMIT, `rendered ${numbers.length} rows, which is not a window`);
    });

    await test('a windowed block that grows keeps the reader where they were', async () => {
      const lines = 10000;
      const block = await mount(lines);
      scrollTo(Math.floor(scroller.scrollHeight / 2));
      const top = scroller.scrollTop;
      const firstShown = renderedNumbers(block)[0];
      /** @type {any} */ (block).updateText(`${makeSource(lines)}\nmore\nand more`);
      assert(scroller.scrollTop === top, `the reader moved from ${top} to ${scroller.scrollTop}`);
      assert(renderedNumbers(block)[0] === firstShown,
        `the window moved from line ${firstShown} to ${renderedNumbers(block)[0]}`);
      scrollTo(scroller.scrollHeight);
      const numbers = renderedNumbers(block);
      assert(numbers[numbers.length - 1] === lines + 2, `the last line is ${numbers[numbers.length - 1]}, want ${lines + 2}`);
      assert(block.querySelectorAll('.ci-line')[numbers.length - 1]?.textContent === 'and more', 'the new last line is drawn');
    });

    // A log followed while it grows is appended to many times a second, so an
    // append must cost what was added, never what is already shown: with a
    // million lines held, a pass over them on every append is a stall the
    // reader feels and no test of the output would notice. Counted here as
    // reads of the lines the block holds, which nothing about the output shows.
    for (const lines of [200, 100000]) {
      await test(`appending to a block of ${lines} lines reads only the rows it draws`, async () => {
        const code = document.createElement('code');
        const pre = document.createElement('pre');
        pre.appendChild(code);
        const gutter = document.createElement('div');
        const wrap = document.createElement('div');
        wrap.className = 'ci-code-content ci-code-content-numbered';
        wrap.append(gutter, pre);
        scroller.replaceChildren(wrap);
        let counting = false;
        let reads = 0;
        const held = new Proxy(makeSource(lines).split('\n'), {
          get(target, key, receiver) {
            if (counting && typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
          },
        });
        const block = renderLineNumberedCode(code, gutter, held, 'javascript', 1);
        cleanups.push(block.destroy);
        if (wrap.querySelector('.ci-line-spacer')) await measured(wrap);
        counting = true;
        const before = reads;
        block.appendText('tail\nnext line\nlast line');
        counting = false;
        const drawn = wrap.querySelectorAll('.ci-line').length;
        const windowed = !!wrap.querySelector('.ci-line-spacer');
        // An eager block draws the grown last row and the new ones; a windowed
        // one draws its window again, and reads nothing outside it.
        const allowed = (windowed ? drawn : 3) + 8;
        assert(reads - before <= allowed,
          `an append to ${lines} lines read ${reads - before} of them, want at most ${allowed}`);
        assert(block.lines().length === lines + 2 && block.lines()[lines - 1] === `${lineText(lines)}tail`,
          `the block holds ${block.lines().length} lines ending ${JSON.stringify(block.lines().slice(-3))}`);
        if (windowed) scrollTo(scroller.scrollHeight);
        assert(wrap.querySelectorAll('.ci-line')[wrap.querySelectorAll('.ci-line').length - 1]?.textContent === 'last line',
          'the appended lines are drawn');
        assertNumbersLevel(wrap);
      });
    }

    // The end of a log is kept as it grows, never the whole of it; lines left
    // out at the top must not cost a redraw of the rows below, and those keep
    // their own numbers.
    await test('dropping lines from the top of a short block keeps the rows below, numbered on', async () => {
      const block = await mount(100);
      const kept = block.querySelectorAll('.ci-line')[50];
      /** @type {any} */ (block).dropLines(30);
      const numbers = renderedNumbers(block);
      assert(numbers.length === 70 && numbers[0] === 31 && numbers[69] === 100,
        `rows numbered ${numbers[0]}..${numbers.at(-1)} (${numbers.length}), want 31..100`);
      assert(block.querySelectorAll('.ci-line')[20] === kept, 'a row below the dropped ones was drawn again');
      assertNumbersLevel(block);
    });

    await test('dropping lines from the top of a windowed block shortens it and numbers on', async () => {
      const lines = 10000;
      const block = await mount(lines);
      const rowHeight = block.querySelector('.ci-line')?.getBoundingClientRect().height ?? 0;
      const height = scroller.scrollHeight;
      /** @type {any} */ (block).dropLines(4000);
      assert(Math.abs(height - scroller.scrollHeight - 4000 * rowHeight) < rowHeight * 2,
        `the block went from ${height}px to ${scroller.scrollHeight}px for 4000 rows of ${rowHeight}px dropped`);
      scrollTo(0);
      assert(renderedNumbers(block)[0] === 4001, `the first row shown is line ${renderedNumbers(block)[0]}, want 4001`);
      scrollTo(scroller.scrollHeight);
      assert(renderedNumbers(block).at(-1) === lines, `the last row shown is line ${renderedNumbers(block).at(-1)}`);
      assertNumbersLevel(block);
    });

    // A reader copying from a log that is being written selects some of it
    // while it grows. The rows a selection runs through are kept as they are
    // when the block grows or loses lines from the top, so the selection stays
    // put; the one row that must be drawn again, a last line that grew, is
    // given back the part of the selection it held.
    /**
     * @param {string} name - Case name
     * @param {(block: HTMLElement) => Promise<void>} body - Selects, changes the block, asserts
     * @param {number} lines - Lines to mount
     * @returns {Promise<void>} Once the case has been recorded
     */
    const selectionCase = (name, body, lines) => test(name, async () => {
      try {
        await body(await mount(lines));
      } finally {
        document.getSelection()?.removeAllRanges();
      }
    });
    /**
     * @param {HTMLElement} block - Rendered block
     * @param {number[]} numbers - The lines whose rows must be the same elements
     * @param {string} want - The selection as it read before
     * @param {() => string} read - Reads it now
     * @param {Map<number, Element>} rows - The rows as they were
     * @param {string} after - What was done to the block
     */
    const assertKept = (block, numbers, want, read, rows, after) => {
      for (const number of numbers) {
        assert(rowOf(block, number) === rows.get(number), `line ${number}'s row was drawn again after ${after}`);
      }
      assert(read() === want, `after ${after} the selection reads ${read()}, want ${want}`);
    };
    /**
     * @param {number} n - A line number
     * @returns {number} It, or the next if that line is blank
     */
    const textual = (n) => (n % 7 === 0 ? n + 1 : n);

    await selectionCase('a selection in a short block survives text appended and lines dropped', async (block) => {
      const read = selectLines(block, 40, 3, 60, 5);
      const want = read();
      const rows = new Map([40, 50, 60].map((n) => [n, rowOf(block, n)]));
      /** @type {any} */ (block).appendText('tail\nmore\n');
      assertKept(block, [40, 50, 60], want, read, rows, 'an append');
      /** @type {any} */ (block).dropLines(10);
      assertKept(block, [40, 50, 60], want, read, rows, 'a drop from the top');
    }, 100);

    await selectionCase('a selection into the last line of a short block survives that line growing', async (block) => {
      const read = selectLines(block, 90, 2, 100, 8);
      const want = read();
      const rows = new Map([90, 99].map((n) => [n, rowOf(block, n)]));
      /** @type {any} */ (block).appendText(' // grown\nnext');
      assertKept(block, [90, 99], want, read, rows, 'the last line grew');
    }, 100);

    await selectionCase('a selection in a windowed block survives text appended and lines dropped', async (block) => {
      scrollTo(Math.floor(scroller.scrollHeight / 2));
      const shown = renderedNumbers(block);
      const from = textual(shown[20] ?? 0);
      const to = textual(shown[30] ?? 0);
      const read = selectLines(block, from, 3, to, 5);
      const want = read();
      const kept = [from, from + 1, to];
      const rows = new Map(kept.map((n) => [n, rowOf(block, n)]));
      /** @type {any} */ (block).appendText('tail\nmore\nand more');
      assertKept(block, kept, want, read, rows, 'an append');
      /** @type {any} */ (block).dropLines(10);
      assertKept(block, kept, want, read, rows, 'a drop from the top');
      assertNumbersLevel(block);
    }, 10000);

    await selectionCase('a selection in a windowed block followed at its end survives the end moving on', async (block) => {
      scrollTo(scroller.scrollHeight);
      const from = textual(9980);
      const to = textual(9990);
      const read = selectLines(block, from, 4, to, 6);
      const want = read();
      const rows = new Map([from, to].map((n) => [n, rowOf(block, n)]));
      /** @type {any} */ (block).appendText('\nnext\nand next\nand the next');
      scrollTo(scroller.scrollHeight);
      assertKept(block, [from, to], want, read, rows, 'an append followed to the end');
      assert(renderedNumbers(block).at(-1) === 10003, `the last row shown is line ${renderedNumbers(block).at(-1)}, want 10003`);
      assertNumbersLevel(block);
    }, 10000);

    await selectionCase('a selection into the last line of a windowed block survives that line growing', async (block) => {
      scrollTo(scroller.scrollHeight);
      const read = selectLines(block, 9995, 2, 10000, 6);
      const want = read();
      const rows = new Map([9995, 9999].map((n) => [n, rowOf(block, n)]));
      /** @type {any} */ (block).appendText(' grown\nnext');
      scrollTo(scroller.scrollHeight);
      assertKept(block, [9995, 9999], want, read, rows, 'the last line grew');
      assert(rowOf(block, 10000).textContent === `${lineText(10000)} grown`,
        `the last line reads ${JSON.stringify(rowOf(block, 10000).textContent)}`);
      assertNumbersLevel(block);
    }, 10000);

    await test('teardown empties the block and stops redrawing it', async () => {
      const block = await mount(10000);
      const destroy = /** @type {any} */ (block).destroy;
      assert(typeof destroy === 'function', 'a windowed block must carry a teardown');
      destroy();
      assert(block.querySelectorAll('.ci-line').length === 0,
        'teardown left lines behind');
      scrollTo(scroller.scrollHeight);
      assert(block.querySelectorAll('.ci-line').length === 0,
        'a torn-down block redrew itself on scroll');
    });
  } finally {
    for (const destroy of cleanups) {
      try {
        destroy();
      } catch {
        // A case may already have torn its own block down.
      }
    }
    scroller.remove();
  }

  return { passed, failed, errors };
}
