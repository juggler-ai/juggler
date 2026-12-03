//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Compaction utilities shared by the /compact plugin and the auto-compact
 * observer.
 */

import {
  createUserMessage
} from '../../sdk/lib/message.js';

/**
 * @typedef {import('../../sdk/lib/message.js').Message} Message
 * @typedef {import('../model/message-thread.js').MessageThread} MessageThread
 */

/**
 * The Go worker owns the canonical summarization prompt and ships it to the
 * browser in the "ready" bootstrap (setBootstrapSummarizationPrompt). Until that
 * arrives — and for callers running outside a connected worker, e.g. extensions
 * in the engine realm — defaultSummarizationPrompt() returns the byte-identical
 * fallback below. A Go parity test asserts the fallback matches the Go constant,
 * so the two can never drift.
 * @type {string|null}
 */
let bootstrapSummarizationPrompt = null;

/**
 * Record the worker-owned summarization prompt received in the "ready"
 * bootstrap. Idempotent; the value is a server-wide constant.
 * @param {string} prompt - Prompt text from the worker
 */
export function setBootstrapSummarizationPrompt(prompt) {
  if (typeof prompt === 'string' && prompt.length > 0) {
    bootstrapSummarizationPrompt = prompt;
  }
}

/**
 * Default summarization prompt used by the compact commands. Prefers the
 * worker-provided text (Go is authoritative); falls back to the baked-in copy.
 * @returns {string} Summarization prompt text
 */
export function defaultSummarizationPrompt() {
  if (bootstrapSummarizationPrompt !== null) {
    return bootstrapSummarizationPrompt;
  }
  return `You are creating a handoff summary of the conversation so far. Another instance of yourself will use ONLY this summary (plus the most recent messages) to continue the work seamlessly, so completeness matters more than brevity — never drop information you cannot reconstruct later.

First, in <analysis> tags, walk the conversation chronologically: note each user request, each significant action you took, every error hit and how it was resolved, and what is in flight right now. This is your scratchpad: it is stripped from the stored summary, so anything that matters must be repeated in the sections below.

Then write the summary with these sections:

1. Intent & explicit requests — the user's goals and EVERY explicit instruction or constraint. Do not summarize these away.
2. Files modified — each path, what changed, and why. Include key signatures, identifiers, and snippets verbatim where they matter.
3. Key technical decisions — what was decided and the reasoning, so the choice isn't relitigated.
4. Findings, errors & fixes — what was established or ruled out, and problems encountered with their resolutions.
5. Current state — what is done, what is in progress right now.
6. Next step — the immediate next action, which must follow directly from the most recent work above. If continuing an interrupted task, quote the relevant request verbatim. Do not introduce new direction the user didn't ask for.
7. Open issues — anything unresolved or uncertain.

Preserve exactly, where present:
- the user's requests and constraints, quoted in their own words, the original task first; shorten only long pasted material
- file paths, identifiers and numbers, telling apart names that are easily confused
- findings, with the evidence for each
- what has already been investigated, tried or ruled out, so it isn't repeated
- which files hold recorded findings, plans or notes

Be precise and technical within each section; compress prose, never facts. State each fact once, in the section it fits best, and leave out detail that can be re-read from the files you name. Reply with the <analysis> block followed by sections 1–7 and nothing else: no preamble, no sign-off, no tool call. That reply text is the summary.`;
}

/**
 * Wrap a message that carries image attachments so any summariser reading its
 * `content` sees a short textual stand-in per attachment ("[image: <name>]")
 * instead of trying to re-embed the image bytes. The wrapper is read-only and
 * delegates everything to the underlying item — it NEVER mutates the doc; the
 * stand-in exists only in the value returned to summarisation callers. Messages
 * without attachments are returned unchanged (identity preserved).
 * @param {Message} item - Message (Y.Map-like, with a `get` accessor)
 * @returns {Message} The original item, or a read-only stand-in wrapper
 */
function withAttachmentStandin(item) {
  const att = item?.get?.('attachments');
  if (!Array.isArray(att) || att.length === 0) return item;
  const standin = att
    .map(a => `\n[image: ${(a && (a.filename || a.id)) || 'image'}]`)
    .join('');
  return /** @type {Message} */ (new Proxy(item, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (/** @type {keyof import('../../sdk/lib/message.js').ItemFields} */ key) => {
          const v = target.get(key);
          if (key === 'content') return (typeof v === 'string' ? v : '') + standin;
          return v;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  }));
}

/**
 * Get content messages from a message thread (filtering UI-only types).
 *
 * User messages that carry image attachments are returned as read-only
 * stand-in wrappers whose `content` appends "[image: <filename>]" per
 * attachment — so a summarisation turn built from these messages describes the
 * image by name rather than re-embedding its bytes. The wrapper does not mutate
 * the doc.
 * @param {import('../model/message-thread.js').MessageThread} messageThread - Message thread
 * @returns {Message[]} Content messages
 */
export function getContentMessages(messageThread) {
  if (!messageThread) return [];
  return messageThread.getMessages()
    .filter(m =>
      ['user', 'assistant', 'tool-action', 'thread'].includes(m.get('type') ?? '')
    )
    .map(withAttachmentStandin);
}

/** Track pending compactions to prevent duplicates */
const pendingCompactions = new Set();

/**
 * Check if a compaction is already in progress
 * @param {string} conversationId - Conversation ID
 * @returns {boolean} True if compaction in progress
 */
export function isCompactionPending(conversationId) {
  return pendingCompactions.has(conversationId);
}

/**
 * Mark compaction as started
 * @param {string} conversationId - Conversation ID
 */
export function startCompaction(conversationId) {
  pendingCompactions.add(conversationId);
}

/**
 * Mark compaction as finished
 * @param {string} conversationId - Conversation ID
 */
export function endCompaction(conversationId) {
  pendingCompactions.delete(conversationId);
}

/**
 * Fold a conversation's history into a summarization sub-thread — the shared
 * entry point behind /compact and /handoff. The fold itself is performed by the
 * worker (the single Go fold, shared with the proactive auto-compaction
 * trigger): this sends the `compact` op and resolves with the worker's result
 * once the fast fold has committed. The worker relocates the conversational
 * history into a new bounded-compaction thread (leaving the leading standing
 * context — agents files, memory, the sticky system prompt — at the parent),
 * summarises it, and merges fold + summary into one undo group.
 *
 * Callers must first settle the conversation (cancelAndSettle), or ask the
 * worker to queue the fold behind the running turn (queueIfBusy), and guard
 * against concurrent compactions (isCompactionPending); the command framework
 * does both for `mutatesConversation` commands, and also closes the undo capture
 * window so the fold starts a fresh group.
 * @param {string} conversationId - Conversation whose worker performs the fold
 * @param {object} [opts]
 * @param {string|null} [opts.threadItemId] - The thread whose history folds
 *   (/compact typed in a sub-thread); absent, the root's
 * @param {boolean} [opts.handoffPromote] - Tag the fold so the browser promotes
 *   its result into a continued tab's parked first message (/handoff)
 * @param {boolean} [opts.keepRecent] - Leave the recent conversation verbatim
 *   (/compact); without it everything after the standing context folds
 * @param {boolean} [opts.queueIfBusy] - With a turn running, queue the fold until
 *   the conversation is at rest instead of refusing it (/compact)
 * @returns {Promise<{ folded: boolean, queued?: boolean, error?: string }>} The
 *   worker's outcome: `folded` is false when there was nothing to fold, or when
 *   the fold was `queued` to run once the turn finishes.
 */
export async function compactConversation(conversationId, { threadItemId = null, handoffPromote = false, keepRecent = false, queueIfBusy = false } = {}) {
  const { default: workerManager } = await import('../services/worker-manager.js');
  return workerManager.compact(conversationId, { threadItemId, handoffPromote, keepRecent, queueIfBusy });
}

/** Guards against a single client double-promoting the same handoff thread. */
const promotingHandoffs = new Set();

/**
 * /handoff completion step: when a summary thread minted by /handoff (tagged
 * `handoffPromote`) has produced its `result`, replace the thread tile with a
 * parked user message carrying that summary — the first message of the new
 * "(continued)" tab. "Parked" is automatic: inserting a user item never starts
 * a turn (only sendMessage / needsStrategyRun do), so the tab waits for the
 * user to press Continue or type a follow-up.
 *
 * Best-effort and idempotent: driven from the items observer, so it fires both
 * when the worker writes the result live and when a reloaded doc hydrates with
 * the result already present. A normal /compact thread carries no
 * `handoffPromote` flag and is never touched.
 * @param {MessageThread} mt - Root message thread of the "(continued)" tab
 * @returns {boolean} True if a thread was promoted this call
 */
export function maybePromoteHandoffThread(mt) {
  try {
    const items = mt?.items;
    if (!items || !items.length) return false;
    for (const item of items) {
      if (item?.get?.('type') !== 'thread') continue;
      if (item.get('handoffPromote') !== true) continue;
      const threadId = item.get('itemId');
      const result = item.get('result');
      // Thread exists but hasn't summarised yet — wait for a later tick.
      if (typeof result !== 'string' || !result.trim()) return false;

      const key = `${mt.conversationId}:${threadId}`;
      if (promotingHandoffs.has(key)) return false;
      promotingHandoffs.add(key);
      try {
        mt.transact(() => {
          const idx = mt.findIndexByItemId(threadId);
          if (idx < 0) return;
          mt.deleteAt(idx);
          const msg = createUserMessage(result);
          // insertItem mints an itemId (via _ensureItemId) so the message is
          // addressable/selectable; reinsert at the thread's old slot (right
          // after the preserved context items).
          mt.insertItem(idx, msg);
        });
      } finally {
        promotingHandoffs.delete(key);
      }

      // The summary is now the continued tab's first user message, so the
      // auto-namer has something to title it from — ask for a derivation to
      // replace the derived "<source> (continued)" name. Non-forced: the server
      // applies it only while the name is still provisional (/handoff marked
      // it so) and auto-naming is enabled, so a user who turned naming off, or
      // who renames the tab first, keeps the name they have. Fires exactly once
      // per handoff — the promotion replaces the thread, so no later tick or
      // reload can reach here again. Dynamic import mirrors compactConversation:
      // this module is loaded by the engine realm too, where worker-manager is
      // not a static dependency.
      void import('../services/worker-manager.js')
        .then(({ default: workerManager }) => {
          workerManager.requestAutoName(mt.conversationId, { force: false });
        })
        .catch(err => console.warn('[handoff] auto-name request skipped:', err));

      return true;
    }
  } catch (err) {
    // Never let a promotion failure break the items observer.
    console.warn('[handoff] promotion skipped:', err);
  }
  return false;
}

