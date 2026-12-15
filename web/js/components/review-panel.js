//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The review panel: a file rail, one diff at a time, and the draft beneath it.
 *
 * The second of the two layers a review is built from. `diff-viewer` knows about
 * one file and draws it; this knows there are several, which one is being read,
 * where the comments are kept and where they go when they are sent. Neither can
 * absorb the other — multi-file navigation inside the custom element would put a
 * file rail into a properties panel showing one operation on one file, and
 * rebuilding the navigation per host is how four diff UIs drift apart.
 *
 * It knows nothing about git. It is handed a manifest of groups and files, each
 * already worded by whoever produced it, a loader that turns one of those files
 * into a patch, and a destination to keep the comments in. The Git pin is the
 * only host in this work; it is written as though there were a second, because
 * the alternative is discovering the coupling later with a shipped API.
 * @module components/review-panel
 */

import { createDiffViewer } from './diff-viewer.js';
import { serverText, t, formatNumber } from '../../sdk/lib/i18n.js';
import { createVirtualList, remHeight, WINDOWED_ABOVE } from '../../sdk/lib/virtual-list.js';
import { attachSplitDrag } from '../../sdk/lib/split-drag.js';

/**
 * The most files a review lists above its diff at any width. A list this short
 * beside the diff is a column of empty rail as tall as the diff, taken out of the
 * diff's width; above it, it costs a few rows. Past it, the list earns its
 * column when the panel has the room (`diff-viewer.css`).
 */
const SHORT_LIST_UP_TO = 10;

/**
 * Scroll one box just far enough to show something inside it, and scroll
 * nothing else. The movement is a clamped `scrollTop` on the scroller itself,
 * never `Element.scrollIntoView`, whose ancestor-walking would move whatever is
 * holding the scroller — which for a pin is the workspace behind the board.
 * @param {HTMLElement} scroller - The box that may move.
 * @param {HTMLElement} target - What has to end up visible in it.
 * @returns {void}
 */
function revealInScroller(scroller, target) {
  const box = scroller.getBoundingClientRect();
  const item = target.getBoundingClientRect();
  // Both rectangles carry any transform on the way to the viewport, so the
  // difference between them is unaffected by the board's slide.
  if (item.top < box.top) scroller.scrollTop -= box.top - item.top;
  else if (item.bottom > box.bottom) scroller.scrollTop += item.bottom - box.bottom;
}

/**
 * Where something inside a scroller starts in the scroller's content, however
 * far it has been scrolled.
 * @param {HTMLElement} scroller - The scrolling box.
 * @param {HTMLElement} node - Something inside it.
 * @returns {number} Its offset from the top of the content, in px.
 */
function offsetInScroller(scroller, node) {
  return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    - scroller.clientTop + scroller.scrollTop;
}

/**
 * One file offered for review, worded by the host. The panel reads `repo` and
 * `path` as the file's address and shows the rest.
 * @typedef {object} ReviewFile
 * @property {string} repo - The group the file belongs to, '' for the first one
 * @property {string} path - The file's path within that group
 * @property {string} [oldPath] - Where it was, for a rename
 * @property {string} [code] - A short status code, drawn in the gutter of the rail
 * @property {'added'|'removed'|'modified'|'renamed'|'conflicted'} [tone] - What
 *   kind of change it is, which colours the row. Named rather than styled by the
 *   host: the panel owns its palette, and an unknown tone is simply not coloured.
 * @property {string} [status] - The same thing in words, for the accessible label
 * @property {number} [added] - Lines added
 * @property {number} [removed] - Lines removed
 * @property {string} [filePath] - Where the file is on disk, for the right-click
 *   menu every other surface showing a path offers. Omitted for a file that is
 *   no longer there.
 * @property {() => HTMLElement|null} [actions] - The file's controls, built on
 *   demand and shown above the diff. Omitted for a file that is no longer on disk.
 */

/**
 * One group of files — for Git, one repository.
 * @typedef {object} ReviewGroup
 * @property {string} key - Identifies the group; the files' own `repo`
 * @property {string} [name] - What to call it, '' for a lone unnamed group
 * @property {string} [detail] - A quieter second phrase, e.g. its branch
 * @property {string} [note] - What could not be read here, in the host's words
 * @property {ReviewFile[]} files - The changed files
 */

/**
 * What is under review.
 * @typedef {object} ReviewManifest
 * @property {boolean} complete - Whether everything was reached. A false here is
 *   drawn, never papered over: a partial list stays on screen, described as partial.
 * @property {string[]} warnings - What could not be reviewed, one sentence each
 * @property {{key?: unknown}[]} [warningMessages] - The same warnings, in the same
 *   order, as server messages; each is shown via `serverText()`, its warning the fallback
 * @property {ReviewGroup[]} groups - The groups, in the order to show them
 * @property {string} [scope] - What is being compared, when this manifest says
 *   more than the panel's `scopeLabel` — the tree it was read from, say. It rides
 *   the manifest so the words and the files they describe arrive together.
 * @property {string} [commentScope] - The same words as a new comment stores
 *   them, when they differ from `scope`. Comments reach the model in the review
 *   message, so a host whose `scope` is in the UI language gives the English
 *   here. Absent: `scope`.
 * @property {string} [scopeKey] - Which comparison this is, for the comments: a
 *   comment is written in the manifest's scope, and only the comments written in
 *   it are drawn and counted here. '' or absent is the host's default comparison,
 *   which is also where every comment carrying no scope belongs. The others are
 *   kept — they go out with the rest — and the footer says how many there are.
 */

/** How wide a quoted line may be before the editor's label stops naming it. */
const LABEL_PATH_MAX = 80;

/**
 * The bounds of the file list's share of the height while it is above the
 * diff, and how far an arrow key on the line between them moves it. The
 * stylesheet holds both sides to a floor of their own as well.
 */
const RAIL_SHARE = Object.freeze({ min: 0.1, max: 0.9, step: 0.02 });

/** A rail row's height, in rem, until one has been measured in place. */
const ROW_REM = 1.5;

/** The kinds of change a row's code is coloured for; anything else is not. */
const TONES = new Set(['added', 'removed', 'modified', 'renamed', 'untracked', 'conflicted']);

/**
 * A file's address, as one string. Two `src/main.go` in two repositories are two
 * files, so the group is part of it.
 * @param {string} repo - The group.
 * @param {string} path - The path within it.
 * @returns {string} The key.
 */
function fileKey(repo, path) {
  return `${repo}\u0000${path}`;
}

/**
 * An id no other comment in this draft will have.
 * @returns {string} The id.
 */
function commentId() {
  return `rc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * @param {string} tag - Element name.
 * @param {string} [className] - Its class.
 * @param {string} [text] - Its text.
 * @returns {HTMLElement} The element.
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * What went wrong, in the words of whatever went wrong. Never replaced with a
 * summary: the lead above it is ours, the text is the system's.
 * @param {unknown} error - The failure.
 * @returns {string} Its message.
 */
function reason(error) {
  if (error instanceof Error) return error.message;
  return String(error ?? '');
}

/** The panel. Built by {@link createReviewPanel}. */
class ReviewPanel {
  /**
   * @param {object} options - How the panel behaves.
   * @param {string} options.scopeLabel - What is being compared, in words. Shown
   *   as the panel's first line, because a diff with no stated scope is a diff
   *   the reader has to guess the meaning of.
   * @param {(file: ReviewFile, options: {signal: AbortSignal}) => Promise<import('../lib/diff-types.js').FileDiff>} options.loadPatch -
   *   One file's patch. Called when a file is selected, never in a loop over the
   *   manifest, and given a signal that is aborted when the reader moves on.
   * @param {any} options.review - Where the notes live: `draft`, `onChange`,
   *   `save` and `owner`, as `services.review` provides them. They are listed,
   *   removed and sent above the message box, not here.
   * @param {(file: ReviewFile, options: {signal: AbortSignal}) => Promise<any>} [options.loadBlame] - One file's
   *   blame, as the diff viewer's `setBlame` takes it. Given, the viewer offers
   *   its blame gutter; it is asked for the file shown while the reader has the
   *   gutter on, and for each file shown after, until they turn it off. The
   *   signal is aborted when the reader moves on.
   * @param {(scopeKey: string, label: string) => void} [options.showScope] - Show
   *   the comparison some comments were written in, by its `scopeKey` and the
   *   words they were written under. Given, the footer's count of comments in
   *   other comparisons names each one as a link there.
   * @param {number} [options.railShare] - How much of the height the file list
   *   takes while it is above the diff, as a share, where the reader left it.
   *   Absent, the list takes what it needs up to a cap.
   * @param {(share: number|undefined) => void} [options.onRailShareChange] - The
   *   reader moved the line between the list and the diff below it, for the
   *   host to keep: undefined when they put it back. Called once a drag ends,
   *   and on each key.
   */
  constructor({ scopeLabel, loadPatch, review, loadBlame, showScope, railShare, onRailShareChange }) {
    /** @type {string} @private */
    this._scopeLabel = scopeLabel || '';
    /** @type {((share: number|undefined) => void)|null} @private */
    this._onRailShareChange = typeof onRailShareChange === 'function' ? onRailShareChange : null;
    /** @type {((scopeKey: string, label: string) => void)|null} @private */
    this._showScope = typeof showScope === 'function' ? showScope : null;
    /** @type {(file: ReviewFile, options: {signal: AbortSignal, contextLines?: number}) => Promise<any>} @private */
    this._loadPatch = loadPatch;
    /** @type {any} @private */
    this._review = review;
    /** @type {((file: ReviewFile, options: {signal: AbortSignal}) => Promise<any>)|null} @private */
    this._loadBlame = typeof loadBlame === 'function' ? loadBlame : null;
    // The blame being read, aborted when another is asked or the file is left.
    /** @type {AbortController|null} @private */
    this._blameRequest = null;
    // Counts blame asks, so one for a file the reader has left is dropped.
    /** @type {number} @private */
    this._blameAsks = 0;

    /** @type {ReviewManifest|null} @private */
    this._manifest = null;
    /**
     * The manifest's files in rail order, and each one's place by key — built
     * once per manifest, so nothing on a selection or a draft change walks them.
     * @type {{files: ReviewFile[], byKey: Map<string, {file: ReviewFile, at: number, group: number, row: number}>}}
     * @private
     */
    this._index = { files: [], byKey: new Map() };
    /**
     * The rail rows that are elements now, by key: every one below
     * WINDOWED_ABOVE files, the window's above it.
     * @type {Map<string, HTMLElement>} @private
     */
    this._rows = new Map();
    /**
     * Each group's windowed list, or null while the rail draws every row.
     * @type {(import('../../sdk/lib/virtual-list.js').VirtualList<ReviewFile>|null)[]} @private
     */
    this._lists = [];
    /**
     * A rail row's measured height, in px; 0 until measured.
     * @type {number} @private
     */
    this._rowHeight = 0;
    /**
     * The draft's comments and, of those in scope, each file's — read once per
     * change to the draft or the manifest, since a read builds every comment anew.
     * @type {{comments: any[], byFile: Map<string, any[]>}|null} @private
     */
    this._commentCache = null;
    /**
     * The diff viewer, made once and kept in the document while files change
     * under it, and the head above it with the file and comment rights it was
     * built for.
     * @type {any} @private
     */
    this._viewer = null;
    /** @type {{file: ReviewFile, canComment: boolean, el: HTMLElement}|null} @private */
    this._head = null;
    /** @type {string|null} @private */
    this._activeKey = null;
    /** @type {Map<string, any>} @private */
    this._patches = new Map();
    /** @type {AbortController|null} @private */
    this._request = null;
    /**
     * Which question the panel is currently asking. A patch that resolves after
     * the reader moved on is an answer to a question nobody is asking, and
     * drawing it would put one file's diff under another file's row.
     * @type {number} @private
     */
    this._generation = 0;
    /**
     * The context width every patch the panel holds was fetched at. Null until a
     * viewer has said what it wants; a change to it retires the lot, since each of
     * them was produced at the old width and only the server can widen one.
     * @type {number|null} @private
     */
    this._contextLines = null;
    /** @type {any} @private */
    this._editor = null;
    /**
     * The file a quiet re-read kept on screen, and the patch it was showing,
     * until its new patch is asked for.
     * @type {string|null} @private
     */
    this._quietKey = null;
    /** @type {any} @private */
    this._quietPatch = null;
    /** @type {string} @private */
    this._footerError = '';

    this.element = el('div', 'review-panel');
    /** @type {HTMLElement} @private */
    this._scopeEl = el('div', 'review-panel__scope');
    /** @type {HTMLElement} @private */
    this._scopeTextEl = el('span', 'review-panel__scope-text');
    this._scopeEl.append(this._scopeTextEl);
    /** @type {HTMLElement} @private */
    this._warningsEl = el('div', 'review-panel__warnings');
    /** @type {HTMLElement} @private */
    this._errorEl = el('div', 'review-panel__error');
    /** @type {HTMLElement} @private */
    this._mainEl = el('div', 'review-panel__main');
    /** @type {HTMLElement} @private */
    this._railEl = el('div', 'review-panel__rail');
    this._railEl.setAttribute('role', 'group');
    this._railEl.setAttribute('aria-label', t('Changed files'));
    /** @type {HTMLElement} @private */
    this._diffEl = el('div', 'review-panel__diff');
    /** @type {HTMLElement} @private */
    this._footerEl = el('div', 'review-panel__footer');

    /** @type {() => void} @private */
    this._detachSplit = () => {};
    /** @type {number|undefined} @private */
    this._railShare = undefined;
    /** @type {HTMLElement} @private */
    this._splitEl = this._createSplit();
    this._setRailShare(railShare);

    this._mainEl.append(this._railEl, this._splitEl, this._diffEl);
    this.element.append(this._scopeEl, this._mainEl);

    this._railEl.addEventListener('keydown', (event) => this._onRailKey(event));
    this._diffEl.addEventListener('diff-comment-request', (event) => {
      this._onCommentRequest(/** @type {CustomEvent} */ (event).detail);
    });
    this._diffEl.addEventListener('diff-annotation-edit', (event) => {
      this._onAnnotationEdit(/** @type {CustomEvent} */ (event).detail?.id);
    });
    this._diffEl.addEventListener('diff-annotation-delete', (event) => {
      void this._deleteComment(/** @type {CustomEvent} */ (event).detail?.id);
    });
    // The reader asked for more or less of the file around each change. The viewer
    // has already narrowed what it holds if it could, which is instant; this is
    // what fetches the lines it could not have, and _loadActive decides whether
    // anything actually needs asking for.
    this._diffEl.addEventListener('diff-context-change', () => this._loadActive());
    this._diffEl.addEventListener('diff-blame-toggle', (event) => {
      if (/** @type {CustomEvent} */ (event).detail?.on) this._blameActive();
    });

    /** @type {() => void} @private */
    this._stopWatching = typeof review?.onChange === 'function'
      ? review.onChange(() => this._onDraftChange())
      : () => {};

    this._renderScope();
    this._renderFooter();
  }

  /**
   * Show this manifest. The loaded patches go with the old one: they are answers
   * about a tree that has moved, and one kept here would be handed back as
   * though it were current. The file being read is kept if it is still there,
   * and so is a comment being written on it.
   *
   * `quiet` is for the same comparison read again, as the tree moves under it:
   * the diff on screen stays until its file's new patch is in, and is drawn
   * again only if that differs, so a re-read that changed nothing here moves
   * nothing — not the diff's scroll, not the editor.
   * @param {ReviewManifest} manifest - What is under review now.
   * @param {{quiet?: boolean}} [options] - How it arrives.
   */
  setManifest(manifest, options = {}) {
    this._manifest = manifest;
    this._indexFiles();
    this._commentCache = null;
    this._quietKey = options.quiet ? this._activeKey : null;
    this._quietPatch = options.quiet && this._activeKey !== null ? this._patches.get(this._activeKey) ?? null : null;
    this._patches.clear();
    const editing = this._editor ? fileKey(this._editor.anchor.group, this._editor.anchor.path) : null;
    if (editing === null || !this._index.byKey.has(editing)) this._closeEditor();
    this._renderScope();
    this._renderWarnings();

    const files = this._files();
    this.element.classList.toggle('is-short-list', files.length <= SHORT_LIST_UP_TO);
    const wanted = this._activeKey !== null && this._index.byKey.has(this._activeKey)
      ? this._activeKey
      : (files[0] ? fileKey(files[0].repo, files[0].path) : null);
    // The same file, re-read quietly, keeps its row and its diff: only the
    // patch is asked for again.
    if (this._quietKey !== null && wanted === this._quietKey) {
      this._renderRail();
      this._loadActive();
    } else {
      this._quietKey = null;
      this._quietPatch = null;
      this._activeKey = null;
      this._renderRail();
      this._select(wanted, false);
    }
    this._renderFooter();
  }

  /**
   * Say that the last read failed, under whatever is already on screen. A stale
   * review beats a blank one, so nothing is taken away — but it stops being
   * described as current.
   * @param {string} text - The whole line, lead and underlying error. '' clears it.
   */
  setError(text) {
    this._errorEl.textContent = text || '';
    this._show(this._errorEl, Boolean(text), this._mainEl);
  }

  /**
   * Put a section in the panel, or take it out. Out rather than hidden: a
   * section with nothing to say says nothing, and an empty box that is still
   * there reads as a thing that failed to load. Only the part that changed is
   * touched, so toggling the footer never blurs what the reader is typing into.
   * @param {HTMLElement} node - The section.
   * @param {boolean} on - Whether it has anything to say.
   * @param {HTMLElement|null} before - What it goes above, null to append.
   * @private
   */
  _show(node, on, before) {
    if (!on) {
      node.remove();
      return;
    }
    if (node.parentNode !== this.element) this.element.insertBefore(node, before);
  }

  /**
   * Put the host's own control for what is compared at the start of the scope
   * row, so the choice and the words describing its result read as one line —
   * and wrap to two when the panel is too narrow for that. The node is moved,
   * not copied: a host that shows it elsewhere while the panel is away takes it
   * back simply by appending it there.
   *
   * While it is here the panel sizes it: it wears `review-panel__scope-control`,
   * which lets it shrink to the row and never past it. Its own outer margin is
   * the host's to drop while it is here.
   * @param {HTMLElement|null} node - The control, or null to take it out.
   */
  setScopeControl(node) {
    for (const child of Array.from(this._scopeEl.children)) {
      if (child === this._scopeTextEl || child === node) continue;
      child.classList.remove('review-panel__scope-control');
      child.remove();
    }
    if (!node) return;
    node.classList.add('review-panel__scope-control');
    if (node.parentNode !== this._scopeEl) this._scopeEl.insertBefore(node, this._scopeTextEl);
  }

  /** Move focus to the file being read. */
  focus() {
    // A windowed rail may have scrolled the row away; drawing it comes first.
    this._revealRow(this._activeKey);
    const active = this._rowButton(this._activeKey);
    if (!active) return;
    // This panel is the body of a pin, and the board holding it is parked off
    // the right edge of the workspace by a transform until it has slid in. A
    // plain focus() there has the browser scroll every ancestor that can scroll
    // to reveal it. So the reveal is done here instead, on the one box that
    // should move — clamped scrollTop on the rail, which can neither overshoot
    // nor drag an ancestor along.
    active.focus({ preventScroll: true });
    revealInScroller(this._railEl, active);
  }

  /**
   * Abort the patch and blame being read, keeping what is shown: the host has
   * moved on, and nothing will look at their answers.
   */
  cancel() {
    this._request?.abort();
    this._request = null;
    this._blameRequest?.abort();
    this._blameRequest = null;
  }

  /** Stop watching the draft and cancel whatever is still being read. */
  destroy() {
    this._stopWatching();
    this.cancel();
    for (const list of this._lists) list?.destroy();
    this._lists = [];
    this._detachSplit();
  }

  // --- the split --------------------------------------------------------------

  /**
   * The handle on the line between the file list and the diff under it. The
   * stylesheet shows it only while the list is above the diff; beside it, the
   * list is a bounded column and has nothing to drag.
   * @returns {HTMLElement} The handle.
   * @private
   */
  _createSplit() {
    const handle = el('div', 'review-panel__split');
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'horizontal');
    handle.setAttribute('aria-label', t('Resize the file list'));
    /** @type {number|undefined} Where the drag under way has put the line. */
    let dragged;
    /** @returns {number} The list's share of the height, as it is now. */
    const current = () => {
      if (this._railShare !== undefined) return this._railShare;
      const main = this._mainEl.getBoundingClientRect().height;
      return main > 0 ? this._railEl.getBoundingClientRect().height / main : RAIL_SHARE.min;
    };
    this._detachSplit = attachSplitDrag(handle, {
      box: () => this._mainEl.getBoundingClientRect(),
      axis: 'y',
      draggingClass: 'is-dragging',
      onStart: () => {
        dragged = undefined;
        this.element.classList.add('is-resizing');
      },
      onMove: (share) => {
        dragged = this._setRailShare(share);
      },
      onEnd: () => {
        this.element.classList.remove('is-resizing');
        if (dragged !== undefined) this._onRailShareChange?.(dragged);
      },
      onStep: (direction) => this._onRailShareChange?.(this._setRailShare(current() + direction * RAIL_SHARE.step)),
      onReset: () => this._onRailShareChange?.(this._setRailShare(undefined)),
    });
    return handle;
  }

  /**
   * Put the line between the list and the diff under it where it goes.
   * @param {number|undefined} share - The list's share of the height; undefined
   *   for as tall as it needs, up to the stylesheet's cap.
   * @returns {number|undefined} The share as it was held to its bounds.
   * @private
   */
  _setRailShare(share) {
    const held = typeof share === 'number' && Number.isFinite(share)
      ? Math.round(Math.max(RAIL_SHARE.min, Math.min(RAIL_SHARE.max, share)) * 1000) / 1000
      : undefined;
    this._railShare = held;
    if (held === undefined) {
      this.element.style.removeProperty('--review-rail-share');
      delete this.element.dataset.railShare;
    } else {
      this.element.style.setProperty('--review-rail-share', `${held * 100}%`);
      this.element.dataset.railShare = '';
    }
    return held;
  }

  // --- the manifest ---------------------------------------------------------

  /**
   * @returns {ReviewFile[]} Every file under review, in the order shown.
   * @private
   */
  _files() {
    return this._index.files;
  }

  /** @private */
  _indexFiles() {
    /** @type {ReviewFile[]} */
    const files = [];
    const byKey = new Map();
    (this._manifest?.groups || []).forEach((group, g) => {
      (group.files || []).forEach((file, row) => {
        const key = fileKey(file.repo, file.path);
        if (!byKey.has(key)) byKey.set(key, { file, at: files.length, group: g, row });
        files.push(file);
      });
    });
    this._index = { files, byKey };
  }

  /**
   * @param {string|null} key - A file's address.
   * @returns {ReviewFile|null} That file, or null.
   * @private
   */
  _fileFor(key) {
    return key === null ? null : this._index.byKey.get(key)?.file || null;
  }

  /** @private */
  _renderScope() {
    const files = this._files();
    const added = files.reduce((total, file) => total + (file.added || 0), 0);
    const removed = files.reduce((total, file) => total + (file.removed || 0), 0);
    // A manifest's own words, '' among them — its host's control may already
    // say what is compared — else the panel's.
    /** @type {string[]} */
    const parts = [this._manifest && typeof this._manifest.scope === 'string' ? this._manifest.scope : this._scopeLabel];
    if (this._manifest) {
      // "so far" is the whole difference between a count and a claim. A review
      // that could not reach everything knows a floor, not a total.
      parts.push(t('{count, plural, one {{count} file} other {{count} files}}{partial, select, yes { so far} other {}}',
        { count: files.length, partial: this._manifest.complete ? 'no' : 'yes' }));
      if (added > 0 || removed > 0) parts.push(`+${formatNumber(added)} −${formatNumber(removed)}`);
    }
    this._scopeTextEl.textContent = parts.filter(Boolean).join(' · ');
  }

  /** @private */
  _renderWarnings() {
    const warnings = this._manifest?.warnings || [];
    this._warningsEl.replaceChildren();
    this._show(this._warningsEl, warnings.length > 0,
      this._errorEl.parentNode === this.element ? this._errorEl : this._mainEl);
    if (warnings.length === 0) return;
    this._warningsEl.append(el('div', 'review-panel__warnings-lead', t('Not everything could be reviewed:')));
    const list = el('ul', 'review-panel__warning-list');
    const messages = this._manifest?.warningMessages || [];
    warnings.forEach((warning, i) => list.append(el('li', '', serverText(messages[i], warning))));
    this._warningsEl.append(list);
  }

  /**
   * The rail: each group's head and note, then its rows.
   *
   * Up to WINDOWED_ABOVE files every row is an element in normal flow. Past
   * that — a commit may carry thousands — each group's rows are a windowed list
   * sharing the rail as their scroller, so only the rows in view are elements
   * while the heads and notes stay in flow above them, at their own heights.
   * The current row is kept once drawn, as the rail's tab stop, and so is one
   * holding focus, so a scroll neither drops focus nor leaves Tab nowhere to land.
   * @private
   */
  _renderRail() {
    const rail = this._railEl;
    for (const list of this._lists) list?.destroy();
    this._lists = [];
    this._rows.clear();
    const windowed = this._files().length > WINDOWED_ABOVE;
    // Measured in place before the rail is emptied, and kept across the swap:
    // an empty rail would clamp the scroll to the top, and the tree moving
    // under a review re-reads it while the reader is part way down.
    this._rowHeight = 0;
    const top = rail.scrollTop;
    if (windowed) this._rowPx();
    rail.replaceChildren();
    for (const group of this._manifest?.groups || []) {
      const block = el('div', 'review-panel__group');
      const head = el('div', 'review-panel__group-head');
      if (group.name) head.append(el('span', 'review-panel__group-name', group.name));
      if (group.detail) head.append(el('span', 'review-panel__group-detail', group.detail));
      if (head.childNodes.length > 0) block.append(head);
      if (group.note) block.append(el('div', 'review-panel__group-note', group.note));

      const files = group.files || [];
      if (!windowed) {
        const rows = el('div', 'review-panel__rows');
        for (const file of files) rows.append(this._buildRow(file));
        block.append(rows);
        this._lists.push(null);
      } else {
        /** @type {import('../../sdk/lib/virtual-list.js').VirtualList<ReviewFile>} */
        const list = createVirtualList({
          scroller: rail,
          spacerClass: 'review-panel__rows',
          rowHeight: () => this._rowPx(),
          keyOf: (file) => fileKey(file.repo, file.path),
          build: (file) => this._buildRow(file),
          originOf: () => offsetInScroller(rail, list.spacer),
          retain: (row) => {
            const button = /** @type {HTMLElement|null} */ (row.firstElementChild);
            return button?.dataset.key === this._activeKey || row.contains(document.activeElement);
          },
          afterDraw: () => this._pruneRows(),
        });
        list.setItems(files);
        // Its whole height before anything is read, so the rail's own height is
        // right at the first layout and the restored scroll is not clamped.
        list.spacer.style.height = `${list.offsetOf(files.length)}px`;
        block.append(list.spacer);
        this._lists.push(list);
      }
      rail.append(block);
    }
    rail.scrollTop = top;
    if (!windowed) return;
    for (const list of this._lists) list?.render();
  }

  /**
   * A rail row's height, measured from a row put in the rail for the purpose,
   * or the usual one while the rail is not laid out.
   * @returns {number} The height, in px.
   * @private
   */
  _rowPx() {
    if (this._rowHeight > 0) return this._rowHeight;
    const probe = el('div', 'review-panel__row');
    const button = el('button', 'review-panel__file');
    const address = el('span', 'review-panel__path');
    address.append(el('span', 'review-panel__name change-status-name text-truncate', 'x'));
    button.append(el('span', 'review-panel__code change-status', 'M'), address,
      el('span', 'review-panel__stat', '+1 −1'), el('span', 'review-panel__count', '1'));
    probe.append(button);
    probe.style.visibility = 'hidden';
    this._railEl.append(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    if (height > 0) this._rowHeight = height;
    return height > 0 ? height : remHeight(ROW_REM)();
  }

  /**
   * Forget the rows a windowed list has let go of.
   * @private
   */
  _pruneRows() {
    for (const [key, button] of this._rows) {
      if (!button.isConnected) this._rows.delete(key);
    }
  }

  /**
   * Make sure a file's row is drawn and in view, for a rail that draws only a
   * window of them; one that draws every row has nothing to do.
   * @param {string|null} key - The file's address.
   * @private
   */
  _revealRow(key) {
    const entry = key === null ? undefined : this._index.byKey.get(key);
    const list = entry ? this._lists[entry.group] : null;
    if (!entry || !list) return;
    list.reveal(entry.row);
    // Every group's window moves with the scroll, and the scroll event that
    // would tell them arrives later.
    for (const other of this._lists) other?.render();
  }

  /**
   * One file's row: a real button, naming the file and what happened to it.
   *
   * The rail is a bounded share of the panel and a path is not, so the two halves of one are
   * drawn as two things: the name, which is what the row is read for and is
   * never abbreviated away, and the directory, which qualifies it and gives up
   * its width first. The whole path is on the button's tooltip and in its label,
   * so an elided directory is still there to be read.
   * @param {ReviewFile} file - The file.
   * @returns {HTMLElement} The row.
   * @private
   */
  _buildRow(file) {
    const row = el('div', 'review-panel__row');
    const button = el('button', 'review-panel__file');
    /** @type {HTMLButtonElement} */ (button).type = 'button';
    button.dataset.key = fileKey(file.repo, file.path);
    // Allow-listed: the tone comes from a host, and the palette is the
    // pattern's to name. The row carries it for whoever reads the row; the code
    // and the name below carry it for their colour.
    const tone = TONES.has(file.tone || '') ? /** @type {string} */ (file.tone) : '';
    if (tone) button.dataset.tone = tone;
    button.tabIndex = -1;
    button.title = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    // The same right-click menu as every other surface naming a file, so a row
    // that is not the one being read is still a row you can act on.
    if (file.filePath) button.dataset.filePath = file.filePath;
    // The status letter and the name are the app's change-status pair, which the
    // Git pin's Changes list draws too, so a file reads the same in both.
    const cut = file.path.lastIndexOf('/');
    const code = el('span', 'review-panel__code change-status', (file.code || '').trim());
    const name = el('span', 'review-panel__name change-status-name text-truncate', file.path.slice(cut + 1));
    if (tone) {
      code.dataset.tone = tone;
      name.dataset.tone = tone;
    }
    if (!code.textContent) code.hidden = true;
    button.append(code);
    const address = el('span', 'review-panel__path');
    address.append(name);
    if (cut > 0) address.append(el('span', 'review-panel__dir text-truncate', file.path.slice(0, cut)));
    button.append(address);
    const added = file.added || 0;
    const removed = file.removed || 0;
    if (added > 0 || removed > 0) {
      button.append(el('span', 'review-panel__stat', `+${formatNumber(added)} −${formatNumber(removed)}`));
    }
    button.append(el('span', 'review-panel__count', ''));
    button.addEventListener('click', () => this._select(fileKey(file.repo, file.path), true));
    row.append(button);
    this._markRow(button, button.dataset.key === this._activeKey);
    this._labelRow(button, file);
    // The first file of a key is its row, as the index has it; a row a window
    // let go of is replaced by the one drawn for it now.
    if (!this._rows.get(button.dataset.key)?.isConnected) this._rows.set(button.dataset.key, button);
    return row;
  }

  /**
   * @param {HTMLElement} button - A row's button.
   * @param {boolean} current - Whether it is the file being read.
   * @private
   */
  _markRow(button, current) {
    if (current) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
    button.tabIndex = current ? 0 : -1;
  }

  /**
   * What a row says aloud: its status, its whole path, where it came from if it
   * moved, the group it is in — so two files of the same name in two
   * repositories are not one row read twice — and how many comments are waiting
   * on it.
   * @param {HTMLElement} button - The row's button.
   * @param {ReviewFile} file - The file.
   * @private
   */
  _labelRow(button, file) {
    const count = this._commentsFor(file).length;
    button.setAttribute('aria-label', t('{named, select, yes {{status}} other {Changed}}, {path}'
      + '{moved, select, yes {, from {oldPath}} other {}}{grouped, select, yes {, in {repo}} other {}}'
      + '{count, plural, =0 {} one {, {count} comment} other {, {count} comments}}', {
      named: file.status ? 'yes' : 'no',
      status: file.status || '',
      path: file.path,
      moved: file.oldPath ? 'yes' : 'no',
      oldPath: file.oldPath || '',
      grouped: file.repo ? 'yes' : 'no',
      repo: file.repo || '',
      count,
    }));
    const badge = /** @type {HTMLElement|null} */ (button.querySelector('.review-panel__count'));
    if (badge) {
      badge.textContent = count > 0 ? formatNumber(count) : '';
      badge.title = count > 0 ? t('{count, plural, one {# note on this file} other {# notes on this file}}', { count }) : '';
    }
  }

  /**
   * The row for one file, when it is drawn. Looked up by key rather than by
   * selecting on one: a key holds a path, and a path holds whatever the user
   * called it.
   * @param {string|null} key - The file's address.
   * @returns {HTMLElement|null} Its button, or null.
   * @private
   */
  _rowButton(key) {
    if (key === null) return null;
    const button = this._rows.get(key);
    return button?.isConnected ? button : null;
  }

  /**
   * Relabel the rows that are drawn; one drawn later is labelled as it is built.
   * @private
   */
  _updateCounts() {
    for (const [key, button] of this._rows) {
      const file = this._fileFor(key);
      if (file && button.isConnected) this._labelRow(button, file);
    }
  }

  // --- selection ------------------------------------------------------------

  /**
   * Read this file. Always reloads: the panel holds a patch only for as long as
   * the manifest it came with, so a selection landing back on a file already
   * read is served from that, and a refresh is not.
   * @param {string|null} key - The file's address, or null for none.
   * @param {boolean} focus - Whether to move focus to its row.
   * @private
   */
  _select(key, focus) {
    if (key === this._activeKey && this._patches.has(String(key))) {
      if (focus) this._focusRow(key);
      return;
    }
    this._closeEditor();
    const previous = this._rowButton(this._activeKey);
    this._activeKey = key;
    if (previous) this._markRow(previous, false);
    const current = this._rowButton(key);
    if (current) this._markRow(current, true);
    if (focus) this._focusRow(key);
    this._loadActive();
  }

  /**
   * @param {string|null} key - A file's address.
   * @private
   */
  _focusRow(key) {
    this._revealRow(key);
    this._rowButton(key)?.focus();
  }

  /** @private */
  _loadActive() {
    this.cancel();
    const generation = ++this._generation;

    const file = this._fileFor(this._activeKey);
    if (!file) {
      this._diffEl.replaceChildren(el('div', 'review-panel__placeholder',
        this._manifest ? t('Nothing changed.') : ''));
      return;
    }

    const viewer = this._mountDiff(file);
    // How much of the file around each change to ask git for. The viewer is asked
    // rather than the preference, because a viewer the reader has set for
    // themselves is not following the preference any more.
    const contextLines = viewer.contextLines;
    if (contextLines !== this._contextLines) {
      this._contextLines = contextLines;
      this._patches.clear();
    }

    const key = fileKey(file.repo, file.path);
    const cached = this._patches.get(key);
    if (cached) {
      this._showPatch(file, cached);
      return;
    }

    // A quiet re-read leaves the diff on screen until the new one is in, and
    // leaves it alone if it is the same.
    const quiet = this._quietKey === key ? this._quietPatch : null;
    this._quietKey = null;
    this._quietPatch = null;
    if (!quiet) viewer.setLoading();
    const request = new AbortController();
    this._request = request;
    void Promise.resolve(this._loadPatch(file, { signal: request.signal, contextLines })).then((patch) => {
      if (generation !== this._generation) return;
      this._patches.set(key, patch);
      if (quiet && JSON.stringify(quiet) === JSON.stringify(patch)) {
        this._renderAnnotations();
        return;
      }
      this._showPatch(file, patch);
    }).catch((error) => {
      if (generation !== this._generation || request.signal.aborted) return;
      this._mountDiff(file).setError(error);
    });
  }

  /**
   * The diff area, headed by the file it is showing, its controls, and — where
   * there is somewhere to put one — a way to comment on the file rather than a
   * line of it, which is all a binary or conflicted file can offer.
   *
   * The controls live here rather than on the rail row because the rail has no
   * room for them: hover-revealed or not, they hold their width in every row,
   * and in a rail capped at 22rem it is the file's name that pays for them.
   * @param {ReviewFile} file - The file being read.
   * @returns {any} The viewer, mounted and empty.
   * @private
   */
  _mountDiff(file) {
    const canComment = this._canComment();
    if (!this._viewer) this._viewer = createDiffViewer({ readOnly: !canComment, blame: Boolean(this._loadBlame) });
    const viewer = this._viewer;
    viewer.readOnly = !canComment;
    // The head is built once per file — its controls are the host's, and cost a
    // build — and the viewer stays in the document while it is swapped: putting
    // the viewer back would have it measure itself and start over.
    const previous = this._head;
    if (!previous || previous.file !== file || previous.canComment !== canComment) {
      this._head = { file, canComment, el: this._buildHead(file, canComment) };
    }
    const head = /** @type {{el: HTMLElement}} */ (this._head).el;
    if (viewer.parentNode !== this._diffEl) {
      this._diffEl.replaceChildren(head, viewer);
    } else if (head.parentNode !== this._diffEl) {
      if (previous?.el.parentNode === this._diffEl) previous.el.replaceWith(head);
      else this._diffEl.insertBefore(head, viewer);
    }
    return viewer;
  }

  /**
   * @param {ReviewFile} file - The file being read.
   * @param {boolean} canComment - Whether there is anywhere to keep a comment.
   * @returns {HTMLElement} The head above its diff.
   * @private
   */
  _buildHead(file, canComment) {
    const path = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    const shown = file.repo ? `${file.repo}/${path}` : path;
    const head = el('div', 'review-panel__diff-head');
    // One line, as the rail lays a path out: the directory gives up its width
    // to an ellipsis before the name loses a character, and the whole path is
    // the tooltip. Wrapped, it would break at whatever character the edge fell on.
    const cut = shown.lastIndexOf('/') + 1;
    const pathEl = el('span', 'review-panel__diff-path');
    pathEl.title = shown;
    if (cut) pathEl.append(el('span', 'review-panel__diff-dir text-truncate', shown.slice(0, cut)));
    pathEl.append(el('span', 'review-panel__diff-name text-truncate', shown.slice(cut)));
    head.append(pathEl);
    const actions = file.actions?.();
    if (actions) head.append(actions);
    if (canComment) {
      const whole = el('button', 'review-panel__file-comment btn btn-xs btn-neutral', t('Note on this file'));
      /** @type {HTMLButtonElement} */ (whole).type = 'button';
      whole.addEventListener('click', () => this._openEditor({
        group: file.repo,
        path: file.path,
        oldPath: file.oldPath,
        side: 'file',
        lines: [],
        revision: this._patches.get(fileKey(file.repo, file.path))?.revision || '',
      }));
      head.append(whole);
    }
    return head;
  }

  /**
   * @param {ReviewFile} file - The file it belongs to.
   * @param {any} patch - Its patch.
   * @private
   */
  _showPatch(file, patch) {
    const viewer = this._mountDiff(file);
    // The patch and its comments in one render: a diff is drawn once per change.
    viewer.setPatch(patch, this._annotationsFor(file));
    this._placeEditor();
    if (viewer.blameOn) this._blameActive();
  }

  /**
   * Read the blame of the file shown and hand it to its viewer; an answer for a
   * file the reader has left since is dropped, and a failure leaves the gutter
   * blank.
   * @private
   */
  _blameActive() {
    this._blameRequest?.abort();
    this._blameRequest = null;
    const file = this._fileFor(this._activeKey);
    const viewer = /** @type {any} */ (this._diffEl.querySelector('diff-viewer'));
    if (!file || !viewer || !this._loadBlame) return;
    const asked = ++this._blameAsks;
    const key = this._activeKey;
    const request = new AbortController();
    this._blameRequest = request;
    void Promise.resolve(this._loadBlame(file, { signal: request.signal })).then((blame) => {
      if (asked === this._blameAsks && key === this._activeKey) viewer.setBlame(blame);
    }, () => {
      if (asked === this._blameAsks && key === this._activeKey) viewer.setBlame(null);
    });
  }

  // --- the keyboard ---------------------------------------------------------

  /**
   * Up/Down walk the files, Home/End reach the ends. Left and Right are left
   * alone on purpose: they change pins, and a rail that swallowed them would
   * trap the reader in this one.
   * @param {KeyboardEvent} event - The key.
   * @private
   */
  _onRailKey(event) {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const files = this._files();
    if (files.length === 0) return;
    const at = this._activeKey === null ? -1 : this._index.byKey.get(this._activeKey)?.at ?? -1;
    let next = at;
    if (event.key === 'ArrowDown') next = Math.min(files.length - 1, at + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, at - 1);
    else if (event.key === 'Home') next = 0;
    else next = files.length - 1;
    if (next === at && at >= 0) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    const file = files[next];
    if (file) this._select(fileKey(file.repo, file.path), true);
  }

  // --- comments -------------------------------------------------------------

  /**
   * @returns {any[]} The comments on the thread being read, whatever scope they
   *   were written in.
   * @private
   */
  _comments() {
    return this._commentIndex().comments;
  }

  /**
   * The draft's comments, and those written in this scope by file. Kept until
   * the draft or the manifest changes — the host says when the draft does — so a
   * rail of rows and a diff of annotations read it once, not once each.
   * @returns {{comments: any[], byFile: Map<string, any[]>}} The index.
   * @private
   */
  _commentIndex() {
    if (this._commentCache) return this._commentCache;
    /** @type {any[]} */
    const comments = this._review?.draft()?.comments || [];
    /** @type {Map<string, any[]>} */
    const byFile = new Map();
    for (const comment of comments) {
      if (!this._inScope(comment)) continue;
      const key = fileKey(comment.group, comment.path);
      const list = byFile.get(key);
      if (list) list.push(comment);
      else byFile.set(key, [comment]);
    }
    const index = { comments, byFile };
    // A host that cannot say when its draft changes is read afresh every time.
    if (typeof this._review?.onChange === 'function') this._commentCache = index;
    return index;
  }

  /**
   * @returns {string} The scope a comment written now is written in.
   * @private
   */
  _scopeKey() {
    return this._manifest?.scopeKey || '';
  }

  /**
   * @param {any} comment - A comment.
   * @returns {boolean} Whether it was written in the scope on screen.
   * @private
   */
  _inScope(comment) {
    return (comment.scope || '') === this._scopeKey();
  }

  /**
   * Whether there is anywhere to keep a comment. A board with no conversation is
   * not a review with no comments: offering somewhere to write that quietly
   * discards is the one outcome worth going out of the way to prevent.
   * @returns {boolean} True when comments can be written.
   * @private
   */
  _canComment() {
    return Boolean(this._review) && this._review.draft() !== null;
  }

  /**
   * @param {ReviewFile} file - The file.
   * @returns {any[]} Its comments.
   * @private
   */
  _commentsFor(file) {
    return this._commentIndex().byFile.get(fileKey(file.repo, file.path)) || [];
  }

  /** @private */
  _renderAnnotations() {
    /** @type {any} */
    const viewer = this._diffEl.querySelector('diff-viewer');
    const file = this._fileFor(this._activeKey);
    if (!viewer || !file) return;
    viewer.setAnnotations(this._annotationsFor(file));
    this._placeEditor();
  }

  /**
   * @param {ReviewFile} file - The file.
   * @returns {any[]} Its comments, as the viewer draws them.
   * @private
   */
  _annotationsFor(file) {
    return this._commentsFor(file).map((comment) => ({
      id: comment.id,
      side: comment.side,
      startLine: comment.startLine,
      endLine: comment.endLine,
      lineText: comment.lineText,
      body: comment.body,
      revision: comment.revision,
    }));
  }

  /**
   * @param {any} detail - The renderer's `diff-comment-request`.
   * @private
   */
  _onCommentRequest(detail) {
    const file = this._fileFor(this._activeKey);
    if (!file || !detail) return;
    this._openEditor({
      group: file.repo,
      path: file.path,
      oldPath: file.oldPath,
      side: detail.side,
      startLine: detail.startLine,
      endLine: detail.endLine,
      lines: Array.isArray(detail.lines) ? detail.lines : [],
      revision: detail.revision || '',
    });
  }

  /**
   * @param {string} id - The comment to edit.
   * @private
   */
  _onAnnotationEdit(id) {
    const comment = this._comments().find((c) => c.id === id);
    if (!comment) return;
    this._openEditor({
      id: comment.id,
      group: comment.group,
      path: comment.path,
      oldPath: comment.oldPath,
      side: comment.side,
      startLine: comment.startLine,
      endLine: comment.endLine,
      lines: comment.lineText || [],
      revision: comment.revision || '',
      body: comment.body,
    });
  }

  /**
   * @param {string} id - The comment to delete.
   * @returns {Promise<void>} Resolved once the rest are written back.
   * @private
   */
  async _deleteComment(id) {
    const rest = this._comments().filter((comment) => comment.id !== id);
    if (rest.length === this._comments().length) return;
    if (this._editor?.anchor.id === id) this._closeEditor();
    try {
      await this._review.save({ comments: rest });
    } catch (error) {
      this._footerError = t("Couldn't delete that note. {error}", { error: reason(error) });
      this._renderFooter();
    }
  }

  /**
   * What a comment being written is about, said the way the anchor that opened
   * it says it.
   * @param {any} anchor - The comment's address.
   * @returns {string} The label.
   * @private
   */
  _editorLabel(anchor) {
    const path = anchor.path.length > LABEL_PATH_MAX ? `…${anchor.path.slice(-LABEL_PATH_MAX)}` : anchor.path;
    if (anchor.side === 'file') return t('Note for the agent on {path}', { path });
    const params = { side: anchor.side, start: anchor.startLine, end: anchor.endLine, path };
    return anchor.endLine > anchor.startLine
      ? t('Note for the agent on {side, select, old {old lines {start} to {end}} other {new lines {start} to {end}}} in {path}', params)
      : t('Note for the agent on {side, select, old {old line {start}} other {new line {start}}} in {path}', params);
  }

  /**
   * @param {any} anchor - Where the comment hangs, and what it quotes.
   * @private
   */
  _openEditor(anchor) {
    this._closeEditor();
    const box = el('div', 'review-panel__editor');
    const id = `review-comment-${Math.random().toString(36).slice(2, 8)}`;
    const label = el('label', 'review-panel__editor-label', this._editorLabel(anchor));
    /** @type {HTMLLabelElement} */ (label).htmlFor = id;
    const textarea = document.createElement('textarea');
    textarea.className = 'review-panel__editor-text field-input field-input-sm';
    textarea.id = id;
    textarea.rows = 3;
    textarea.value = typeof anchor.body === 'string' ? anchor.body : '';
    const error = el('div', 'review-panel__editor-error');
    error.hidden = true;
    const actions = el('div', 'review-panel__editor-actions');
    // Neither is sent: a note joins the ones waiting above the message box,
    // and goes with the next message.
    const save = el('button', 'review-panel__save btn btn-xs btn-primary', anchor.id ? t('Save note') : t('Add note'));
    /** @type {HTMLButtonElement} */ (save).type = 'button';
    const cancel = el('button', 'review-panel__cancel btn btn-xs btn-neutral', t('Cancel'));
    /** @type {HTMLButtonElement} */ (cancel).type = 'button';
    actions.append(save, cancel);
    box.append(label, textarea, error, actions);

    save.addEventListener('click', () => { void this._saveEditor(); });
    cancel.addEventListener('click', () => this._cancelEditor());
    box.addEventListener('keydown', (event) => {
      if (/** @type {KeyboardEvent} */ (event).key !== 'Escape') return;
      event.preventDefault();
      this._cancelEditor();
    });

    this._editor = { box, textarea, error, anchor };
    this._placeEditor();
    textarea.focus();
  }

  /**
   * Put the editor where it belongs. The renderer rebuilds itself whenever it is
   * given anything, and a long diff draws only the lines in view, so the editor
   * is a node this panel holds and the viewer hangs (`setAttachment`) rather
   * than markup inside the diff — which is also what keeps half-written words on
   * screen when a save is refused, or the reader scrolls away and back.
   * @private
   */
  _placeEditor() {
    const editor = this._editor;
    if (!editor) return;
    /** @type {any} */
    const viewer = this._diffEl.querySelector('diff-viewer');
    if (!viewer) {
      this._diffEl.append(editor.box);
      return;
    }
    const anchor = editor.anchor;
    viewer.setAttachment(editor.box, anchor.side === 'file'
      ? { side: 'file' }
      : { side: anchor.side, line: anchor.endLine });
  }

  /** @private */
  _cancelEditor() {
    const anchor = this._editor?.anchor;
    this._closeEditor();
    if (!anchor || anchor.side === 'file') return;
    /** @type {HTMLElement|null} */
    const button = this._diffEl.querySelector(
      `.diff-comment-btn[data-side="${anchor.side}"][data-line="${anchor.endLine}"]`);
    button?.focus();
  }

  /** @private */
  _closeEditor() {
    if (!this._editor) return;
    this._editor.box.remove();
    this._editor = null;
    /** @type {any} */ (this._diffEl.querySelector('diff-viewer'))?.setAttachment(null);
  }

  /**
   * @returns {Promise<void>} Resolved once the draft is written, or the refusal shown.
   * @private
   */
  async _saveEditor() {
    const editor = this._editor;
    if (!editor) return;
    const body = editor.textarea.value.trim();
    if (!body) {
      this._showEditorError(t('Write something first.'));
      return;
    }

    const anchor = editor.anchor;
    const now = Date.now();
    const comments = this._comments();
    /** @type {any} */
    const comment = {
      id: anchor.id || commentId(),
      group: anchor.group,
      path: anchor.path,
      side: anchor.side,
      lineText: anchor.lines || [],
      body,
      revision: anchor.revision || '',
      createdAt: now,
      updatedAt: now,
    };
    if (anchor.oldPath) comment.oldPath = anchor.oldPath;
    // An edit keeps the scope it was written in; a new comment takes the one on
    // screen, with its words as they read now, since `main` will move.
    const existing = comments.find((c) => c.id === comment.id);
    const scope = existing ? existing.scope : this._scopeKey();
    if (scope) {
      comment.scope = scope;
      const label = existing ? existing.scopeLabel : (this._manifest?.commentScope || this._manifest?.scope);
      if (label) comment.scopeLabel = label;
    }
    if (anchor.side !== 'file' && typeof anchor.startLine === 'number') {
      comment.startLine = anchor.startLine;
      comment.endLine = anchor.endLine ?? anchor.startLine;
    }

    const at = comments.findIndex((existing) => existing.id === comment.id);
    const next = comments.slice();
    if (at >= 0) {
      comment.createdAt = comments[at].createdAt;
      next[at] = comment;
    } else {
      next.push(comment);
    }

    try {
      await this._review.save({ comments: next });
      this._closeEditor();
    } catch (error) {
      // The words are the user's own and are still in the box, which is the
      // whole reason the save refuses rather than trimming to fit.
      this._showEditorError(t("Couldn't save that note. {error}", { error: reason(error) }));
    }
  }

  /**
   * @param {string} text - What went wrong.
   * @private
   */
  _showEditorError(text) {
    if (!this._editor) return;
    this._editor.error.textContent = text;
    this._editor.error.hidden = false;
  }

  // --- the draft ------------------------------------------------------------

  /** @private */
  _onDraftChange() {
    this._commentCache = null;
    this._updateCounts();
    this._renderAnnotations();
    this._renderFooter();
  }

  /**
   * @param {string} className - Its class.
   * @param {string} text - What it says.
   * @param {() => void} onClick - What it does.
   * @returns {HTMLButtonElement} A footer button.
   * @private
   */
  _footerButton(className, text, onClick) {
    const button = /** @type {HTMLButtonElement} */ (el('button', `${className} btn btn-xs`, text));
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  /**
   * The comments not written in the comparison on screen, by the comparison
   * they were, in the order first written.
   * @param {any[]} comments - The draft's comments.
   * @returns {{key: string, label: string, count: number}[]} Each comparison, its words, and how many.
   * @private
   */
  _elsewhere(comments) {
    /** @type {Map<string, {key: string, label: string, count: number}>} */
    const groups = new Map();
    for (const comment of comments) {
      if (this._inScope(comment)) continue;
      const key = comment.scope || '';
      const group = groups.get(key);
      if (group) group.count++;
      else groups.set(key, { key, label: comment.scopeLabel || (key ? key : this._scopeLabel) || key, count: 1 });
    }
    return [...groups.values()];
  }

  /**
   * The footer, always there while there is somewhere to keep a note: with
   * none yet, how to write one; with some, how many and where they wait —
   * above the message box, which is where they are listed, removed and sent —
   * and which other comparisons hold some of them, each a link to it where the
   * host can show it.
   * @private
   */
  _renderFooter() {
    this._footerEl.replaceChildren();
    this._show(this._footerEl, true, null);

    if (!this._canComment()) {
      this._footerEl.append(el('span', 'review-panel__footer-note',
        t('No conversation open, so there is nowhere to put a note.')));
      return;
    }

    const owner = typeof this._review?.owner === 'function' ? String(this._review.owner() || '') : '';
    const comments = this._comments();
    if (comments.length === 0) {
      this._footerError = '';
      this._footerEl.append(el('span', 'review-panel__footer-note',
        t('Notes for the agent: hover a line and click +, or use Note on this file. They go with your next message.')));
      if (owner) {
        this._footerEl.append(el('span', 'review-panel__footer-note review-panel__footer-kept',
          t('Notes are kept with “{name}” until they are sent.', { name: owner })));
      }
      return;
    }

    // Every note goes out together, so the count is all of them; the ones
    // written in another comparison are listed by it, since they are not on
    // screen here.
    const count = el('span', 'review-panel__draft-count',
      t('{count, plural, one {# note for the agent, waiting above the message box} other {# notes for the agent, waiting above the message box}}',
        { count: comments.length }));
    if (owner) count.title = t('They go with your next message in “{name}”.', { name: owner });
    this._footerEl.append(count);
    const elsewhere = this._elsewhere(comments);
    if (elsewhere.length) {
      const list = el('span', 'review-panel__elsewhere');
      list.append(el('span', 'review-panel__elsewhere-lead', t('Also in:')));
      for (const group of elsewhere) {
        const words = t('{label} ({count})', { label: group.label, count: formatNumber(group.count) });
        if (this._showScope) {
          const show = this._showScope;
          const link = this._footerButton('review-panel__elsewhere-link btn-ghost', words, () => show(group.key, group.label));
          link.title = t('Show the notes written in {label}', { label: group.label });
          list.append(link);
        } else {
          list.append(el('span', 'review-panel__elsewhere-item', words));
        }
      }
      this._footerEl.append(list);
    }
    if (this._footerError) {
      this._footerEl.append(el('div', 'review-panel__footer-error', this._footerError));
    }
  }
}

/**
 * A review panel, ready to be given a manifest.
 * @param {object} options - How the panel behaves.
 * @param {string} options.scopeLabel - What is being compared, in words.
 * @param {(file: ReviewFile, options: {signal: AbortSignal}) => Promise<import('../lib/diff-types.js').FileDiff>} options.loadPatch -
 *   One file's patch, on demand.
 * @param {any} options.review - Where the comments live, as `services.review`.
 * @param {(file: ReviewFile, options: {signal: AbortSignal}) => Promise<any>} [options.loadBlame] - One file's
 *   blame, on demand; given, the diff offers a blame gutter.
 * @param {(scopeKey: string, label: string) => void} [options.showScope] - Show the
 *   comparison some comments were written in; given, the footer links to each.
 * @param {number} [options.railShare] - The file list's share of the height
 *   while it is above the diff, where the reader last left it.
 * @param {(share: number|undefined) => void} [options.onRailShareChange] - The
 *   reader moved that line, or put it back (undefined), for the host to keep.
 * @returns {ReviewPanel} The panel. Append its `element`, feed it `setManifest`,
 *   and call `destroy` when the host goes away.
 */
export function createReviewPanel(options) {
  return new ReviewPanel(options);
}
