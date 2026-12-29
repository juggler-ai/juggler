//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Attention manager — alerts the user (chime + visual flash) when a conversation
 * needs them while they're not looking at it.
 *
 * Triggers (edges, per conversation), read from the project's activity feed
 * (services/sonic/activity-feed.js), which the server works out from every
 * conversation it runs — so a conversation whose tab this window has never
 * opened, and whose doc it has never loaded, alerts like any other:
 *  - its set of calls waiting on the user goes from empty to not: a tool call
 *    parked for approval anywhere in its thread tree, AskUserQuestion included,
 *    or
 *  - its root **turn ends** (done, failed or cancelled) and it comes to rest.
 *
 * A call waits on the user only once the automation has had its say: the
 * server does not count a call a strategy's `onToolPending` reviewer is still
 * weighing, which may never reach the user at all, until the review ends and
 * leaves it parked.
 *
 * A batch the feed hands over silently — the picture it starts from, read again
 * after a gap or a reconnect, or the seed of a conversation the server has just
 * loaded — describes what was already going on: it moves the baselines and
 * alerts for nothing.
 *
 * Every alert is gated on the user *not already looking* at that conversation:
 * we suppress it only when this window is focused/visible AND the conversation
 * is the one on screen. So the thread you're actively watching never beeps; a
 * backgrounded window, or an off-screen tab, does.
 *
 * One turn-end is excused besides: the one a conversation reaches after it sent
 * the user away mid-turn (a followed focus request — the engine's
 * `new_conversation` tool opening another conversation and taking the viewer
 * there). The turn that made the call still has its closing message to write,
 * so it comes to rest just after the window has left it; the user didn't walk
 * away, they were moved, and alerting them back is a false alarm. The excuse is
 * for that one rest only, and is dropped if the user returns first. An approval
 * the turn parks on after the move still alerts.
 *
 * Two layers of visual signal, each with its own toggle:
 *  - The conversation's **tab highlight** (the `tabHighlight` pref): a one-shot
 *    blink plus a standing tint on its sidebar tab. Turning it off silences the
 *    tab's appearance only — the conversation is still tracked as flagged, so
 *    the chime, the out-of-app signal, and the jump-to-attention command all
 *    still find it.
 *  - An **out-of-app signal** (the `notify` pref) on top: a dock-icon bounce in
 *    the desktop app, or a leading ● on this browser tab's title in a browser.
 *
 * `tabHighlight` reaches the blink and the tint and nothing else. The sidebar
 * tab's status circle — yellow, with a question mark, while an approval is
 * parked — is painted by the conversation bar from live approval state and is
 * not an alert: it is status, steady and small like the running green, and the
 * setting leaves it alone.
 *
 * A standing alert clears when you view the conversation, and only then. Being
 * away is exactly the case it exists for, so a turn that finished while you were
 * gone is still marked when you come back, however long that took; the alert is
 * dropped when its conversation is binned or deleted, which is the one way a
 * flag can outlive the thing it points at.
 *
 * Its preferences — what is heard, the chime's voice, which surfaces show — are
 * utils/attention-prefs.js. What is heard is one choice for the machine (the
 * header bell's menu): nothing, the chime, or a soundscape. Every window of a
 * project hears the same feed and reaches the same alert, so only one of them,
 * the project's sound owner (services/sonic/sound-owner.js), plays it; every
 * window shows the visual surfaces for itself.
 *
 * One pref here isn't an alert surface at all: `tabReorder` governs whether this
 * window floats a conversation's tab up the list. It lives with the alert prefs
 * because it's the same kind of "how much may a tab demand of me"
 * choice, shares their settings section, and — since the bump fires on the same
 * two edges above — is decided in the same place; the gate itself is read by
 * {@link module:model/session~Session#bumpConversation}.
 *
 * The bump differs from an alert in one respect: it is not suppressed for the
 * conversation the user is watching. Reordering a tab costs nothing to ignore,
 * where a chime for the thread already on screen is an interruption.
 * @module utils/attention-manager
 */

import { playChime } from './chime-synth.js';
import { unlockAudio, rearmAudio } from './audio-engine.js';
import { isDesktopWindow, postWindowControl } from '../../sdk/lib/window-control.js';
import { followAttentionPrefs, getAttentionPrefs, getSoundMode, saveAttentionPrefs } from './attention-prefs.js';
import { listenToActivity } from '../services/sonic/activity-feed.js';
import { soundOwner } from '../services/sonic/sound-owner.js';
import { callInSoundscape } from '../services/sonic/soundscape-player.js';

/**
 * Toggle the out-of-app attention signal (dock-icon bounce / browser-tab title
 * badge). Does NOT touch the in-app conversation-tab flash, which always fires;
 * it only re-syncs the browser-tab title badge to the new setting.
 * @param {boolean} on
 * @returns {void}
 */
export function setNotifyEnabled(on) {
  saveAttentionPrefs({ notify: !!on });
  syncBrowserTitleBadge();
}

/**
 * Turn conversation-tab highlighting on or off. Both directions are applied to
 * tabs flagged before the change, so the tab bar answers the switch immediately:
 * off strips their alert marks, on restores the standing tint (not the one-shot
 * blink — that announced an edge that has passed). The flags themselves are
 * untouched either way — those conversations still need the user, and
 * jump-to-attention still finds them. The awaiting pulse is repainted by the
 * conversation bar, which listens for the prefs event this fires.
 * @param {boolean} on
 * @returns {void}
 */
export function setTabHighlightEnabled(on) {
  saveAttentionPrefs({ tabHighlight: !!on });
  for (const convId of flagged) {
    if (on) tabElement(convId)?.classList.add('needs-attention');
    else clearTabMarks(convId);
  }
}

/**
 * Play the current chime once, whatever the sound mode — for the settings
 * "preview" button. Doubles as the audio-unlock gesture.
 * @returns {void}
 */
export function previewChime() {
  unlockAudio();
  playChime(getAttentionPrefs().chime);
}

// ── Alert surfaces ──────────────────────────────────────────────────────────

/**
 * Conversations currently showing an unviewed visual alert.
 * @type {Set<string>}
 */
const flagged = new Set();
/**
 * The document title before we started flashing it.
 * @type {string|null}
 */
let savedTitle = null;

/**
 * Whether this page is a plain browser tab rather than a native desktop-app
 * window. Only a browser tab surfaces `document.title` (in the tab strip); a
 * desktop window's title bar is the native OS title, set via the title endpoint,
 * so there's nothing here to badge.
 * @returns {boolean} True when running as a plain browser tab.
 * @private
 */
function isBrowserTab() {
  return !isDesktopWindow();
}

/**
 * The browser-tab title badge (a leading ● on the title) — the browser's flavour
 * of the out-of-app attention signal. Shown only when the `notify` pref is on AND
 * some conversation is flagged. No-op outside a browser tab (a desktop window
 * shows no document title — there the signal is the dock bounce instead).
 * @private
 */
function syncBrowserTitleBadge() {
  if (!isBrowserTab()) return;
  const show = getAttentionPrefs().notify && flagged.size > 0;
  if (show) {
    if (savedTitle === null) savedTitle = document.title;
    document.title = `\u25CF ${savedTitle}`; // ● prefix
  } else if (savedTitle !== null) {
    document.title = savedTitle;
    savedTitle = null;
  }
}

/**
 * Raise the out-of-app attention signal for a desktop window: bounce the app's
 * dock/taskbar icon via the native host's loopback `attention` endpoint. No-op in
 * a browser (no native host — windowControlURL returns null), where the standing
 * tab-title badge from {@link syncBrowserTitleBadge} carries the signal instead.
 * Best-effort and one-way.
 * @private
 */
function requestDockBounce() {
  postWindowControl('attention');
}

/**
 * The sidebar tab element for a conversation, if it's currently in the DOM.
 * @param {string} convId
 * @returns {Element|null} The tab element, or null when it isn't rendered.
 * @private
 */
function tabElement(convId) {
  return document.querySelector(`.conversation-bar-tab[data-conversation-id="${CSS.escape(convId)}"]`);
}

/**
 * Remove both flash marks from a conversation's tab. Leaves the `flagged` entry
 * and its dismiss timer alone — this is only the visual half.
 * @param {string} convId
 * @private
 */
function clearTabMarks(convId) {
  const tab = tabElement(convId);
  if (tab) tab.classList.remove('needs-attention', 'attention-flash');
}

/**
 * Flag a conversation as needing the user and, when the `tabHighlight` pref
 * allows, mark its sidebar tab: a brief one-shot animation plus a standing tint
 * that lasts until the conversation is viewed. With the pref off the tab is
 * left untouched but the conversation is still flagged, so the chime, the
 * out-of-app signal and jump-to-attention behave identically. Also re-syncs the
 * browser-tab title badge, which honours the `notify` pref.
 * @param {string} convId
 * @private
 */
function flashConversation(convId) {
  flagged.add(convId);
  const tab = getAttentionPrefs().tabHighlight ? tabElement(convId) : null;
  if (tab) {
    tab.classList.add('needs-attention');
    // Restart the one-shot flash animation if it's already present.
    tab.classList.remove('attention-flash');
    void (/** @type {HTMLElement} */ (tab)).offsetWidth; // reflow
    tab.classList.add('attention-flash');
    // Drop the flash class once the blinks finish so the tab falls back to its
    // underlying state (the awaiting pulse, or idle) — the standing
    // `needs-attention` marker persists until the alert is viewed.
    tab.addEventListener('animationend', () => tab.classList.remove('attention-flash'), { once: true });
  }
  syncBrowserTitleBadge();
}

/**
 * Clear the visual alert for one conversation — it's been viewed, or it has gone
 * away.
 * @param {string} convId
 * @private
 */
function clearFlash(convId) {
  if (!flagged.delete(convId)) return;
  clearTabMarks(convId);
  syncBrowserTitleBadge();
}

/**
 * Clear every standing tab flash (e.g. on re-init).
 * @private
 */
function clearAllFlash() {
  for (const id of [...flagged]) clearFlash(id);
}

/**
 * The conversation ids currently showing an unviewed visual alert. Read seam for
 * the "jump to conversation needing attention" command.
 * @returns {string[]} Flagged conversation ids.
 */
export function getFlaggedConversationIds() {
  return [...flagged];
}


// ── Edge detection + gating ─────────────────────────────────────────────────

/** @type {import('../model/session.js').default|null} */
let session = null;
/** @type {(() => void)|null} Stops this window's listening to the activity feed. */
let stopListening = null;
/** @type {{ readonly chimes: boolean }|null} Decides whether this window's alerts are heard. */
let owner = null;
/** Plays the chime. */
let chime = playChime;
/** @type {(convId: string, detail: string, desk?: string) => boolean} Calls in the soundscape room; false when it cannot be heard. */
let callRoom = callInSoundscape;

/**
 * @typedef {object} ConversationActivity
 * @property {Set<string>} waits - Its calls waiting on the user, by tool-use id.
 * @property {boolean} busy - Whether its root turn is running.
 */

/**
 * Each conversation's activity as the feed last described it. A conversation
 * the feed has said nothing of is at rest with nothing waiting.
 * @type {Map<string, ConversationActivity>}
 */
const activity = new Map();
/**
 * Alerts raised, counted per conversation.
 *
 * A window hears every conversation in its project, so the window-wide
 * `alertCount` below is a total over all of them. That is the right number for
 * "has this window alerted at all", and the wrong one for anything that has to
 * be true of one conversation — hence this tally, read through
 * `__attention.alertsFor`.
 * @type {Map<string, number>}
 */
const alertsByConversation = new Map();
/**
 * Edges heard, counted per conversation, whether or not they alerted — a
 * watched conversation's and an excused one's included. Read through
 * `__attention.edgesFor`, so a test can tell "no alert" from "not heard yet".
 * @type {Map<string, number>}
 */
const edgesByConversation = new Map();
/**
 * Conversations whose next turn-end is not news: each sent the user away with a
 * followed focus request while its turn was still running, mapped to whether it
 * has been seen at rest since without a turn ending (a pause). That turn-end
 * spends the entry. One seen at rest that starts running again had a rest with
 * no turn to excuse, and goes then rather than swallow the next. Dropped early
 * if the user looks at it again.
 * @type {Map<string, {rested: boolean}>}
 */
const excusedRest = new Map();
/**
 * Test seam: overrides the focus check when set.
 * @type {boolean|null}
 */
let focusOverride = null;
/** @type {(() => void)[]} Waiting for the feed's first picture since initAttention. */
let listeningWaiters = [];
/** Whether the feed's first picture since initAttention has been taken up. */
let listening = false;

/**
 * Whether the user is currently looking at `convId` in this window: the window
 * is focused and visible AND that conversation is the one on screen. When true,
 * an alert for that conversation is suppressed (and any standing flash cleared).
 * @param {string} convId
 * @returns {boolean} True when the user is actively viewing this conversation.
 * @private
 */
function isLookingAt(convId) {
  const focused = focusOverride !== null
    ? focusOverride
    : (!document.hidden && document.hasFocus());
  return focused && session?.visibleConversationId === convId;
}

/**
 * Fire the configured alert surfaces for a conversation that just needed
 * attention while unwatched.
 * @param {string} convId
 * @param {string} detail - What it needs: `question` | `approval` for a wait, how the turn ended for a rest.
 * @param {string} desk - Where in it: the desk the wait came from, or the conversation's own.
 * @private
 */
function raiseAttention(convId, detail, desk) {
  const prefs = getAttentionPrefs();
  // One window of the project is heard (services/sonic/sound-owner.js); every
  // window shows the rest. In Soundscape mode the alert is a call in the room,
  // on the desk that needs the user, and the chime stands in when the room
  // cannot be heard.
  if (prefs.soundMode !== 'off' && owner?.chimes) {
    if (prefs.soundMode !== 'soundscape' || !callRoom(convId, detail, desk)) chime(prefs.chime);
  }
  // Flag the conversation; whether its tab shows the flash is the `tabHighlight`
  // pref, applied inside.
  flashConversation(convId);
  // Out-of-app signal (dock bounce on desktop; the browser-tab title badge is
  // handled reactively in syncBrowserTitleBadge): only when the user opted in.
  if (prefs.notify) requestDockBounce();
  __attention.alertCount++;
  alertsByConversation.set(convId, (alertsByConversation.get(convId) || 0) + 1);
  __attention.lastAlert = { convId, t: __attention.alertCount };
}

/**
 * A conversation's activity, made on first mention.
 * @param {string} convId
 * @returns {ConversationActivity} Its entry.
 * @private
 */
function activityOf(convId) {
  let a = activity.get(convId);
  if (!a) activity.set(convId, (a = { waits: new Set(), busy: false }));
  return a;
}

/**
 * Note whether a conversation's root turn is running, for the excuse of a rest
 * after a followed focus request ({@link excusedRest}).
 * @param {string} convId
 * @param {boolean} busy
 * @private
 */
function noteBusy(convId, busy) {
  activityOf(convId).busy = busy;
  const excuse = excusedRest.get(convId);
  if (!excuse) return;
  if (busy && excuse.rested) excusedRest.delete(convId);
  else if (!busy) excuse.rested = true;
}

/**
 * Act on a conversation's edges from one batch: float its tab, and either alert
 * or (if the user is looking) clear any standing flash.
 * @param {string} convId
 * @param {Edge} edge - Which edges it reached.
 * @private
 */
function onEdge(convId, { awaiting, turn, detail, desk }) {
  edgesByConversation.set(convId, (edgesByConversation.get(convId) || 0) + 1);
  // The turn that sent the user elsewhere has come to rest: that edge is excused
  // (an approval edge is not), and the excuse is spent by it.
  const excused = turn && !awaiting && excusedRest.has(convId);
  if (turn) excusedRest.delete(convId);

  // Float the tab on these two edges and on nothing else. The tab list is not a
  // progress bar: a running turn moves on several times a second, and
  // reordering on that churn moves tabs under the hand of anyone arranging
  // them. Unlike the alert, the bump is not suppressed for the conversation
  // being watched — the tab moves for the same reason either way, and a bump is
  // cheap where a chime would be an interruption.
  session?.bumpConversation?.(convId);

  // If the user is looking at this conversation, it's not "needing attention" —
  // clear any leftover flash.
  if (isLookingAt(convId)) {
    excusedRest.delete(convId);
    clearFlash(convId);
    return;
  }
  if (!excused) raiseAttention(convId, detail, desk);
}

/**
 * @typedef {object} Edge
 * @property {boolean} awaiting - A call began waiting on the user.
 * @property {boolean} turn - The root turn came to rest.
 * @property {string} detail - What the user is wanted for: the waiting call's kind, else how the turn ended.
 * @property {string} desk - The desk the waiting call is on, else the conversation's own.
 */

/**
 * Take up one batch of the project's activity: track each conversation's waits
 * and whether its turn runs, and act on the edges a live batch brings.
 * @param {import('../services/sonic/activity-feed.js').FeedBatch} batch
 * @private
 */
function onActivityBatch(batch) {
  if (batch.reset) activity.clear();
  /** @type {Map<string, Edge>} */
  const edges = new Map();
  const edgeOf = (/** @type {string} */ convId) => {
    let edge = edges.get(convId);
    if (!edge) edges.set(convId, (edge = { awaiting: false, turn: false, detail: '', desk: convId }));
    return edge;
  };
  for (const ev of batch.events) {
    const convId = ev.conv;
    if (!convId) continue;
    const root = ev.desk === convId;
    switch (ev.e) {
      case 'waiting': {
        const { waits } = activityOf(convId);
        if (waits.size === 0 && !batch.silent) Object.assign(edgeOf(convId), { awaiting: true, detail: ev.kind, desk: ev.desk });
        waits.add(ev.id);
        break;
      }
      case 'waiting.clear':
        activity.get(convId)?.waits.delete(ev.id);
        break;
      case 'phase':
        if (root) noteBusy(convId, ev.v !== 'idle');
        break;
      case 'retry':
        if (root) noteBusy(convId, true);
        break;
      case 'turn':
        if (!root) break;
        noteBusy(convId, false);
        if (!batch.silent) {
          const edge = edgeOf(convId);
          edge.turn = true;
          if (!edge.awaiting) edge.detail = ev.result;
        }
        break;
      case 'desk.end':
        // The root desk ends only with its conversation, binned or deleted.
        if (!root) break;
        activity.delete(convId);
        excusedRest.delete(convId);
        edges.delete(convId);
        clearFlash(convId);
        break;
      default:
        break;
    }
  }
  for (const [convId, edge] of edges) onEdge(convId, edge);
  if (batch.reset && !listening) {
    listening = true;
    const waiters = listeningWaiters;
    listeningWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

/**
 * The user was just taken from `convId` by a focus request it made. If its turn
 * is still running, excuse the rest that turn is about to reach (see
 * {@link excusedRest}). An idle conversation has no such rest coming, and an
 * excuse left standing would swallow whatever turn it ran next. Running is what
 * the feed last said, or what this window's own copy of the conversation says
 * when it has one, which can be ahead of the feed.
 * @param {string} convId
 * @private
 */
function excuseRestAfterFollow(convId) {
  const running = activity.get(convId)?.busy
    || !!session?.conversations.get(convId)?.llmState?.isConversationProcessing(convId);
  if (running) excusedRest.set(convId, { rested: false });
}

/**
 * Clear flags for whichever conversation the user is now looking at. Wired to
 * focus/visibility/switch so viewing a flagged conversation dismisses its alert.
 * @private
 */
function reconcileVisible() {
  const id = session?.visibleConversationId;
  if (id && isLookingAt(id)) {
    excusedRest.delete(id);
    clearFlash(id);
  }
}

/**
 * Passive audio re-arm on a return-to-app edge (window focus, tab becoming
 * visible). A long-idle session's AudioContext can be parked by the OS while
 * backgrounded, and the resume() attempted at park time is rejected on a hidden
 * tab — so this edge is the moment it can finally succeed. Only when sound is
 * enabled (with it off there's no warmed device to keep), and only on becoming
 * visible (visibilitychange also fires on hide). See
 * {@link module:utils/audio-engine.rearmAudio}.
 * @private
 */
function rearmAudioOnReturn() {
  if (document.hidden) return;
  if (getSoundMode() !== 'off') rearmAudio();
}

/** Whether the first-gesture audio arming is wired. Once per document. */
let audioArmWired = false;
/** Whether the window's focus and visibility listeners are wired. Once per document. */
let windowWired = false;

/**
 * Unlock audio on the first user gesture of the session, when sound is on.
 *
 * Autoplay policy keeps the AudioContext `suspended` until a gesture resumes it,
 * and the media-element sink that survives the macOS sleep/wake output wedge can
 * only be started from inside one (see
 * {@link module:utils/audio-engine.unlockAudio}). The two places that supply that
 * gesture — the header bell and the settings Preview — are both *changes* to the
 * setting, so with sound on by default a session that simply leaves it on would
 * never pass through either: its first chime would arrive at a parked context and
 * fall back on the resume-and-retry path, which is the degraded one and reports a
 * give-up to the app log when the OS wins. Any click or keypress is a good enough
 * gesture, so the first one is taken.
 *
 * One-shot: the listeners come off at the first gesture whatever the setting says,
 * because choosing a sound later unlocks through `setSoundMode` instead.
 * With sound off nothing is created — an AudioContext for someone who wants
 * silence is a render thread spinning for the life of the process.
 * @private
 */
function armAudioOnFirstGesture() {
  if (audioArmWired) return;
  audioArmWired = true;
  const arm = () => {
    window.removeEventListener('pointerdown', arm, true);
    window.removeEventListener('keydown', arm, true);
    if (getSoundMode() !== 'off') unlockAudio();
  };
  // Capture phase, so a handler that stops propagation can't swallow the gesture.
  window.addEventListener('pointerdown', arm, true);
  window.addEventListener('keydown', arm, true);
}

/**
 * @typedef {object} AttentionOptions
 * @property {(listener: import('../services/sonic/activity-feed.js').ActivityListener) => () => void} [listen] - Listens to the project's activity; the window's one feed unless a test fakes it.
 * @property {{ readonly chimes: boolean }} [owner] - Whether this window's alerts are heard; the window's sound owner unless a test fakes it.
 * @property {(params?: Partial<import('./chime-synth.js').ChimeParams>) => void} [chime] - Plays the chime; the real one unless a test fakes it.
 * @property {(convId: string, detail: string, desk?: string) => boolean} [call] - Calls the user to a conversation in the soundscape room, on the desk that needs them; false when there is no room to hear it. The window's soundscape player unless a test fakes it.
 */

/**
 * Wire the attention manager to a session: listen to the project's activity
 * feed, where the alert edges are, and to the session's switches and to
 * focus/visibility, so viewing a flagged conversation dismisses it. Calling it
 * again starts afresh: the previous listening stops, and the feed's picture is
 * read again for the new baselines.
 *
 * The feed is the server's, about every conversation of the project — loaded in
 * this window or not — so this is wired once and covers conversations that
 * arrive later.
 * @param {import('../model/session.js').default} sess
 * @param {AttentionOptions} [options]
 * @returns {void}
 */
export function initAttention(sess, options = {}) {
  session = sess;
  // Ask for this machine's alert preferences; the bell and the settings rows
  // re-read on the event when the answer differs from what was cached.
  void followAttentionPrefs();
  // Sound is on by default, so the unlock gesture has to come from ordinary use
  // rather than from the user finding the switch.
  armAudioOnFirstGesture();
  stopListening?.();
  activity.clear();
  excusedRest.clear();
  clearAllFlash();
  listening = false;

  // Every window of the project hears the same alert; one of them chimes.
  owner = options.owner ?? soundOwner();
  chime = options.chime ?? playChime;
  callRoom = options.call ?? callInSoundscape;
  const listen = options.listen ?? listenToActivity;
  stopListening = listen({ onBatch: onActivityBatch });

  sess.subscribe((e) => {
    if (session !== sess) return;
    if (e.type === 'conversation:switched') reconcileVisible();
    // Emitted after the switch, so the `conversation:switched` above has already
    // reconciled the new view; this only concerns the conversation left behind.
    if (e.type === 'conversation:focus-followed' && e.data?.from) excuseRestAfterFollow(e.data.from);
    // An alert outlives everything but a view, so a binned or deleted
    // conversation has to take its own with it — otherwise the title badge
    // stands for a conversation that no longer exists and nothing can clear it.
    if (e.type === 'conversation:deleted' && e.data?.id) {
      excusedRest.delete(e.data.id);
      clearFlash(e.data.id);
    }
  });

  if (windowWired) return;
  windowWired = true;
  window.addEventListener('focus', reconcileVisible);
  document.addEventListener('visibilitychange', reconcileVisible);
  // Re-arm audio on the same return-to-app edges, so a long-idle session whose
  // context the OS parked while backgrounded is warm again by the next chime with
  // no user gesture. Kept separate from reconcileVisible, which also runs on
  // conversation switch — not an audio-relevant edge.
  window.addEventListener('focus', rearmAudioOnReturn);
  document.addEventListener('visibilitychange', rearmAudioOnReturn);
}

/**
 * Test seam. Not part of the supported API. Tests import it; a test server's
 * app page also publishes it as `window.__attention`
 * (js-tests/utilities/app-test-mode.js).
 * @type {{alertCount: number, lastAlert: {convId: string, t: number}|null, alertsFor: (convId: string) => number, edgesFor: (convId: string) => number, whenListening: () => Promise<void>, setFocusedForTest: (v: boolean|null) => void, isFlagged: (convId: string) => boolean, flashForTest: (convId: string) => void, clearForTest: (convId: string) => void}}
 */
export const __attention = {
  alertCount: 0,
  lastAlert: null,
  // Alerts raised for ONE conversation. The window-wide alertCount above counts
  // every conversation in the project, so it is only safe to assert on where
  // the test owns every conversation the window can hear — which a test sharing
  // a server with other tests does not.
  alertsFor(/** @type {string} */ convId) { return alertsByConversation.get(convId) || 0; },
  // Edges heard for ONE conversation, alerting or not: what a test waits on
  // before asserting that an edge raised no alert.
  edgesFor(/** @type {string} */ convId) { return edgesByConversation.get(convId) || 0; },
  // Resolves once the feed's picture since the last initAttention is taken up,
  // so what happens next is heard as news rather than as part of the picture.
  whenListening() {
    return listening ? Promise.resolve() : new Promise((resolve) => { listeningWaiters.push(() => resolve(undefined)); });
  },
  setFocusedForTest(v) { focusOverride = v; },
  isFlagged(/** @type {string} */ convId) { return flagged.has(convId); },
  flashForTest(/** @type {string} */ convId) { flashConversation(convId); },
  // A flag lasts until its conversation is viewed or goes away, so a test that
  // raises one on a conversation it invented has to put it back itself.
  clearForTest(/** @type {string} */ convId) { clearFlash(convId); },
};
