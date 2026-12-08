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
 * Render `lines` into `code` and their numbers into `gutter`, windowing the
 * long case.
 * @param {HTMLElement} code - The `<code>` element to fill
 * @param {HTMLElement} gutter - The number column, a sibling of the `<pre>`
 * @param {string[]} lines - Source split on newlines
 * @param {string} language - Prism language id
 * @param {number} lineNumberStart - Line number of `lines[0]`
 * @returns {(() => void)|null} A teardown for the windowed case, else null
 */
export function renderLineNumberedCode(code, gutter, lines, language, lineNumberStart) {
  code.textContent = '';
  gutter.textContent = '';
  code.classList.add('ci-code-lines');
  gutter.classList.add('ci-code-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  code.addEventListener('copy', (event) => copySelectedRows(code, event));

  // The gutter is sized from the widest line number the block will show, so the
  // browser never has to measure a number column to lay the file out.
  const lastNumber = lineNumberStart + Math.max(lines.length - 1, 0);
  gutter.style.setProperty('--line-digits', String(String(lastNumber).length));

  if (lines.length <= EAGER_LINE_LIMIT) {
    // One pass over the whole block, split into per-line markup: each line still
    // gets its own row (so it aligns with its number), but a construct spanning
    // several lines — a block comment, a multi-line template literal — is
    // tokenised as a whole rather than restarting on every line. Affordable here
    // precisely because the block is short.
    const markup = highlightCodeLines(lines.join('\n'), language);
    const rows = document.createDocumentFragment();
    const numbers = document.createDocumentFragment();
    buildRows(rows, numbers, (i) => markup[i] ?? '', 0, lines.length, lineNumberStart);
    code.appendChild(rows);
    gutter.appendChild(numbers);
    return null;
  }
  return mountWindowed(code, gutter, lines, language, lineNumberStart);
}

/**
 * Draw only the visible rows, keeping total height right with spacers.
 * @param {HTMLElement} code - The `<code>` element to fill
 * @param {HTMLElement} gutter - The number column, drawn over the same window
 * @param {string[]} lines - Source split on newlines
 * @param {string} language - Prism language id
 * @param {number} lineNumberStart - Line number of `lines[0]`
 * @returns {() => void} Teardown: unsubscribes and clears the element
 */
function mountWindowed(code, gutter, lines, language, lineNumberStart) {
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

  let rowHeight = 0;
  let firstDrawn = -1;
  let lastDrawn = -1;
  let lastWidth = 0;

  /**
   * @param {number} first - First line index to draw, inclusive
   * @param {number} last - Last line index to draw, exclusive
   */
  const draw = (first, last) => {
    const rows = document.createDocumentFragment();
    const numbers = document.createDocumentFragment();
    // Each drawn line is highlighted on its own, so the cost of a scroll is the
    // window rather than the file. The price is that a construct spanning
    // several lines is tokenised per line here — the whole-block pass the eager
    // path uses would mean highlighting a file we are windowing exactly because
    // it is too big for that.
    buildRows(rows, numbers, (i) => highlightCode(lines[i] || '', language), first, last, lineNumberStart);
    for (const [top, bottom, fragment] of /** @type {const} */ ([
      [topSpacer, bottomSpacer, rows],
      [gutterTop, gutterBottom, numbers],
    ])) {
      while (top.nextSibling && top.nextSibling !== bottom) top.nextSibling.remove();
      bottom.before(fragment);
      top.style.height = `${first * rowHeight}px`;
      bottom.style.height = `${(lines.length - last) * rowHeight}px`;
    }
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
  // been laid out, whether or not anything has painted.
  let attempts = 0;
  const measure = () => {
    if (rowHeight) return;
    update();
    if (rowHeight || ++attempts >= MEASURE_ATTEMPTS) return;
    measureTimer = setTimeout(
      measure,
      attempts < MEASURE_IMMEDIATE_ATTEMPTS ? 0 : MEASURE_RETRY_MS,
    );
  };
  measure();

  return () => {
    stop();
    code.textContent = '';
    gutter.textContent = '';
  };
}
