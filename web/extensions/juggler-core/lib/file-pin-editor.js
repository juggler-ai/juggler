//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Editing a pinned file: the File pin's edit mode, apart from the pin.
 *
 * The session holds the text as it was last read or saved (the baseline) and
 * the hash of the bytes that text came from. Every save names that hash, and
 * the write op refuses one whose file has changed since (`FILE_CHANGED`), so a
 * save never lands on top of a change the editor has not seen — the agent's
 * included, which writes the same files. Every save also asks for the file's
 * own layout back (`keepFormat`), since the text the editor holds is UTF-8 with
 * LF endings whatever the file is.
 *
 * A change on disk is read again: one that only echoes this session's own save
 * hashes to the baseline and is dropped; any other replaces a clean document,
 * and stands beside a dirty one as a bar offering to reload or overwrite.
 *
 * While the document is dirty the host keeps a copy of it (`editRecovery`),
 * replaced as it changes and forgotten once it is saved, reloaded or thrown
 * away. Putting the session away does not forget it: the work is still
 * unsaved, and the copy is how it survives a page that goes without asking.
 *
 * Under the editor, a status line says where the caret is and what the editor
 * will write: the indentation (the file's own, detected, unless the reader
 * picks one), the line endings and encoding a save keeps, and whether long
 * lines wrap. What the reader picks there is handed to the pin to keep.
 *
 * A file that has a rendered form (Markdown, a page) can be previewed without
 * leaving the session: the preview stands in for the editor, drawn from the
 * document as it is, saved or not, and the editor comes back as it was.
 * @module lib/file-pin-editor
 */

// An edit session belongs to a pin, and a pin to the project's board: it has
// no conversation, hence no workspace, to scope by.
// eslint-disable-next-line no-restricted-imports
import { readFile, writeFile, OpsError } from 'juggler/ops';
import { createElement, injectStylesOnce } from 'juggler/ui';
import { translator } from 'juggler/i18n';
import { basename } from 'juggler/item-utils';
import { createCodeEditor } from './code-editor.js';
import { detectIndentation } from './editor-indent.js';
import { createEditorStatusBar } from './editor-status-bar.js';

const t = translator('@juggler/core');

/** The write op's ceiling on content (writeFileParams, `max=10485760`). */
export const MAX_EDITABLE_BYTES = 10 * 1024 * 1024;

/**
 * Languages that are prose rather than code: their lines are paragraphs, which
 * read only when wrapped. Everything else scrolls sideways, as code does,
 * until the reader says otherwise.
 * @type {Set<string>}
 */
const PROSE_LANGUAGES = new Set(['markdown', 'text']);

/**
 * Whether a file in this language wraps when the reader has not said.
 * @param {string} language - A language id from `sdk/lib/languages.js`.
 * @returns {boolean} True for prose.
 */
export function wrapsByDefault(language) {
  return PROSE_LANGUAGES.has(language);
}

/**
 * The editor's settings a pin keeps for its file.
 * @typedef {object} FileEditSettings
 * @property {boolean} wrap - Long lines wrap.
 * @property {import('./editor-indent.js').Indentation|null} indentation - The indentation the reader
 *   picked; null to use the one the file's text says.
 * @property {boolean} whitespace - Spaces and tabs are marked.
 */

/**
 * How to preview a file: draw the document into a host, returning what takes
 * it down again.
 * @typedef {object} FileEditPreview
 * @property {(host: HTMLElement, text: string) => (() => void)} render - Draw `text` as the file's viewer would.
 * @property {boolean} live - The preview draws the text it is given. False for
 *   a viewer that reads the file from disk (a page loads its neighbours from
 *   beside it), whose preview is of the file as last saved.
 */

// The editor sits in the frame the viewer's numbered code sits in
// (`ci-code-content`), so Edit swaps the text for an editable copy of it and
// nothing else. The bar is the Git pin's operation strip in this pin's terms:
// a tinted band across the top of the code, not a box of its own.
injectStylesOnce('file-pin-editor-styles', `
.file-pin-editor {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}

.file-pin-editor > .code-editor,
.file-pin-editor__preview {
  flex: 1 1 auto;
}

/* The editor and the preview take turns; each has a display of its own. */
.file-pin-editor > [hidden] {
  display: none;
}

.file-pin-editor__preview {
  min-height: 0;
  overflow: auto;
}

.file-pin-editor__preview:focus {
  outline: none;
}

.file-pin-editor__bar {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--stack-gap-tight) var(--toolbar-gap);
  min-width: 0;
  padding: var(--space-6) var(--space-8);
  border-bottom: 1px solid color-mix(in srgb, var(--warning) 40%, transparent);
  background: color-mix(in srgb, var(--warning) 14%, transparent);
  font-size: var(--font-size-meta);
}

.file-pin-editor__bar[hidden] {
  display: none;
}

.file-pin-editor__bar-text {
  flex: 1 1 12rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.file-pin-editor__bar-buttons {
  display: flex;
  flex: none;
  gap: var(--toolbar-gap);
  margin-left: auto;
}
`);

/**
 * What a session hands back to be resumed: the work, and what it was based on.
 * @typedef {object} FileEditSnapshot
 * @property {string} text - The document.
 * @property {string} saved - The text as last read or saved.
 * @property {string} hash - The hash of the bytes `saved` came from.
 * @property {boolean} dirty - Whether `text` differs from `saved`.
 * @property {{anchor: number, head: number, scrollTop: number}} [position] - Where the reader was.
 * @property {boolean} [previewing] - The preview was showing rather than the editor.
 */

/**
 * @typedef {object} FileEditSession
 * @property {HTMLElement} element - The editor and its bar, to put in the pin.
 * @property {() => boolean} isDirty - Whether there is unsaved work.
 * @property {() => boolean} isSaving - Whether a save is in flight.
 * @property {() => boolean} canPreview - Whether the file has a preview to switch to.
 * @property {() => boolean} isPreviewing - Whether the preview is showing.
 * @property {() => void} togglePreview - Switch between the editor and the preview.
 * @property {() => void} toggleWrap - Wrap long lines, or stop.
 * @property {() => Promise<void>} save - Write the document; a refusal is shown in the bar, never thrown.
 * @property {() => Promise<void>} diskChanged - Read the file again and reconcile it with the document.
 * @property {() => FileEditSnapshot} snapshot - The session, to resume in a later one.
 * @property {() => void} forget - The user threw the work away: forget the host's copy of it.
 * @property {() => void} focus - Put the caret in the editor.
 * @property {() => void} destroy - Release it.
 */

/**
 * Open a file for editing. Reads it first (raw: every line whole), so it
 * resolves once there is something to show.
 * @param {object} options - What to edit.
 * @param {string} options.path - The file's absolute path.
 * @param {string} options.language - Its language id.
 * @param {boolean} options.userInitiated - Whether the user named it, which lets it lie outside the project.
 * @param {FileEditSnapshot} [options.resume] - An earlier session's work to carry on with.
 * @param {boolean} [options.restored] - The work in `resume` is the host's kept copy, found by a new mount rather than handed over by the last one; the bar says so.
 * @param {import('juggler/services').EditRecoveryService} [options.recovery] - Where the copy of unsaved work is kept.
 * @param {FileEditSettings} [options.settings] - The pin's kept settings; absent, the language's usual ones.
 * @param {(settings: FileEditSettings) => void} [options.onSettingsChange] - Heard when the reader changes one, for the pin to keep.
 * @param {FileEditPreview} [options.preview] - How to preview the file; absent, it has no preview.
 * @param {() => void} options.onStateChange - Heard when dirty, saving, previewing or the bar changes, so the pin can redraw its actions.
 * @param {AbortSignal} options.signal - Aborted when the pin goes.
 * @returns {Promise<FileEditSession>} The session.
 * @throws {Error} When the file cannot be read as text.
 */
export async function openFileEditSession(options) {
  const { path, userInitiated, signal } = options;
  const resume = options.resume;
  /** @type {DiskText} */
  let disk;
  // Unsaved work on a file that went away (deleted or renamed while the pin
  // was put away) is still the user's: it opens as it was, against the text
  // it was based on, and saving it writes the file again.
  let gone = false;
  try {
    disk = await readText(path, userInitiated, signal);
  } catch (e) {
    if (!(e instanceof FileGoneError) || !resume?.dirty) throw e;
    gone = true;
    disk = { text: resume.saved, hash: resume.hash, format: null };
  }

  /** The text the document is measured against, and the hash of the bytes it came from. */
  let baseline = { text: disk.text, hash: disk.hash };
  /** How the file is laid out on disk, which a save keeps; null while it is not there. */
  let format = disk.format;
  let text = disk.text;
  // Work put away is carried on with when the file is as it was then, or when
  // there is unsaved work to lose — then it stays measured against what it
  // was based on, and the bar below says the file moved on. A clean session
  // over a file that changed has nothing to keep, and opens on the file.
  if (resume && (resume.hash === disk.hash || resume.dirty)) {
    baseline = { text: resume.saved, hash: resume.hash };
    text = resume.text;
  }

  let saving = false;
  let wasDirty = false;

  // What the reader sees and what Tab writes. The indentation is the file's
  // own unless the reader picked one; it is read from the text the session
  // opens on, and again from whatever replaces it.
  const kept = options.settings;
  let wrap = kept ? kept.wrap : wrapsByDefault(options.language);
  let chosenIndentation = kept?.indentation || null;
  let detectedIndentation = detectIndentation(text, options.language);
  let whitespace = kept?.whitespace === true;
  const indentation = () => chosenIndentation || detectedIndentation;
  const settingsChanged = () => {
    options.onSettingsChange?.({ wrap, indentation: chosenIndentation, whitespace });
  };

  /** Keep the host's copy in step with the document: replaced while dirty, forgotten once clean. */
  const keepCopy = () => {
    const recovery = options.recovery;
    if (!recovery) return;
    if (editor.isDirty()) {
      recovery.save(path, () => ({ text: editor.getText(), saved: baseline.text, hash: baseline.hash }));
    } else {
      void recovery.discard(path);
    }
  };
  /** Bumped by every read, so only the newest may act on what it found. */
  let readGeneration = 0;

  const element = createElement('div', 'file-pin-editor');
  const bar = createElement('div', 'file-pin-editor__bar');
  bar.hidden = true;
  bar.setAttribute('role', 'status');
  // The editor reports the caret from its first moves, before the status
  // line below it exists; the line reads the caret itself once it does.
  let statusReady = false;

  const editor = await createCodeEditor({
    text,
    saved: baseline.text,
    language: options.language,
    label: basename(path) || path,
    className: 'ci-code-content',
    onChange: () => {
      const dirty = editor.isDirty();
      if (dirty || wasDirty) keepCopy();
      if (dirty !== wasDirty) {
        wasDirty = dirty;
        options.onStateChange();
      }
    },
    onCursor: () => {
      if (statusReady) showStatus();
    },
    onSave: () => { void session.save(); },
    wrap,
    indentation: indentation(),
    whitespace,
  });
  wasDirty = editor.isDirty();
  if (resume?.position) editor.setPosition(resume.position);

  const status = createEditorStatusBar({
    onWrap: (next) => {
      wrap = next;
      editor.setWrap(wrap);
      showStatus();
      settingsChanged();
    },
    onIndentation: (next) => {
      chosenIndentation = next;
      editor.setIndentation(indentation());
      showStatus();
      settingsChanged();
      editor.focus();
    },
    onWhitespace: (next) => {
      whitespace = next;
      editor.setWhitespace(whitespace);
      showStatus();
      settingsChanged();
      editor.focus();
    },
  });
  const showStatus = () => {
    status.update({
      cursor: editor.getCursor(),
      indentation: indentation(),
      indentationChosen: chosenIndentation !== null,
      whitespace,
      wrap,
      format,
    });
  };
  statusReady = true;
  showStatus();

  // The preview stands in for the editor, which is hidden rather than taken
  // down: its undo history, selection and scroll are all still there when the
  // reader comes back. Focusable, so the key that came here goes back.
  const previewHost = createElement('div', 'file-pin-editor__preview');
  previewHost.hidden = true;
  previewHost.tabIndex = -1;
  let previewing = false;
  /** @type {(() => void)|null} */
  let dropPreview = null;
  const drawPreview = () => {
    dropPreview?.();
    dropPreview = options.preview ? options.preview.render(previewHost, editor.getText()) : null;
  };
  /** A preview of the file as saved says so while there is unsaved work it leaves out. */
  const notePreviewStale = () => {
    if (previewing && options.preview?.live === false && editor.isDirty() && bar.hidden) {
      showBar(t('The preview shows this file as last saved.'), [
        { label: t('Save'), role: 'btn-neutral', run: () => { void session.save(); } },
      ]);
      barIsPreviewNote = true;
    }
  };
  /** The bar is saying only that, which leaving the preview makes moot. */
  let barIsPreviewNote = false;

  element.append(bar, editor.element, previewHost, status.element);

  const hideBar = () => {
    if (bar.hidden) return;
    bar.hidden = true;
    bar.replaceChildren();
    options.onStateChange();
  };

  /**
   * @param {string} message - What the bar says.
   * @param {{label: string, role: string, run: () => void}[]} actions - Its buttons, each with its button role class.
   */
  const showBar = (message, actions) => {
    barIsPreviewNote = false;
    bar.replaceChildren(createElement('span', 'file-pin-editor__bar-text', message));
    if (actions.length) {
      const buttons = createElement('span', 'file-pin-editor__bar-buttons');
      for (const action of actions) {
        const button = /** @type {HTMLButtonElement} */ (createElement('button', `btn btn-xs ${action.role}`, action.label));
        button.type = 'button';
        button.addEventListener('click', action.run);
        buttons.appendChild(button);
      }
      bar.appendChild(buttons);
    }
    bar.hidden = false;
    options.onStateChange();
  };

  /**
   * Offer the choice a change on disk under unsaved work leaves: take the
   * file as it is now, or write the document over it.
   * @param {string} diskHash - The hash of the bytes now on disk.
   */
  const showConflict = (diskHash) => {
    showBar(t('This file changed on disk while you were editing it.'), [
      { label: t('Reload'), role: 'btn-neutral', run: () => { void reload(); } },
      {
        // Writes over a change someone else made, which then exists nowhere.
        label: t('Overwrite'),
        role: 'btn-danger-quiet',
        run: () => {
          baseline = { ...baseline, hash: diskHash };
          void session.save();
        },
      },
    ]);
  };

  /** Say the file is not there, and that saving puts it back. */
  const showGone = () => {
    showBar(t('This file no longer exists. Save to create it again.'), []);
  };

  /** Throw the document away and take the file as it is now. */
  const reload = async () => {
    const mine = ++readGeneration;
    try {
      const now = await readText(path, userInitiated, signal);
      if (mine !== readGeneration || signal.aborted) return;
      adopt(now);
    } catch (/** @type {any} */ e) {
      if (!signal.aborted) showBar(t("Couldn't read {path}: {error}", { path, error: errorText(e) }), []);
    }
  };

  /** @param {DiskText} now - The file as just read. */
  const adopt = (now) => {
    baseline = { text: now.text, hash: now.hash };
    format = now.format;
    detectedIndentation = detectIndentation(now.text, options.language);
    if (!chosenIndentation) editor.setIndentation(detectedIndentation);
    editor.setText(now.text);
    wasDirty = false;
    keepCopy();
    hideBar();
    showStatus();
    if (previewing) drawPreview();
    options.onStateChange();
  };

  /** Show the preview in the editor's place, or the editor in the preview's. */
  const togglePreview = () => {
    if (!options.preview) return;
    previewing = !previewing;
    if (previewing) {
      status.close();
      drawPreview();
      notePreviewStale();
    } else {
      dropPreview?.();
      dropPreview = null;
      previewHost.replaceChildren();
      if (barIsPreviewNote) hideBar();
    }
    editor.element.hidden = previewing;
    status.element.hidden = previewing;
    previewHost.hidden = !previewing;
    if (previewing) previewHost.focus();
    else editor.focus();
    options.onStateChange();
  };

  /** @type {FileEditSession} */
  const session = {
    element,
    isDirty: () => editor.isDirty(),
    isSaving: () => saving,
    canPreview: () => !!options.preview,
    isPreviewing: () => previewing,
    togglePreview,
    toggleWrap() {
      wrap = !wrap;
      editor.setWrap(wrap);
      showStatus();
      settingsChanged();
    },

    async save() {
      if (saving) return;
      saving = true;
      options.onStateChange();
      const content = editor.getText();
      try {
        const result = await writeFile({
          path,
          content,
          keepFormat: true,
          expectedHash: baseline.hash,
          ...(userInitiated ? { outOfRootApproved: true } : {}),
        }, signal);
        if (signal.aborted) return;
        baseline = { text: content, hash: result.contentHash || '' };
        // What was saved, not what is in the editor now: typing during the
        // round trip leaves the document dirty against it.
        if (editor.getText() === content) editor.markClean();
        wasDirty = editor.isDirty();
        // The save laid the file out as it was, except where it could not:
        // mixed endings come out LF, and a file written afresh is plain UTF-8.
        format = format
          ? { ...format, lineEndings: format.lineEndings === 'mixed' ? 'lf' : format.lineEndings }
          : { encoding: 'utf-8', lineEndings: 'lf' };
        showStatus();
        keepCopy();
        hideBar();
        // A preview of the file on disk has something new to show.
        if (previewing && options.preview?.live === false) drawPreview();
      } catch (/** @type {any} */ e) {
        if (signal.aborted) return;
        if (e instanceof OpsError && e.code === 'FILE_CHANGED') {
          showConflict(String(e.detail?.contentHash || ''));
        } else {
          showBar(t("Couldn't save {path}: {error}", { path, error: errorText(e) }), []);
        }
      } finally {
        saving = false;
        if (!signal.aborted) options.onStateChange();
      }
    },

    async diskChanged() {
      const mine = ++readGeneration;
      /** @type {DiskText} */
      let now;
      try {
        now = await readText(path, userInitiated, signal);
      } catch (e) {
        // Gone or unreadable: the document is all there is of it now, and the
        // next save says why if it cannot be written. Gone is worth saying now.
        if (e instanceof FileGoneError && mine === readGeneration && !signal.aborted) {
          format = null;
          showStatus();
          showGone();
        }
        return;
      }
      if (mine !== readGeneration || signal.aborted || saving) return;
      if (now.hash === baseline.hash) return;
      if (!editor.isDirty()) adopt(now);
      else showConflict(now.hash);
    },

    snapshot: () => ({
      text: editor.getText(),
      saved: baseline.text,
      hash: baseline.hash,
      dirty: editor.isDirty(),
      position: editor.getPosition(),
      previewing,
    }),
    forget: () => { void options.recovery?.discard(path); },
    focus: () => (previewing ? previewHost.focus() : editor.focus()),
    destroy: () => {
      ++readGeneration;
      status.close();
      dropPreview?.();
      dropPreview = null;
      editor.destroy();
    },
  };

  // Work resumed is unsaved work: its copy is kept from the start, whoever
  // handed it over. Work resumed over a file that moved on says so at once;
  // work found in the kept copy says where it came from, and offers to let it go.
  if (resume?.dirty) keepCopy();
  if (gone) {
    showGone();
  } else if (resume?.dirty && resume.hash !== disk.hash) {
    showConflict(disk.hash);
  } else if (options.restored && editor.isDirty()) {
    showBar(t('Your unsaved changes to this file were restored.'), [
      { label: t('Discard them'), role: 'btn-danger-quiet', run: () => { void reload(); } },
    ]);
  }
  // Put away while previewing, it comes back previewing.
  if (resume?.previewing && options.preview) togglePreview();
  return session;
}

/** Nothing is at the path: the file was deleted or moved. */
class FileGoneError extends Error {}

/**
 * A text file as read: its whole text, the hash of its bytes, and how it is
 * laid out on disk.
 * @typedef {object} DiskText
 * @property {string} text - The text, UTF-8 with LF endings.
 * @property {string} hash - The hash of the bytes on disk.
 * @property {{encoding: string, lineEndings: string}|null} format - The encoding and line endings; null when the read did not say.
 */

/**
 * The file's whole text, and the hash of its bytes.
 * @param {string} path - The file.
 * @param {boolean} userInitiated - Whether it may lie outside the project.
 * @param {AbortSignal} signal - Abort.
 * @returns {Promise<DiskText>} What is on disk.
 * @throws {Error} When it is missing, a folder or not text.
 */
async function readText(path, userInitiated, signal) {
  const read = await readFile({ path, raw: true, maxLines: 0, userInitiated }, signal);
  if (read.exists === false) throw new FileGoneError(t('File not found: {path}', { path }));
  if (read.isBinary) throw new Error(t("{path} isn't a text file.", { path }));
  return { text: read.content || '', hash: read.contentHash || '', format: read.textFormat || null };
}

/**
 * @param {unknown} e - What was thrown.
 * @returns {string} Its message.
 */
function errorText(e) {
  return (e instanceof Error ? e.message : String(e ?? '')).trim() || t('unknown error');
}
