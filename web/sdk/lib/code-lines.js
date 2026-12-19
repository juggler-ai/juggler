//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Line-numbered code rendering for {@link module:sdk/lib/context-item-utils}.
 *
 * A short file renders every line, so the browser's own find-in-page and
 * select-across-the-file work on it. A long one renders only the lines its
 * scroller can show, between two spacer boxes that stand in for the rest, so
 * cost tracks the window rather than the file — the file is shown whole either
 * way, and nothing is truncated.
 *
 * The numbers are a column of their own beside the `<pre>`, one `.ci-line-number`
 * per rendered `.ci-line`, never part of a row: WebKit paints a selection over
 * the whole box of every row it crosses, gutter padding included, and copies a
 * row's generated content with its text.
 *
 * Every row, and every number, is exactly one line tall (a fixed `height`, so
 * a blank line holds its row and a fallback-font glyph cannot stretch one),
 * which keeps the two columns level and makes the arithmetic here exact rather
 * than an estimate.
 * @module sdk/lib/code-lines
 */

import { highlightCode, highlightCodeLines } from './syntax-highlight.js';

/**
 * Line count up to which every line is rendered. Sized from measurement: at
 * this length a full render costs roughly a tenth of a second, and paying it
 * buys find-in-page over the whole file.
 */
export const EAGER_LINE_LIMIT = 2000;

/** Rows drawn beyond each edge of the viewport, so a small scroll needs no redraw. */
const OVERSCAN_ROWS = 20;

/** Rows drawn before anything has been measured, purely so the first paint is not empty. */
const INITIAL_ROWS = 120;

/**
 * Attempts at the first row measurement that are made on the next tick rather
 * than after a wait. A block is appended by its caller in the same task as it
 * is built, so it has almost always landed by then, and a wait here would leave
 * the block claiming to be INITIAL_ROWS tall for that whole time.
 */
const MEASURE_IMMEDIATE_ATTEMPTS = 4;

/** Gap between the attempts after those, for a block put in the document later. */
const MEASURE_RETRY_MS = 50;

/** How many attempts the first measurement gets before it gives up. */
const MEASURE_ATTEMPTS = 40;

/**
 * Build one rendered line from its highlighted markup.
 * @param {string} html - Safe HTML for the line, from the shared highlighter
 * @param {number} number - The line's number, kept for code-selection.js
 * @returns {HTMLElement} The line element
 */
function buildLine(html, number) {
  const line = document.createElement('span');
  line.className = 'ci-line';
  line.dataset.line = String(number);
  line.innerHTML = html;
  return line;
}

/**
 * Build one line's number for the gutter.
 * @param {number} number - Line number
 * @returns {HTMLElement} The number element
 */
function buildNumber(number) {
  const el = document.createElement('span');
  el.className = 'ci-line-number';
  el.textContent = String(number);
  return el;
}

/**
 * Append the rows `first`..`last` (exclusive) and their numbers.
 * @param {DocumentFragment} rows - Receives the lines
 * @param {DocumentFragment} numbers - Receives the gutter numbers
 * @param {(i: number) => string} markup - Highlighted markup of line index `i`
 * @param {number} first - First line index, inclusive
 * @param {number} last - Last line index, exclusive
 * @param {number} lineNumberStart - Line number of index 0
 */
function buildRows(rows, numbers, markup, first, last, lineNumberStart) {
  for (let i = first; i < last; i++) {
    rows.appendChild(buildLine(markup(i), lineNumberStart + i));
    numbers.appendChild(buildNumber(lineNumberStart + i));
  }
}

/**
 * Copy a selection inside the rows as the source text it covers. How a
 * browser's native copy serialises a run of block rows — an empty one above
 * all — is its own business; each row's `textContent` is exactly its line, so
 * the rows a range clones (the end rows cut to the selected part) joined by
 * newlines are the selected source. A selection running out of the code is
 * left to the browser: part of it is not this code's to describe.
 * @param {HTMLElement} code - The line-numbered `<code>` element
 * @param {ClipboardEvent} event - The copy event
 */
function copySelectedRows(code, event) {
  const selection = code.ownerDocument.getSelection();
  if (!event.clipboardData || !selection || selection.rangeCount === 0 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!code.contains(range.commonAncestorContainer)) return;
  const fragment = range.cloneContents();
  const rows = fragment.querySelectorAll('.ci-line');
  const text = rows.length > 0
    ? Array.from(rows, (row) => row.textContent ?? '').join('\n')
    : fragment.textContent ?? '';
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}

/**
 * An endpoint of the selection, as the line of the row it is in and the offset
 * into that row's text — which a row drawn again with the same text keeps,
 * however its markup splits that text into nodes.
 * @param {HTMLElement} code - The line-numbered `<code>` element
 * @param {Node|null} node - The endpoint's node
 * @param {number} offset - The endpoint's offset in it
 * @returns {{line: string, offset: number}|null} Where it is, or null when it is not in a row of `code`
 */
function rowPoint(code, node, offset) {
  const row = /** @type {HTMLElement|null|undefined} */ (
    (node instanceof Element ? node : node?.parentElement)?.closest('.ci-line'));
  if (!node || !row || !code.contains(row)) return null;
  const before = document.createRange();
  before.setStart(row, 0);
  before.setEnd(node, offset);
  return { line: row.dataset.line ?? '', offset: before.toString().length };
}

/**
 * The node and offset `offset` characters into a row's text, or its end.
 * @param {HTMLElement} row - A drawn row
 * @param {number} offset - Characters into its text
 * @returns {[Node, number]} Where that is
 */
function pointInRow(row, offset) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let left = offset;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = /** @type {Text} */ (node).data.length;
    if (left <= length) return [node, left];
    left -= length;
  }
  return [row, row.childNodes.length];
}

/**
 * Run `change`, which draws some of the rows again, and give back any part of
 * the selection that was in a row it replaced. Rows the change kept hold the
 * selection by themselves; one drawn again — the last line of a growing file,
 * which grew — would otherwise drop the end of it there. An endpoint whose line
 * is no longer drawn is left where the browser put it.
 * @param {HTMLElement} code - The line-numbered `<code>` element
 * @param {() => void} change - Draws the change, synchronously
 */
function keepingSelection(code, change) {
  const selection = code.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) {
    change();
    return;
  }
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const anchor = rowPoint(code, anchorNode, anchorOffset);
  const focus = rowPoint(code, focusNode, focusOffset);
  change();
  if (!anchor && !focus) return;
  if (selection.anchorNode === anchorNode && selection.anchorOffset === anchorOffset
    && selection.focusNode === focusNode && selection.focusOffset === focusOffset
    && anchorNode?.isConnected && focusNode?.isConnected) return;
  /**
   * @param {{line: string, offset: number}|null} saved - The endpoint in a row
   * @param {Node|null} node - The endpoint as it was
   * @param {number} offset - Its offset as it was
   * @returns {[Node, number]|null} Where it is now, if anywhere
   */
  const place = (saved, node, offset) => {
    if (!saved) return node?.isConnected ? [node, offset] : null;
    const row = /** @type {HTMLElement|null} */ (code.querySelector(`.ci-line[data-line="${saved.line}"]`));
    return row ? pointInRow(row, saved.offset) : null;
  };
  const from = place(anchor, anchorNode, anchorOffset);
  const to = place(focus, focusNode, focusOffset);
  if (from && to) selection.setBaseAndExtent(from[0], from[1], to[0], to[1]);
}

/**
 * Nearest ancestor that scrolls vertically, or null when the page itself does.
 *
 * Being overflow-scrollable is necessary but not sufficient: an element whose
 * height is unconstrained grows to fit its content instead of scrolling it, and
 * treating one as the viewport would ask for a window the size of the whole
 * file. The enclosing `.ci-code-content` is exactly that case — it sets
 * `overflow-x: auto`, which forces the computed `overflow-y` to `auto` too —
 * so the height must be shown to actually constrain something.
 * @param {HTMLElement} el - Element to search up from
 * @returns {HTMLElement|null} The scrolling ancestor, if any
 */
function nearestScroller(el) {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    const scrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    if (scrollable && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/**
 * A rendered line-numbered block, and the way to show it other lines.
 *
 * The block takes the array of lines it is handed as its own and changes it in
 * place as text is appended and lines dropped, so a caller must not keep using
 * an array once it has handed it over.
 * @typedef {object} LineNumberedCode
 * @property {(lines: string[], lineNumberStart?: number) => void} setLines - Show
 *   these lines instead, synchronously and in place, so a reader scrolled
 *   anywhere in the block stays where they were. Lines that only extend what is
 *   shown — the last line longer, more lines after it, as a growing log
 *   does — draw only what is new; anything else draws the block again. Telling
 *   which costs a comparison of every line, so a caller that knows text was
 *   only added says so with `appendText`. A block that grows past
 *   {@link EAGER_LINE_LIMIT} becomes windowed.
 * @property {(text: string) => void} appendText - Add text to the end of what is
 *   shown, the first of its lines continuing the last line shown, as `setLines`
 *   with the extended lines would, for work in proportion to the text rather
 *   than to the block
 * @property {(count: number) => void} dropHead - Stop showing the first `count`
 *   lines (all but the last, at most), numbering on from where they ended; the
 *   rows below them are not drawn again. Each row is one line tall, so a reader
 *   above the end who is to stay on the same lines moves up `count` rows.
 * @property {() => string[]} lines - The lines shown, the block's own array
 *   (read it, never change it)
 * @property {() => void} destroy - Unsubscribe a windowed block from its
 *   scroller and clear the element
 */

/**
 * Render `lines` into `code` and their numbers into `gutter`, windowing the
 * long case.
 * @param {HTMLElement} code - The `<code>` element to fill
 * @param {HTMLElement} gutter - The number column, a sibling of the `<pre>`
 * @param {string[]} lines - Source split on newlines
 * @param {string} language - Prism language id
 * @param {number} lineNumberStart - Line number of `lines[0]`
 * @returns {LineNumberedCode} The block's controls
 */
export function renderLineNumberedCode(code, gutter, lines, language, lineNumberStart) {
  code.textContent = '';
  gutter.textContent = '';
  code.classList.add('ci-code-lines');
  gutter.classList.add('ci-code-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  code.addEventListener('copy', (event) => copySelectedRows(code, event));

  let shown = lines;
  let start = lineNumberStart;
  /** @type {WindowedCode|null} */
  let windowed = null;

  // The gutter is sized from the widest line number the block will show, so the
  // browser never has to measure a number column to lay the file out.
  const sizeGutter = () => {
    const lastNumber = start + Math.max(shown.length - 1, 0);
    gutter.style.setProperty('--line-digits', String(String(lastNumber).length));
  };

  /**
   * Draw every row from index `from` on, after whatever is drawn already.
   *
   * One pass over the lines, split into per-line markup: each line still gets
   * its own row (so it aligns with its number), but a construct spanning several
   * lines — a block comment, a multi-line template literal — is tokenised as a
   * whole rather than restarting on every line. Affordable here precisely
   * because the block is short. Rows added to the end are tokenised from where
   * they start, so a construct begun above them is not seen.
   * @param {number} from - First line index to draw
   */
  const drawEager = (from) => {
    const markup = highlightCodeLines(shown.slice(from).join('\n'), language);
    const rows = document.createDocumentFragment();
    const numbers = document.createDocumentFragment();
    buildRows(rows, numbers, (i) => markup[i - from] ?? '', from, shown.length, start);
    code.appendChild(rows);
    gutter.appendChild(numbers);
  };

  /** @param {number} rowHeight - A row's measured height, or 0 when none has been */
  const build = (rowHeight) => {
    sizeGutter();
    if (shown.length <= EAGER_LINE_LIMIT) drawEager(0);
    else windowed = mountWindowed(code, gutter, shown, language, start, rowHeight);
  };
  build(0);

  /**
   * @param {string[]} next - The lines to show
   * @param {number} nextStart - Their first line number
   * @returns {boolean} Whether they only add to what is shown
   */
  const extendsShown = (next, nextStart) => {
    const last = shown.length - 1;
    if (nextStart !== start || last < 0 || next.length < shown.length) return false;
    for (let i = 0; i < last; i++) if (next[i] !== shown[i]) return false;
    return (next[last] ?? '').startsWith(shown[last] ?? '');
  };

  const measuredRowHeight = () => (windowed
    ? windowed.rowHeight()
    : (code.querySelector('.ci-line')?.getBoundingClientRect().height || 0));

  /**
   * Show `shown`, which was `previous` lines long and has only grown since:
   * the last of those may be longer, and lines may follow it.
   * @param {number} previous - How many lines were shown before
   * @param {number} rowHeight - A row's height, measured before the change
   */
  const drawGrown = (previous, rowHeight) => {
    // The last row shown may have grown, so it is drawn again with the new ones.
    const from = Math.max(previous - 1, 0);
    if (windowed) {
      sizeGutter();
      windowed.setLines(shown, from);
      return;
    }
    if (shown.length <= EAGER_LINE_LIMIT) {
      sizeGutter();
      for (const column of [code, gutter]) {
        while (column.children.length > from) column.lastElementChild?.remove();
      }
      drawEager(from);
      return;
    }
    redraw(rowHeight);
  };

  /** @param {number} rowHeight - A row's height, measured before the change */
  const redraw = (rowHeight) => {
    windowed?.destroy();
    windowed = null;
    code.textContent = '';
    gutter.textContent = '';
    code.style.minWidth = '';
    build(rowHeight);
  };

  return {
    setLines(next, nextStart = start) {
      const appended = extendsShown(next, nextStart);
      const previous = shown.length;
      const rowHeight = measuredRowHeight();
      shown = next;
      start = nextStart;
      if (appended) keepingSelection(code, () => drawGrown(previous, rowHeight));
      else redraw(rowHeight);
    },
    appendText(text) {
      if (!text) return;
      const previous = shown.length;
      const rowHeight = measuredRowHeight();
      const added = text.split('\n');
      if (previous === 0) shown.push(...added);
      else {
        shown[previous - 1] = (shown[previous - 1] ?? '') + (added[0] ?? '');
        for (let i = 1; i < added.length; i++) shown.push(added[i] ?? '');
      }
      keepingSelection(code, () => drawGrown(previous, rowHeight));
    },
    dropHead(count) {
      const n = Math.min(Math.max(Math.floor(count), 0), shown.length - 1);
      if (n <= 0) return;
      shown.splice(0, n);
      start += n;
      sizeGutter();
      if (windowed) {
        const block = windowed;
        keepingSelection(code, () => block.dropHead(start));
        return;
      }
      // Each eager row is one line and carries its own number, so the rows
      // after the dropped ones are already right.
      for (const column of [code, gutter]) {
        for (let i = 0; i < n && column.firstElementChild; i++) column.firstElementChild.remove();
      }
    },
    lines: () => shown,
    destroy() {
      windowed?.destroy();
      windowed = null;
      code.textContent = '';
      gutter.textContent = '';
    },
  };
}

/**
 * A windowed block's controls.
 * @typedef {object} WindowedCode
 * @property {(lines: string[], from: number) => void} setLines - Show these
 *   lines, the first `from` of which are unchanged
 * @property {(lineNumberStart: number) => void} dropHead - Lines have gone
 *   from the start of the array the block shows, which now starts at
 *   `lineNumberStart`
 * @property {() => number} rowHeight - A row's measured height, 0 until one is
 * @property {() => void} destroy - Unsubscribe and clear the element
 */

/**
 * Draw only the visible rows, keeping total height right with spacers.
 * @param {HTMLElement} code - The `<code>` element to fill
 * @param {HTMLElement} gutter - The number column, drawn over the same window
 * @param {string[]} initialLines - Source split on newlines
 * @param {string} language - Prism language id
 * @param {number} lineNumberStart - Line number of `lines[0]`
 * @param {number} knownRowHeight - A row's height when it has already been
 *   measured (a block drawn again in place), else 0
 * @returns {WindowedCode} The block's controls
 */
function mountWindowed(code, gutter, initialLines, language, lineNumberStart, knownRowHeight) {
  let lines = initialLines;
  let firstNumber = lineNumberStart;
  // Pin the horizontal extent to the widest line in the whole file. Without it
  // the scroll width would be whatever the current window happens to contain,
  // and the horizontal scrollbar would jump about as you scroll vertically.
  let widest = 0;
  for (const line of lines) if (line.length > widest) widest = line.length;
  code.style.minWidth = `${widest}ch`;

  /**
   * @param {HTMLElement} column - Element to frame
   * @returns {[HTMLElement, HTMLElement]} Its top and bottom spacers
   */
  const frame = (column) => {
    const top = document.createElement('span');
    top.className = 'ci-line-spacer';
    const bottom = document.createElement('span');
    bottom.className = 'ci-line-spacer';
    column.append(top, bottom);
    return [top, bottom];
  };
  const [topSpacer, bottomSpacer] = frame(code);
  const [gutterTop, gutterBottom] = frame(gutter);

  let rowHeight = knownRowHeight;
  let firstDrawn = -1;
  let lastDrawn = -1;
  let lastWidth = 0;
  // The rows between the spacers, by line number rather than index, which
  // stays true of them when lines are dropped from the top: `drawnCount` rows
  // from line `drawnNumber` on, contiguous, a number in the gutter beside each.
  let drawnNumber = 0;
  let drawnCount = 0;
  // Line number from which drawn rows may show text that has since changed —
  // the last line of a growing file grows — and must be drawn again.
  let staleNumber = Infinity;

  /**
   * @param {number} from - First line number to build, inclusive
   * @param {number} to - Last line number to build, exclusive
   * @returns {[DocumentFragment, DocumentFragment]} Their rows and gutter numbers
   */
  const build = (from, to) => {
    const rows = document.createDocumentFragment();
    const numbers = document.createDocumentFragment();
    // Each drawn line is highlighted on its own, so the cost of a scroll is the
    // window rather than the file. The price is that a construct spanning
    // several lines is tokenised per line here — the whole-block pass the eager
    // path uses would mean highlighting a file we are windowing exactly because
    // it is too big for that.
    buildRows(rows, numbers, (i) => highlightCode(lines[i] || '', language),
      from - firstNumber, to - firstNumber, firstNumber);
    return [rows, numbers];
  };

  /**
   * Show lines `first`..`last`. Rows already drawn for lines still in that
   * range are kept, element for element, and only the rest are built: a
   * selection in a kept row survives, and a window that slid or grew costs the
   * rows it gained.
   * @param {number} first - First line index to draw, inclusive
   * @param {number} last - Last line index to draw, exclusive
   */
  const draw = (first, last) => {
    const from = firstNumber + first;
    const to = firstNumber + last;
    const keepFrom = Math.max(from, drawnNumber);
    const keepTo = Math.min(to, drawnNumber + drawnCount, staleNumber);
    const overlap = keepTo > keepFrom;
    const removeHead = overlap ? keepFrom - drawnNumber : drawnCount;
    const removeTail = overlap ? drawnNumber + drawnCount - keepTo : 0;
    const head = build(from, overlap ? keepFrom : from);
    const tail = build(overlap ? keepTo : from, to);
    for (const [top, bottom, index] of /** @type {const} */ ([
      [topSpacer, bottomSpacer, 0],
      [gutterTop, gutterBottom, 1],
    ])) {
      for (let i = 0; i < removeHead && top.nextSibling !== bottom; i++) top.nextSibling?.remove();
      for (let i = 0; i < removeTail && bottom.previousSibling !== top; i++) bottom.previousSibling?.remove();
      top.after(head[index]);
      bottom.before(tail[index]);
      top.style.height = `${first * rowHeight}px`;
      bottom.style.height = `${(lines.length - last) * rowHeight}px`;
    }
    drawnNumber = from;
    drawnCount = Math.max(to - from, 0);
    staleNumber = Infinity;
    firstDrawn = first;
    lastDrawn = last;
  };

  // Something to show, and something to measure, before any layout has happened.
  draw(0, Math.min(lines.length, INITIAL_ROWS));

  const ref = new WeakRef(code);
  /** @type {HTMLElement|null} */
  let scroller = null;

  let everConnected = false;

  const update = () => {
    const el = ref.deref();
    // Collected, or removed after having been in the document without its
    // teardown being run: this is the safety net, not the intended path.
    if (!el || (everConnected && !el.isConnected)) {
      stop();
      return;
    }
    // Built but not appended yet — a block is assembled detached and put in the
    // document by its caller, so this is the ordinary state at mount. There is
    // nothing to measure until it lands, and it must not be mistaken for one
    // that has been thrown away.
    if (!el.isConnected) return;
    everConnected = true;

    if (!rowHeight) {
      const sample = el.querySelector('.ci-line');
      rowHeight = sample ? sample.getBoundingClientRect().height : 0;
      // Laid out to nothing so far — the retry below, or a later scroll or
      // resize, will measure.
      if (!rowHeight) return;
      // The provisional window's spacers were sized with no row height, so it
      // must be redrawn even when the measured window covers the same rows.
      firstDrawn = -1;
    }
    // Keep looking until one is found: on the first pass nothing may have
    // enough height to overflow yet. Once found it is kept, so the search does
    // not cost a forced reflow on every scroll event.
    if (!scroller) scroller = nearestScroller(el);

    const viewTop = scroller ? scroller.getBoundingClientRect().top : 0;
    const viewHeight = scroller ? scroller.clientHeight : window.innerHeight;
    const offset = viewTop - el.getBoundingClientRect().top;

    const first = Math.max(0, Math.floor(offset / rowHeight) - OVERSCAN_ROWS);
    const last = Math.min(lines.length, Math.ceil((offset + viewHeight) / rowHeight) + OVERSCAN_ROWS);
    if (first !== firstDrawn || last !== lastDrawn) draw(first, last);
  };

  const onScroll = () => update();

  // Width changes re-wrap nothing (lines never wrap) but do change how many
  // rows fit.
  const resizeObserver = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? 0;
    // Only react to a real width change: redrawing keeps total height constant,
    // so reacting to height would be answering our own notification.
    if (width === lastWidth && rowHeight) return;
    lastWidth = width;
    update();
  });

  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let measureTimer;

  const stop = () => {
    clearTimeout(measureTimer);
    resizeObserver.disconnect();
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll);
  };

  // Captured at the window, so it hears the scroll of whichever ancestor is the
  // scroller without having to have resolved it first.
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll);
  resizeObserver.observe(code);

  // Until a row has been measured the spacers stand at nothing, so the block is
  // INITIAL_ROWS tall and the scrollbar agrees: a long file shown cut short.
  // Getting out of that state cannot be left to a notification. The block is
  // not in the document yet, so there is nothing to measure here; and the
  // observer's first delivery rides the rendering update step, which a hidden
  // or unpainted page can defer indefinitely. A timer rides nothing, so ask on
  // one until a row measures — which needs only that the block has landed and
  // been laid out, whether or not anything has painted. A block drawn again in
  // place already knows its row height and is already in the document, so its
  // first ask places the window at once.
  let attempts = 0;
  const measure = () => {
    update();
    if ((rowHeight && everConnected) || ++attempts >= MEASURE_ATTEMPTS) return;
    measureTimer = setTimeout(
      measure,
      attempts < MEASURE_IMMEDIATE_ATTEMPTS ? 0 : MEASURE_RETRY_MS,
    );
  };
  measure();

  return {
    setLines(next, from) {
      lines = next;
      for (let i = Math.max(from, 0); i < lines.length; i++) widest = Math.max(widest, lines[i]?.length ?? 0);
      code.style.minWidth = `${widest}ch`;
      // The window and the bottom spacer both depend on the line count, so
      // they are placed again even when the window has not moved; of the rows
      // drawn, only those from `from` on may have changed.
      staleNumber = Math.min(staleNumber, firstNumber + Math.max(from, 0));
      firstDrawn = -1;
      if (rowHeight && everConnected) update();
      else draw(0, Math.min(lines.length, INITIAL_ROWS));
    },
    dropHead(nextStart) {
      firstNumber = nextStart;
      // The widest line may have been dropped; the extent stays as wide as it
      // was rather than measuring every line again. The rows drawn keep their
      // numbers, so those still in the window are kept.
      firstDrawn = -1;
      if (rowHeight && everConnected) update();
      else draw(0, Math.min(lines.length, INITIAL_ROWS));
    },
    rowHeight: () => rowHeight,
    destroy() {
      stop();
      code.textContent = '';
      gutter.textContent = '';
    },
  };
}
