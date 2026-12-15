//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The notes on code waiting above a composer: what the reader wrote against a
 * diff (Git's Compare, a commit in History) for the agent, held as the thread's
 * review draft until the next message goes.
 *
 * The strip is the composer's view of `MessageThread.reviewDraft`, which is the
 * record; nothing here keeps a copy. It shows how many notes there are, lists
 * them on demand (one line each: where, and the note's first line), removes
 * one or all, and sends them. Sending is the composer's ordinary send: the
 * notes are written into the message after whatever was typed
 * ({@link notesForSend}), and leave the draft when `Conversation.sendMessage`
 * clears the box — so a refused send keeps them.
 *
 * A companion of composer.js, like composer-attachments.js: every function
 * takes the composer element first.
 * @module components/composer-notes
 */

import { t } from '../../sdk/lib/i18n.js';
import { createElement } from '../../sdk/lib/html.js';
import { createVirtualList, remHeight } from '../../sdk/lib/virtual-list.js';
import { formatReviewMessage } from '../utils/review-message.js';
import { shellShortcutCommand } from '../services/shell-shortcut.js';
import { showConfirm } from './modal-dialog.js';

/** One listed note's height, in rem: one line, cut to fit. */
const ROW_REM = 1.75;

/**
 * The strip's own state on a composer: the draft watch, whether the list is
 * open, and the list once it has been.
 * @typedef {object} NotesState
 * @property {(() => void)|null} unsubscribe - Stops watching the bound thread's draft.
 * @property {boolean} expanded - Whether the list is shown.
 * @property {import('../../sdk/lib/virtual-list.js').VirtualList<import('../utils/review-draft.js').ReviewComment>|null} list -
 *   The windowed list, built the first time it is shown.
 */

/**
 * @param {any} composer - Composer instance.
 * @returns {NotesState} Its strip's state, made on first use.
 */
function stateOf(composer) {
  if (!composer._notes) composer._notes = { unsubscribe: null, expanded: false, list: null };
  return composer._notes;
}

/**
 * The notes waiting on the composer's thread.
 * @param {any} composer - Composer instance.
 * @returns {import('../utils/review-draft.js').ReviewComment[]} Them, in the order written.
 */
export function pendingNotes(composer) {
  const thread = composer._messageThread;
  if (!thread) return [];
  try {
    return thread.reviewDraft.comments;
  } catch {
    // A sub-thread deleted under the box has no container left to read.
    return [];
  }
}

/**
 * What a send of `typed` carries of the notes: all of them, written out as one
 * block, unless the text is a command — a slash command or a `! cmd` line runs
 * rather than says anything, and notes appended to it would become its
 * arguments.
 * @param {any} composer - Composer instance.
 * @param {string} typed - The message as typed, trimmed.
 * @returns {{text: string, ids: string[]}|null} The block and the notes in it, or null for none.
 */
export function notesForSend(composer, typed) {
  if (/^\/[a-zA-Z]/.test(typed) || shellShortcutCommand(typed) !== null) return null;
  const comments = pendingNotes(composer);
  if (!comments.length) return null;
  return { text: formatReviewMessage({ comments }), ids: comments.map((comment) => comment.id) };
}

/**
 * The message a send dispatches: what was typed, then the notes.
 * @param {string} typed - The prose being sent; may be empty.
 * @param {{text: string}|null} notes - The notes it carries.
 * @returns {string} The message.
 */
export function withNotes(typed, notes) {
  if (!notes) return typed;
  return typed ? `${typed}\n\n${notes.text}` : notes.text;
}

/**
 * Watch the composer's thread's notes, and draw them. Called whenever the box
 * is bound to a thread or put back in the page: a sub-thread's `MessageThread`
 * is a fresh wrapper on every bind, so the watch is taken up again each time.
 * @param {any} composer - Composer instance.
 */
export function bindComposerNotes(composer) {
  const state = stateOf(composer);
  state.unsubscribe?.();
  state.unsubscribe = null;
  const thread = composer._messageThread;
  if (thread && composer.isConnected) {
    try {
      state.unsubscribe = thread.observeReviewDraft(() => renderComposerNotes(composer));
    } catch {
      // A thread torn down under the box: nothing to watch, nothing to show.
    }
  }
  renderComposerNotes(composer);
}

/**
 * Stop watching, for a box leaving the page.
 * @param {any} composer - Composer instance.
 */
export function unbindComposerNotes(composer) {
  const state = stateOf(composer);
  state.unsubscribe?.();
  state.unsubscribe = null;
  state.list?.destroy();
  state.list = null;
}

/**
 * Where a note is, as it reads in the list: the file, and its lines.
 * @param {import('../utils/review-draft.js').ReviewComment} note - The note.
 * @returns {string} `path`, `path:12` or `path:12-14`.
 */
function placeOf(note) {
  const path = note.group ? `${note.group}/${note.path}` : note.path;
  if (note.side === 'file' || note.startLine === undefined) return path;
  const end = note.endLine ?? note.startLine;
  return end > note.startLine ? `${path}:${note.startLine}-${end}` : `${path}:${note.startLine}`;
}

/**
 * One listed note.
 * @param {any} composer - Composer instance.
 * @param {import('../utils/review-draft.js').ReviewComment} note - The note.
 * @returns {HTMLElement} Its row.
 */
function buildRow(composer, note) {
  const row = createElement('div', 'composer-notes__row');
  row.dataset.id = note.id;
  const place = placeOf(note);
  const where = createElement('span', 'composer-notes__where text-truncate', place);
  const first = note.body.split('\n').find((line) => line.trim()) || '';
  const text = createElement('span', 'composer-notes__text text-truncate', first);
  row.title = note.scopeLabel ? `${note.scopeLabel}\n${place}\n\n${note.body}` : `${place}\n\n${note.body}`;
  const remove = /** @type {HTMLButtonElement} */ (createElement('button', 'composer-notes__remove', '\u00d7'));
  remove.type = 'button';
  remove.setAttribute('aria-label', t('Remove the note on {place}', { place }));
  remove.addEventListener('click', () => {
    composer._messageThread?.removeReviewComments([note.id]);
  });
  row.append(where, text, remove);
  return row;
}

/**
 * Ask, then take every note off the thread.
 * @param {any} composer - Composer instance.
 * @param {number} count - How many there are, for the question.
 * @returns {Promise<void>}
 */
async function removeAll(composer, count) {
  const sure = await showConfirm(
    t('{count, plural, one {Remove the note on code? It hasn’t been sent.} other {Remove all # notes on code? They haven’t been sent.}}', { count }),
    t('Remove notes'),
    { confirmText: t('Remove'), danger: true },
  );
  if (!sure) return;
  const ids = pendingNotes(composer).map((note) => note.id);
  composer._messageThread?.removeReviewComments(ids);
}

/**
 * Draw the strip from the thread's draft: hidden with no notes, a line with
 * the count and the three things to do otherwise, and the list under it while
 * it is open. Also refreshes the Send button, which notes alone make live.
 * @param {any} composer - Composer instance.
 */
export function renderComposerNotes(composer) {
  composer._updateSendButtonState?.();
  const strip = /** @type {HTMLElement|null} */ (composer.querySelector('composer-notes'));
  if (!strip) return;
  const state = stateOf(composer);
  const notes = pendingNotes(composer);
  if (!notes.length) {
    state.list?.destroy();
    state.list = null;
    state.expanded = false;
    strip.replaceChildren();
    strip.hidden = true;
    return;
  }
  strip.hidden = false;

  let bar = /** @type {HTMLElement|null} */ (strip.querySelector('.composer-notes__bar'));
  if (!bar) {
    bar = createElement('div', 'composer-notes__bar');
    const toggle = /** @type {HTMLButtonElement} */ (createElement('button', 'composer-notes__toggle btn-ghost'));
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      state.expanded = !state.expanded;
      renderComposerNotes(composer);
    });
    const send = /** @type {HTMLButtonElement} */ (createElement('button', 'composer-notes__send btn btn-xs btn-primary', t('Send notes')));
    send.type = 'button';
    send.title = t('Send the notes now, with anything typed in the message box');
    send.addEventListener('click', () => { void composer.sendMessage(); });
    const clear = /** @type {HTMLButtonElement} */ (createElement('button', 'composer-notes__clear btn btn-xs btn-ghost', t('Remove all')));
    clear.type = 'button';
    clear.addEventListener('click', () => { void removeAll(composer, pendingNotes(composer).length); });
    bar.append(toggle, send, clear);
    strip.replaceChildren(bar);
  }

  const toggle = /** @type {HTMLButtonElement} */ (bar.querySelector('.composer-notes__toggle'));
  toggle.textContent = t('{count, plural, one {# note on code} other {# notes on code}} · sent with your next message',
    { count: notes.length });
  toggle.setAttribute('aria-expanded', String(state.expanded));
  toggle.title = state.expanded ? t('Hide the notes') : t('Show the notes');
  const send = /** @type {HTMLButtonElement} */ (bar.querySelector('.composer-notes__send'));
  send.disabled = Boolean(composer.disabled);

  let scroller = /** @type {HTMLElement|null} */ (strip.querySelector('.composer-notes__list'));
  if (!state.expanded) {
    state.list?.destroy();
    state.list = null;
    scroller?.remove();
    return;
  }
  if (!scroller) {
    scroller = createElement('div', 'composer-notes__list');
    scroller.setAttribute('role', 'list');
    scroller.setAttribute('aria-label', t('Notes on code'));
    strip.append(scroller);
  }
  if (!state.list) {
    /** @type {import('../../sdk/lib/virtual-list.js').VirtualList<import('../utils/review-draft.js').ReviewComment>} */
    const list = createVirtualList({
      scroller,
      rowHeight: remHeight(ROW_REM),
      keyOf: (/** @type {import('../utils/review-draft.js').ReviewComment} */ note) => `${note.id}:${note.updatedAt}`,
      build: (/** @type {import('../utils/review-draft.js').ReviewComment} */ note) => {
        const row = buildRow(composer, note);
        row.setAttribute('role', 'listitem');
        return row;
      },
    });
    scroller.append(list.spacer);
    state.list = list;
  }
  // Short lists take their own height; long ones scroll inside a few rows.
  scroller.style.setProperty('--composer-notes-rows', String(Math.min(notes.length, 6)));
  state.list.setItems(notes);
  state.list.render();
}
