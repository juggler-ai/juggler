//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Where text the app offers the user (a help link's prompt, a "Try it"
 * command) may be put in a message box. Every path that drafts goes through
 * {@link draftInto}: `services.app.draft` in a window with columns, the same
 * call made from a detached board, and the window that takes a board's draft.
 *
 * An offered draft lands only in an empty box on a thread with no turn
 * running. Two things go wrong otherwise. Text mixed into a message the user
 * is half-way through writing is theirs to pick back out. And a message sent
 * to a thread that is running does not start a turn of its own: it is queued
 * into the running one (`MessageThread.sendWillQueue`), so `/compact`
 * would steer a loop rather than run. A refusal says which it was, so the
 * surface can offer something else: a new conversation, or a copy.
 * @module services/composer-draft
 */

import { normalizeDraft } from '../utils/attachments.js';

/**
 * Why a draft did not land: a turn is running on the thread, the box already
 * has something in it, or there is no box for the thread on screen.
 * @typedef {'busy'|'not-empty'|'no-box'} DraftRefusal
 */

/**
 * A thread's message box, as a draft sees it.
 * @typedef {object} DraftBox
 * @property {() => boolean} isEmpty - Nothing in it: no text, attachments or files.
 * @property {(text: string) => void} put - Put text in it and show where it went. Never sends.
 */

/**
 * Put text in a thread's box, unless the thread is running or the box is not
 * empty.
 * @param {any} thread - The thread (a MessageThread, or anything with `sendWillQueue`).
 * @param {string} text - What to put there.
 * @param {DraftBox|null} box - The thread's box, or null when there is none.
 * @returns {DraftRefusal|null} Why it was not put there, or null when it was.
 */
export function draftInto(thread, text, box) {
  if (thread?.sendWillQueue === true) return 'busy';
  if (!box) return 'no-box';
  if (!box.isEmpty()) return 'not-empty';
  box.put(text);
  return null;
}

/**
 * Whether a thread's saved draft is empty: all a window without the box (a
 * detached board) can know of what is typed in it. It trails the typing by a
 * moment; the window with the box checks again before putting anything in.
 * @param {any} thread - The thread.
 * @returns {boolean} True when nothing is saved for its box.
 */
export function savedDraftIsEmpty(thread) {
  const draft = normalizeDraft(thread?.draft);
  return !draft.text.trim() && draft.attachments.length === 0 && draft.textFiles.length === 0;
}

/**
 * Open a new, empty conversation, show it and put the text in its box: where
 * a draft goes when the thread being read is busy or has something typed.
 * @param {any} session - The session to open it in.
 * @param {string} text - What to put in its box.
 * @param {object} view - The window's half.
 * @param {(session: any, conversationId: string) => Promise<boolean>} view.showConversation - Bring it forward.
 * @param {(thread: any) => DraftBox|null} view.composerFor - A thread's box.
 * @param {string} workspaceId - The workspace to open it in, '' for the project's own tree.
 * @returns {Promise<DraftRefusal|null>} Why it was not put there, or null when it was.
 */
export async function draftInNewConversation(session, text, view, workspaceId) {
  if (!session?.createConversation) return 'no-box';
  let id;
  try {
    id = await session.createConversation('', { activate: true, origin: 'pin', workspaceId });
  } catch (err) {
    console.error('[Draft] Could not open a conversation for a draft:', err);
    return 'no-box';
  }
  if (!id || !(await view.showConversation(session, id))) return 'no-box';
  const root = session.getConversation?.(id)?.rootMessageThread;
  return root ? draftInto(root, text, view.composerFor(root)) : 'no-box';
}
