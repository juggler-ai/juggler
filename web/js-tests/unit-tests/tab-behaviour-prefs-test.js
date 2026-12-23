//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Tab-behaviour preference unit tests: the two opt-outs for what a
 * conversation's tab may do to get noticed.
 *
 *  - `tabHighlight` off must silence the tab's APPEARANCE ONLY. The conversation
 *    is still flagged as needing the user, because everything else keys off that
 *    flag: the chime, the out-of-app signal, and the jump-to-attention command
 *    (which reads `getFlaggedConversationIds`). A gate that dropped the flag
 *    would silently break "jump to whatever is waiting" — the failure mode this
 *    file exists to catch.
 *  - `tabReorder` off must stop `Session.bumpConversation` moving anything, for
 *    both bump paths (an attention edge and the local send's forceTop), and must
 *    not POST a reorder either — an order write is what other windows would
 *    follow.
 *  - With it on, a bump must follow the two attention EDGES and nothing else. A
 *    turn writes to its conversation several times a second; reordering on that
 *    churn takes the list out of the user's hands for as long as a turn runs,
 *    which is what these cases exist to catch. The tab still floats for the
 *    conversation on screen — only the alert is suppressed there.
 *
 * `tabHighlight` gates the attention manager's alerts — the standing tint and
 * the one-shot flash — and nothing else. A tab parked on an approval wears
 * `.is-awaiting` whatever the setting says: that paints the tab's status circle
 * (yellow, a question mark), which is status in the way the green running
 * circle is, steady and small, and switching it off would leave nothing on the
 * strip saying the conversation is waiting on the user. Pinned here, including
 * across a change of the setting while an approval is parked.
 *
 * The bump half runs `Session.prototype.bumpConversation` against a minimal
 * stand-in `this` (a conversations Map plus the real order-rebuild methods),
 * so it pins the gate without a live session, worker, or server round-trip.
 * @module unit-tests/tab-behaviour-prefs-test
 */

import { assert } from '../utilities/test-helpers.js';
import Session from '../../js/model/session.js';
import ConversationRegistry from '../../js/model/conversation-registry.js';
import Conversation from '../../js/model/conversation.js';
import {
  initAttention,
  setNotifyEnabled,
  setTabHighlightEnabled,
  __attention,
} from '../../js/utils/attention-manager.js';
import { getAttentionPrefs, saveAttentionPrefs, setTabReorderEnabled } from '../../js/utils/attention-prefs.js';
import '../../js/components/conversation-bar.js';

/**
 * Mount a sidebar tab element for a conversation id, as the conversation bar
 * renders it — `flashConversation` finds it by that data attribute.
 * @param {string} convId
 * @returns {HTMLElement} The mounted tab element.
 */
function mountTab(convId) {
  const tab = document.createElement('div');
  tab.className = 'conversation-bar-tab';
  tab.dataset.conversationId = convId;
  tab.style.cssText = 'position:absolute;left:-9999px;top:-9999px;';
  document.body.appendChild(tab);
  return tab;
}

/**
 * A detached conversation bar wired to one stubbed conversation that is parked
 * on an approval, plus that conversation's tab element. Detached means no
 * connectedCallback — so no session lookup or mount path runs, and the bar is
 * exercised purely as the painter of tab status classes.
 * @param {string} convId
 * @param {boolean} awaiting - Whether the stub reports a pending approval.
 * @returns {{bar: any, tab: HTMLElement}} The bar and its tab element.
 */
function fakeBar(convId, awaiting) {
  const tab = document.createElement('li');
  // hasPendingApprovalInTree walks Y.Map-shaped items; a lone tool-action whose
  // state is `pending` is the smallest tree it reports true for.
  const items = awaiting
    ? [{ get: (/** @type {string} */ k) => ({ type: 'tool-action', state: 'pending' }[k]) }]
    : [];
  const conv = {
    llmState: { isConversationProcessing: () => false },
    rootMessageThread: { items },
    isAwaitingApproval: Conversation.prototype.isAwaitingApproval,
  };
  const bar = /** @type {any} */ (document.createElement('conversation-bar'));
  bar._session = { conversations: new Map([[convId, conv]]) };
  bar._cachedElements = new Map([[convId, tab]]);
  return { bar, tab };
}

/**
 * A minimal `this` for {@link Session.prototype.bumpConversation}: a real
 * registry holding the ordered conversations, plus the collaborators that
 * method touches. Conversations are idle stand-ins, so the busy barrier
 * resolves to "nothing busy" and a bump targets index 0.
 * @param {string[]} ids - Conversation ids in tab order.
 * @returns {any} The stand-in session, with `persists`/`notifies` call counters.
 */
function fakeSession(ids) {
  const idle = { getMetadata: () => ({ status: 'idle' }) };
  const registry = new ConversationRegistry();
  for (const id of ids) registry.insert(id, /** @type {any} */ (idle), 'test');
  const stub = {
    registry,
    get conversations() { return registry.conversations; },
    persists: 0,
    notifies: 0,
    _isConvBusy: Session.prototype._isConvBusy,
    // A bump moves a conversation, so a box anchored to it hands its place on
    // rather than being dragged up the bar by a turn coming to rest. No
    // workspaces here, so it is the real method answering that there is nothing
    // to re-anchor.
    _reanchorBoxesBeforeMove: Session.prototype._reanchorBoxesBeforeMove,
    events: { notify: () => { stub.notifies++; } },
    _persistOrder() { this.persists++; },
  };
  return stub;
}

/** @typedef {import('../../js/services/sonic/activity-feed.js').FeedEvent} FeedEvent */

/**
 * A stand-in session wired to the real attention manager, which listens to a
 * fake activity feed, with a spying `bumpConversation` in place of the
 * session's. The session holds no conversation at all: the feed is the
 * server's, and speaks of conversations this window never loaded as of any.
 * The feed starts from an empty picture, as a project at rest does.
 * The chime is a fake too, heard as a count, and whether this window owns the
 * project's sound is `owns`. The Soundtrack room is a fake that records the
 * calls it is asked to play, and takes them if `roomLive`.
 * @param {string} convId - The conversation the helpers speak of.
 * @param {{ owns?: boolean, roomLive?: boolean }} [options]
 * @returns {{sess: any, emit: (e: any) => void, live: (...events: Partial<FeedEvent>[]) => void,
 *   seed: (...events: Partial<FeedEvent>[]) => void, stopped: () => boolean, chimes: () => number,
 *   calls: string[]}} The stand-in session (with a `bumps` log), a way to
 *   publish a session event, a live batch and a silent one of the conversation's
 *   root desk (a sub-thread's with `desk`), whether the manager stopped
 *   listening, the chimes played, and the room's calls as `conv:detail`.
 */
function attentionHarness(convId, { owns = true, roomLive = false } = {}) {
  /** @type {((e: any) => void)[]} */
  const listeners = [];
  const sess = {
    conversations: new Map(),
    /** @type {string|null} */
    visibleConversationId: null,
    /** @type {string[]} */
    bumps: [],
    subscribe(/** @type {(e: any) => void} */ fn) { listeners.push(fn); },
    bumpConversation(/** @type {string} */ id) { sess.bumps.push(id); },
  };
  /** @type {import('../../js/services/sonic/activity-feed.js').ActivityListener|null} */
  let feed = null;
  let off = false;
  let chimes = 0;
  /** @type {string[]} */
  const calls = [];
  initAttention(/** @type {any} */ (sess), {
    listen: (l) => {
      feed = l;
      return () => { off = true; };
    },
    owner: { chimes: owns },
    chime: () => { chimes++; },
    call: (conv, detail) => {
      calls.push(`${conv}:${detail}`);
      return roomLive;
    },
  });
  let t = 0;
  /**
   * @param {boolean} silent
   * @param {boolean} reset
   * @param {Partial<FeedEvent>[]} events
   */
  const send = (silent, reset, events) => {
    const evs = /** @type {FeedEvent[]} */ (events.map((ev) => ({ t: ++t, desk: convId, conv: convId, ...ev })));
    feed?.onBatch({ reset, silent, events: evs });
  };
  send(true, true, []);
  const emit = (/** @type {any} */ e) => {
    for (const fn of listeners) fn(e);
  };
  return {
    sess,
    emit,
    live: (...events) => send(false, false, events),
    seed: (...events) => send(true, false, events),
    stopped: () => off,
    chimes: () => chimes,
    calls,
  };
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => (void | Promise<void>)} fn
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const prefs = getAttentionPrefs();
  /** @type {HTMLElement[]} */
  const tabs = [];
  // Ids the edge cases raise a real alert on, cleared in the finally.
  /** @type {string[]} */
  const flags = [];

  // Flagging a conversation re-syncs the browser-tab title badge; switch the
  // out-of-app signal off so this suite leaves the page title alone while it
  // raises flags on conversations that don't exist. An alert lasts until its
  // conversation is viewed, so the flags themselves are dropped in the finally.
  setNotifyEnabled(false);
  // The edge cases run the real alert path rather than flashForTest, so silence
  // the chime for the duration too.
  saveAttentionPrefs({ soundMode: 'off' });

  try {
    // The attention prefs are machine preferences: a remote viewer's sound
    // toggle is its own and must not mute the desktop it is viewing.
    await run('a remote viewer\u2019s sound setting is kept on its own device', () => {
      const root = document.documentElement;
      const wasMode = root.dataset.windowMode;
      delete root.dataset.windowMode;
      const ownKey = 'juggler-attention@viewer';
      const wasOwn = localStorage.getItem(ownKey);
      try {
        saveAttentionPrefs({ soundMode: 'chimes' });
        assert(JSON.parse(localStorage.getItem(ownKey) || 'null')?.soundMode === 'chimes',
          'a remote viewer\u2019s choice must be stored under its own key, not shared through settings.json');
        saveAttentionPrefs({ soundMode: 'off' });
        assert(getAttentionPrefs().soundMode === 'off', 'and read back from there');
      } finally {
        if (wasMode === undefined) delete root.dataset.windowMode;
        else root.dataset.windowMode = wasMode;
        if (wasOwn === null) localStorage.removeItem(ownKey);
        else localStorage.setItem(ownKey, wasOwn);
      }
    });

    await run('highlight on: the tab gets both the standing mark and the one-shot animation', () => {
      setTabHighlightEnabled(true);
      const convId = 'conv_flashon01';
      const tab = mountTab(convId);
      tabs.push(tab);
      __attention.flashForTest(convId);
      assert(tab.classList.contains('needs-attention'), 'expected the standing needs-attention mark');
      assert(tab.classList.contains('attention-flash'), 'expected the one-shot attention-flash class');
      assert(__attention.isFlagged(convId), 'the conversation must be flagged');
    });

    await run('highlight off: the tab stays plain but the conversation is still flagged', () => {
      setTabHighlightEnabled(false);
      const convId = 'conv_flashoff1';
      const tab = mountTab(convId);
      tabs.push(tab);
      __attention.flashForTest(convId);
      assert(!tab.classList.contains('needs-attention'), 'needs-attention must not be applied with highlighting off');
      assert(!tab.classList.contains('attention-flash'), 'attention-flash must not be applied with highlighting off');
      // The flag is what jump-to-attention, the chime and the dock/title signal
      // all read — silencing the tab must not cost the user those.
      assert(__attention.isFlagged(convId), 'the conversation must still be flagged with highlighting off');
    });

    await run('turning highlighting off clears marks already on a flagged tab, keeping the flag', () => {
      setTabHighlightEnabled(true);
      const convId = 'conv_flashmid1';
      const tab = mountTab(convId);
      tabs.push(tab);
      __attention.flashForTest(convId);
      assert(tab.classList.contains('needs-attention'), 'precondition: the tab is marked');

      setTabHighlightEnabled(false);
      assert(!tab.classList.contains('needs-attention'), 'the standing mark must go when highlighting is turned off');
      assert(!tab.classList.contains('attention-flash'), 'the animation class must go when highlighting is turned off');
      assert(__attention.isFlagged(convId), 'the conversation still needs the user — the flag stays');
    });

    // ── The awaiting circle: status, so the highlight setting leaves it be ──
    await run('a tab parked on an approval is marked awaiting (.is-awaiting)', () => {
      setTabHighlightEnabled(true);
      const { bar, tab } = fakeBar('conv_await_on1', true);
      bar._refreshTabStatus('conv_await_on1');
      assert(tab.classList.contains('is-awaiting'), 'an awaiting tab must be marked awaiting');
    });

    await run('highlight off: a tab parked on an approval is still marked awaiting', () => {
      setTabHighlightEnabled(false);
      const convId = 'conv_await_off1';
      const { bar, tab } = fakeBar(convId, true);
      bar._refreshTabStatus(convId);
      assert(tab.classList.contains('is-awaiting'),
        'the awaiting circle is status, not an alert: the highlight setting must not hide it');
    });

    await run('changing the highlight setting leaves a parked tab marked awaiting', () => {
      setTabHighlightEnabled(true);
      const convId = 'conv_await_live';
      const { bar, tab } = fakeBar(convId, true);
      // Wire the bar's listeners without mounting it (connectedCallback would
      // pull in the session/tabs-container mount path).
      bar._setupKeyboardNavigation();
      try {
        bar._refreshTabStatus(convId);
        assert(tab.classList.contains('is-awaiting'), 'precondition: the tab is marked awaiting');
        setTabHighlightEnabled(false);
        assert(tab.classList.contains('is-awaiting'),
          'turning highlighting off must not take the awaiting mark off a parked tab');
        setTabHighlightEnabled(true);
        assert(tab.classList.contains('is-awaiting'), 'nor must turning it back on');
      } finally {
        bar.disconnectedCallback();
      }
    });

    // ── The reorder gate ──────────────────────────────────────────────────
    await run('reorder on: an activity bump floats the conversation to the top and persists it', () => {
      setTabReorderEnabled(true);
      const self = fakeSession(['a', 'b', 'c']);
      Session.prototype.bumpConversation.call(self, 'c');
      assert([...self.conversations.keys()].join() === 'c,a,b', `expected c,a,b — got ${[...self.conversations.keys()].join()}`);
      assert(self.persists === 1, `expected the new order persisted once, got ${self.persists}`);
    });

    await run('reorder off: an activity bump moves nothing and writes no order', () => {
      setTabReorderEnabled(false);
      const self = fakeSession(['a', 'b', 'c']);
      Session.prototype.bumpConversation.call(self, 'c');
      assert([...self.conversations.keys()].join() === 'a,b,c', `order must be untouched — got ${[...self.conversations.keys()].join()}`);
      assert(self.persists === 0, 'a gated bump must not POST a reorder for other windows to follow');
      assert(self.notifies === 0, 'a gated bump must not announce a reorder');
    });

    await run('reorder off: the local send’s forceTop bump is gated too', () => {
      setTabReorderEnabled(false);
      const self = fakeSession(['a', 'b', 'c']);
      Session.prototype.bumpConversation.call(self, 'c', { forceTop: true });
      assert([...self.conversations.keys()].join() === 'a,b,c', `forceTop must be gated too — got ${[...self.conversations.keys()].join()}`);
      assert(self.persists === 0, 'a gated forceTop bump must not POST a reorder');
    });

    // The engine holds only the conversations it has loaded, in the order they
    // arrived, so its order is not the tab order. Posted, the server re-slots
    // those ids into each other's places: the new_conversation tool's send would
    // drop any busy conversation the engine had loaded to an older one's slot.
    await run('engine: a bump writes no order for the viewers to follow', () => {
      setTabReorderEnabled(true);
      const self = fakeSession(['p', 'n1']);
      /** @type {string[][]} */
      const posted = [];
      self._persistOrder = Session.prototype._persistOrder;
      self._apiService = {
        reorderConversations(/** @type {string[]} */ order) {
          posted.push(order);
          return Promise.resolve();
        },
      };
      const g = /** @type {any} */ (globalThis);
      const wasEngine = g.JUGGLER_ENGINE;
      g.JUGGLER_ENGINE = true;
      try {
        Session.prototype.bumpConversation.call(self, 'n1', { forceTop: true });
      } finally {
        g.JUGGLER_ENGINE = wasEngine;
      }
      assert(posted.length === 0, `the engine must not POST its partial order — posted [${posted.map(o => o.join()).join('] [')}]`);

      Session.prototype.bumpConversation.call(self, 'p', { forceTop: true });
      assert(posted.length === 1, `a viewer's bump must still persist — got ${posted.length} posts`);
    });

    // ── What a bump is FOR: the edges, not the churn ──────────────────────
    await run('a running turn’s own activity moves nothing; coming to rest floats the tab once', () => {
      const convId = 'conv_bump_stream';
      flags.push(convId);
      const { sess, live } = attentionHarness(convId);

      live({ e: 'phase', v: 'preparing' });
      // The churn: a streaming turn's flow and tool calls arrive several times a
      // second, and none of them may move the list.
      for (let i = 0; i < 8; i++) live({ e: 'flow', tps: 40 + i });
      live({ e: 'tool.start', id: 'a', cat: 'read' }, { e: 'tool.end', id: 'a', ok: true });
      assert(sess.bumps.length === 0, `mid-turn activity must not reorder tabs — got ${sess.bumps.length} bumps`);

      live({ e: 'turn', result: 'done' });
      assert(sess.bumps.join() === convId, `the finished turn must float its tab — got [${sess.bumps.join()}]`);

      live({ e: 'phase', v: 'idle' });
      assert(sess.bumps.length === 1, 'a conversation at rest must not keep bumping');
    });

    await run('parking on an approval floats the tab mid-turn; a second one while it waits does not', () => {
      const convId = 'conv_bump_await';
      flags.push(convId);
      const { sess, live } = attentionHarness(convId);

      live({ e: 'phase', v: 'preparing' });
      assert(sess.bumps.length === 0, 'precondition: a busy conversation has not bumped');

      live({ e: 'waiting', id: 'w1', kind: 'approval' });
      assert(sess.bumps.join() === convId, `an approval parking must float its tab — got [${sess.bumps.join()}]`);
      live({ e: 'waiting', id: 'w2', kind: 'approval', desk: `${convId}/t1` });
      assert(sess.bumps.length === 1, 'a second call parking while one already waits is no new edge');
      live({ e: 'waiting.clear', id: 'w1' }, { e: 'waiting.clear', id: 'w2' });
      live({ e: 'waiting', id: 'w3', kind: 'question' });
      assert(sess.bumps.length === 2, 'once nothing waits, the next call to park is news again');
    });

    // The point of reading the server's feed: a conversation this window has
    // never loaded — a background tab never opened — alerts like any other.
    await run('a conversation this window never loaded alerts when a call parks in a sub-thread', () => {
      const convId = 'conv_unloaded_wait';
      flags.push(convId);
      const { sess, live } = attentionHarness(convId);
      const before = __attention.alertsFor(convId);
      assert(!sess.conversations.has(convId), 'precondition: the window holds nothing of it');

      live({ e: 'desk.start', desk: `${convId}/t1`, parent: convId }, { e: 'phase', v: 'preparing', desk: `${convId}/t1` });
      live({ e: 'waiting', id: 'w1', kind: 'approval', desk: `${convId}/t1` });
      assert(__attention.alertsFor(convId) === before + 1,
        `expected one alert for the parked call — got ${__attention.alertsFor(convId) - before}`);
      assert(__attention.isFlagged(convId), 'the conversation must be flagged');
    });

    await run('what a silent batch describes was already going on: no alert, but its baseline counts', () => {
      const convId = 'conv_seeded_wait';
      flags.push(convId);
      const { sess, live, seed } = attentionHarness(convId);
      const before = __attention.alertsFor(convId);

      seed({ e: 'phase', v: 'preparing' }, { e: 'waiting', id: 'w1', kind: 'approval' });
      assert(__attention.alertsFor(convId) === before && sess.bumps.length === 0, 'a seed must not alert or bump');
      live({ e: 'waiting', id: 'w2', kind: 'approval' });
      assert(__attention.alertsFor(convId) === before, 'a call parking beside one already waiting is no new edge');
      live({ e: 'waiting.clear', id: 'w1' }, { e: 'waiting.clear', id: 'w2' }, { e: 'turn', result: 'done' });
      assert(__attention.alertsFor(convId) === before + 1, 'the turn ending after it is news');
    });

    await run('the conversation\u2019s end takes its flag with it', () => {
      const convId = 'conv_ended';
      const { live } = attentionHarness(convId);
      live({ e: 'turn', result: 'done' });
      assert(__attention.isFlagged(convId), 'precondition: flagged');
      live({ e: 'desk.end' });
      assert(!__attention.isFlagged(convId), 'a removed conversation must not stay flagged');
    });

    await run('the conversation on screen floats too, without alerting', () => {
      const convId = 'conv_bump_watched';
      const { sess, live } = attentionHarness(convId);
      sess.visibleConversationId = convId;
      __attention.setFocusedForTest(true);
      try {
        // This conversation's own tally, not the window-wide count: the manager
        // alerts for every conversation in a project, and lanes share one.
        const alerts = __attention.alertsFor(convId);
        const edges = __attention.edgesFor(convId);
        live({ e: 'phase', v: 'preparing' });
        live({ e: 'turn', result: 'done' });
        assert(sess.bumps.join() === convId, `the watched conversation’s tab must float too — got [${sess.bumps.join()}]`);
        assert(__attention.edgesFor(convId) === edges + 1, 'the edge must still be heard');
        assert(__attention.alertsFor(convId) === alerts, 'the conversation being watched must not raise an alert');
      } finally {
        __attention.setFocusedForTest(null);
      }
    });

    // Every window of a project hears the same feed, so every one reaches the
    // same alert: the one that owns the project's sound chimes, and every one
    // flags its tab.
    await run('only the window that owns the sound chimes; every window flags', () => {
      saveAttentionPrefs({ soundMode: 'chimes' });
      try {
        const heard = 'conv_owner_chimes';
        const unheard = 'conv_other_window';
        flags.push(heard, unheard);
        const owner = attentionHarness(heard, { owns: true });
        owner.live({ e: 'turn', result: 'done' });
        assert(owner.chimes() === 1, `the owner chimed ${owner.chimes()} times`);
        const other = attentionHarness(unheard, { owns: false });
        other.live({ e: 'turn', result: 'done' });
        assert(other.chimes() === 0, `a window that does not own the sound chimed ${other.chimes()} times`);
        assert(__attention.isFlagged(unheard), 'a window that does not own the sound must still flag the tab');
      } finally {
        saveAttentionPrefs({ soundMode: 'off' });
      }
    });

    // In Soundtrack mode an alert is a cue in the room, in the voice of the set
    // playing, and the chime stands in when there is no room to hear it: one
    // still loading, one switched off after faults, a connection down.
    await run('in Soundtrack mode an alert calls in the room, and chimes when the room cannot', () => {
      saveAttentionPrefs({ soundMode: 'soundtrack' });
      try {
        const called = 'conv_room_call';
        const fallen = 'conv_room_down';
        flags.push(called, fallen);
        const room = attentionHarness(called, { roomLive: true });
        room.live({ e: 'desk.start', desk: `${called}/t1`, parent: called }, { e: 'waiting', id: 'w1', kind: 'question', desk: `${called}/t1` });
        room.live({ e: 'waiting.clear', id: 'w1', desk: `${called}/t1` }, { e: 'turn', result: 'failed' });
        assert(room.calls.join() === `${called}:question,${called}:failed`, `the room was asked for [${room.calls.join()}]`);
        assert(room.chimes() === 0, `the room took the call and the chime played too (${room.chimes()})`);
        const none = attentionHarness(fallen, { roomLive: false });
        none.live({ e: 'turn', result: 'done' });
        assert(none.chimes() === 1, `with no room to hear it the alert chimed ${none.chimes()} times`);
      } finally {
        saveAttentionPrefs({ soundMode: 'off' });
      }
    });

    await run('initialising again stops the listening it replaces', () => {
      const first = attentionHarness('conv_reinit_a');
      attentionHarness('conv_reinit_b');
      assert(first.stopped(), 'the earlier feed listener was left running');
    });

    // ── The excuse for a turn that sent the user away ─────────────────────
    await run('a followed focus request excuses its turn’s rest; the next turn alerts', () => {
      const convId = 'conv_excuse';
      flags.push(convId);
      const { live, emit } = attentionHarness(convId);
      live({ e: 'phase', v: 'streaming' });
      const before = __attention.alertsFor(convId);
      emit({ type: 'conversation:focus-followed', data: { id: 'conv_elsewhere', from: convId } });

      live({ e: 'turn', result: 'done' });
      assert(__attention.alertsFor(convId) === before,
        `the turn that sent the user away must not alert when it rests — got ${__attention.alertsFor(convId) - before}`);
      assert(__attention.edgesFor(convId) > 0, 'precondition: the rest was heard');

      live({ e: 'phase', v: 'preparing' });
      live({ e: 'turn', result: 'done' });
      assert(__attention.alertsFor(convId) === before + 1,
        `the next turn's rest is news — expected one alert, got ${__attention.alertsFor(convId) - before}`);
    });

    await run('a rest that ends no turn does not carry its excuse into the next turn', () => {
      const convId = 'conv_excuse_nobump';
      flags.push(convId);
      const { live, emit } = attentionHarness(convId);
      live({ e: 'phase', v: 'streaming' });
      const before = __attention.alertsFor(convId);
      emit({ type: 'conversation:focus-followed', data: { id: 'conv_elsewhere', from: convId } });
      live({ e: 'phase', v: 'idle' }); // came to rest with no turn ended: a pause
      live({ e: 'phase', v: 'preparing' }); // the next turn starts
      live({ e: 'turn', result: 'done' });
      assert(__attention.alertsFor(convId) === before + 1,
        `the next turn's rest must alert — got ${__attention.alertsFor(convId) - before}`);
    });

    await run('a focus request from a conversation at rest excuses nothing', () => {
      const convId = 'conv_excuse_idle';
      flags.push(convId);
      const { live, emit } = attentionHarness(convId);
      const before = __attention.alertsFor(convId);
      emit({ type: 'conversation:focus-followed', data: { id: 'conv_elsewhere', from: convId } });
      live({ e: 'phase', v: 'preparing' });
      live({ e: 'turn', result: 'done' });
      assert(__attention.alertsFor(convId) === before + 1, 'an excuse taken at rest swallowed the next turn');
    });
  } finally {
    // Restore every pref touched and drop the mounted tabs. The prefs live in
    // localStorage, shared by every lane on this origin — hence the suite's
    // needsExclusiveRun.
    setTabHighlightEnabled(prefs.tabHighlight);
    setTabReorderEnabled(prefs.tabReorder);
    saveAttentionPrefs({ soundMode: prefs.soundMode });
    for (const tab of tabs) {
      const id = tab.dataset.conversationId;
      if (id) __attention.clearForTest(id);
      tab.remove();
    }
    for (const id of flags) __attention.clearForTest(id);
    // Last, so restoring the out-of-app signal re-syncs a title badge against an
    // empty flag set rather than the invented conversations above.
    setNotifyEnabled(prefs.notify);
  }

  return { passed, failed, errors };
}
