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

const t = translator('@juggler/core');

/** The write op's ceiling on content (writeFileParams, `max=10485760`). */
export const MAX_EDITABLE_BYTES = 10 * 1024 * 1024;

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

.file-pin-editor > .code-editor {
  flex: 1 1 auto;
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
 */

/**
 * @typedef {object} FileEditSession
 * @property {HTMLElement} element - The editor and its bar, to put in the pin.
 * @property {() => boolean} isDirty - Whether there is unsaved work.
 * @property {() => boolean} isSaving - Whether a save is in flight.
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
 * @param {() => void} options.onStateChange - Heard when dirty, saving or the bar changes, so the pin can redraw its actions.
 * @param {AbortSignal} options.signal - Aborted when the pin goes.
 * @returns {Promise<FileEditSession>} The session.
 * @throws {Error} When the file cannot be read as text.
 */
export async function openFileEditSession(options) {
  const { path, userInitiated, signal } = options;
  const resume = options.resume;
  /** @type {{text: string, hash: string}} */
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
    disk = { text: resume.saved, hash: resume.hash };
  }

  /** The text the document is measured against, and the hash of the bytes it came from. */
  let baseline = { text: disk.text, hash: disk.hash };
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

  const editor = await createCodeEditor({
    text,
    saved: baseline.text,
    language: options.language,
    label: basename(path) || path,
    onChange: () => {
      const dirty = editor.isDirty();
      if (dirty || wasDirty) keepCopy();
      if (dirty !== wasDirty) {
        wasDirty = dirty;
        options.onStateChange();
      }
    },
    onSave: () => { void session.save(); },
  });
  wasDirty = editor.isDirty();
  if (resume?.position) editor.setPosition(resume.position);
  editor.element.classList.add('ci-code-content');
  element.append(bar, editor.element);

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

  /** @param {{text: string, hash: string}} now - The file as just read. */
  const adopt = (now) => {
    baseline = now;
    editor.setText(now.text);
    wasDirty = false;
    keepCopy();
    hideBar();
    options.onStateChange();
  };

  /** @type {FileEditSession} */
  const session = {
    element,
    isDirty: () => editor.isDirty(),
    isSaving: () => saving,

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
        keepCopy();
        hideBar();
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
      /** @type {{text: string, hash: string}} */
      let now;
      try {
        now = await readText(path, userInitiated, signal);
      } catch (e) {
        // Gone or unreadable: the document is all there is of it now, and the
        // next save says why if it cannot be written. Gone is worth saying now.
        if (e instanceof FileGoneError && mine === readGeneration && !signal.aborted) showGone();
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
    }),
    forget: () => { void options.recovery?.discard(path); },
    focus: () => editor.focus(),
    destroy: () => {
      ++readGeneration;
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
  return session;
}

/** Nothing is at the path: the file was deleted or moved. */
class FileGoneError extends Error {}

/**
 * The file's whole text, and the hash of its bytes.
 * @param {string} path - The file.
 * @param {boolean} userInitiated - Whether it may lie outside the project.
 * @param {AbortSignal} signal - Abort.
 * @returns {Promise<{text: string, hash: string}>} What is on disk.
 * @throws {Error} When it is missing, a folder or not text.
 */
async function readText(path, userInitiated, signal) {
  const read = await readFile({ path, raw: true, maxLines: 0, userInitiated }, signal);
  if (read.exists === false) throw new FileGoneError(t('File not found: {path}', { path }));
  if (read.isBinary) throw new Error(t("{path} isn't a text file.", { path }));
  return { text: read.content || '', hash: read.contentHash || '' };
}

/**
 * @param {unknown} e - What was thrown.
 * @returns {string} Its message.
 */
function errorText(e) {
  return (e instanceof Error ? e.message : String(e ?? '')).trim() || t('unknown error');
}
