//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The vendored xterm.js (MIT, web/js/vendor/README.md), loaded the first time
 * a Terminal pin mounts, and the colours that make it match the app's theme.
 * @module juggler-core/lib/terminal-xterm
 */

/**
 * The xterm.js classes the Terminal pin uses.
 * @typedef {object} XtermModules
 * @property {any} Terminal - The terminal
 * @property {any} FitAddon - Sizes it to its box
 * @property {any} Unicode11Addon - Unicode 11 character widths, for emoji and CJK
 * @property {any} WebLinksAddon - Makes the URLs it prints links
 */

/** @type {Promise<XtermModules>|null} */
let loading = null;

/**
 * A vendored xterm.js file's address.
 * @param {string} name - The file.
 * @returns {string} Its URL.
 */
const vendored = (name) => new URL(`../../../js/vendor/xterm/${name}`, import.meta.url).href;

/**
 * The first import of each module, by its address: written out, so what this
 * file takes from the vendored tree is plain to see (tooling/sdk-boundary.json).
 * @type {Record<string, () => Promise<any>>}
 */
const firstImports = {
  [vendored('xterm.mjs')]: () => import('../../../js/vendor/xterm/xterm.mjs'),
  [vendored('addon-fit.mjs')]: () => import('../../../js/vendor/xterm/addon-fit.mjs'),
  [vendored('addon-unicode11.mjs')]: () => import('../../../js/vendor/xterm/addon-unicode11.mjs'),
  [vendored('addon-web-links.mjs')]: () => import('../../../js/vendor/xterm/addon-web-links.mjs'),
};

/** @type {(url: string) => Promise<any>} How a module is imported; a test swaps in its own. */
let importModule = (url) => firstImports[url]?.() ?? import(/* @vite-ignore */ url);

/**
 * Import modules through a stand-in, from a fresh start.
 * @param {(url: string) => Promise<any>} importer - The stand-in.
 * @returns {() => void} Puts the real one back, again from a fresh start.
 */
export function __setXtermImportForTests(importer) {
  const before = importModule;
  importModule = importer;
  loading = null;
  failures = 0;
  return () => {
    importModule = before;
    loading = null;
    failures = 0;
  };
}

/**
 * How many loads have failed. Each retry asks at addresses no earlier try
 * used: a browser may keep a module's failed fetch for the page's life (WebKit
 * before 27.3, Chromium before 156) and fail the same address again without
 * asking. The modules import nothing themselves, so a fresh address for each is
 * a fresh fetch of all of it.
 */
let failures = 0;

/**
 * xterm.js and its addons, with its stylesheet in the document.
 * @returns {Promise<XtermModules>} The classes.
 */
export function loadXterm() {
  if (!loading) {
    loading = (async () => {
      const css = vendored('xterm.css');
      if (!document.querySelector(`link[data-xterm-css]`)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = css;
        link.dataset.xtermCss = '';
        document.head.append(link);
      }
      const at = (/** @type {string} */ name) => (failures ? `${vendored(name)}?retry=${failures}` : vendored(name));
      const [core, fit, unicode, links] = await Promise.all([
        importModule(at('xterm.mjs')),
        importModule(at('addon-fit.mjs')),
        importModule(at('addon-unicode11.mjs')),
        importModule(at('addon-web-links.mjs')),
      ]);
      return {
        Terminal: core.Terminal,
        FitAddon: fit.FitAddon,
        Unicode11Addon: unicode.Unicode11Addon,
        WebLinksAddon: links.WebLinksAddon,
      };
    })();
    // A failed load is tried again by the next pin, not remembered.
    loading.catch(() => {
      loading = null;
      failures++;
    });
  }
  return loading;
}

/** How many lines a terminal keeps for scrolling back. */
const SCROLLBACK_LINES = 10000;

/**
 * The options every Terminal pin's xterm.js terminal is made with, besides its
 * theme and font.
 *
 * A clear screen keeps what it clears, scrolled up into what can be scrolled
 * back to, as Windows Terminal, iTerm2 and GNOME Terminal do. Every shell
 * Windows starts on a ConPTY clears the screen first, and a terminal restored
 * after a restart shows its old session above where the new shell starts —
 * which an erasing clear would wipe the moment the new shell spoke.
 * @param {{mac: boolean}} platform - The platform the pin is drawn on.
 * @returns {Record<string, unknown>} The options.
 */
export function terminalOptions({ mac }) {
  return {
    allowProposedApi: true,
    cursorBlink: true,
    scrollback: SCROLLBACK_LINES,
    scrollOnEraseInDisplay: true,
    minimumContrastRatio: 4.5,
    macOptionIsMeta: false,
    rightClickSelectsWord: mac,
  };
}

/** @type {CanvasRenderingContext2D|null} */
let colorContext = null;

/** `rgb()`/`rgba()` as computed style writes them, legacy or space-separated. */
const RGB = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/;

/**
 * A CSS colour as `[r, g, b, a]`, whatever syntax the theme wrote it in.
 *
 * Computed style is asked first: it turns hex, `rgb()`, `hsl()` and named
 * colours into `rgb()` without drawing anything. Only what it leaves in a
 * syntax of its own (`oklch()`, `color-mix()`) is painted on a canvas and
 * read back — which WebKit can refuse, with InvalidStateError, when its GPU
 * process will not hand the pixels back (seen on a saturated machine). That
 * costs this colour, and the canvas is let go so the next is read on a fresh
 * one: a terminal drawn in xterm.js's own colours beats one that cannot start.
 * @param {string} value - The colour.
 * @returns {[number, number, number, number]|null} Its channels, or null.
 */
function channels(value) {
  if (!value) return null;
  return computedChannels(value) ?? paintedChannels(value);
}

/**
 * A colour's channels as computed style gives them, when it gives `rgb()`.
 * @param {string} value - The colour.
 * @returns {[number, number, number, number]|null} Its channels, or null.
 */
function computedChannels(value) {
  const probe = document.createElement('span');
  probe.style.color = value;
  if (!probe.style.color) return null;
  probe.style.display = 'none';
  document.documentElement.append(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  const m = RGB.exec(computed);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]) / (m[5] ? 100 : 1);
  return [Number(m[1]), Number(m[2]), Number(m[3]), alpha];
}

/**
 * A colour's channels as a canvas paints it, for syntaxes computed style keeps.
 * @param {string} value - The colour.
 * @returns {[number, number, number, number]|null} Its channels, or null.
 */
function paintedChannels(value) {
  if (!colorContext) {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    colorContext = canvas.getContext('2d');
  }
  if (!colorContext) return null;
  try {
    colorContext.clearRect(0, 0, 1, 1);
    colorContext.fillStyle = '#000';
    colorContext.fillStyle = value;
    colorContext.fillRect(0, 0, 1, 1);
    const data = colorContext.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 255) / 255];
  } catch (err) {
    console.warn('[Terminal] Could not read a theme colour from a canvas:', err);
    colorContext = null;
    return null;
  }
}

/**
 * A colour as xterm.js reads one.
 * @param {[number, number, number, number]} c - Its channels.
 * @param {number} [alpha] - An opacity to give it instead of its own.
 * @returns {string} `rgba(...)`.
 */
function rgba(c, alpha = c[3]) {
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`;
}

/**
 * The terminal's colours, from the theme tokens in effect on el.
 * @param {HTMLElement} el - An element inside the pin.
 * @returns {Record<string, string>} An xterm.js theme.
 */
export function themeFrom(el) {
  const style = getComputedStyle(el);
  const token = (/** @type {string} */ name) => channels(style.getPropertyValue(name).trim());
  const background = token('--bg-primary');
  const foreground = token('--text-primary');
  const muted = token('--text-tertiary');
  const accent = token('--accent-blue');
  /** @type {Record<string, string>} */
  const theme = {};
  if (background) theme.background = rgba(background, 1);
  if (foreground) {
    theme.foreground = rgba(foreground);
    theme.cursor = rgba(foreground);
  }
  if (background) theme.cursorAccent = rgba(background, 1);
  if (accent) {
    theme.selectionBackground = rgba(accent, 0.35);
    theme.selectionInactiveBackground = rgba(accent, 0.2);
  }
  if (muted) theme.scrollbarSliderBackground = rgba(muted, 0.3);
  return theme;
}

/**
 * The monospace font and size the pin's stylesheet gives el.
 * @param {HTMLElement} el - The terminal's screen.
 * @returns {{fontFamily: string, fontSize: number}} The font.
 */
export function fontFrom(el) {
  const style = getComputedStyle(el);
  return {
    fontFamily: style.fontFamily || 'monospace',
    fontSize: Math.max(8, Math.round(parseFloat(style.fontSize) || 13)),
  };
}

/**
 * The text size to draw a terminal's grid at in a box that may not hold it: the
 * size asked for when the box holds the grid at it, smaller in proportion when
 * it does not — never below the smallest, at which what does not fit is cut
 * off. A cell is close enough to proportional to its text that rounding down
 * makes it fit.
 * @param {number} fontSize - The size asked for.
 * @param {{cols: number, rows: number}|null} box - The box, in cells at that size.
 * @param {{cols: number, rows: number}|null} grid - The grid.
 * @param {number} minFontSize - The smallest to draw at.
 * @returns {number} The size.
 */
export function fittedFontSize(fontSize, box, grid, minFontSize) {
  if (!box || !grid || !(grid.cols > 0 && grid.rows > 0)) return fontSize;
  const scale = Math.min(1, box.cols / grid.cols, box.rows / grid.rows);
  if (scale >= 1) return fontSize;
  return Math.max(minFontSize, Math.floor(fontSize * scale));
}

/**
 * How many bytes text is in UTF-8: what the server counts a terminal's output
 * in, and so what a viewer acknowledges drawing.
 * @param {string} text - The text.
 * @returns {number} Its length in UTF-8.
 */
export function utf8Length(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}
