//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { translator } from 'juggler/i18n';
import { basename } from 'juggler/item-utils';
import {
  buildPickerPanel, createElement, createFileView, injectStylesOnce, languageForPath, shortcutMatches,
} from 'juggler/ui';
import { createFileSource } from 'juggler/file-source';
import { stat } from 'juggler/ops';
import { followLiveFile, grownLiveFile, liveFileSource, renderLiveFileBody } from '../lib/live-file.js';
import { MAX_EDITABLE_BYTES, openFileEditSession, wrapsByDefault } from '../lib/file-pin-editor.js';
import { formatIndentation, parseIndentation } from '../lib/editor-indent.js';
import { withShortcut } from '../lib/editor-status-bar.js';
import { absoluteFilePinPath, comparablePath, filePinPath, normalizeFilePinParameters } from '../lib/file-pin-config.js';
import { pathPinController } from '../lib/path-pin.js';
import { createPinRefresh } from '../lib/pin-refresh.js';
import { browserFieldsOf, createFileBrowser, withBrowserConfig } from '../lib/file-browser.js';

const t = translator('@juggler/core');

injectStylesOnce('file-pin-styles', `
.file-pin {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  height: 100%;
}

/* Focusable only so a click in the file keeps the pin's keys in the pin. */
.file-pin:focus {
  outline: none;
}

/* The view is at least as tall as the pin, so a viewer whose content has no
   height of its own (the HTML viewer's frame) can fill it; content longer than
   the pin grows past it and the pinboard body scrolls. A column, not a
   one-row grid: a viewer may put its own header in the view ahead of the
   content (the HTML viewer's Source bar), and only the content may take the
   spare height. Stretched across, each child is held to the pin's width, so a
   long unwrapped line scrolls inside its viewer instead of widening the pin.
   The content is the view's last child, since a viewer's header goes in ahead
   of it, and it is named by position because its class is the host's own. */
.file-pin > file-view {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
}

.file-pin > file-view > :last-child {
  flex: 1 0 auto;
}

/* Source sits straight on the pin, inset only by the pin's own padding: the
   fill that sets code apart from prose in a transcript would be a second panel
   inside this one. */
.file-pin .ci-code-content {
  padding: 0;
  background: transparent;
}

/* The line a pin was opened at, as a search result asks. */
.file-pin .file-pin__opened-line {
  background: color-mix(in srgb, var(--accent-yellow) 25%, transparent);
}

.file-pin__note {
  color: var(--text-tertiary);
  font-size: var(--font-size-sm);
}

.file-pin__outside {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-12);
  padding: var(--space-16);
  color: var(--text-secondary);
  text-align: center;
  text-wrap: balance;
}

.file-pin__outside-error {
  color: var(--danger);
  font-size: var(--font-size-sm);
}
`);

/**
 * How long a pin showing a missing path waits between checks for it to appear,
 * one entry per check and the last repeated. Front-loaded because the usual
 * reason for the missing state is a race rather than a typo: the agent writes a
 * file and pins it in one turn, the two run in parallel, and the pin reads first.
 */
const ARRIVAL_CHECK_MS = [250, 500, 1000, 2000, 5000];

/** What the reader does to move a view themselves: scroll it, or reach into it. */
const READER_MOVES = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/**
 * FilePin — a file kept where it can be seen.
 *
 * The board holds the path and nothing else. Every render reads what is on disk
 * now, so the pin is never stale and never carries a copy of anyone's file
 * around in session state. Pinning a file shows it; it does not put it in a
 * conversation's context. The agent may request that a file be shown, but the
 * board remains a one-way display surface rather than agent-readable context.
 *
 * A pin the user made is their own grant, like a user-picked file or an
 * `@`-mention, so it may point outside the project root. A pin the agent made
 * (`agentRequested`) is not: the agent pins without asking, and reading past
 * the project for it would put any file on the machine in front of whoever can
 * see the board, remote viewers included, on nobody's say-so. So it is held to
 * the project, and one outside it says so instead of reading, with a button
 * that is the user's say-so: it rewrites the pin as one they made.
 * @class
 * @augments PinboardItemType
 */
class FilePin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'file',
    name: 'File',
    version: '1.0.0',
    description: 'A live file or folder; an HTML file renders as its page',
    instances: 'multiple',
    // The one type that shows whatever the user names rather than something the
    // conversation already has, so it leads the add picker and says in the row
    // that choosing it asks a question. "View/edit" is the load-bearing phrase: a
    // pin is somewhere to watch or change a file, and naming one here does not put
    // it in front of the agent.
    addLabel: 'Add a file to view/edit…',
    order: -1,
    icon: 'icon-document',
    section: 'files',
    // This pin takes any file at all, so it is the answer only where nothing more
    // specific wants the path — a patch, a notebook, a diagram. Being asked last
    // is what lets a type built for one suffix have its say despite loading after
    // everything in the box.
    sourceFallback: true,
  };

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} True when a project is open.
   */
  canAdd(active) {
    return active?.project?.path ? true : t('No project');
  }

  /**
   * Ask which file. The same picker the file-content item uses, so "add a file"
   * means one thing wherever it is asked.
   * @param {{active: import('juggler/pinboard-item-type').PinActiveContext, initialConfig?: Record<string, unknown>, signal: AbortSignal}} options - The request.
   * @returns {Promise<Record<string, unknown>|null>} The config, or null if cancelled.
   */
  async configure(options) {
    const overlay = document.createElement('div');
    overlay.className = 'project-picker-overlay';
    document.body.appendChild(overlay);

    const { element, promise, cancel } = buildPickerPanel({
      title: t('Add a file to view/edit'),
      // A folder is as pinnable as a file — a trailing slash names one, and the
      // pin shows its tree — so the prompt says both rather than only the common
      // half.
      placeholder: t('File or folder path…'),
      dirsOnly: false,
      confirmLabel: t('Add'),
      showCancel: true,
      // Almost every file worth watching is in the open project, and without
      // this the native chooser opens wherever the app last was.
      startDir: options.active?.project?.path || '',
    });
    overlay.appendChild(element);

    /** @param {KeyboardEvent} e - The keydown. */
    const onKeydown = (e) => { if (e.key === 'Escape') cancel(); };
    document.addEventListener('keydown', onKeydown);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cancel(); });
    options.signal?.addEventListener('abort', () => cancel(), { once: true });

    const chosen = await promise;
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
    if (!chosen) return null;

    // Stored absolute, so the same file pinned from the picker and from a
    // properties panel is one pin rather than two spellings of one.
    return normalizeFilePinParameters({
      path: absoluteFilePinPath({ path: chosen }, options.active),
      isDirectory: chosen.endsWith('/'),
    });
  }

  /**
   * @param {Record<string, unknown>} config - The stored or supplied config.
   * @returns {Record<string, unknown>|null} The normalized config, or null to reject it.
   */
  normalizeConfig(config) {
    const base = normalizeFilePinParameters(config);
    // A folder is shown in a file browser, whose arrangement is kept beside
    // the path; a file keeps the editor's settings instead, and the line it
    // was asked to open at until it has.
    if (!base) return null;
    const line = base.isDirectory ? 0 : lineOf(config);
    return { ...base, ...browserFieldsOf(config), ...editorFieldsOf(config), ...(line ? { line } : {}) };
  }

  /**
   * Two pins name the same file when their paths do. Both configs are already
   * normalized, so this is a string comparison and deliberately nothing cleverer:
   * resolving symlinks or case-folding would need the filesystem, and
   * `isSameConfig` is asked before anything is read. A path a source arrived with
   * relative is kept that way and resolved at read time, so the same file pinned
   * from a relative link and from an absolute path is two pins — two spellings
   * are told apart, never the wrong file shown.
   * @param {Record<string, unknown>} a - One config.
   * @param {Record<string, unknown>} b - The other.
   * @returns {boolean} True when they name the same path.
   */
  isSameConfig(a, b) {
    return (a?.path || '') === (b?.path || '');
  }

  /**
   * A file asked to be followed that is already pinned is followed from then on;
   * one asked to open at a line is shown again at that line.
   * @param {Record<string, unknown>} existing - The pin's stored config.
   * @param {Record<string, unknown>} requested - The request.
   * @returns {Record<string, unknown>|null} The config to store, or null to only reveal it.
   */
  revisit(existing, requested) {
    if (existing?.isDirectory === true) return null;
    /** @type {Record<string, unknown>|null} */
    let next = null;
    if (requested?.follow === true && existing?.follow !== true) next = { ...existing, follow: true };
    const line = lineOf(requested);
    if (line) next = { ...(next || existing), line };
    return next;
  }

  /**
   * A pin put away mid-edit keeps its document in its view state, and that
   * document is all there is of the work until it is saved.
   * @param {unknown} viewState - What the pin's `saveViewState` gave.
   * @returns {boolean} True when it holds unsaved edits.
   */
  hasUnsavedChanges(viewState) {
    return /** @type {any} */ (viewState)?.edit?.dirty === true;
  }

  /**
   * The tab is named for the file; the toolbar is the path itself, which the
   * host draws along with the controls that act on it. The name above the path
   * said the same thing twice, and the tab was already saying the short half.
   *
   * The glyph tells the three kinds of thing a file pin can be apart at a
   * glance: a folder, a page that renders, and any other file (the type's own).
   * @param {Record<string, unknown>} config - The pin's config.
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's word and the file.
   */
  describe(config, active) {
    const path = filePinPath(config);
    if (!path) return { title: t(this.name) };
    const name = basename(path) || path;
    const described = {
      title: config.isDirectory ? `${name}/` : name,
      path: absoluteFilePinPath(config, active),
    };
    if (config.isDirectory) return { ...described, icon: 'icon-folder' };
    if (/\.html?$/i.test(name)) return { ...described, icon: 'icon-code' };
    return described;
  }

  /**
   * @param {import('juggler/pinboard-item-type').PinSource} source - The source to pin.
   * @returns {boolean} True for a live file.
   */
  static canPinSource(source) {
    if (source?.kind !== 'file') return false;
    // A snapshot is a different promise from the one this pin makes, and making
    // it quietly would be worse than declining it.
    if (source.presentation && source.presentation !== 'live') return false;
    return typeof source.path === 'string' && source.path.trim() !== '';
  }

  /**
   * @param {import('juggler/pinboard-item-type').PinSource} source - The source to pin.
   * @returns {Record<string, unknown>|null} The config, or null if the path was unusable.
   */
  static configFromSource(source) {
    return normalizeFilePinParameters(/** @type {Record<string, unknown>} */ (source));
  }

  /**
   * Show the file, and keep showing it: a change to it on disk re-reads, wherever
   * the file is, and so does `Refresh`. A path with nothing at it is checked
   * again until something arrives, because no watcher sees a missing folder.
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;

    const body = createElement('div', 'file-pin');
    body.tabIndex = -1;
    container.replaceChildren(body);

    /** Stops whatever the arrival check is waiting on: its next round's timer, or the watch for the pin being shown. */
    let stopArrival = () => {};
    // Set by teardown and read after every await, so work in flight when the pin
    // goes neither draws into it nor starts anything further.
    let tornDown = false;
    const live = () => !tornDown && !context.signal.aborted;

    /**
     * The browser a folder is shown in, and the folder: a folder is a tree to
     * walk and preview, not a listing to read.
     * @type {import('../lib/file-browser.js').FileBrowser|null}
     */
    let browser = null;
    let browserRoot = '';
    /** Unsaved work a previous mount put away, to reopen the editor on. */
    const resumeEdit = /** @type {any} */ (context.viewState)?.edit;
    /** The board's view state is for the first browser this mount draws, not a later folder's. */
    let viewState = resumeEdit ? undefined : context.viewState;

    /**
     * The edit session while the file is open for editing. While it is, the
     * body is the editor, and a change on disk goes to the session to reconcile
     * with the document rather than redrawing the file over it.
     * @type {import('../lib/file-pin-editor.js').FileEditSession|null}
     */
    let editing = null;
    /** The path the session is editing. */
    let editingPath = '';
    /** Whether the file last drawn is one the editor can take: text, within the write op's size. */
    let editable = false;

    /**
     * The viewer's Source / Preview controls, drawn in the toolbar beside the
     * path rather than in a bar of their own above the file. Kept until the next
     * body says otherwise, so a re-read on save does not blink them.
     * @type {import('juggler/file-viewer').ViewAction[]}
     */
    let viewActions = [];
    /** @param {import('juggler/file-viewer').ViewAction[]} actions - What the body now offers */
    const offerViews = (actions) => {
      if (!live()) return;
      viewActions = actions;
      context.actionsChanged?.();
    };

    const dropBrowser = () => {
      browser?.teardown();
      browser = null;
      browserRoot = '';
    };

    /**
     * The file watched by itself, wherever it is, and what stops that. The
     * project's change feed covers neither a file outside the project nor one
     * it ignores — a log under `build/`, a file in `/tmp` — so a file pin also
     * names its file to the server, and hears it change wherever it lives. The
     * two feeds overlap inside the project, and the refresh's settling makes
     * one read of both.
     */
    let watchedFile = '';
    let stopFileWatch = () => {};

    /**
     * The file drawn in the body, while it is: its path, the `<file-view>` it
     * was handed to, what was read, and the cursor that read gave, which the
     * next read hands back to be sent only what changed.
     * @type {{path: string, view: any, result: import('../lib/live-file.js').LiveFileResult, cursor: string}|null}
     */
    let shown = null;
    /**
     * The note saying how much of the file is shown, while there is one.
     * @type {HTMLElement|null}
     */
    let note = null;
    /** @param {string} path - The file to watch, or '' for none. */
    const watchFile = (path) => {
      if (path === watchedFile) return;
      stopFileWatch();
      stopFileWatch = () => {};
      watchedFile = path;
      if (!path || !context.services.files.watch) return;
      stopFileWatch = context.services.files.watch(path, () => {
        if (!browser) refresh.schedule();
      });
    };

    /**
     * @param {string} path - The folder.
     * @param {boolean} userInitiated - Whether the user named it, so it may be outside the project.
     */
    const showBrowser = (path, userInitiated) => {
      dropBrowser();
      offerViews([]);
      browserRoot = path;
      browser = createFileBrowser({
        root: path,
        config: context.pin.config,
        viewState,
        context: () => context,
        userInitiated,
        label: t('Folder contents'),
        // In place: the browser already shows what it is writing down.
        persist: (config) => {
          void context.updateConfig(withBrowserConfig(context.pin.config, config), { inPlace: true });
        },
      });
      viewState = undefined;
      body.replaceChildren(browser.element);
    };

    /**
     * Keep checking for a path that was not there. The watcher reports a file
     * appearing only inside the project, outside dot-directories and gitignored
     * ones, so for a pin in the missing state this check is how the file showing
     * up gets noticed. It uses a stat rather than a read, and stops at the first
     * render, change of path or teardown.
     *
     * It checks only while the pin can be seen. A round that finds the pin hidden
     * schedules nothing further: the check waits, without a timer, for a change
     * to the attributes of the pin or anything above it, or to the window's size,
     * to make it visible, and then checks at once and backs off from where it
     * left off.
     *
     * A failed read did not necessarily find nothing there; it may have been
     * refused. In that case the check is only kept up once a stat agrees the path
     * is missing, so a file that exists but cannot be read is not re-read
     * forever.
     * @param {number} mine - The token of the read that found the path missing.
     * @param {boolean} knownMissing - Whether that render established the path is missing.
     */
    const awaitArrival = (mine, knownMissing) => {
      let step = 0;
      let missing = knownMissing;
      const current = () => refresh.isCurrent(mine) && live();
      const visible = () => container.isConnected && container.checkVisibility();

      const round = async () => {
        if (!current()) return;
        if (!visible()) {
          whenShown();
          return;
        }
        /** @type {boolean|null} */
        let present = null;
        try {
          const metadata = await stat({
            path: absoluteFilePinPath(context.pin.config, context.active),
            userInitiated: userMade(context.pin.config),
          });
          present = metadata.exists !== false;
        } catch {
          // Not a missing path: whatever refused the stat will refuse the read.
        }
        if (!current() || present === null) return;
        if (!present) {
          missing = true;
          next();
        } else if (missing) {
          void refresh.now();
        }
      };

      const next = () => {
        const timer = setTimeout(round, ARRIVAL_CHECK_MS[Math.min(step++, ARRIVAL_CHECK_MS.length - 1)]);
        stopArrival = () => clearTimeout(timer);
      };

      const whenShown = () => {
        const check = () => {
          if (!visible()) return;
          stop();
          void round();
        };
        const observer = new MutationObserver(check);
        for (let node = /** @type {Element|null} */ (container); node; node = node.parentElement) {
          observer.observe(node, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
        }
        window.addEventListener('resize', check);
        const stop = () => {
          observer.disconnect();
          window.removeEventListener('resize', check);
        };
        stopArrival = stop;
      };

      next();
    };

    /**
     * Read the path and draw it. Only the newest read may draw: a refresh can
     * overtake the read it replaced.
     * @param {number} mine - This read's token.
     */
    const read = async (mine) => {
      stopArrival();
      const path = absoluteFilePinPath(context.pin.config, context.active);
      if (editing && editingPath === path) {
        await editing.diskChanged();
        return;
      }
      if (editing) dropEditor();
      editable = false;
      // Say which file the body below belongs to, so selecting part of it can be
      // pasted into the prompt as a reference rather than as loose text. A pin
      // may point anywhere, so a file outside the project says so and is named
      // in full.
      //
      // Rendered file content carries its own, nearer, mark from `<file-view>`,
      // which wins the `closest()` walk up from the selection. This one is what
      // covers the bodies that never reach a viewer: a directory listing and the
      // not-found state.
      const relative = projectRelative(path, context.active?.project?.path || '');
      body.setAttribute('data-code-ref-path', relative || path);
      body.toggleAttribute('data-code-ref-absolute', !relative);
      const userInitiated = userMade(context.pin.config);
      if (!userInitiated && !insideProject(relative)) {
        watchFile('');
        dropBrowser();
        offerViews([]);
        body.replaceChildren(outsideNotice(context));
        return;
      }
      // A folder already in a browser is read again by the browser, which keeps
      // the reader's place in it.
      if (browser && browserRoot === path) {
        browser.refresh();
        return;
      }
      // A pin that says it is of a folder is shown in a browser, which watches
      // its own folders.
      watchFile(context.pin.config.isDirectory === true ? '' : path);
      // The file already drawn, when it is this one: it is shown what changed,
      // and stays on screen until then rather than blinking to a placeholder.
      const prior = shown && shown.path === path && shown.view.isConnected ? shown : null;
      if (!browser && !prior) {
        shown = null;
        body.replaceChildren(createElement('div', 'file-content-loading', t('Loading…')));
      }

      // A pin that says it is of a folder is checked for one, and shown in a
      // browser if it is there. One that does not say is read, and the read's
      // own probe finds out — so a file pin asks the disk exactly what it always
      // has, and a folder pinned without the flag still ends up browsable.
      if (context.pin.config.isDirectory === true) {
        let present = false;
        try {
          const metadata = await stat({ path, userInitiated });
          present = metadata.exists !== false && metadata.isDirectory === true;
        } catch {
          // Whatever refused the stat will refuse the read too, and say why.
        }
        if (!refresh.isCurrent(mine) || !live() || editing) return;
        if (present) {
          showBrowser(path, userInitiated);
          return;
        }
      }

      // Only what the pin does not already have is sent: what was added to the
      // end, or nothing, or — when the file was rewritten, truncated or
      // rotated — the file whole again.
      const reply = await followLiveFile(path, prior?.cursor || '', { signal: context.signal, userInitiated });
      if (!refresh.isCurrent(mine) || !live() || editing) return;
      const sourceOptions = { conversationId: context.active?.conversation?.id, userInitiated };

      if (reply.mode !== 'reset') {
        // A cursor is only sent with a drawn file, so this answer is about it —
        // unless the body was replaced while it was on its way.
        if (!prior || shown !== prior || !prior.view.isConnected) {
          shown = null;
          refresh.schedule();
          return;
        }
        prior.cursor = reply.cursor;
        if (reply.mode === 'same') return;
        // Grown at the end, as a log is: the viewer is told only what was
        // added, and what was left out from the start to keep the end of a log
        // that keeps growing, so following one costs what it wrote. A reader at
        // the end stays there.
        const { result, droppedLines } = grownLiveFile(prior.result, reply.text, reply.size);
        prior.result = result;
        await keepPlace(true, () => prior.view.update(liveFileSource(result, path, sourceOptions),
          { appended: reply.text, droppedLines }), droppedLines);
        if (refresh.isCurrent(mine) && live()) drawn(result);
        return;
      }

      const result = reply.result;
      if (result.isDirectory && result.exists) {
        shown = null;
        watchFile('');
        showBrowser(path, userInitiated);
        return;
      }
      dropBrowser();

      if (prior && shown === prior && result.exists) {
        // Rewritten in place: shown where the reader was, not followed to the end.
        prior.result = result;
        prior.cursor = reply.cursor;
        await keepPlace(false, () => prior.view.update(liveFileSource(result, path, sourceOptions)));
        if (!refresh.isCurrent(mine) || !live()) return;
      } else {
        const view = renderLiveFileBody(body, result, {
          absolutePath: path,
          ...sourceOptions,
          codeRefPath: relative || path,
          codeRefAbsolute: !relative,
          viewActions: offerViews,
        });
        shown = view ? { path, view, result, cursor: reply.cursor } : null;
        note = null;
        const line = lineOf(context.pin.config);
        if (view && context.pin.config.follow === true) {
          land(view);
        } else if (view && line && result.exists) {
          land(view, lineTarget(line));
          // Opened at the line once: shown again later, the pin is where the
          // reader left it, not back at the line.
          const { line: _opened, ...rest } = context.pin.config;
          void context.updateConfig(rest, { inPlace: true });
        }
      }
      if (!result.exists) awaitArrival(mine, !result.error);
      drawn(result);
    };

    /**
     * Say what the file just drawn offers, and whether it is all of it. Every
     * other body a read can draw offers no Edit, and says so through
     * offerViews; this one says whether it does here. The host redraws the
     * toolbar only when what it offers changed.
     * @param {import('../lib/live-file.js').LiveFileResult} result - What is drawn.
     */
    const drawn = (result) => {
      editable = result.exists && !result.isDirectory && !result.isBinary && !result.tail
        && (result.size || 0) <= MAX_EDITABLE_BYTES;
      context.actionsChanged?.();

      // A file too long to read whole is shown from as far back as a read
      // returns, and says so above it. Anything else the pin asks for whole, so
      // the other note only speaks when a read cut it short anyway.
      const count = result.lineCount || 0;
      const total = result.totalLines || 0;
      let words = '';
      if (result.tail && count && total > count) {
        words = t('{shown, plural, one {Last line of {total}.} other {Last {shown} lines of {total}.}}', { shown: count, total });
      } else if (!result.isDirectory && count && total > count) {
        words = t('{shown, plural, one {First line of {total}.} other {First {shown} lines of {total}.}}', { shown: count, total });
      }
      if (!words) {
        note?.remove();
        note = null;
        return;
      }
      if (!note || !note.isConnected) {
        note = createElement('div', 'file-pin__note');
        if (result.tail) body.prepend(note);
        else body.appendChild(note);
      }
      note.textContent = words;
    };

    /**
     * Change what is drawn without losing the reader's place. The pinboard's
     * body is what scrolls, and a body that is briefly shorter while the
     * change lands would pull it up, so the body is held at its height until
     * the change is in. A reader at the end of a file that grew is taken to
     * the new end, as a terminal following a log does; anyone else is left
     * on the lines they were reading — moved up as many rows as were left out
     * above them, every row being one line tall.
     * @param {boolean} follow - Whether the change only grew the file at the end.
     * @param {() => Promise<unknown>} change - Draws the change; settles once it is drawn.
     * @param {number} [droppedLines] - Lines the change left out from the start.
     * @returns {Promise<void>}
     */
    const keepPlace = async (follow, change, droppedLines = 0) => {
      const scroller = scrollerOf(body);
      const rowHeight = droppedLines > 0 ? body.querySelector('.ci-line')?.getBoundingClientRect().height || 0 : 0;
      const top = scroller ? Math.max(scroller.scrollTop - droppedLines * rowHeight, 0) : 0;
      const atEnd = !!scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2;
      body.style.minHeight = `${body.scrollHeight}px`;
      try {
        await change();
      } finally {
        body.style.minHeight = '';
      }
      if (!scroller || !live()) return;
      if (follow && atEnd) scroller.scrollTop = scroller.scrollHeight;
      else if (scroller.scrollTop !== top) scroller.scrollTop = top;
    };

    /**
     * A pin that follows its file (`follow`, as a log is pinned) opens at the
     * file's end, and is held there while the file is drawn — a viewer lays a
     * long file out in more than one step, so one scroll as it lands would be
     * left short of the end — and while it grows, until the reader moves the
     * view themselves. keepPlace follows a reader at the end from then on.
     */
    let landing = false;
    /** @type {HTMLElement|null} */
    let landingScroller = null;
    /** @type {(scroller: HTMLElement) => number} Where the landing holds the view: the end, or a line. */
    let landingTarget = (scroller) => scroller.scrollHeight;
    const holdLanding = () => {
      if (landing && landingScroller) landingScroller.scrollTop = landingTarget(landingScroller);
    };
    const landingResizes = new ResizeObserver(holdLanding);
    const stopLanding = () => {
      landing = false;
      landingResizes.disconnect();
      for (const type of READER_MOVES) landingScroller?.removeEventListener(type, stopLanding);
      landingScroller = null;
    };
    /**
     * A line opened at (`line`, as a search result asks) is landed on the same
     * way, a third of the way down the view, and marked. The file is drawn a
     * window of lines at a time, so until the line itself is drawn its place
     * is reckoned from a line that is, every line being one row tall.
     * @param {number} line - The line, counted from 1.
     * @returns {(scroller: HTMLElement) => number} Where the view goes.
     */
    const lineTarget = (line) => (scroller) => {
      const exact = /** @type {HTMLElement|null} */ (body.querySelector(`.ci-line[data-line="${line}"]`));
      const ref = exact || /** @type {HTMLElement|null} */ (body.querySelector('.ci-line[data-line]'));
      if (!ref) return scroller.scrollTop;
      exact?.classList.add('file-pin__opened-line');
      const box = ref.getBoundingClientRect();
      const top = box.top - scroller.getBoundingClientRect().top + scroller.scrollTop
        + (exact ? 0 : (line - Number(ref.dataset.line)) * box.height);
      return Math.max(0, top - scroller.clientHeight / 3);
    };

    /**
     * @param {HTMLElement} view - The file's view, whose growth is the file being drawn.
     * @param {(scroller: HTMLElement) => number} [target] - Where to hold it; the end by default.
     */
    const land = (view, target = (scroller) => scroller.scrollHeight) => {
      stopLanding();
      landingScroller = scrollerOf(body);
      if (!landingScroller) return;
      landingTarget = target;
      landing = true;
      for (const type of READER_MOVES) landingScroller.addEventListener(type, stopLanding, { passive: true });
      landingResizes.observe(view);
      holdLanding();
    };

    // A save from an editor arrives as several events, and a watcher on a busy
    // tree reports changes for as long as it is busy: one read per settled burst.
    const refresh = createPinRefresh(read);

    const stopWatching = context.services.files.onChange((changes) => {
      // A browser watches its own folders.
      if (browser) return;
      const target = absoluteFilePinPath(context.pin.config, context.active);
      if (changes.some((change) => touches(change.path, target, context.pin.config.isDirectory === true))) {
        refresh.schedule();
      }
    });

    /** Set while an edit session is opening, so a second Edit does not open another. */
    let opening = false;
    /**
     * Unsaved work being reopened, until an editor holds it. Put away before
     * then, the pin hands this on as it is; and it is kept if the editor cannot
     * open at all, since it is still all there is of the work.
     * @type {import('../lib/file-pin-editor.js').FileEditSnapshot|null}
     */
    let reopening = null;

    /**
     * Open the file for editing, in place of the viewer.
     * @param {import('../lib/file-pin-editor.js').FileEditSnapshot} [resume] - Work a previous mount put away.
     * @param {boolean} [restored] - The work is the host's kept copy rather than a previous mount's.
     * @returns {Promise<void>}
     */
    const startEditing = async (resume, restored = false) => {
      if (editing || opening) return;
      opening = true;
      if (resume?.dirty) reopening = resume;
      const path = absoluteFilePinPath(context.pin.config, context.active);
      try {
        const userInitiated = userMade(context.pin.config);
        const session = await openFileEditSession({
          path,
          language: languageForPath(path),
          userInitiated,
          resume,
          restored,
          recovery: context.services.editRecovery,
          signal: context.signal,
          settings: editorSettingsOf(context.pin.config),
          // In place: the editor already shows what it is writing down.
          onSettingsChange: (settings) => {
            if (!live()) return;
            void context.updateConfig(withEditorSettings(context.pin.config, settings), { inPlace: true });
          },
          preview: previewFor(path, userInitiated),
          onStateChange: () => { if (live()) context.actionsChanged?.(); },
        });
        if (!live()) {
          session.destroy();
          return;
        }
        // A read that was drawing the viewer is superseded by the editor.
        refresh.cancel();
        stopArrival();
        dropBrowser();
        // A change on disk reaches the editor through a read, wherever the file is.
        watchFile(path);
        editing = session;
        editingPath = path;
        reopening = null;
        body.replaceChildren(session.element);
        offerViews([]);
        if (!resume) session.focus();
      } finally {
        opening = false;
      }
    };

    /** Put the editor away without asking, and show the file again. */
    const dropEditor = () => {
      editing?.destroy();
      editing = null;
      editingPath = '';
    };

    /**
     * Leave edit mode, asking first when that would lose unsaved work: save
     * it, throw it away, or stay.
     * @returns {Promise<void>}
     */
    const stopEditing = async () => {
      const session = editing;
      if (!session) return;
      if (session.isDirty()) {
        const name = basename(editingPath) || editingPath;
        const ask = /** @type {any} */ (window).showSaveChanges;
        const answer = await ask?.(t('Save your changes to {name}?', { name }), t('Unsaved changes'));
        if (!live() || editing !== session) return;
        if (answer === 'save') {
          await session.save();
          // A save that was refused (the file changed on disk, or could not be
          // written) leaves the work unsaved, and the bar says why: stay with it.
          if (!live() || editing !== session || session.isDirty()) return;
        } else if (answer === 'discard') {
          session.forget();
        } else {
          return;
        }
      }
      // The editor had the keys; the pin keeps them, so the same key opens it again.
      const hadFocus = body.contains(document.activeElement);
      dropEditor();
      if (hadFocus) body.focus();
      await refresh.now();
    };

    // The pin's own keys, while focus is anywhere in it: the editor, the
    // preview, or the file shown read-only.
    body.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      /** @type {(() => void)|null} */
      let act = null;
      if (shortcutMatches('file-toggle-preview', event)) {
        // To the editor from the file as shown, and between the editor and
        // its preview; a file with no preview has nowhere else to go.
        if (editing?.canPreview()) {
          const session = editing;
          act = () => session.togglePreview();
        } else if (!editing && editable) {
          act = () => { void startEditing(); };
        }
      } else if (shortcutMatches('file-toggle-wrap', event) && editing && !editing.isPreviewing()) {
        const session = editing;
        act = () => session.toggleWrap();
      }
      if (!act) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) act();
    });

    /**
     * Reopen the editor on unsaved work the host kept a copy of, when no
     * previous mount handed any over: the page that held it went without
     * asking (a reload, a quit the system forced, a board torn down elsewhere),
     * or it is being edited in another window. The viewer is drawn meanwhile.
     * @returns {Promise<void>}
     */
    const restoreKeptWork = async () => {
      const recovery = context.services.editRecovery;
      if (!recovery || context.pin.config.isDirectory === true) return;
      const kept = await recovery.load(absoluteFilePinPath(context.pin.config, context.active), context.signal);
      if (!kept || kept.text === kept.saved || !live() || editing) return;
      await startEditing({ text: kept.text, saved: kept.saved, hash: kept.hash, dirty: true }, true);
    };

    if (resumeEdit) {
      startEditing(resumeEdit).catch((err) => {
        console.error('[FilePin] Couldn\'t reopen the editor:', err);
        void refresh.now();
      });
    } else {
      void refresh.now();
      restoreKeptWork().catch((err) => {
        console.error('[FilePin] Couldn\'t restore unsaved changes:', err);
      });
    }

    const controller = pathPinController({
      getContext: () => context,
      setContext: (next) => { context = next; },
      targetOf: (c) => absoluteFilePinPath(c.pin.config, c.active),
      render: refresh.now,
      teardown: () => {
        tornDown = true;
        refresh.cancel();
        stopLanding();
        stopArrival();
        stopWatching();
        watchFile('');
        dropBrowser();
        dropEditor();
      },
    });
    return {
      ...controller,
      getActions: () => {
        if (editing) {
          const session = editing;
          const previewing = session.isPreviewing();
          return [
            {
              id: 'save',
              label: t('Save'),
              primary: true,
              disabled: !session.isDirty() || session.isSaving(),
              run: () => session.save(),
            },
            // Labelled for where it goes, as the viewer's Source/Preview is.
            ...(session.canPreview() ? [{
              id: 'toggle-preview',
              label: previewing ? t('Edit') : t('Preview'),
              title: withShortcut(previewing ? t('Back to editing') : t('Preview your changes'), 'file-toggle-preview'),
              primary: true,
              run: () => session.togglePreview(),
            }] : []),
            { id: 'done', label: t('Done'), title: t('Stop editing'), primary: true, run: stopEditing },
            ...(controller.getActions?.() || []),
          ];
        }
        return [
          ...viewActions.map((action) => ({ ...action, primary: true })),
          ...(editable ? [{
            id: 'edit',
            label: t('Edit'),
            title: withShortcut(t('Edit this file'), 'file-toggle-preview'),
            primary: true,
            run: () => startEditing(),
          }] : []),
          ...(controller.getActions?.() || []),
        ];
      },
      focus: () => (editing ? editing.focus() : browser?.focus()),
      saveViewState: () => {
        if (editing) return { edit: editing.snapshot() };
        if (reopening) return { edit: reopening };
        return browser?.saveViewState();
      },
    };
  }
}

/**
 * A path rewritten relative to the project root, or '' when it lies outside it.
 * Both are compared in the stored spelling ({@link comparablePath}), because the
 * backend reports the project natively while a pin's path is stored with forward
 * slashes, and the result is spelled with forward slashes because a reference is
 * read by a model that was told the project in one spelling.
 * @param {string} path - The absolute path.
 * @param {string} project - The project root.
 * @returns {string} The relative path, or '' when the file is not under it.
 */
function projectRelative(path, project) {
  const file = comparablePath(path);
  const root = comparablePath(project);
  if (!file || !root) return '';
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : '';
}

/**
 * The element that scrolls a pin's body: the nearest ancestor set to scroll,
 * whether or not it has anything to scroll yet — a file that fits now may not
 * once it grows.
 * @param {HTMLElement} el - The pin's body.
 * @returns {HTMLElement|null} The scroller, or null when nothing above it scrolls.
 */
function scrollerOf(el) {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node;
  }
  return null;
}

/**
 * The line a config asks the pin to open at, or 0 for none: a whole number
 * from 1, as a number or a numeric string.
 * @param {Record<string, unknown>|null|undefined} config - A config or a request.
 * @returns {number} The line, or 0.
 */
function lineOf(config) {
  const raw = config?.line;
  const line = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : 0;
  return Number.isInteger(line) && line >= 1 ? line : 0;
}

/**
 * Whether a pin's reads are the user's own: true unless the agent made it.
 * @param {Record<string, unknown>} config - The pin's config.
 * @returns {boolean} True when the user made the pin.
 */
function userMade(config) {
  return config?.agentRequested !== true;
}

/**
 * The editor's fields of a pin config, cleaned, or nothing when it has none:
 * `wrap` once the reader has switched it either way, `indent` (`tabs:4`) once
 * they have picked one, `whitespace` while it is on. Config is persisted state,
 * so anything else is dropped.
 * @param {Record<string, unknown>|null|undefined} config - A stored config.
 * @returns {{wrap?: boolean, indent?: string, whitespace?: true}} The editor's fields.
 */
function editorFieldsOf(config) {
  const indentation = parseIndentation(config?.indent);
  return {
    ...(typeof config?.wrap === 'boolean' ? { wrap: config.wrap } : {}),
    ...(indentation ? { indent: formatIndentation(indentation) } : {}),
    ...(config?.whitespace === true ? { whitespace: true } : {}),
  };
}

/**
 * The settings the editor opens with, from the pin's config; nothing when
 * the reader has never changed one, so the editor uses the language's own.
 * @param {Record<string, unknown>} config - The pin's config.
 * @returns {import('../lib/file-pin-editor.js').FileEditSettings|undefined} The settings.
 */
function editorSettingsOf(config) {
  const fields = editorFieldsOf(config);
  if (!Object.keys(fields).length) return undefined;
  return {
    wrap: fields.wrap ?? wrapsByDefault(languageForPath(filePinPath(config))),
    indentation: parseIndentation(fields.indent),
    whitespace: fields.whitespace === true,
  };
}

/**
 * A pin's config with the editor's settings written in.
 * @param {Record<string, unknown>} config - The pin's config.
 * @param {import('../lib/file-pin-editor.js').FileEditSettings} settings - What the editor reported.
 * @returns {Record<string, unknown>} The config to store.
 */
function withEditorSettings(config, settings) {
  const rest = Object.fromEntries(Object.entries(config || {})
    .filter(([key]) => key !== 'wrap' && key !== 'indent' && key !== 'whitespace'));
  return {
    ...rest,
    wrap: settings.wrap,
    ...(settings.indentation ? { indent: formatIndentation(settings.indentation) } : {}),
    ...(settings.whitespace ? { whitespace: true } : {}),
  };
}

/**
 * How the editor previews a file that has a rendered form: as its viewer
 * draws it, with no Source/Preview switch of the viewer's own, since the
 * editor is the source. Markdown is drawn from the document as it stands; a
 * page is loaded from disk, beside the files it links to, so its preview is of
 * the file as last saved.
 * @param {string} path - The file.
 * @param {boolean} userInitiated - Whether the user named it, so it may be read outside the project.
 * @returns {import('../lib/file-pin-editor.js').FileEditPreview|undefined} The preview, or none.
 */
function previewFor(path, userInitiated) {
  const markdown = /\.(md|markdown|mdx)$/i.test(path);
  if (!markdown && !/\.html?$/i.test(path)) return undefined;
  return {
    live: markdown,
    render: (host, text) => {
      const view = /** @type {any} */ (createFileView());
      view.showPath = false;
      view.viewActions = null;
      view.setSource(createFileSource({
        path,
        absPath: path,
        text,
        size: text.length,
        isBinary: false,
        exists: true,
        lineOffset: 1,
        totalLines: text.split('\n').length,
        access: userInitiated ? { userInitiated: true } : {},
      }));
      host.replaceChildren(view);
      return () => view.remove();
    },
  };
}

/**
 * What an agent pin outside the project shows instead of the file: what it is,
 * and a button to show it anyway. The path is already in the toolbar above, so
 * it is not repeated here.
 *
 * Clicking writes the pin's config back without `agentRequested`. The board
 * mounts a pin afresh when its config changes, and the new mount reads as the
 * user's own.
 * @param {import('juggler/pinboard-item-type').PinContext} context - The pin and its context.
 * @returns {HTMLElement} The element to put in the pin's body.
 */
function outsideNotice(context) {
  const kind = context.pin.config.isDirectory === true ? 'folder' : 'file';
  const notice = createElement('div', 'file-pin__outside');
  notice.appendChild(createElement('div', 'file-pin__outside-text', t(
    '{kind, select, folder {The agent pinned a folder from outside this project.} other {The agent pinned a file from outside this project.}}',
    { kind },
  )));
  const show = /** @type {HTMLButtonElement} */ (createElement('button', 'file-pin__show btn-primary',
    t('{kind, select, folder {Show folder} other {Show file}}', { kind })));
  show.type = 'button';
  show.addEventListener('click', async () => {
    show.disabled = true;
    notice.querySelector('.file-pin__outside-error')?.remove();
    const mine = { ...context.pin.config };
    delete mine.agentRequested;
    try {
      await context.updateConfig(mine);
    } catch (/** @type {any} */ e) {
      show.disabled = false;
      notice.appendChild(createElement('div', 'file-pin__outside-error', String(e?.message || e)));
    }
  });
  notice.appendChild(show);
  return notice;
}

/**
 * Whether a project-relative path (from {@link projectRelative}) stays inside
 * the project: '' is outside, and so is anything that climbs back out. The
 * server holds the same line on every read; this is what lets the pin say so
 * plainly instead of reporting a refused read.
 * @param {string} relative - The project-relative path.
 * @returns {boolean} True when the path is inside the project.
 */
function insideProject(relative) {
  return relative !== '' && !relative.split('/').includes('..');
}

/**
 * Whether a changed path is one this pin is showing: the file itself, or anything
 * under it when the pin is a directory listing. Both are compared in the stored
 * spelling, since a change arrives in the backend's native separators.
 * @param {string} changed - The absolute path that changed.
 * @param {string} target - The pin's absolute path.
 * @param {boolean} isDirectory - Whether the pin shows a directory.
 * @returns {boolean} True when the pin should re-read.
 */
function touches(changed, target, isDirectory) {
  const file = comparablePath(changed);
  const pinned = comparablePath(target);
  if (!file || !pinned) return false;
  if (file === pinned) return true;
  return isDirectory && file.startsWith(pinned.endsWith('/') ? pinned : `${pinned}/`);
}

export default FilePin;
