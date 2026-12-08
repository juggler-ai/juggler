//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Tests for the Markdown file viewer, which shows a `.md` file as formatted
 * prose with a toggle to its source.
 *
 * The load-bearing assertion is that the choice of source outlives the viewer:
 * a pin draws a fresh one on every save of the file, and a choice the viewer
 * alone held would snap back to prose each time.
 * @module unit-tests/markdown-file-viewer-test
 */

import fileViewerRegistry from '../../js/registries/file-viewer-registry.js';
import { fileSourceFromText, toDescriptor } from '../../sdk/file-source.js';
import MarkdownFileViewer from '../../extensions/juggler-core/viewers/markdown-file-viewer.js';
import TextFileViewer from '../../extensions/juggler-core/viewers/text-file-viewer.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';

/** The viewer's English messages, registered pseudo-localised under its extension id. */
const CORE_TEXT = ['Source', 'Preview', 'Show rendered preview', 'Show Markdown source'];

const DOC = '# Notes\n\nSome **bold** text.\n';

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
 * Render a source through the viewer into a detached host and header.
 * @param {import('juggler/file-source').FileSource} source - What to render
 * @param {{header?: boolean}} [options] - Whether the host offers a header
 * @returns {Promise<{host: HTMLElement, header: HTMLElement, teardown: (() => void)|void}>} The rendered parts
 */
async function render(source, { header: withHeader = true } = {}) {
  const header = document.createElement('div');
  const host = document.createElement('div');
  document.body.append(header, host);
  const teardown = await new MarkdownFileViewer().render(source, host, {
    header: withHeader ? header : undefined,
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

/**
 * @param {HTMLElement} host - Where the viewer drew
 * @returns {'prose'|'source'|'none'} Which view is showing
 */
function showing(host) {
  if (host.querySelector('.markdown h1')) return 'prose';
  if (host.querySelector('.ci-line') && host.textContent?.includes('# Notes')) return 'source';
  return 'none';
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
  const stamp = Math.random().toString(36).slice(2, 8);
  /**
   * @param {string} name - File name
   * @returns {import('juggler/file-source').FileSource} A source at a path no other run has used
   */
  const doc = (name) => fileSourceFromText({ path: `md-view-${stamp}/${name}`, text: DOC });

  // .md, .markdown and .mdx are claimed by this viewer, not the text fallback.
  await fileViewerRegistry.ensureInitialized();
  for (const name of ['a.md', 'b.markdown', 'c.mdx']) {
    const winner = /** @type {any} */ (fileViewerRegistry.resolve(toDescriptor(doc(name))));
    tally(check(winner?.MANIFEST?.id === 'markdown',
      `${name} should resolve to the markdown viewer, got ${winner?.MANIFEST?.id}`, errors));
  }

  // Prose first; the toggle shows numbered source, and back again.
  const first = await render(doc('toggle.md'));
  try {
    tally(check(showing(first.host) === 'prose', `a markdown file should open as prose, got ${showing(first.host)}`, errors));
    const toggle = /** @type {HTMLButtonElement|null} */ (first.header.querySelector('button'));
    tally(check(toggle?.getAttribute('aria-label') === 'Show Markdown source',
      `the toggle should offer the source, got ${toggle?.getAttribute('aria-label')}`, errors));
    toggle?.click();
    tally(check(showing(first.host) === 'source', `Source should show the numbered source, got ${showing(first.host)}`, errors));
    tally(check(toggle?.getAttribute('aria-label') === 'Show rendered preview',
      `the toggle should then offer the preview, got ${toggle?.getAttribute('aria-label')}`, errors));
  } finally {
    dispose(first);
  }

  // A fresh viewer of the same path — what a pin draws when the file is saved —
  // keeps showing the source, and turning it back is remembered too.
  const redrawn = await render(doc('toggle.md'));
  try {
    tally(check(showing(redrawn.host) === 'source',
      `a redraw of a file shown as source should stay source, got ${showing(redrawn.host)}`, errors));
    /** @type {HTMLButtonElement|null} */ (redrawn.header.querySelector('button'))?.click();
  } finally {
    dispose(redrawn);
  }
  const back = await render(doc('toggle.md'));
  try {
    tally(check(showing(back.host) === 'prose',
      `a redraw after returning to prose should be prose, got ${showing(back.host)}`, errors));
  } finally {
    dispose(back);
  }

  // Another file is unaffected by the first one's choice.
  const toggled = await render(doc('one.md'));
  /** @type {HTMLButtonElement|null} */ (toggled.header.querySelector('button'))?.click();
  dispose(toggled);
  const other = await render(doc('two.md'));
  try {
    tally(check(showing(other.host) === 'prose', `another file should still open as prose, got ${showing(other.host)}`, errors));
  } finally {
    dispose(other);
  }

  // A host with no header has nowhere to put a toggle, so it gets prose, even
  // for a path shown as source elsewhere.
  const bare = await render(doc('one.md'), { header: false });
  try {
    tally(check(showing(bare.host) === 'prose', `a headerless host should show prose, got ${showing(bare.host)}`, errors));
  } finally {
    dispose(bare);
  }

  // What the model reads is exactly what the text viewer would have given it.
  const source = doc('extract.md');
  const [md, text] = await Promise.all([
    new MarkdownFileViewer().extract(source),
    new TextFileViewer().extract(source),
  ]);
  tally(check(!!md.text && md.text === text.text,
    'extract() must hand the model the same source text the text viewer does', errors));

  // Under en-XA the toggle is translated in both states.
  try {
    await underPseudoLocale('markdown-file-viewer-test', async () => {
      /** @type {Record<string, string>} */
      const shown = {};
      const r = await render(doc('xa.md'));
      try {
        const bar = r.header.querySelector('.markdown-view-bar');
        if (!bar) throw new Error('no toggle bar drawn');
        const button = /** @type {HTMLButtonElement} */ (bar.querySelector('button'));
        shownStrings(bar).forEach((s, i) => { shown[`prose ${i}`] = s; });
        shown['prose label'] = button.getAttribute('aria-label') || '';
        button.click();
        shownStrings(bar).forEach((s, i) => { shown[`source ${i}`] = s; });
        shown['source label'] = button.getAttribute('aria-label') || '';
      } finally {
        dispose(r);
      }
      const raw = Object.entries(shown).filter(([, s]) => !isPseudoLocalized(s));
      if (raw.length) throw new Error(`plain English under en-XA: ${JSON.stringify(Object.fromEntries(raw))}`);
    }, { '@juggler/core': CORE_TEXT });
    passed++;
  } catch (e) {
    failed++;
    errors.push(`en-XA: ${/** @type {Error} */ (e).message}`);
  }

  return { passed, failed, errors };
}
