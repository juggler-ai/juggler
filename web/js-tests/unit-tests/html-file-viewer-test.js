//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Tests for the HTML file viewer, which shows an `.html` file as the page it
 * describes.
 *
 * The load-bearing assertion is the sandbox. The page is served from Juggler's
 * own origin, so a frame without `sandbox` — or with `allow-same-origin` — would
 * run whatever the file contains inside the app, where the API token and the
 * whole `/api` surface are in reach. Everything else here is about the preview
 * never claiming to be something it is not: a partial read, or a file with no
 * URL to load, is shown as source.
 * @module unit-tests/html-file-viewer-test
 */

import fileViewerRegistry from '../../js/registries/file-viewer-registry.js';
import { fetchJson } from '../../js/services/http.js';
import { shell, writeFile } from '../../js/services/ops-api.js';
import { apiUrl } from '../../js/utils/api-url.js';
import { createBoundOps } from '../../sdk/ops.js';
import { createFileSource, fileSourceFromText, toDescriptor } from '../../sdk/file-source.js';
import HtmlFileViewer, { nextZoomStep, svgIntrinsicSize } from '../../extensions/juggler-core/viewers/html-file-viewer.js';
import TextFileViewer from '../../extensions/juggler-core/viewers/text-file-viewer.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';
import { waitFor } from '../utilities/test-helpers.js';

/** The viewer's English messages, registered pseudo-localised under its extension id. */
const CORE_TEXT = [
  'Part of the file, so shown as source.',
  'Nothing to load it from, so shown as source.',
  'Couldn’t load the page (HTTP {status}), so shown as source.',
  'Couldn’t load the page ({error}), so shown as source.',
  'Source', 'Preview', 'Show rendered preview',
  '{kind, select, svg {Show SVG source} other {Show HTML source}}',
  '{kind, select, svg {SVG preview} other {HTML preview}}',
  'Zoom out', 'Zoom in', 'Actual size', 'Fit to view', 'Fit',
];

const PAGE = '<!DOCTYPE html>\n<html><body><h1>Report</h1><script>document.title = "x";</script></body></html>\n';

/**
 * A same-origin URL the server answers with 200, standing in for the file
 * content route: this module's own, which is served by definition. The frame
 * loading it is sandboxed, so what it holds is moot.
 */
const SERVED_URL = new URL(import.meta.url).pathname;

/**
 * @param {boolean} cond - Assertion condition
 * @param {string} msg - Failure message
 * @param {string[]} errors - Collected failures
 * @returns {number} 1 when the assertion passed, 0 when it failed
 */
function check(cond, msg, errors) {
  if (cond) return 1;
  errors.push(msg);
  return 0;
}

/**
 * A whole-file source that has a URL to load, as a pin or a read of the whole
 * file would.
 * @param {Record<string, any>} [over] - Field overrides
 * @returns {import('juggler/file-source').FileSource} The source
 */
function servedSource(over = {}) {
  return createFileSource({
    path: 'report.html',
    absPath: '/project/report.html',
    size: PAGE.length,
    text: PAGE,
    exists: true,
    totalLines: PAGE.split('\n').length,
    lineCount: PAGE.split('\n').length,
    lineOffset: 1,
    url: () => SERVED_URL,
    ...over,
  });
}

/**
 * Render a source through the viewer into a detached host and header.
 * @param {import('juggler/file-source').FileSource} source - What to render
 * @returns {Promise<{host: HTMLElement, header: HTMLElement, teardown: (() => void)|void}>} The rendered parts
 */
async function render(source) {
  const header = document.createElement('div');
  const host = document.createElement('div');
  document.body.append(header, host);
  const teardown = await new HtmlFileViewer().render(source, host, {
    header,
    signal: new AbortController().signal,
  });
  return { host, header, teardown };
}

/**
 * @param {{host: HTMLElement, header: HTMLElement, teardown: (() => void)|void}} rendered - What render() returned
 */
function dispose(rendered) {
  if (typeof rendered.teardown === 'function') rendered.teardown();
  rendered.host.remove();
  rendered.header.remove();
}

/** A 4×3 image, written as text so `writeFile` can put it on disk. */
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3"/></svg>\n';

/**
 * A page that reports, once loaded, the natural width of each of its images.
 * The frame has an opaque origin, so the test cannot look inside it; the page
 * has to say what it got.
 */
const ASSET_PAGE = '<!doctype html><img src="beside.svg"><img src="../above.svg">'
  + '<script>addEventListener("load", () => parent.postMessage('
  + '{ htmlViewerImages: [...document.images].map((i) => i.naturalWidth) }, "*"));</script>\n';

/**
 * Wait for a framed page's image report (see {@link ASSET_PAGE}). The page
 * sends it from its own load handler, whether or not its images loaded, so
 * the wait is bounded by the frame's progress rather than by a clock: a frame
 * that never reports is caught by the suite's own deadline.
 * @param {HTMLElement} host - Where the viewer rendered its frame
 * @returns {Promise<number[]>} Each image's natural width
 */
function imageReport(host) {
  return new Promise((resolve) => {
    /** @param {MessageEvent} event - A message from some frame */
    const onMessage = (event) => {
      const frame = host.querySelector('iframe');
      if (!frame || event.source !== frame.contentWindow) return;
      if (!Array.isArray(event.data?.htmlViewerImages)) return;
      window.removeEventListener('message', onMessage);
      resolve(event.data.htmlViewerImages);
    };
    window.addEventListener('message', onMessage);
  });
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test results
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  /** @param {number} n - 1 when passed */
  const tally = (n) => { if (n) passed++; else failed++; };

  // An .html file is claimed by this viewer, not the text fallback.
  await fileViewerRegistry.ensureInitialized();
  const winner = fileViewerRegistry.resolve(toDescriptor(servedSource()));
  tally(check(/** @type {any} */ (winner)?.MANIFEST?.id === 'html',
    `an .html file should resolve to the html viewer, got ${/** @type {any} */ (winner)?.MANIFEST?.id}`, errors));

  // An .svg is claimed by the same viewer, previews in the same sandboxed frame,
  // and toggles to its markup — not shown as text, and not as an inert <img>.
  const svgSource = servedSource({ path: 'chart.svg', absPath: '/project/chart.svg', text: SVG, size: SVG.length });
  const svgWinner = fileViewerRegistry.resolve(toDescriptor(svgSource));
  tally(check(/** @type {any} */ (svgWinner)?.MANIFEST?.id === 'html',
    `an .svg file should resolve to the html viewer, got ${/** @type {any} */ (svgWinner)?.MANIFEST?.id}`, errors));
  const svg = await render(svgSource);
  try {
    const frame = svg.host.querySelector('iframe');
    tally(check(!!frame && frame.hasAttribute('sandbox') && ![...frame.sandbox].includes('allow-same-origin'),
      'an .svg should preview in the sandboxed frame', errors));
    const toggle = /** @type {HTMLButtonElement|null} */ (svg.header.querySelector('button'));
    tally(check(toggle?.getAttribute('aria-label') === 'Show SVG source',
      `the toggle should name SVG source, got ${toggle?.getAttribute('aria-label')}`, errors));
    toggle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tally(check(!svg.host.querySelector('iframe') && svg.host.textContent?.includes('<rect') === true,
      'Source should replace the SVG preview with its markup', errors));
  } finally {
    dispose(svg);
  }

  // An SVG's own size, from which it is scaled: lengths in absolute units, one
  // length and the viewBox's aspect, or the viewBox alone. A relative length
  // with no viewBox gives it no size, and it is framed to fill as a page is.
  for (const [markup, want] of /** @type {const} */ ([
    ['<svg width="4" height="3">', [4, 3]],
    ['<?xml version="1.0"?><!-- <svg width="9"> --><svg\n  width="2in" height=\'72pt\'>', [192, 96]],
    ['<svg width="200" viewBox="0 0 100 50">', [200, 100]],
    ['<svg height="10mm" viewBox="0,0,2,1">', [96 / 2.54 * 2, 96 / 2.54]],
    ['<svg viewBox="0 0 24 12" data-x="a>b">', [24, 12]],
    ['<svg width="100%" height="100%" viewBox="0 0 24 12">', [24, 12]],
    ['<svg width="100%" height="50%">', null],
    ['<svg width="40">', null],
    ['<svg>', null],
    ['<html></html>', null],
  ])) {
    const got = svgIntrinsicSize(markup);
    const ok = want === null ? got === null
      : !!got && Math.abs(got.width - want[0]) < 1e-6 && Math.abs(got.height - want[1]) < 1e-6;
    tally(check(ok, `svgIntrinsicSize(${JSON.stringify(markup)}) should be ${JSON.stringify(want)}, got ${JSON.stringify(got)}`, errors));
  }
  tally(check(nextZoomStep(1, 1) === 1.25 && nextZoomStep(1, -1) === 0.9 && nextZoomStep(1.1, -1) === 1
    && nextZoomStep(32, 1) === 0 && nextZoomStep(0.1, -1) === 0,
  'zoom should step through its levels from wherever fitting left it, and stop at the ends', errors));

  // A sized SVG is framed at its own size and scaled to fit the stage, still
  // sandboxed, and zooms from there. The 4×3 picture is far smaller than the
  // stage, so fitting scales it up.
  const zoomed = await render(svgSource);
  try {
    zoomed.host.style.width = '400px';
    const stage = /** @type {HTMLElement|null} */ (zoomed.host.querySelector('.svg-view-stage'));
    const canvas = /** @type {HTMLElement|null} */ (zoomed.host.querySelector('.svg-view-canvas'));
    const frame = zoomed.host.querySelector('iframe');
    tally(check(!!stage && !!canvas && !!frame && frame.hasAttribute('sandbox') && ![...frame.sandbox].includes('allow-same-origin'),
      'a sized SVG should preview in a sandboxed frame inside a zoom stage', errors));
    tally(check(frame?.style.width === '4px' && frame?.style.height === '3px',
      `the frame should be the SVG's own size, got ${frame?.style.width}×${frame?.style.height}`, errors));
    /** @param {string} cls - The control */
    const press = (cls) => { /** @type {HTMLButtonElement|null} */ (zoomed.host.querySelector(`.${cls}`))?.click(); };
    press('svg-view-zoom-fit');
    /** @returns {number} The scaled picture's width in pixels */
    const width = () => parseFloat(canvas?.style.width || '0');
    const fitted = width();
    const room = stage ? stage.clientWidth : 0;
    tally(check(fitted > 4 && fitted <= room && Math.abs(fitted / 4 - parseFloat(canvas?.style.height || '0') / 3) < 1e-6,
      `fitting should scale the SVG up to the stage (${room}px wide) at its own aspect, got ${canvas?.style.width}×${canvas?.style.height}`, errors));
    press('svg-view-zoom-level');
    tally(check(width() === 4, `Actual size should show it at 100%, got ${canvas?.style.width}`, errors));
    press('svg-view-zoom-in');
    tally(check(width() === 5, `zooming in from 100% should step to 125%, got ${canvas?.style.width}`, errors));
    tally(check(zoomed.host.querySelector('.svg-view-zoom-fit')?.getAttribute('aria-pressed') === 'false',
      'zooming should leave fit mode', errors));

    // A pinch or a Ctrl/⌘-wheel over the picture happens inside the frame, which
    // the server serves with a relay (?pinch=1) that posts it here. Only the
    // frame's own messages count, and a pinch's scale runs from where it began.
    tally(check(/[?&]pinch=1(&|$)/.test(frame?.getAttribute('src') || ''),
      `the frame should ask for the pinch relay, got ${frame?.getAttribute('src')}`, errors));
    /**
     * @param {Record<string, unknown>} pinch - What the relay sends
     * @param {MessageEventSource|null} [from] - Who sends it
     */
    const relay = (pinch, from = frame?.contentWindow || null) => {
      window.dispatchEvent(new MessageEvent('message', { data: { jugglerPinch: { x: 2, y: 1.5, ...pinch } }, source: from }));
    };
    press('svg-view-zoom-level');
    relay({ kind: 'start', scale: 1 });
    relay({ kind: 'change', scale: 3 });
    relay({ kind: 'change', scale: 2 });
    tally(check(Math.abs(width() - 8) < 1e-6, `a relayed pinch to 2× from 100% should show it at 200%, got ${canvas?.style.width}`, errors));
    relay({ kind: 'end', scale: 2 });
    relay({ kind: 'wheel', scale: 1.5 });
    tally(check(Math.abs(width() - 12) < 1e-6, `a relayed wheel should zoom by its factor, got ${canvas?.style.width}`, errors));
    relay({ kind: 'wheel', scale: 2 }, window);
    relay({ kind: 'wheel', scale: 'x' });
    tally(check(Math.abs(width() - 12) < 1e-6, `messages not from the frame, or malformed, should be ignored, got ${canvas?.style.width}`, errors));

    // Over the stage's own margins the events reach the viewer directly: a
    // Ctrl- or ⌘-wheel zooms, a Shift-wheel (sideways scrolling) does not.
    /** @param {WheelEventInit} init - The wheel */
    const wheel = (init) => {
      stage?.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -50, bubbles: true, cancelable: true, ...init }));
    };
    wheel({ shiftKey: true });
    wheel({});
    tally(check(Math.abs(width() - 12) < 1e-6, `a plain or Shift-wheel should not zoom, got ${canvas?.style.width}`, errors));
    wheel({ ctrlKey: true });
    const afterCtrl = width();
    // Not a whole number of pixels, and Chromium reads an inline length back at
    // six significant digits, so this one compares to what that keeps.
    tally(check(Math.abs(afterCtrl - 12 * Math.exp(0.5)) < 1e-3, `a Ctrl-wheel over the stage should zoom in, got ${canvas?.style.width}`, errors));
    wheel({ metaKey: true, deltaY: 50 });
    tally(check(Math.abs(width() - 12) < 1e-6, `a ⌘-wheel back should zoom out again, got ${canvas?.style.width}`, errors));
    /**
     * @param {string} type - gesturestart / gesturechange / gestureend
     * @param {number} scale - Cumulative scale
     */
    const gesture = (type, scale) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { scale, clientX: 0, clientY: 0 });
      stage?.dispatchEvent(e);
    };
    gesture('gesturestart', 1);
    gesture('gesturechange', 0.5);
    gesture('gestureend', 0.5);
    tally(check(Math.abs(width() - 6) < 1e-6, `a pinch over the stage should zoom, got ${canvas?.style.width}`, errors));
  } finally {
    dispose(zoomed);
  }

  // A whole file with a URL previews in a frame that cannot reach the app.
  const served = await render(servedSource());
  try {
    const frame = served.host.querySelector('iframe');
    tally(check(!!frame, 'a whole file with a URL should preview in an iframe', errors));
    const tokens = frame ? [...frame.sandbox] : [];
    tally(check(!!frame?.hasAttribute('sandbox'), 'the preview frame must be sandboxed', errors));
    tally(check(tokens.includes('allow-scripts'),
      `the preview should run the page's scripts, sandbox was ${JSON.stringify(tokens)}`, errors));
    tally(check(!tokens.includes('allow-same-origin'),
      `the preview must never share the app's origin, sandbox was ${JSON.stringify(tokens)}`, errors));
    tally(check(frame?.getAttribute('src') === SERVED_URL,
      `the frame should load the source's URL, got ${frame?.getAttribute('src')}`, errors));
    // The user's pointer lives inside the page, so a title would hover over it constantly.
    tally(check(!!frame && !frame.hasAttribute('title'),
      `the preview frame must not carry a title tooltip, got ${JSON.stringify(frame?.getAttribute('title'))}`, errors));
    tally(check(!!frame?.getAttribute('aria-label'),
      'the preview frame should still have an accessible name', errors));

    // The header toggle shows the markup instead, and back again.
    const toggle = /** @type {HTMLButtonElement|null} */ (served.header.querySelector('button'));
    tally(check(!!toggle, 'the header should carry a Source/Preview toggle', errors));
    toggle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tally(check(!served.host.querySelector('iframe') && served.host.textContent?.includes('<h1>Report</h1>') === true,
      'Source should replace the preview with the markup', errors));
    toggle?.click();
    // A frame that never returns falls through to the check below, which
    // records it beside the suite's other results rather than ending the suite.
    await waitFor(() => served.host.querySelector('iframe'),
      { timeoutMs: 1000, description: 'Preview to bring the frame back' }).catch(() => {});
    tally(check(!!served.host.querySelector('iframe'), 'Preview should bring the frame back', errors));
  } finally {
    dispose(served);
  }

  // A dropped file has no URL the server can serve, only a data: stub.
  const dropped = await render(fileSourceFromText({ path: 'dropped.html', text: PAGE }));
  try {
    tally(check(!dropped.host.querySelector('iframe'),
      'a text-backed source must not be framed through its data: stub', errors));
    tally(check(dropped.host.textContent?.includes('<h1>Report</h1>') === true,
      'a text-backed source should show its markup', errors));
  } finally {
    dispose(dropped);
  }

  // A windowed read is part of a file; the URL would show all of it.
  const windowed = await render(servedSource({ lineOffset: 2, lineCount: 1 }));
  try {
    tally(check(!windowed.host.querySelector('iframe'),
      'a partial read must not preview the whole file', errors));
  } finally {
    dispose(windowed);
  }

  // A URL the server refuses (outside the project root) falls back to source.
  const refused = await render(servedSource({ url: () => '/api/session/files/content?path=%2Fnowhere%2Fmissing.html' }));
  try {
    tally(check(!refused.host.querySelector('iframe'),
      'a URL the server refuses must fall back to source rather than frame the error', errors));
  } finally {
    dispose(refused);
  }

  // A page on disk loads what it links relatively — beside it and above it —
  // exactly as it would opened from a folder. The frame's URL has to put the
  // page in its own directory for that, or every relative link resolves against
  // the API route instead and comes back a 404.
  const stamp = Math.random().toString(36).slice(2, 8);
  const dir = `html-view-${stamp}`;
  const project = createBoundOps(() => ({ workspaceId: '' }));
  try {
    const root = String((await fetchJson(apiUrl('/session')))?.projectPath || '');
    tally(check(root.length > 0, 'the test server should report its project path', errors));
    await writeFile({ path: `${dir}/above.svg`, content: SVG });
    await writeFile({ path: `${dir}/page/beside.svg`, content: SVG });
    await writeFile({ path: `${dir}/page/index.html`, content: ASSET_PAGE });
    const absPath = `${root.replace(/[\\/]+$/, '')}/${dir}/page/index.html`;
    const host = document.createElement('div');
    document.body.append(host);
    const report = imageReport(host);
    const teardown = await new HtmlFileViewer().render(createFileSource({
      path: `${dir}/page/index.html`,
      absPath,
      size: ASSET_PAGE.length,
      exists: true,
    }), host, { signal: new AbortController().signal });
    try {
      const widths = await report;
      tally(check(JSON.stringify(widths) === '[4,4]',
        `a sibling and a ../ image should both load, got natural widths ${JSON.stringify(widths)}`, errors));
    } finally {
      if (typeof teardown === 'function') teardown();
      host.remove();
    }
  } finally {
    await project.copyTree({ to: '.', delete: [dir] });
  }

  // The relay really runs in the sandboxed frame, under the file's own CSP:
  // an SVG on disk that sends itself a Ctrl-wheel once loaded is zoomed by it.
  const pinchDir = `html-view-pinch-${stamp}`;
  try {
    const root = String((await fetchJson(apiUrl('/session')))?.projectPath || '').replace(/[\\/]+$/, '');
    // Big enough that fitting it leaves room to zoom in, unlike a 4×3 at the ceiling.
    const markup = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300"/>'
      + '<script>addEventListener("load", () => dispatchEvent(new WheelEvent("wheel",'
      + ' { ctrlKey: true, deltaY: -50, clientX: 2, clientY: 1, cancelable: true })));</script></svg>\n';
    await writeFile({ path: `${pinchDir}/pinch.svg`, content: markup });
    const host = document.createElement('div');
    document.body.append(host);
    const relayed = new Promise((resolve) => {
      /** @param {MessageEvent} event - A message from some frame */
      const onMessage = (event) => {
        if (event.source !== host.querySelector('iframe')?.contentWindow || !event.data?.jugglerPinch) return;
        window.removeEventListener('message', onMessage);
        resolve(event.data.jugglerPinch);
      };
      window.addEventListener('message', onMessage);
    });
    const teardown = await new HtmlFileViewer().render(createFileSource({
      path: `${pinchDir}/pinch.svg`,
      absPath: `${root}/${pinchDir}/pinch.svg`,
      size: markup.length,
      text: markup,
      exists: true,
    }), host, { signal: new AbortController().signal });
    try {
      const canvas = /** @type {HTMLElement|null} */ (host.querySelector('.svg-view-canvas'));
      const before = parseFloat(canvas?.style.width || '0');
      const message = /** @type {any} */ (await relayed);
      // This listener was added first, so its promise settles before the
      // viewer's listener has run; every listener has by the next task.
      await new Promise((resolve) => setTimeout(resolve, 0));
      tally(check(message?.kind === 'wheel' && message.scale > 1,
        `the frame should relay its Ctrl-wheel as a zoom in, got ${JSON.stringify(message)}`, errors));
      tally(check(parseFloat(canvas?.style.width || '0') > before,
        `the relayed wheel should zoom the stage, ${before}px became ${canvas?.style.width}`, errors));
    } finally {
      if (typeof teardown === 'function') teardown();
      host.remove();
    }
  } finally {
    await project.copyTree({ to: '.', delete: [pinchDir] });
  }

  // A page outside the project that the user chose to open renders like one
  // inside it, and loads what sits in its folder. Approving it approves that
  // folder and nothing above it, so the ../ image stays refused. Without the
  // approval the server refuses the page and it is shown as source.
  const outside = `html-view-out-${stamp}`;
  let outsideRoot = '';
  try {
    const root = String((await fetchJson(apiUrl('/session')))?.projectPath || '').replace(/[\\/]+$/, '');
    outsideRoot = `${root.replace(/[\\/][^\\/]+$/, '')}/${outside}`;
    const approved = /** @type {any} */ ({ outOfRootApproved: true });
    await writeFile({ path: `${outsideRoot}/above.svg`, content: SVG, ...approved });
    await writeFile({ path: `${outsideRoot}/page/beside.svg`, content: SVG, ...approved });
    await writeFile({ path: `${outsideRoot}/page/index.html`, content: ASSET_PAGE, ...approved });
    const absPath = `${outsideRoot}/page/index.html`;
    /**
     * @param {Record<string, any>} [access] - Why the path is readable
     * @returns {import('juggler/file-source').FileSource} The page as a source
     */
    const outsideSource = (access) => {
      return createFileSource({ path: absPath, absPath, size: ASSET_PAGE.length, text: ASSET_PAGE, exists: true, access });
    };

    const unapproved = await render(outsideSource());
    try {
      tally(check(!unapproved.host.querySelector('iframe'),
        'an unapproved page outside the project must fall back to source', errors));
    } finally {
      dispose(unapproved);
    }

    const host = document.createElement('div');
    document.body.append(host);
    const report = imageReport(host);
    const teardown = await new HtmlFileViewer().render(outsideSource({ userInitiated: true }), host,
      { signal: new AbortController().signal });
    try {
      tally(check(!!host.querySelector('iframe'),
        `an approved page outside the project should preview, got ${JSON.stringify(host.textContent?.slice(0, 120))}`, errors));
      const widths = await report;
      tally(check(JSON.stringify(widths) === '[4,0]',
        `the approved page's sibling image should load and its ../ image should not, got ${JSON.stringify(widths)}`, errors));
    } finally {
      if (typeof teardown === 'function') teardown();
      host.remove();
    }
  } finally {
    if (outsideRoot) await shell({ command: `rm -rf '${outsideRoot}'` }).catch(() => {});
  }

  // What the model reads is exactly what the text viewer would have given it.
  const source = fileSourceFromText({ path: 'report.html', text: PAGE });
  const [html, text] = await Promise.all([
    new HtmlFileViewer().extract(source),
    new TextFileViewer().extract(source),
  ]);
  tally(check(!!html.text && html.text === text.text,
    'extract() must hand the model the same source text the text viewer does', errors));

  // Under en-XA every note, the toggle in both states and the frame's fallback
  // name are translated. The source block and the frame's content are the
  // file's own text, so only the note, the header bar and the frame's
  // aria-label are read. A source with no path gets the frame's own name.
  try {
    await underPseudoLocale('html-file-viewer-test', async () => {
      /** @type {Record<string, string>} */
      const shown = {};
      /**
       * @param {string} where - Which state
       * @param {Element|null} el - What to read
       */
      const collect = (where, el) => {
        if (!el) throw new Error(`${where}: nothing drawn`);
        shownStrings(el).forEach((s, i) => { shown[`${where} ${i}`] = s; });
      };
      /**
       * @param {string} where - Which state
       * @param {import('juggler/file-source').FileSource} src - What to render
       */
      const note = async (where, src) => {
        const r = await render(src);
        try { collect(where, r.host.querySelector('.html-view-note')); } finally { dispose(r); }
      };
      await note('partial', servedSource({ lineOffset: 2, lineCount: 1 }));
      await note('no url', fileSourceFromText({ path: '7.html', text: PAGE }));
      await note('refused', servedSource({ url: () => '/api/session/files/content?path=%2Fnowhere%2Fmissing.html' }));
      const realFetch = window.fetch;
      window.fetch = async () => { throw new Error('7'); };
      try {
        await note('unreachable', servedSource());
      } finally {
        window.fetch = realFetch;
      }
      for (const [kind, over] of /** @type {const} */ ([
        ['html', { path: '' }],
        ['svg', { path: '', mime: 'image/svg+xml', text: SVG, size: SVG.length }],
      ])) {
        const r = await render(servedSource(over));
        try {
          const frame = r.host.querySelector('iframe');
          shown[`${kind} frame`] = frame?.getAttribute('aria-label') || '';
          // The zoom controls' names, and Fit's word; the others show a sign or a percentage.
          r.host.querySelectorAll('.svg-view-zoom button').forEach((b, i) => {
            shown[`${kind} zoom ${i}`] = b.getAttribute('aria-label') || '';
          });
          const fitWord = r.host.querySelector('.svg-view-zoom-fit')?.textContent;
          if (fitWord !== undefined) shown[`${kind} zoom fit`] = fitWord || '';
          if (kind === 'svg' && !r.host.querySelector('.svg-view-zoom')) throw new Error('svg: no zoom controls drawn');
          collect(`${kind} previewing`, r.header.querySelector('.html-view-bar'));
          /** @type {HTMLButtonElement|null} */ (r.header.querySelector('button'))?.click();
          await new Promise((resolve) => setTimeout(resolve, 0));
          collect(`${kind} source`, r.header.querySelector('.html-view-bar'));
        } finally {
          dispose(r);
        }
      }
      const raw = Object.entries(shown).filter(([, s]) => !isPseudoLocalized(s));
      if (raw.length) throw new Error(`plain English under en-XA: ${JSON.stringify(Object.fromEntries(raw))}`);
      if (!/7/.test(shown['unreachable 0'] || '')) throw new Error(`the fetch error is missing: ${shown['unreachable 0']}`);
    }, { '@juggler/core': CORE_TEXT });
    passed++;
  } catch (e) {
    failed++;
    errors.push(`en-XA: ${/** @type {Error} */ (e).message}`);
  }

  return { passed, failed, errors };
}
