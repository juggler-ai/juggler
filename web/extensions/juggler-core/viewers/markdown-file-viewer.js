//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import FileViewer from 'juggler/file-viewer';
import { createCodeBlock, createTextBlock, formatFileContentForLLM } from 'juggler/item-utils';
import { injectStylesOnce } from 'juggler/ui';
import { translator } from 'juggler/i18n';

const t = translator('@juggler/core');

/** Injected on first render only: `extract()` runs in the engine, which has no DOM. */
const STYLES = `
.markdown-view-bar {
  display: flex;
  align-items: center;
  gap: var(--space-8);
  margin-bottom: var(--space-6);
}

.markdown-view-toggle {
  font-size: var(--font-size-xs);
  padding: var(--space-2) var(--space-8);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: transparent;
  color: inherit;
  cursor: pointer;
}
`;

/**
 * The files the user switched to source, by path. A pin draws a fresh viewer
 * every time its file changes on disk, so a choice held only by the viewer
 * would snap back to the rendered view on each save — while the user watched
 * the source of a file being edited, which is when it matters most. Kept for
 * the page's lifetime; every surface showing the same path shares it.
 * @type {Set<string>}
 */
const shownAsSource = new Set();

/**
 * MarkdownFileViewer — shows a Markdown file as formatted prose, with its
 * source a click away. The model still reads the source: `extract()` is the
 * text viewer's, and only what the user sees differs.
 *
 * The toggle goes to the host's toolbar when it takes view controls, otherwise
 * into the header; a host that gives neither, or asks for no controls, gets the
 * rendered prose alone, exactly as the text viewer draws it.
 * @augments FileViewer
 */
class MarkdownFileViewer extends FileViewer {
  static MANIFEST = {
    id: 'markdown',
    name: 'Markdown',
    version: '1.0.0',
    description: 'Renders Markdown files as formatted text, with the source a click away',
    mimeTypes: ['text/markdown'],
    extensions: ['md', 'markdown', 'mdx'],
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
    const text = source.text ?? new TextDecoder().decode(await source.bytes());
    const key = source.absPath || source.path || '';

    /** @type {(() => void)|null} */
    let destroyBlock = null;
    let bar = /** @type {HTMLElement|null} */ (null);

    const clear = () => {
      destroyBlock?.();
      destroyBlock = null;
      host.replaceChildren();
    };

    /** @param {boolean} asSource - Whether to draw the source rather than the prose */
    const show = (asSource) => {
      clear();
      if (!asSource) {
        host.appendChild(createTextBlock(text));
        return;
      }
      const block = createCodeBlock({
        content: text,
        language: 'markdown',
        lineNumberStart: source.lineOffset || 1,
      });
      host.appendChild(block);
      // A long file is rendered a window at a time, subscribed to its scroller.
      const destroy = /** @type {any} */ (block).destroy;
      destroyBlock = typeof destroy === 'function' ? destroy : null;
    };

    const hostTakes = typeof ctx.setViewActions === 'function';
    const offers = hostTakes || (ctx.setViewActions === undefined && !!ctx.header);
    let asSource = offers && !!key && shownAsSource.has(key);
    show(asSource);

    /** @returns {import('juggler/file-viewer').ViewAction} The toggle, labelled for the view it switches to */
    const toggleAction = () => ({
      id: 'view-source',
      label: asSource ? t('Preview') : t('Source'),
      title: asSource ? t('Show rendered preview') : t('Show Markdown source'),
      run: () => {
        asSource = !asSource;
        if (key) {
          if (asSource) shownAsSource.add(key);
          else shownAsSource.delete(key);
        }
        show(asSource);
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
    } else if (offers && ctx.header) {
      injectStylesOnce('markdown-file-viewer-styles', STYLES);
      bar = document.createElement('div');
      bar.className = 'markdown-view-bar';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'markdown-view-toggle';
      button.addEventListener('click', () => toggleAction().run());
      toggle = button;
      offer();
      bar.appendChild(button);
      // Above the content rather than after it: the header is the <file-view>
      // itself, which already holds the host.
      ctx.header.insertBefore(bar, host.parentNode === ctx.header ? host : null);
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

export default MarkdownFileViewer;
