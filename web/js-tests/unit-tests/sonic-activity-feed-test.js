//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Activity feed client tests. Everything here fails silently: a frame missed
 * between the snapshot and the subscription, a gap nobody notices, a seed played
 * as if it just happened, or a snapshot's ages lost all sound plausible and
 * describe the wrong room. Subscribe, fetch, the connection and the clock are
 * fakes, so nothing waits on time.
 * @module unit-tests/sonic-activity-feed-test
 */

import { assert } from '../utilities/test-helpers.js';
import { createActivityFeed, deskId, listenToActivity } from '../../js/services/sonic/activity-feed.js';
import { toolCategory } from '../../js/services/sonic/tool-categories.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {import('../../js/services/sonic/activity-feed.js').FeedBatch} FeedBatch */
/** @typedef {import('../../js/services/sonic/activity-feed.js').ActivityFrame} ActivityFrame */
/** @typedef {import('../../js/protocol/server-wire-types.gen.js').ActivityDelta} ActivityDelta */

/** Server clock at the fake's snapshots, Unix ms. */
const SERVER_NOW = 1_700_000_000_000;

/**
 * A feed wired to fakes.
 * @returns {{ batches: FeedBatch[], lost: number[], fetches: { resolve: (f: ActivityFrame) => void, reject: (e: Error) => void }[],
 *   order: string[], scheduled: (() => void)[], push: (f: ActivityFrame) => void, resync: () => void, close: () => void,
 *   setNow: (s: number) => void, unsubscribed: () => boolean, stop: () => void }} The rig.
 */
function rig() {
  /** @type {FeedBatch[]} */
  const batches = [];
  /** @type {number[]} */
  const lost = [];
  /** @type {{ resolve: (f: ActivityFrame) => void, reject: (e: Error) => void }[]} */
  const fetches = [];
  /** @type {string[]} */
  const order = [];
  /** @type {(() => void)[]} */
  const scheduled = [];
  /** @type {((event: unknown) => void)|null} */
  let listener = null;
  /** @type {(() => void)|undefined} */
  let onResync;
  /** @type {(() => void)|null} */
  let closer = null;
  let off = false;
  let now = 100;
  const feed = createActivityFeed({
    onBatch: (b) => { batches.push(b); },
    onLost: () => { lost.push(now); },
    subscribe: (topic, key, fn, opts) => {
      order.push(`subscribe:${topic}:${key}`);
      listener = fn;
      onResync = opts.onResync;
      return () => { off = true; };
    },
    fetchSnapshot: () => {
      order.push('fetch');
      return new Promise((resolve, reject) => { fetches.push({ resolve, reject }); });
    },
    onClose: (fn) => { closer = fn; return () => { closer = null; }; },
    now: () => now,
    schedule: (fn) => { scheduled.push(fn); },
  });
  return {
    batches, lost, fetches, order, scheduled,
    push: (f) => listener?.(f),
    resync: () => onResync?.(),
    close: () => closer?.(),
    setNow: (s) => { now = s; },
    unsubscribed: () => off,
    stop: () => feed.stop(),
  };
}

/** Let a resolved fetch's continuations run. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/**
 * @param {string} epoch
 * @param {number} rev
 * @param {Partial<ActivityDelta>[]} events
 * @param {{ now?: number, seed?: boolean }} [extra]
 * @returns {ActivityFrame} A frame.
 */
function frame(epoch, rev, events, extra = {}) {
  return { type: 'activity', epoch, rev, ...extra, events: events.map((e) => /** @type {ActivityDelta} */ ({ t: SERVER_NOW, conv: 'c1', e: 'phase', ...e })) };
}

/**
 * @param {FeedBatch|undefined} b
 * @returns {string} The batch's events, compactly.
 */
function describe(b) {
  if (!b) return '(none)';
  return b.events.map((ev) => `${ev.desk}:${ev.e}${'v' in ev ? `=${ev.v}` : ''}${'cat' in ev ? `=${ev.cat}` : ''}`).join(' ');
}

/**
 * @returns {Promise<TestResult>} Resolves to counts of passed/failed assertions and any error messages.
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
  async function run(label, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await run('tools are heard by category', () => {
    /** @type {[string|undefined, string][]} */
    const table = [['read', 'read'], ['batch_read', 'read'], ['query_code', 'read'], ['grep', 'search'], ['Glob', 'search'],
      ['batch_grep', 'search'], ['edit', 'edit'], ['write', 'edit'], ['bash', 'run'], ['run_code', 'run'], ['Monitor', 'run'],
      ['WebFetch', 'web'], ['WebSearch', 'web'], ['create_thread', 'delegate'], ['Explore', 'delegate'], ['Research', 'delegate'],
      ['AskUserQuestion', 'ask'], ['mcp__github__search', 'other'], ['toString', 'other'], [undefined, 'other']];
    for (const [name, want] of table) assert(toolCategory(name) === want, `${name} is ${toolCategory(name)}, not ${want}`);
    assert(deskId('c1', '') === 'c1' && deskId('c1', 't2') === 'c1/t2', 'desk ids');
  });

  await run('subscribes before it reads the snapshot, and keeps what came between', async () => {
    const r = rig();
    assert(r.order.join(',') === 'subscribe:activity:,fetch', `order: ${r.order.join(',')}`);
    r.push(frame('e1', 4, [{ e: 'phase', v: 'thinking' }]));
    r.push(frame('e1', 5, [{ e: 'phase', v: 'streaming' }]));
    r.fetches[0]?.resolve(frame('e1', 4, [{ e: 'thread.start', parent: '' }, { e: 'phase', v: 'thinking' }], { now: SERVER_NOW }));
    await settle();
    assert(r.batches.length === 2, `${r.batches.length} batches`);
    const [reset, live] = r.batches;
    assert(reset?.reset === true && reset.silent === true, 'the snapshot is not a silent reset');
    assert(describe(reset) === 'c1:desk.start c1:phase=thinking', `reset: ${describe(reset)}`);
    assert(live?.reset === false && live.silent === false, 'the buffered frame is not live');
    assert(describe(live) === 'c1:phase=streaming', `live: ${describe(live)} (rev 4 is in the snapshot, 5 is not)`);
    r.stop();
    assert(r.unsubscribed(), 'stop did not unsubscribe');
  });

  await run('translates the wire into model events', async () => {
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 0, [], { now: SERVER_NOW }));
    await settle();
    r.push(frame('e1', 1, [
      { e: 'thread.start', thread: 't2', parent: '' },
      { e: 'phase', thread: 't2', v: 'tools' },
      { e: 'tool.start', thread: 't2', id: 'a', tool: 'grep', sig: 's' },
      { e: 'tool.end', thread: 't2', id: 'a', tool: 'grep' },
      { e: 'tool.start', thread: 't2', id: 'b', tool: 'bash' },
      { e: 'tool.end', thread: 't2', id: 'b', tool: 'bash', fail: true },
      { e: 'tool.start', thread: 't2', id: 'c', tool: 'bash' },
      { e: 'tool.end', thread: 't2', id: 'c', tool: 'bash', cancelled: true },
      { e: 'waiting', id: 'q', kind: 'question' },
      { e: 'retry', backoff: 5 },
      { e: 'turn', thread: 't2', result: 'done' },
      { e: 'thread.end', thread: 't2' },
      { e: 'some.future.event' },
    ]));
    const evs = /** @type {Record<string, unknown>[]} */ (r.batches[1]?.events ?? []);
    assert(evs.length === 13, `${evs.length} events: ${describe(r.batches[1])}`);
    const [root, start, phase, s1, e1, , e2, , e3, wait, retry, turn, end] = evs;
    // The worker sends no thread.start for a root: the feed opens it on the
    // conversation's first event, ahead of the sub-thread opened under it.
    assert(root?.e === 'desk.start' && root.desk === 'c1' && root.parent === null && root.conv === 'c1', `root desk: ${JSON.stringify(root)}`);
    assert(start?.e === 'desk.start' && start.desk === 'c1/t2' && start.parent === 'c1' && start.conv === 'c1', `child desk: ${JSON.stringify(start)}`);
    assert(phase?.v === 'preparing', `phase tools became ${phase?.v}`);
    assert(s1?.cat === 'search' && s1.sig === 's' && s1.id === 'a', `tool.start: ${JSON.stringify(s1)}`);
    assert(e1?.ok === true && !e1.cancelled, `ok end: ${JSON.stringify(e1)}`);
    assert(e2?.ok === false && !e2.cancelled, `failed end: ${JSON.stringify(e2)}`);
    assert(e3?.ok === false && e3.cancelled === true, `cancelled end: ${JSON.stringify(e3)}`);
    assert(wait?.desk === 'c1' && wait.kind === 'question' && wait.id === 'q', `waiting: ${JSON.stringify(wait)}`);
    assert(retry?.backoff === 5, `retry: ${JSON.stringify(retry)}`);
    assert(turn?.result === 'done', `turn: ${JSON.stringify(turn)}`);
    assert(end?.e === 'desk.end' && end.desk === 'c1/t2', `thread.end: ${JSON.stringify(end)}`);
    const roots = (r.batches[1]?.events ?? []).filter((ev) => ev.e === 'desk.start' && ev.desk === 'c1');
    assert(roots.length === 1, `the root desk was opened ${roots.length} times`);
    assert(evs.every((ev) => ev.conv === 'c1'), 'every event must name its conversation');
    r.push(frame('e1', 2, [{ e: 'thread.end' }, { e: 'phase', v: 'idle' }]));
    assert(!(r.batches[2]?.events ?? []).some((ev) => ev.e === 'desk.end'), 'the root desk closed before its conversation did');
    r.stop();
  });

  await run('a snapshot keeps the ages of what it describes; live batches keep their spacing', async () => {
    const r = rig();
    r.setNow(500);
    r.fetches[0]?.resolve(frame('e1', 7, [
      { e: 'thread.start', parent: '', t: SERVER_NOW - 60_000 },
      { e: 'phase', v: 'tools', t: SERVER_NOW - 12_000 },
      { e: 'tool.start', id: 'x', tool: 'bash', t: SERVER_NOW - 10_000 },
      { e: 'waiting', id: 'w', kind: 'approval', t: SERVER_NOW + 3_000 },
    ], { now: SERVER_NOW }));
    await settle();
    const ts = (r.batches[0]?.events ?? []).map((ev) => ev.t);
    assert(ts.join(',') === '440,488,490,500', `snapshot times: ${ts.join(',')} (a time past the server's clock is now)`);
    r.setNow(600);
    r.push(frame('e1', 8, [{ e: 'tool.end', id: 'x', tool: 'bash', t: SERVER_NOW + 2_000 }, { e: 'phase', v: 'streaming', t: SERVER_NOW + 2_500 }]));
    const live = (r.batches[1]?.events ?? []).map((ev) => ev.t);
    assert(live.join(',') === '599.5,600', `live times: ${live.join(',')}`);
    r.setNow(590);
    r.push(frame('e1', 9, [{ e: 'flow', tps: 30, t: SERVER_NOW + 2_600 }]));
    const later = r.batches[2]?.events[0]?.t ?? -1;
    assert(later >= 600, `time ran backwards to ${later}`);
    r.stop();
  });

  await run('a seed is taken up silently', async () => {
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 1, [], { now: SERVER_NOW }));
    await settle();
    r.push(frame('e1', 2, [{ conv: 'c9', e: 'thread.start', parent: '' }, { conv: 'c9', e: 'phase', v: 'thinking' }], { seed: true }));
    const b = r.batches[1];
    assert(b?.silent === true && b.reset === false, `seed batch: ${JSON.stringify(b && { reset: b.reset, silent: b.silent })}`);
    assert(describe(b) === 'c9:desk.start c9:phase=thinking', `seed: ${describe(b)}`);
    r.stop();
  });

  await run('a gap, a new epoch or a reconnect reads the snapshot again', async () => {
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 1, [], { now: SERVER_NOW }));
    await settle();
    r.push(frame('e1', 1, [{ e: 'phase', v: 'thinking' }]));
    assert(r.batches.length === 1 && r.fetches.length === 1, 'a repeated frame was not ignored');
    r.push(frame('e1', 3, [{ e: 'phase', v: 'thinking' }]));
    assert(r.fetches.length === 2, 'a gap did not refetch');
    assert(r.batches.length === 1, 'the frame after a gap was applied');
    r.fetches[1]?.resolve(frame('e1', 3, [{ e: 'thread.start', parent: '' }], { now: SERVER_NOW }));
    await settle();
    assert(r.batches[1]?.reset === true, 'no reset after the gap');
    r.push(frame('e2', 1, [{ e: 'phase', v: 'thinking' }]));
    assert(r.fetches.length === 3, 'a new epoch did not refetch');
    r.fetches[2]?.resolve(frame('e2', 1, [], { now: SERVER_NOW }));
    await settle();
    r.push(frame('e2', 2, [{ e: 'phase', v: 'streaming' }]));
    // The new picture was empty, so the conversation's next word opens its root again.
    assert(describe(r.batches.at(-1)) === 'c1:desk.start c1:phase=streaming', `after the epoch: ${describe(r.batches.at(-1))}`);
    r.resync();
    assert(r.fetches.length === 4, 'a reconnect did not refetch');
    r.stop();
  });

  await run('losing the connection is reported, and nothing is applied until the snapshot is read again', async () => {
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 1, [], { now: SERVER_NOW }));
    await settle();
    r.close();
    assert(r.lost.length === 1, 'the loss was not reported');
    r.push(frame('e1', 2, [{ e: 'phase', v: 'thinking' }]));
    assert(r.batches.length === 1, 'a frame was applied while cut off');
    r.resync();
    r.fetches[1]?.resolve(frame('e1', 2, [], { now: SERVER_NOW }));
    await settle();
    assert(r.batches[1]?.reset === true, 'no reset after reconnecting');
    r.stop();
  });

  await run('a failed snapshot is tried again, and a stale one is dropped', async () => {
    const r = rig();
    r.fetches[0]?.reject(new Error('offline'));
    await settle();
    assert(r.scheduled.length === 1, 'no retry was scheduled');
    r.scheduled[0]?.();
    assert(r.fetches.length === 2, 'the retry did not fetch');
    r.resync();
    r.fetches[1]?.resolve(frame('e1', 9, [{ e: 'thread.start', parent: '' }], { now: SERVER_NOW }));
    await settle();
    assert(r.batches.length === 0, 'a snapshot overtaken by a newer read was applied');
    r.fetches[2]?.resolve(frame('e1', 9, [], { now: SERVER_NOW }));
    await settle();
    assert(r.batches.length === 1, 'the newest snapshot was not applied');
    r.stop();
    r.scheduled.length = 0;
    r.fetches.length = 0;
  });

  await run('a conversation\'s end closes every desk it had', async () => {
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 1, [
      { e: 'thread.start', parent: '' }, { e: 'thread.start', thread: 't1', parent: '' },
      { e: 'thread.start', thread: 't2', parent: 't1' }, { conv: 'c2', e: 'thread.start', parent: '' },
    ], { now: SERVER_NOW }));
    await settle();
    const nested = r.batches[0]?.events.find((ev) => ev.desk === 'c1/t2');
    assert(!!nested && 'parent' in nested && nested.parent === 'c1/t1', `nested parent: ${JSON.stringify(nested)}`);
    r.push(frame('e1', 2, [{ e: 'conv.end' }]));
    const ends = (r.batches[1]?.events ?? []).map((ev) => `${ev.desk}:${ev.e}`).join(' ');
    assert(ends === 'c1/t2:desk.end c1/t1:desk.end c1:desk.end', `conv.end: ${ends}`);
    r.push(frame('e1', 3, [{ e: 'conv.end' }]));
    assert((r.batches[2]?.events.length ?? 0) === 0, 'a second conv.end closed desks again');
    r.stop();
  });

  await run('a conversation heard only through its facts is closed by its end too', async () => {
    // The server opens no desk for a conversation's root: it is the
    // conversation. A desk still waiting when its conversation goes must go too.
    const r = rig();
    r.fetches[0]?.resolve(frame('e1', 1, [{ conv: 'c3', e: 'waiting', id: 'w', kind: 'approval' }], { now: SERVER_NOW }));
    await settle();
    r.push(frame('e1', 2, [{ conv: 'c3', e: 'conv.end' }]));
    const ends = (r.batches[1]?.events ?? []).map((ev) => `${ev.desk}:${ev.e}`).join(' ');
    assert(ends === 'c3:desk.end', `conv.end of a root-only conversation: ${ends || '(nothing)'}`);
    r.stop();
  });

  // The window's one feed, shared by the alerts and the live soundscape: a listener that
  // joins late must still start from a picture, one that throws must not keep
  // a batch from the others, and the feed must close with its last listener.
  await run('the shared feed: one feed for every listener, a picture for a late one, closed by the last', async () => {
    /** @type {{ opts: import('../../js/services/sonic/activity-feed.js').ActivityFeedOptions, resyncs: number, stopped: boolean }[]} */
    const made = [];
    const create = (/** @type {import('../../js/services/sonic/activity-feed.js').ActivityFeedOptions} */ opts) => {
      const f = { opts, resyncs: 0, stopped: false };
      made.push(f);
      return { stop() { f.stopped = true; }, resync() { f.resyncs++; } };
    };
    /** @type {string[]} */
    const heard = [];
    const stopA = listenToActivity({ onBatch: () => { heard.push('a'); throw new Error('a is broken'); } }, create);
    const stopB = listenToActivity({ onBatch: () => { heard.push('b'); }, onLost: () => { heard.push('b lost'); } }, create);
    assert(made.length === 1, `${made.length} feeds were opened for two listeners`);
    assert(made[0]?.resyncs === 1, 'the late listener was given no picture');
    made[0]?.opts.onBatch({ reset: true, silent: true, events: [] });
    made[0]?.opts.onLost?.();
    assert(heard.join(',') === 'a,b,b lost', `heard: ${heard.join(',')} (a listener that throws must not keep the batch from the rest)`);
    stopA();
    assert(!made[0]?.stopped, 'the feed closed with a listener still on it');
    stopB();
    assert(made[0]?.stopped === true, 'the feed outlived its last listener');
    const stopC = listenToActivity({ onBatch: () => {} }, create);
    assert(made.length === 2, 'a listener after the last one left did not open a new feed');
    stopC();
  });

  return { passed, failed, errors };
}
