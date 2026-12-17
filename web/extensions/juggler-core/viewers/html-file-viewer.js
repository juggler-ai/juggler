//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import FileViewer from 'juggler/file-viewer';
import { allowFileOutsideProject, extensionOf } from 'juggler/file-source';
import { createFileContentBlock, formatFileContentForLLM } from 'juggler/item-utils';
import { injectStylesOnce } from 'juggler/ui';
import { formatNumber, translator } from 'juggler/i18n';

const t = translator('@juggler/core');

/**
 * What the preview frame may do. Scripts, forms and dialogs run; sharing the
 * app's origin never does. The page is served from Juggler's own origin, so
 * `allow-same-origin` here would hand whatever the file contains the API token
 * and the whole `/api` surface. Without it the page gets an opaque origin of
 * its own and can reach nothing of the app's. The server serves the file under
 * the same sandbox as its CSP (projectFileCSP, cmd/juggler/server/handlers/files.go),
 * and the two intersect, so widening this means widening that too.
 */
const SANDBOX = 'allow-scripts allow-forms allow-modals';

/** Injected on first render only: `extract()` runs in the engine, which has no DOM. */
const STYLES = `
.html-view-bar {
  display: flex;
  align-items: center;
  gap: var(--space-8);
  margin-bottom: var(--space-6);
}

.html-view-toggle {
  font-size: var(--font-size-xs);
  padding: var(--space-2) var(--space-8);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.html-view-note {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
  margin-bottom: var(--space-6);
}

/* No border or rounding: the frame sits flush in whatever panel shows it.
   The canvas colour stays, because a page that sets no background of its own
   is written for white and would be unreadable on a dark theme. */
.html-view-frame {
  display: block;
  width: 100%;
  height: 70vh;
  min-height: 20rem;
  border: 0;
  background: var(--document-canvas);
}

/* In a pin, or a file browser's preview pane, whose <file-view> is a column at
   least as tall as the pin or pane (file-pin.js, file-browser.js), the frame
   takes the height that is left rather than a share of the window's. */
.file-pin .html-view-frame,
.file-browser__preview-body .html-view-frame {
  flex: 1 0 auto;
  height: auto;
}

/* An SVG with a size of its own is framed at that size and scaled, inside a
   stage that scrolls once it is zoomed past the view. size containment keeps
   the scaled picture from sizing the stage, so in a pin it takes the height
   that is left and no more. */
.svg-view {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 70vh;
  min-height: 20rem;
  contain: size;
  overflow: hidden;
  background: var(--document-canvas);
}

.file-pin .svg-view,
.file-browser__preview-body .svg-view {
  flex: 1 0 auto;
  height: auto;
}

.svg-view-stage {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: var(--space-8);
}

/* Auto margins centre the picture while it fits and fall to zero once it
   overflows, so every edge stays reachable by scrolling. */
.svg-view-canvas {
  flex: none;
  margin: auto;
  overflow: hidden;
}

.svg-view-frame {
  display: block;
  border: 0;
  transform-origin: 0 0;
}

.svg-view-zoom {
  position: absolute;
  right: var(--space-8);
  bottom: var(--space-8);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  box-shadow: var(--shadow-sm);
  font-size: var(--font-size-xs);
}

.svg-view-zoom button {
  min-width: 1.75rem;
  padding: var(--space-2) var(--space-6);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.svg-view-zoom button:hover:not(:disabled) {
  background: var(--bg-tertiary);
}

.svg-view-zoom button:disabled {
  opacity: 0.4;
  cursor: default;
}

.svg-view-zoom button[aria-pressed="true"] {
  color: var(--accent-blue);
}
`;

/** The levels zoom in and out step through. Fitting may land between them. */
const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

/** The furthest zoom goes in, and fitting a tiny picture with it. */
const MAX_ZOOM = 32;

/** How far fitting may shrink a huge picture: below this it is a speck either way. */
const FIT_MIN = 0.01;

/** CSS pixels per unit of each absolute length an SVG may give its size in. */
const UNIT_PX = /** @type {Record<string, number>} */ ({
  '': 1, px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, em: 16, ex: 8,
});

/**
 * How each SVG was last zoomed, by path, so a re-render on save keeps the
 * user's place. Insertion-ordered, and capped by dropping the oldest.
 * @type {Map<string, {fit: boolean, scale: number, center: {x: number, y: number}|null}>}
 */
const zoomMemory = new Map();
const ZOOM_MEMORY_LIMIT = 100;

/**
 * An SVG length in CSS pixels, or NaN when it is relative (a percentage) or
 * not a length at all.
 * @param {string|undefined} value - The attribute's value
 * @returns {number} Pixels, or NaN
 */
function svgLength(value) {
  const m = /^\s*((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(value || '');
  const unit = UNIT_PX[(m?.[2] || '').toLowerCase()];
  if (!m || unit === undefined) return NaN;
  const px = Number(m[1]) * unit;
  return px > 0 && Number.isFinite(px) ? px : NaN;
}

/**
 * The size an SVG document draws at on its own, read from its root element's
 * `width`, `height` and `viewBox`: both lengths when it gives them, one length
 * and the viewBox's aspect when it gives one, the viewBox's own units when it
 * gives neither. Null when it has no size of its own (no viewBox, or relative
 * lengths), since it then simply fills whatever frame it is in.
 * @param {string} text - The SVG's source
 * @returns {{width: number, height: number}|null} The size in CSS pixels
 */
export function svgIntrinsicSize(text) {
  const body = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  const tag = /<svg\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(body);
  if (!tag) return null;
  /** @type {Record<string, string>} */
  const attrs = {};
  for (const [, name = '', double, single] of (tag[1] || '').matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[name] = double ?? single ?? '';
  }
  const box = (attrs.viewBox || '').trim().split(/[\s,]+/).map(Number);
  const [, , boxWidth = 0, boxHeight = 0] = box;
  const aspect = box.length === 4 && boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : NaN;
  let width = svgLength(attrs.width);
  let height = svgLength(attrs.height);
  if (Number.isNaN(width) && Number.isNaN(height) && aspect) {
    width = boxWidth;
    height = boxHeight;
  } else if (Number.isNaN(height) && aspect && attrs.height === undefined) {
    height = width / aspect;
  } else if (Number.isNaN(width) && aspect && attrs.width === undefined) {
    width = height * aspect;
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The zoom level a step in or out of `scale` lands on, or 0 when there is none
 * further that way.
 * @param {number} scale - The current level
 * @param {1|-1} direction - In (1) or out (-1)
 * @returns {number} The next level, or 0
 */
export function nextZoomStep(scale, direction) {
  if (direction > 0) return ZOOM_STEPS.find((step) => step > scale * 1.001) || 0;
  return [...ZOOM_STEPS].reverse().find((step) => step < scale * 0.999) || 0;
}

/**
 * The URL of an SVG with the server's pinch relay added (`?pinch=1`, see
 * handlers/files.go svgPinchRelay). The query does not change the path, so
 * the files the SVG links relatively still resolve beside it.
 * @param {string} url - Same-origin URL of the SVG
 * @returns {string} The same URL, asking for the relay
 */
function withPinchRelay(url) {
  const parsed = new URL(url, location.origin);
  parsed.searchParams.set('pinch', '1');
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * Frame an SVG at its own size inside a stage that scales it to fit, with
 * controls to zoom in, out, to actual size and back to fit, and a pinch or a
 * Ctrl/⌘-wheel to zoom around the pointer. The frame keeps its sandbox: the
 * scaling is a transform on the frame, so nothing reaches inside it, and what
 * happens inside it arrives only as the relay's numbers. Fitting follows the
 * stage's size until the user zooms.
 * @param {HTMLElement} host - Where to put it
 * @param {{frame: HTMLIFrameElement, size: {width: number, height: number}, key: string}} options -
 *   The frame (src and sandbox already set), the SVG's size, and what to remember its zoom under
 * @returns {() => void} Teardown
 */
function mountZoomStage(host, { frame, size, key }) {
  const view = document.createElement('div');
  view.className = 'svg-view';
  const stage = document.createElement('div');
  stage.className = 'svg-view-stage';
  stage.tabIndex = 0;
  const canvas = document.createElement('div');
  canvas.className = 'svg-view-canvas';
  frame.className = 'svg-view-frame';
  frame.style.width = `${size.width}px`;
  frame.style.height = `${size.height}px`;
  canvas.appendChild(frame);
  stage.appendChild(canvas);

  const bar = document.createElement('div');
  bar.className = 'svg-view-zoom';
  /**
   * @param {string} cls - Class naming the control
   * @param {string} label - Its accessible name and tooltip
   * @param {string} text - What it shows
   * @param {() => void} run - What it does
   * @returns {HTMLButtonElement} The button
   */
  const button = (cls, label, text, run) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.textContent = text;
    b.addEventListener('click', run);
    bar.appendChild(b);
    return b;
  };

  const remembered = zoomMemory.get(key);
  let fit = remembered ? remembered.fit : true;
  let scale = remembered?.scale || 1;
  let ready = false;

  const fitScale = () => {
    const style = getComputedStyle(stage);
    const w = stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const h = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (!(w > 0 && h > 0)) return 0;
    return Math.min(Math.max(Math.min(w / size.width, h / size.height), FIT_MIN), MAX_ZOOM);
  };

  /** @returns {{x: number, y: number}} The middle of the view, in the SVG's own pixels */
  const center = () => ({
    x: (stage.scrollLeft + stage.clientWidth / 2 - canvas.offsetLeft) / scale,
    y: (stage.scrollTop + stage.clientHeight / 2 - canvas.offsetTop) / scale,
  });

  /**
   * @param {number} next - The level to show
   * @param {{x: number, y: number, vx?: number, vy?: number}|null} [anchor] - A
   *   point in the SVG's own pixels to keep where it is in the view: at `vx`,
   *   `vy` from the view's corner, or in its middle
   */
  const apply = (next, anchor) => {
    scale = next;
    canvas.style.width = `${size.width * scale}px`;
    canvas.style.height = `${size.height * scale}px`;
    frame.style.transform = `scale(${scale})`;
    if (anchor) {
      stage.scrollLeft = anchor.x * scale + canvas.offsetLeft - (anchor.vx ?? stage.clientWidth / 2);
      stage.scrollTop = anchor.y * scale + canvas.offsetTop - (anchor.vy ?? stage.clientHeight / 2);
    }
    level.textContent = formatNumber(scale, { style: 'percent', maximumFractionDigits: 0 });
    zoomOut.disabled = !nextZoomStep(scale, -1);
    zoomIn.disabled = !nextZoomStep(scale, 1);
    fitButton.setAttribute('aria-pressed', String(fit));
  };

  /** @param {1|-1} direction - In or out */
  const zoomBy = (direction) => {
    const next = nextZoomStep(scale, direction);
    if (!next) return;
    fit = false;
    apply(next, center());
  };
  const actualSize = () => {
    fit = false;
    apply(1, center());
  };
  const fitToView = () => {
    fit = true;
    apply(fitScale() || scale);
  };

  const zoomOut = button('svg-view-zoom-out', t('Zoom out'), '−', () => zoomBy(-1));
  const level = button('svg-view-zoom-level', t('Actual size'), '', actualSize);
  const zoomIn = button('svg-view-zoom-in', t('Zoom in'), '+', () => zoomBy(1));
  const fitButton = button('svg-view-zoom-fit', t('Fit to view'), t('Fit'), fitToView);

  stage.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const act = { '+': () => zoomBy(1), '=': () => zoomBy(1), '-': () => zoomBy(-1), 0: fitToView, 1: actualSize }[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });

  // --- Pinch and Ctrl/⌘-wheel ------------------------------------------------
  // Over the picture they happen inside the frame, whose relay (served with
  // ?pinch=1, handlers/files.go svgPinchRelay) posts them here with the point
  // in the SVG's own pixels; over the stage's margins they arrive directly.
  // Either way the zoom is continuous and keeps that point under the pointer.

  /** The level a pinch began at, while one is in progress. */
  let pinchBase = 0;

  /**
   * @param {number} next - The level asked for
   * @param {{x: number, y: number}} point - The SVG pixel under the pointer
   */
  const zoomAt = (next, point) => {
    const lowest = Math.min(ZOOM_STEPS[0] ?? FIT_MIN, fitScale() || FIT_MIN);
    const clamped = Math.min(Math.max(next, lowest), MAX_ZOOM);
    const vx = canvas.offsetLeft + point.x * scale - stage.scrollLeft;
    const vy = canvas.offsetTop + point.y * scale - stage.scrollTop;
    fit = false;
    apply(clamped, { ...point, vx, vy });
  };

  /**
   * @param {'start'|'change'|'end'|'wheel'} kind - What happened
   * @param {number} factor - The pinch's scale since it began, or the wheel's step
   * @param {{x: number, y: number}} point - The SVG pixel under the pointer
   */
  const pinch = (kind, factor, point) => {
    if (kind === 'start') {
      pinchBase = scale;
    } else if (kind === 'end') {
      pinchBase = 0;
    } else if (kind === 'change') {
      if (pinchBase) zoomAt(pinchBase * factor, point);
    } else if (!pinchBase) {
      zoomAt(scale * factor, point);
    }
  };

  /**
   * @param {number} clientX - Pointer position in this window
   * @param {number} clientY - Pointer position in this window
   * @returns {{x: number, y: number}} The SVG pixel under it
   */
  const pointAt = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    return { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
  };

  /** @param {MessageEvent} event - Perhaps the frame's relay */
  const onMessage = (event) => {
    if (!event.source || event.source !== frame.contentWindow) return;
    const data = event.data?.jugglerPinch;
    const kind = data?.kind;
    if (!['start', 'change', 'end', 'wheel'].includes(kind)) return;
    const factor = Number(data.scale);
    if (!(factor > 0 && Number.isFinite(factor))) return;
    const x = Number(data.x);
    const y = Number(data.y);
    pinch(kind, factor, Number.isFinite(x) && Number.isFinite(y) ? { x, y } : center());
  };
  window.addEventListener('message', onMessage);

  stage.addEventListener('wheel', (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
    const dy = Math.max(-50, Math.min(50, event.deltaY * unit));
    pinch('wheel', Math.exp(-dy / 100), pointAt(event.clientX, event.clientY));
  }, { passive: false });
  for (const [type, kind] of /** @type {const} */ ([['gesturestart', 'start'], ['gesturechange', 'change'], ['gestureend', 'end']])) {
    stage.addEventListener(type, (event) => {
      event.preventDefault();
      const g = /** @type {Event & {scale: number, clientX: number, clientY: number}} */ (event);
      pinch(kind, g.scale > 0 ? g.scale : 1, pointAt(g.clientX, g.clientY));
    });
  }

  view.append(stage, bar);
  host.appendChild(view);

  /** Lay out against the stage's size, once it has one, and refit while fitting. */
  const settle = () => {
    const fitted = fitScale();
    if (!fitted) return;
    if (fit) {
      apply(fitted);
    } else if (!ready) {
      apply(scale, remembered?.center);
    }
    ready = true;
  };
  apply(scale);
  settle();
  const observer = new ResizeObserver(settle);
  observer.observe(stage);

  return () => {
    observer.disconnect();
    window.removeEventListener('message', onMessage);
    // A stage already out of the document has no scroll position to keep.
    if (ready && stage.isConnected && stage.clientWidth > 0) {
      zoomMemory.delete(key);
      zoomMemory.set(key, { fit, scale, center: fit ? null : center() });
      if (zoomMemory.size > ZOOM_MEMORY_LIMIT) zoomMemory.delete(/** @type {string} */ (zoomMemory.keys().next().value));
    }
    view.remove();
  };
}

/**
 * What kind of document a source is, which decides how its source is
 * highlighted and what the toggle calls it. SVG is framed exactly as HTML is: a
 * framed SVG document runs its scripts too, so it needs the same sandbox.
 * @param {import('juggler/file-source').FileSource} source - The file
 * @returns {{id: 'svg'|'html', language: string}} Which kind (the `select` key
 *   of the messages that name it) and source language
 */
function documentKind(source) {
  const svg = source.mime === 'image/svg+xml' || extensionOf(source.path || '') === 'svg';
  return svg ? { id: 'svg', language: 'xml' } : { id: 'html', language: 'html' };
}

/**
 * The URL a preview can load, or why there isn't one. Decided from what the
 * source is rather than what the file says: a page that merely looks broken
 * standalone is still previewed, and the toggle is there for it.
 * @param {import('juggler/file-source').FileSource} source - The file
 * @returns {{url: string}|{reason: string}} A loadable URL, or why not
 */
function previewTarget(source) {
  // The URL serves the whole file as it is on disk, so a read of part of it
  // would be shown as something it is not.
  const offset = source.lineOffset || 1;
  if (offset > 1 || (source.lineCount && source.totalLines && source.lineCount < source.totalLines)) {
    return { reason: t('Part of the file, so shown as source.') };
  }
  // pageURL where there is one: it puts the page in its own directory, so the
  // images, styles and scripts it links relatively load from beside it. url()
  // would serve the page alone, and every relative link would miss.
  let url = '';
  try { url = source.pageURL?.() || source.url(); } catch { url = ''; }
  // Same-origin paths only. A text-backed source's URL is a data: stub, which
  // frame-src refuses and which would render as plain text if it did not.
  if (!/^\/(?!\/)/.test(url)) {
    return { reason: t('Nothing to load it from, so shown as source.') };
  }
  return { url };
}

/**
 * Ask the server whether it will serve the URL before framing it. A sandboxed
 * frame's load cannot be inspected, so a refused path (outside the project, say)
 * would otherwise be framed as an error page.
 * @param {string} url - Same-origin URL
 * @param {AbortSignal} [signal] - Abort signal
 * @returns {Promise<string>} '' when it will be served, else why not
 */
async function probe(url, signal) {
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal });
    void res.body?.cancel();
    return res.ok ? '' : t('Couldn’t load the page (HTTP {status}), so shown as source.', { status: String(res.status) });
  } catch (err) {
    // The error is the browser's own text, shown as it came.
    const error = String(/** @type {any} */ (err)?.message || err);
    return t('Couldn’t load the page ({error}), so shown as source.', { error });
  }
}

/**
 * HtmlFileViewer — shows an HTML or SVG file as the page or picture it
 * describes, with its source a click away. The model still reads the source: `extract()` is the text
 * viewer's, and only what the user sees differs.
 *
 * The page is loaded from the file tree route into a sandboxed frame, so its
 * scripts, styles, the files it links relatively and any libraries it pulls
 * from a CDN load as they would opened from its folder in a browser tab. It is shown as source instead wherever a preview would be
 * untrue or cannot load: a partial read, a source with no server URL, or a path
 * the server will not serve. A file outside the project is served once the
 * user has chosen to view it, so it previews too.
 *
 * An SVG that gives itself a size is scaled to fit the view and can be zoomed
 * ({@link mountZoomStage}); one that does not already fills its frame.
 * @augments FileViewer
 */
class HtmlFileViewer extends FileViewer {
  static MANIFEST = {
    id: 'html',
    name: 'HTML',
    version: '1.0.0',
    description: 'Renders HTML and SVG files live, with the source a click away',
    mimeTypes: ['text/html', 'image/svg+xml'],
    extensions: ['html', 'htm', 'svg'],
    priority: 50,
  };

  /**
   * @param {import('juggler/file-viewer').FileDescriptor} descriptor - File metadata
   * @returns {boolean|undefined} False for binary content, otherwise no opinion
   */
  static claims(descriptor) {
    return descriptor.isBinary ? false : undefined;
  }

  /**
   * @param {import('juggler/file-source').FileSource} source - The file to render
   * @param {HTMLElement} host - Element to render into
   * @param {import('juggler/file-viewer').RenderContext} [ctx] - Header slot and abort signal
   * @returns {Promise<() => void>} Teardown
   */
  async render(source, host, ctx = {}) {
    injectStylesOnce('html-file-viewer-styles', STYLES);
    const kind = documentKind(source);

    /** @type {Promise<string>|null} */
    let textPromise = null;
    const sourceText = () => {
      textPromise ??= typeof source.text === 'string'
        ? Promise.resolve(source.text)
        : source.bytes().then((bytes) => new TextDecoder().decode(bytes));
      return textPromise;
    };

    /** @type {(() => void)|null} */
    let destroyBlock = null;
    /** @type {(() => void)|null} */
    let destroyStage = null;
    /** @type {HTMLIFrameElement|null} */
    let frame = null;
    let bar = /** @type {HTMLElement|null} */ (null);
    /**
     * An SVG's own size, which is what lets it be scaled to fit and zoomed.
     * Without one it fills its frame by itself, so it is framed as a page is.
     * @type {{width: number, height: number}|null}
     */
    let svgSize = null;

    const clear = () => {
      destroyBlock?.();
      destroyBlock = null;
      destroyStage?.();
      destroyStage = null;
      if (frame) frame.src = 'about:blank';
      frame = null;
      host.replaceChildren();
    };

    /** @param {string} [note] - Why this is source rather than a preview */
    const showSource = async (note) => {
      const text = await sourceText();
      clear();
      if (note) {
        const el = document.createElement('div');
        el.className = 'html-view-note';
        el.textContent = note;
        host.appendChild(el);
      }
      const block = createFileContentBlock({
        content: text,
        language: kind.language,
        lineNumberStart: source.lineOffset || 1,
      });
      host.appendChild(block);
      const destroy = /** @type {any} */ (block).destroy;
      destroyBlock = typeof destroy === 'function' ? destroy : null;
    };

    /** @param {string} url - Same-origin URL of the page */
    const showPreview = (url) => {
      clear();
      frame = document.createElement('iframe');
      frame.className = 'html-view-frame';
      frame.setAttribute('sandbox', SANDBOX);
      frame.setAttribute('referrerpolicy', 'no-referrer');
      // aria-label, not title: the pointer spends its time inside the page, where
      // a title would hover as a tooltip over whatever the user is doing.
      frame.setAttribute('aria-label', source.path
        || t('{kind, select, svg {SVG preview} other {HTML preview}}', { kind: kind.id }));
      frame.src = svgSize ? withPinchRelay(url) : url;
      if (svgSize) {
        destroyStage = mountZoomStage(host, { frame, size: svgSize, key: source.absPath || source.path || url });
      } else {
        host.appendChild(frame);
      }
    };

    const target = previewTarget(source);
    if (kind.id === 'svg' && 'url' in target) {
      svgSize = svgIntrinsicSize(await sourceText().catch(() => ''));
    }
    let refusal = 'url' in target ? await probe(target.url, ctx.signal) : target.reason;
    // A file outside the project that the user chose to view is refused until
    // the server is told so; then it serves the file and its folder.
    if (refusal && 'url' in target && (source.access?.userInitiated || source.access?.outOfRootApproved)
      && await allowFileOutsideProject(source.absPath, source.access, ctx.signal)) {
      refusal = await probe(target.url, ctx.signal);
    }
    if (refusal || !('url' in target)) {
      await showSource(refusal);
    } else {
      const url = target.url;
      let previewing = true;
      showPreview(url);
      const hostTakes = typeof ctx.setViewActions === 'function';

      /** @returns {import('juggler/file-viewer').ViewAction} The toggle, labelled for the view it switches to */
      const toggleAction = () => ({
        id: 'view-source',
        label: previewing ? t('Source') : t('Preview'),
        title: previewing
          ? t('{kind, select, svg {Show SVG source} other {Show HTML source}}', { kind: kind.id })
          : t('Show rendered preview'),
        run: () => {
          previewing = !previewing;
          if (previewing) showPreview(url);
          else void showSource();
          offer();
        },
      });

      /** @type {HTMLButtonElement|null} */
      let toggle = null;
      const offer = () => {
        const action = toggleAction();
        if (hostTakes) {
          /** @type {(actions: import('juggler/file-viewer').ViewAction[]) => void} */ (ctx.setViewActions)([action]);
        } else if (toggle) {
          toggle.textContent = action.label;
          toggle.setAttribute('aria-label', action.title || action.label);
        }
      };

      if (hostTakes) {
        offer();
      } else if (ctx.setViewActions === undefined && ctx.header) {
        bar = document.createElement('div');
        bar.className = 'html-view-bar';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'html-view-toggle';
        button.addEventListener('click', () => toggleAction().run());
        toggle = button;
        offer();
        bar.appendChild(button);
        // Above the content rather than after it: the header is the <file-view>
        // itself, which already holds the host.
        ctx.header.insertBefore(bar, host.parentNode === ctx.header ? host : null);
      }
    }

    return () => {
      clear();
      bar?.remove();
    };
  }

  /**
   * The model reads source, exactly as the text viewer would give it.
   * @param {import('juggler/file-source').FileSource} source - The file to extract
   * @returns {Promise<import('juggler/file-viewer').ExtractResult>} The model-facing text
   */
  async extract(source) {
    const text = source.text ?? new TextDecoder().decode(await source.bytes());
    return {
      text: formatFileContentForLLM({
        content: text,
        path: source.path,
        lineOffset: source.lineOffset || 1,
        lineCount: source.lineCount,
        totalLines: source.totalLines,
      }),
    };
  }
}

export default HtmlFileViewer;
