//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * LaTeX math in rendered markdown, in two halves either side of the sanitiser.
 *
 * Before it, {@link installMathExtension} teaches marked to claim a formula
 * whole. It has to: markdown reads a backslash before punctuation as an escape,
 * so left alone `\[` renders as `[`, `\&` as `&` and a `\\` row break as `\`.
 * A claimed formula becomes a placeholder element whose only content is the TeX
 * source, as text — so the sanitiser sees nothing it has to know about.
 *
 * After it, {@link renderMath} swaps each placeholder's source for MathML drawn
 * by Temml (`web/js/vendor/temml/`), loaded the first time a formula appears. The
 * source is read back out of the DOM as text, Temml runs with `trust: false`,
 * and its output is filtered against a closed MathML allowlist before it is
 * inserted, so a formula can only ever produce math. Anything that goes wrong —
 * a formula that does not parse, a renderer that will not load — leaves the
 * source showing.
 */

/** Class on every formula placeholder. */
const MATH_CLASS = 'md-math';
/** Class on a formula set on its own line(s). */
const DISPLAY_CLASS = 'md-math-display';
/** Class on a formula set within a line of text. */
const INLINE_CLASS = 'md-math-inline';

/**
 * A display block: `$$` or `\[` at the start of a line, running — across blank
 * lines too — to its own closer at the end of a line. The two forms are separate
 * patterns so each can only be closed by its own delimiter.
 */
const BLOCK_PATTERNS = [
  /^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n+|$)/,
  /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n+|$)/,
];

/** Where a display block could start: a line beginning with `$$` or `\[`. */
const BLOCK_START = /(?:^|\n) {0,3}(?:\$\$|\\\[)/;

/**
 * Inline forms, tried in order at the current position. `$$` comes before `$`
 * so a display pair is never read as an empty inline one.
 * @type {Array<{re: RegExp, display: boolean}>}
 */
const INLINE_PATTERNS = [
  { re: /^\$\$([\s\S]+?)\$\$/, display: true },
  { re: /^\\\[([\s\S]+?)\\\]/, display: true },
  { re: /^\\\(([\s\S]+?)\\\)/, display: false },
];

/**
 * A single-dollar formula, by pandoc's rule, which is what keeps prices prose:
 * no space just inside the opening `$`, none just inside the closing one (checked
 * by {@link inlineDollar}), no digit straight after it, and no line break
 * within. `\$` inside is an escaped dollar, part of the formula.
 */
const DOLLAR_PATTERN = /^\$(?![\s$])((?:\\[\s\S]|[^\\$\n])+?)\$(?!\d)/;

/**
 * Match a single-dollar formula at the start of `src`.
 * @param {string} src - Inline source from the current position.
 * @returns {RegExpExecArray|null} The match, or null.
 */
function inlineDollar(src) {
  const match = DOLLAR_PATTERN.exec(src);
  if (!match || /\s$/.test(match[1] || '')) return null;
  return match;
}

/**
 * Where marked should stop treating inline text as plain, so the inline
 * tokenizer gets a look: the first `$`, `\(` or `\[`. An escaped pair (`\$`,
 * `\\`) is stepped over whole, so marked's own escape rule still sees both its
 * characters together.
 * @param {string} src - Inline source.
 * @returns {number|undefined} Index of the first candidate, or undefined.
 */
function inlineStart(src) {
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '$') return i;
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === '(' || next === '[') return i;
      i++;
    }
  }
  return undefined;
}

/**
 * Escape text for an HTML text node.
 * @param {string} text - Raw text.
 * @returns {string} Escaped text.
 */
function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The parts of marked's lexer token a math extension produces.
 * @typedef {object} MathToken
 * @property {string} type - Extension name
 * @property {string} raw - Source consumed, delimiters included
 * @property {string} text - The TeX, delimiters excluded
 * @property {boolean} display - Display (true) or inline (false) math
 */

/**
 * The parts of the global `marked` this module uses.
 * @typedef {object} MarkedWithExtensions
 * @property {(extension: {extensions: object[]}) => void} use - Install extensions
 */

/** The marked instances {@link installMathExtension} has already extended. */
const installed = new WeakSet();

/**
 * Teach marked to claim LaTeX formulas before its escape rules reach them.
 * Code spans and fences are untouched, because marked tokenises those first.
 * A stand-in without `use` (a test's metering wrapper) is left as it is, and
 * renders math as text.
 * @param {MarkedWithExtensions} marked - The global marked instance.
 */
export function installMathExtension(marked) {
  if (installed.has(marked) || typeof marked.use !== 'function') return;
  installed.add(marked);
  marked.use({
    extensions: [
      {
        name: 'mathBlock',
        level: 'block',
        /**
         * @param {string} src - Remaining block source.
         * @returns {number|undefined} Where a display block could begin.
         */
        start(src) {
          const match = BLOCK_START.exec(src);
          if (!match) return undefined;
          return match[0].startsWith('\n') ? match.index + 1 : match.index;
        },
        /**
         * @param {string} src - Remaining block source.
         * @returns {MathToken|undefined} The block, if one starts here.
         */
        tokenizer(src) {
          for (const re of BLOCK_PATTERNS) {
            const match = re.exec(src);
            if (match) return { type: 'mathBlock', raw: match[0], text: (match[1] || '').trim(), display: true };
          }
          return undefined;
        },
        /**
         * @param {MathToken} token - The block.
         * @returns {string} Its placeholder.
         */
        renderer(token) {
          return `<div class="${MATH_CLASS} ${DISPLAY_CLASS}">${escapeText(token.text)}</div>\n`;
        },
      },
      {
        name: 'mathInline',
        level: 'inline',
        start: inlineStart,
        /**
         * @param {string} src - Remaining inline source.
         * @returns {MathToken|undefined} The formula, if one starts here.
         */
        tokenizer(src) {
          for (const { re, display } of INLINE_PATTERNS) {
            const match = re.exec(src);
            if (match) return { type: 'mathInline', raw: match[0], text: (match[1] || '').trim(), display };
          }
          const dollar = inlineDollar(src);
          if (dollar) return { type: 'mathInline', raw: dollar[0], text: dollar[1] || '', display: false };
          return undefined;
        },
        /**
         * @param {MathToken} token - The formula.
         * @returns {string} Its placeholder.
         */
        renderer(token) {
          return `<span class="${MATH_CLASS} ${token.display ? DISPLAY_CLASS : INLINE_CLASS}">${escapeText(token.text)}</span>`;
        },
      },
    ],
  });
}

/**
 * Every element Temml's MathML is built from. Anything else in its output is
 * replaced by its children: `<a>`, which `\ref` and `\eqref` emit as in-page
 * links, is the one it does produce.
 */
const MATH_TAGS = new Set([
  'math', 'maction', 'menclose', 'merror', 'mfrac', 'mi', 'mmultiscripts', 'mn', 'mo', 'mover', 'mpadded',
  'mphantom', 'mprescripts', 'mroot', 'mrow', 'ms', 'mspace', 'msqrt', 'mstyle', 'msub', 'msubsup', 'msup',
  'mtable', 'mtd', 'mtext', 'mtr', 'munder', 'munderover', 'none', 'semantics',
  // The equation-number slot Temml puts inside an `<mtext>`.
  'span',
]);

/**
 * Every attribute Temml sets on them. Not `id` (a `\label` sets one, which would
 * let a formula name an element of the app's) and not `href`. `style` carries
 * only spacing, colour and display that Temml computed itself: with
 * `trust: false` it refuses `\style`, and it validates every colour.
 */
const MATH_ATTRS = new Set([
  'accent', 'accentunder', 'actiontype', 'class', 'columnalign', 'depth', 'display', 'displaystyle', 'fence',
  'form', 'height', 'largeop', 'linebreak', 'linethickness', 'lspace', 'mathbackground', 'mathcolor',
  'mathsize', 'mathvariant', 'maxsize', 'minsize', 'movablelimits', 'notation', 'rowspacing', 'rspace',
  'scriptlevel', 'separator', 'stretchy', 'style', 'symmetric', 'voffset', 'width',
]);

/**
 * Filter Temml's markup to {@link MATH_TAGS} and {@link MATH_ATTRS}.
 * @param {string} html - Temml's output.
 * @param {Document} doc - Document the result will be inserted into.
 * @returns {DocumentFragment} The filtered math.
 */
function filterMath(html, doc) {
  const tpl = doc.createElement('template');
  // An inert parse: nothing in a template runs, loads or upgrades.
  tpl.innerHTML = html;
  /** @param {Node} parent */
  const walk = (parent) => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === 3 /* TEXT_NODE */) continue;
      if (node.nodeType !== 1 /* ELEMENT_NODE */) {
        parent.removeChild(node);
        continue;
      }
      const el = /** @type {Element} */ (node);
      walk(el);
      if (!MATH_TAGS.has(el.localName)) {
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        if (!MATH_ATTRS.has(attr.name.toLowerCase())) el.removeAttribute(attr.name);
      }
    }
  };
  walk(tpl.content);
  return tpl.content;
}

/**
 * The renderer this module needs from Temml.
 * @typedef {object} Temml
 * @property {(tex: string, options: object) => string} renderToString - TeX to MathML markup
 */

/** Temml's files, relative to this module. */
const TEMML_DIR = '../../js/vendor/temml/';

/** @type {Promise<Temml>|null} The load in flight or done, so it happens once. */
let loading = null;

/**
 * Temml, if its script has run.
 * @returns {Temml|null} The renderer, or null.
 */
function loadedTemml() {
  const temml = /** @type {{temml?: Temml}} */ (/** @type {unknown} */ (globalThis)).temml;
  return temml && typeof temml.renderToString === 'function' ? temml : null;
}

/**
 * Load Temml and its stylesheet, once. A failure is not retried: every formula
 * keeps its source, which reads well enough, and a load that failed once would
 * only fail again for each message after it.
 * @returns {Promise<Temml>} The renderer.
 */
export function loadMathRenderer() {
  const ready = loadedTemml();
  if (ready) return Promise.resolve(ready);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const dir = new URL(TEMML_DIR, import.meta.url);
    if (!document.querySelector('link[data-temml-css]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = new URL('Temml-Local.css', dir).href;
      link.dataset.temmlCss = '';
      document.head.appendChild(link);
    }
    const script = document.createElement('script');
    script.src = new URL('temml.min.js', dir).href;
    script.onload = () => {
      const temml = loadedTemml();
      if (temml) resolve(temml);
      else reject(new Error('Temml loaded but defined no renderer'));
    };
    script.onerror = () => reject(new Error(`could not load ${script.src}`));
    document.head.appendChild(script);
  });
  loading.catch((e) => console.warn('[Markdown] Math renderer unavailable; formulas stay as source:', e));
  return loading;
}

/**
 * Render one placeholder, in place. A placeholder already rendered — or already
 * given up on — carries `data-math-state` and is left alone.
 * @param {HTMLElement} el - A formula placeholder.
 * @param {Temml|null} temml - The renderer, or null when it could not be loaded.
 */
function renderOne(el, temml) {
  if (el.dataset.mathState) return;
  const tex = el.textContent || '';
  el.dataset.tex = tex;
  if (!temml) {
    el.dataset.mathState = 'error';
    return;
  }
  try {
    const html = temml.renderToString(tex, {
      displayMode: el.classList.contains(DISPLAY_CLASS),
      trust: false,
      throwOnError: true,
      annotate: false,
    });
    el.replaceChildren(filterMath(html, el.ownerDocument));
    el.dataset.mathState = 'rendered';
  } catch {
    el.dataset.mathState = 'error';
  }
}

/**
 * Render every formula placeholder under `root` that has not been rendered yet.
 * Once Temml has loaded this is synchronous; the first time, it loads Temml and
 * renders when it arrives — into the same elements, so a segment that was moved
 * into the page in the meantime is still filled in.
 * @param {ParentNode|null|undefined} root - Container holding rendered markdown.
 * @returns {Promise<void>} Settles once these formulas are rendered or given up on.
 */
export function renderMath(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return Promise.resolve();
  const pending = /** @type {HTMLElement[]} */ (Array.from(root.querySelectorAll(`.${MATH_CLASS}:not([data-math-state])`)));
  if (!pending.length) return Promise.resolve();
  const temml = loadedTemml();
  if (temml) {
    for (const el of pending) renderOne(el, temml);
    return Promise.resolve();
  }
  return loadMathRenderer().then(
    (loaded) => { for (const el of pending) renderOne(el, loaded); },
    () => { for (const el of pending) renderOne(el, null); },
  );
}
