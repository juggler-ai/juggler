//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import FileViewer from 'juggler/file-viewer';
import { createFileContentBlock, formatFileContentForLLM } from 'juggler/item-utils';
import { languageForPath } from 'juggler/ui';

/**
 * TextFileViewer — the fallback viewer, and the one that handles almost
 * everything. Renders a file as syntax-highlighted text, and extracts it as the
 * line-numbered `<file>` block the model reads.
 *
 * Markdown is the exception, and the branch is one level down, in
 * `createFileContentBlock`: it renders as formatted prose rather than numbered
 * lines. A Markdown file by extension or mime is claimed by the Markdown viewer
 * above this one, which adds a toggle to its source; what reaches this viewer
 * is a source whose language alone says Markdown. Anything reading line numbers
 * back out of the rendered DOM gets none from prose — see
 * `utils/code-selection`, which falls back to naming the file alone.
 *
 * It sets `matchAll`, so it is a candidate for every file; `priority: 0` puts it
 * in the fallback tier beneath any viewer with a real claim on the format. Its
 * `claims()` veto on binary files is what lets a binary with no dedicated viewer
 * fall past it to the binary viewer below, which describes what it cannot show.
 * @augments FileViewer
 */
class TextFileViewer extends FileViewer {
  static MANIFEST = {
    id: 'text',
    name: 'Text',
    version: '1.0.0',
    description: 'Renders text and source files with syntax highlighting',
    matchAll: true,
    priority: 0,
  };

  /**
   * The block `render` drew, which `update` shows newer text in.
   * @type {any}
   */
  _block = null;

  /** The language the block was highlighted as. */
  _language = '';

  /**
   * Decline binary files. This is the *only* place `isBinary` is treated as a
   * verdict — for every other viewer it stays advisory, so an image or PDF
   * viewer still claims its (binary) format.
   * @param {import('juggler/file-viewer').FileDescriptor} descriptor - File metadata
   * @returns {boolean|undefined} False for binary content, otherwise no opinion
   */
  static claims(descriptor) {
    return descriptor.isBinary ? false : undefined;
  }

  /**
   * Language identifier for a source: the server's detection when the transport
   * carried one, else the path. A dropped file never reaches the server, so it
   * arrives with no `language` and only the path can answer.
   * @param {import('juggler/file-source').FileSource} source - The file
   * @returns {string} Language identifier for syntax highlighting
   */
  static languageFor(source) {
    if (source.language) return source.language;
    return languageForPath(source.path || '');
  }

  /**
   * The language text is drawn in: `ansi` for anything holding an escape
   * character, which is terminal output — a log written with colour codes —
   * whatever the file is called, and drawn as a terminal draws it. Else the
   * source's own ({@link languageFor}).
   * @param {import('juggler/file-source').FileSource} source - The file
   * @param {string} text - Its text
   * @returns {string} Language identifier for highlighting
   */
  static drawingLanguage(source, text) {
    return text.includes('\x1b') ? 'ansi' : TextFileViewer.languageFor(source);
  }

  /**
   * @param {import('juggler/file-source').FileSource} source - The file to render
   * @param {HTMLElement} host - Element to render into
   * @returns {Promise<(() => void)|void>} Teardown when the block windows a long file
   */
  async render(source, host) {
    const text = source.text ?? new TextDecoder().decode(await source.bytes());
    const language = TextFileViewer.drawingLanguage(source, text);
    const block = createFileContentBlock({
      content: text,
      language,
      lineNumberStart: source.lineOffset || 1,
    });
    host.appendChild(block);
    this._block = /** @type {any} */ (block);
    this._language = language;
    // A file long enough to be rendered a window at a time is subscribed to its
    // scroller; hand that subscription to the host's teardown.
    const destroy = this._block.destroy;
    return typeof destroy === 'function' ? () => this._block?.destroy?.() : undefined;
  }

  /**
   * A newer version of the same file is shown in the block already drawn, which
   * draws only the lines that are new when the file only grew. Told what
   * changed, it looks at nothing else — not the text it already shows, and not
   * the rest of the file for an escape character — so following a log costs
   * what was added to it. Prose (a source whose language says Markdown) is
   * drawn afresh, and so is text that gains its first escape character, which
   * is drawn as a terminal draws it from then on.
   * @param {import('juggler/file-source').FileSource} source - The newer version
   * @param {HTMLElement} host - The element `render` drew into
   * @param {import('juggler/file-viewer').FileChange} [change] - What changed, when known
   * @returns {boolean} Whether it was shown in place
   */
  update(source, host, change) {
    void host;
    const block = this._block;
    if (typeof block?.updateText !== 'function' || typeof source.text !== 'string') return false;
    if (change && typeof block.appendText === 'function') {
      const appended = change.appended || '';
      if (this._language !== 'ansi' && TextFileViewer.drawingLanguage(source, appended) !== this._language) return false;
      block.appendText(appended);
      if (change.droppedLines) block.dropLines(change.droppedLines);
      return true;
    }
    if (TextFileViewer.drawingLanguage(source, source.text) !== this._language) return false;
    block.updateText(source.text, source.lineOffset || 1);
    return true;
  }

  /**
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

export default TextFileViewer;
