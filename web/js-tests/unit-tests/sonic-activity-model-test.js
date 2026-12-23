//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Activity-model unit tests. The model turns activity events and a clock into
 * per-desk transitions for the ambient room. Everything it decides is silent
 * when wrong: a missed stall, a stall declared during a build, frustration on
 * the first failing test, a desk that goes quiet while a sibling tool still
 * runs. Each case drives it on a fake clock.
 * @module unit-tests/sonic-activity-model-test
 */

import { assert } from '../utilities/test-helpers.js';
import { createActivityModel } from '../../js/services/sonic/activity-model.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {import('../../js/services/sonic/activity-model.js').ActivityOutput} ActivityOutput */
/** @typedef {import('../../js/services/sonic/activity-model.js').ActivityEvent} ActivityEvent */

/**
 * Apply events in order (advancing the clock to each first) and then advance
 * to `until`; return every output.
 * @param {ReturnType<typeof createActivityModel>} model
 * @param {ActivityEvent[]} events
 * @param {number} until
 * @returns {ActivityOutput[]} Every output, in order.
 */
function drive(model, events, until) {
  /** @type {ActivityOutput[]} */
  const out = [];
  for (const ev of events) {
    out.push(...model.advance(ev.t), ...model.apply(ev));
  }
  out.push(...model.advance(until));
  return out;
}

/**
 * @param {ReturnType<typeof createActivityModel>} model
 * @param {string} desk
 * @returns {string} The desk's dominant state.
 */
const stateOf = (model, desk) => model.snapshot().find((s) => s.desk === desk)?.state ?? 'idle';

/**
 * @param {ActivityOutput[]} out
 * @param {string} kind
 * @returns {ActivityOutput[]} The signals of that kind.
 */
const signals = (out, kind) => out.filter((o) => o.type === 'signal' && o.kind === kind);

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
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  await run('dominant state: waiting beats a running tool, which beats writing', () => {
    const m = createActivityModel();
    drive(m, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'tool.start', id: 'r1', cat: 'read' },
    ], 1);
    assert(stateOf(m, 'a') === 'read', `expected read over writing, got ${stateOf(m, 'a')}`);
    drive(m, [{ t: 2, desk: 'a', e: 'waiting', id: 'w1', kind: 'approval' }], 2);
    assert(stateOf(m, 'a') === 'waiting', `expected waiting over a tool, got ${stateOf(m, 'a')}`);
  });

  await run('parallel tools: ending one leaves the desk in its sibling', () => {
    const m = createActivityModel();
    drive(m, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'tool.start', id: 'r1', cat: 'read' },
      { t: 1, desk: 'a', e: 'tool.start', id: 'r2', cat: 'read' },
      { t: 2, desk: 'a', e: 'tool.end', id: 'r1', ok: true },
    ], 2);
    assert(stateOf(m, 'a') === 'read', `expected still reading while r2 runs, got ${stateOf(m, 'a')}`);
  });

  await run('a run tool becomes long at 8 s, not before', () => {
    const m = createActivityModel();
    drive(m, [{ t: 0, desk: 'a', e: 'tool.start', id: 'b', cat: 'run' }], 7.9);
    assert(stateOf(m, 'a') === 'run', `expected run at 7.9 s, got ${stateOf(m, 'a')}`);
    drive(m, [], 8);
    assert(stateOf(m, 'a') === 'long', `expected long at 8 s, got ${stateOf(m, 'a')}`);
  });

  await run('streaming with no progress for 20 s stalls once, and real progress clears it', () => {
    const m = createActivityModel();
    const before = drive(m, [{ t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 }], 19.9);
    assert(signals(before, 'stalled').length === 0, 'stalled before 20 s');
    const at = drive(m, [], 30);
    assert(signals(at, 'stalled').length === 1, `expected one stall signal, got ${signals(at, 'stalled').length}`);
    assert(stateOf(m, 'a') === 'stalled', `expected stalled, got ${stateOf(m, 'a')}`);
    drive(m, [{ t: 31, desk: 'a', e: 'flow', tps: 30 }], 31);
    assert(stateOf(m, 'a') === 'writing', `expected writing after progress, got ${stateOf(m, 'a')}`);
  });

  await run('a heartbeat (zero-rate flow) never counts as progress', () => {
    const m = createActivityModel();
    const out = drive(m, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 8, desk: 'a', e: 'flow', tps: 0 },
      { t: 16, desk: 'a', e: 'flow', tps: 0 },
    ], 20);
    assert(signals(out, 'stalled').length === 1, 'heartbeats must not hold off the stall at 20 s');
  });

  await run('no stall while a tool runs, a wait is open, or a retry backs off', () => {
    const tool = createActivityModel();
    const a = drive(tool, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'tool.start', id: 'b', cat: 'run' },
    ], 90);
    assert(signals(a, 'stalled').length === 0, 'stalled during a running tool');
    const wait = createActivityModel();
    const b = drive(wait, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'waiting', id: 'w', kind: 'question' },
    ], 90);
    assert(signals(b, 'stalled').length === 0, 'stalled while waiting for the user');
    const retry = createActivityModel();
    const c = drive(retry, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'retry', backoff: 60 },
    ], 50);
    assert(signals(c, 'stalled').length === 0, 'stalled during a known retry backoff');
  });

  await run('preparing gets 45 s before it stalls', () => {
    const m = createActivityModel();
    const early = drive(m, [{ t: 0, desk: 'a', e: 'phase', v: 'preparing' }], 44);
    assert(signals(early, 'stalled').length === 0, 'preparing stalled before 45 s');
    const late = drive(m, [], 45);
    assert(signals(late, 'stalled').length === 1, 'preparing did not stall at 45 s');
  });

  await run('a first failure is ordinary; re-running it unchanged is frustration', () => {
    const m = createActivityModel();
    const first = drive(m, [
      { t: 0, desk: 'a', e: 'tool.start', id: 't1', cat: 'run', sig: 'test' },
      { t: 2, desk: 'a', e: 'tool.end', id: 't1', ok: false },
    ], 3);
    assert(signals(first, 'frustrated').length === 0, 'frustration on the first failure');
    const second = drive(m, [
      { t: 4, desk: 'a', e: 'tool.start', id: 't2', cat: 'run', sig: 'test' },
      { t: 6, desk: 'a', e: 'tool.end', id: 't2', ok: false },
    ], 8);
    assert(signals(second, 'frustrated').length === 1, 'no frustration when the same failing command ran again unchanged');
  });

  await run('an edit between failures weighs less; a success eases strain', () => {
    const m = createActivityModel();
    const out = drive(m, [
      { t: 0, desk: 'a', e: 'tool.start', id: 't1', cat: 'run', sig: 'test' },
      { t: 2, desk: 'a', e: 'tool.end', id: 't1', ok: false },
      { t: 3, desk: 'a', e: 'tool.start', id: 'e1', cat: 'edit' },
      { t: 4, desk: 'a', e: 'tool.end', id: 'e1', ok: true },
      { t: 5, desk: 'a', e: 'tool.start', id: 't2', cat: 'run', sig: 'test' },
      { t: 7, desk: 'a', e: 'tool.end', id: 't2', ok: false },
    ], 9);
    assert(signals(out, 'frustrated').length === 0, 'fail, edit, fail is ordinary work');
    const after = drive(m, [
      { t: 10, desk: 'a', e: 'tool.start', id: 't3', cat: 'run', sig: 'test' },
      { t: 12, desk: 'a', e: 'tool.end', id: 't3', ok: true },
      { t: 13, desk: 'a', e: 'tool.start', id: 't4', cat: 'run', sig: 'other' },
      { t: 15, desk: 'a', e: 'tool.end', id: 't4', ok: false },
    ], 16);
    assert(signals(after, 'frustrated').length === 0, 'a success should have eased the strain');
  });

  await run('frustration has a cooldown', () => {
    const m = createActivityModel();
    /** @type {ActivityEvent[]} */
    const evs = [];
    for (let i = 0; i < 4; i++) {
      evs.push({ t: i * 3, desk: 'a', e: 'tool.start', id: `t${i}`, cat: 'run', sig: 'test' });
      evs.push({ t: i * 3 + 1, desk: 'a', e: 'tool.end', id: `t${i}`, ok: false });
    }
    const out = drive(m, evs, 14);
    assert(signals(out, 'frustrated').length === 1, `expected one frustration within 20 s, got ${signals(out, 'frustrated').length}`);
  });

  await run('turn end signals its result and leaves the desk idle', () => {
    const m = createActivityModel();
    const out = drive(m, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 1, desk: 'a', e: 'tool.start', id: 'b', cat: 'run' },
      { t: 2, desk: 'a', e: 'turn', result: 'failed' },
    ], 3);
    assert(signals(out, 'failed').length === 1, 'turn end did not signal failed');
    assert(stateOf(m, 'a') === 'idle', `expected idle after turn end, got ${stateOf(m, 'a')}`);
  });

  await run('only a known wait answers; desks are independent', () => {
    const m = createActivityModel();
    const out = drive(m, [
      { t: 0, desk: 'a', e: 'waiting', id: 'w', kind: 'question' },
      { t: 1, desk: 'b', e: 'waiting.clear', id: 'w' },
      { t: 2, desk: 'a', e: 'waiting.clear', id: 'nope' },
    ], 3);
    assert(signals(out, 'answered').length === 0, 'answered on an unknown or other desk\'s wait');
    assert(stateOf(m, 'a') === 'waiting', 'desk a stopped waiting without its own answer');
    const done = drive(m, [{ t: 4, desk: 'a', e: 'waiting.clear', id: 'w' }], 4);
    assert(signals(done, 'answered').length === 1, 'the real answer did not signal answered');
  });

  await run('a cancelled run neither strains nor eases', () => {
    const m = createActivityModel();
    const out = drive(m, [
      { t: 0, desk: 'a', e: 'tool.start', id: 't1', cat: 'run', sig: 'test' },
      { t: 2, desk: 'a', e: 'tool.end', id: 't1', ok: false, cancelled: true },
      { t: 3, desk: 'a', e: 'tool.start', id: 't2', cat: 'run', sig: 'test' },
      { t: 4, desk: 'a', e: 'tool.end', id: 't2', ok: false, cancelled: true },
    ], 5);
    assert(m.snapshot().find((s) => s.desk === 'a')?.strain === 0, 'a stopped run counted as a failure');
    assert(signals(out, 'frustrated').length === 0, 'stopping a run twice frustrated');
    const ends = out.filter((o) => o.type === 'gesture' && o.kind === 'end:run');
    assert(ends.length === 2, `${ends.length} run gestures for two stopped runs`);
    const eased = drive(m, [
      { t: 6, desk: 'a', e: 'tool.start', id: 't3', cat: 'run', sig: 'test' },
      { t: 7, desk: 'a', e: 'tool.end', id: 't3', ok: false },
      { t: 8, desk: 'a', e: 'tool.start', id: 't4', cat: 'run', sig: 'test' },
      { t: 9, desk: 'a', e: 'tool.end', id: 't4', ok: false, cancelled: true },
    ], 10);
    assert((m.snapshot().find((s) => s.desk === 'a')?.strain ?? 0) > 0.9, 'a stopped run eased the strain of a real failure');
    assert(signals(eased, 'frustrated').length === 0, 'frustrated on a stopped run');
  });

  await run('a forgotten desk leaves the snapshot', () => {
    const m = createActivityModel();
    drive(m, [
      { t: 0, desk: 'a', e: 'phase', v: 'streaming', tps: 40 },
      { t: 0, desk: 'b', e: 'phase', v: 'thinking' },
    ], 1);
    m.forget('a');
    m.forget('nope');
    assert(m.snapshot().map((s) => s.desk).join(',') === 'b', `snapshot: ${m.snapshot().map((s) => s.desk).join(',')}`);
    assert(m.advance(60).every((o) => o.desk !== 'a'), 'a forgotten desk still stalls');
  });

  return { passed, failed, errors };
}
