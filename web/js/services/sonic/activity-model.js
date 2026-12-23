//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Activity model for ambient activity sounds: activity events and a clock in,
 * per-desk transitions out. Pure — no audio, no DOM, no timers — so the room,
 * the settings preview and tests all drive it the same way, and a fake clock
 * is just numbers.
 *
 * A desk is one conversation (or a live sub-thread). For each it keeps the
 * facts — phase, tools and waits by id, last real progress, strain — and
 * derives one **dominant state**:
 * waiting > retrying > stalled > tool > compacting > thinking > writing > preparing > idle.
 * Among running tools, run > edit > web > search > read; a `run` still going
 * after `longAfter` seconds is `long`.
 *
 * - **Stall:** no real progress for `stallStreaming` seconds while streaming or
 *   thinking (`stallPreparing` while preparing). Never while a tool runs, a wait
 *   is open, or a retry backs off. Only progress counts: a zero-rate flow event
 *   is a heartbeat and never resets the clock.
 * - **Strain:** each failed `run` adds 1, or 1.5 when it re-runs the same
 *   command (same `sig`) with no edit since its last failure; a success eases
 *   it by 1.5; it halves every `strainHalfLife` seconds. A failure that leaves
 *   strain at `frustrateAt` or more also signals `frustrated`, at most once per
 *   `frustrateCooldown`. A first failing test is ordinary work.
 *
 * Every transition is emitted once. The vocabulary of outputs is the soundscape
 * contract (see `juggler/soundscape`).
 * @module services/sonic/activity-model
 */

/**
 * @typedef {{ t: number, desk: string } & (
 *   { e: 'phase', v: 'preparing'|'thinking'|'streaming'|'compacting'|'idle', tps?: number }
 *   | { e: 'flow', tps: number }
 *   | { e: 'tool.start', id: string, cat: string, sig?: string }
 *   | { e: 'tool.end', id: string, ok?: boolean, cancelled?: boolean }
 *   | { e: 'waiting', id: string, kind: 'question'|'approval' }
 *   | { e: 'waiting.clear', id: string }
 *   | { e: 'retry', backoff?: number }
 *   | { e: 'turn', result: 'done'|'failed'|'cancelled' }
 * )} ActivityEvent
 * One fact about a desk at scenario/server time `t` (seconds). `tps` is
 * tokens per second; `cat` is a tool category (read, search, edit, run, web,
 * or anything else); `sig` is an opaque signature for "the same command". A
 * cancelled tool ended because someone stopped it, not because it failed.
 */

/**
 * @typedef {{ desk: string, t: number } & (
 *   { type: 'state', state: string, prev: string, detail?: string }
 *   | { type: 'gesture', kind: string, detail?: { ok: boolean, long: boolean } }
 *   | { type: 'signal', kind: string, detail?: string|{ strain: number } }
 *   | { type: 'levels', busyness: number, strain: number }
 * )} ActivityOutput
 * A transition: a new dominant state; a gesture (`start:<cat>`,
 * `end:<cat>` with ok/long); a signal (`waiting` with its kind, `answered`,
 * `stalled`, `frustrated` with strain, `done`, `failed`, `cancelled`); or new
 * levels (busyness 0..1, strain ≥ 0).
 */

/**
 * @typedef {object} ActivityTunables
 * @property {number} longAfter - Seconds before a running `run` tool is long.
 * @property {number} stallStreaming - Seconds without progress before streaming/thinking stalls.
 * @property {number} stallPreparing - Seconds without progress before preparing stalls.
 * @property {number} frustrateAt - Strain at which a failure also signals frustration.
 * @property {number} frustrateCooldown - Minimum seconds between frustration signals.
 * @property {number} strainHalfLife - Seconds for strain to halve.
 */

/** @type {Readonly<ActivityTunables>} */
const ACTIVITY_DEFAULTS = Object.freeze({
  longAfter: 8,
  stallStreaming: 20,
  stallPreparing: 45,
  // Below 2.5 so decay can't keep an unchanged re-run (1 + 1.5) under it;
  // above 2 so fail, edit, fail stays ordinary work.
  frustrateAt: 2.25,
  frustrateCooldown: 20,
  strainHalfLife: 120,
});

/** @type {Readonly<Record<string, number>>} Which running tool a desk sounds as. */
const TOOL_RANK = Object.freeze({ run: 5, edit: 4, web: 3, search: 2, read: 1 });
/** @type {Readonly<Record<string, string>>} */
const PHASE_STATE = Object.freeze({ compacting: 'compacting', thinking: 'thinking', streaming: 'writing', preparing: 'preparing' });
const STALLABLE = new Set(['streaming', 'thinking', 'preparing']);

/**
 * Tokens per second as 0..1 on a log scale: 4 tok/s is 0, 120 tok/s is 1.
 * @param {number|undefined} tps
 * @returns {number} Busyness.
 */
function busynessOf(tps) {
  if (!(tps && tps > 0)) return 0;
  return Math.max(0, Math.min(1, Math.log(tps / 4) / Math.log(120 / 4)));
}

/**
 * @typedef {object} DeskFacts
 * @property {string} desk - The desk's id.
 * @property {string} phase - The last phase reported (or `retrying`).
 * @property {number} busy - Smoothed busyness, 0..1.
 * @property {Map<string, {cat: string, start: number, sig?: string, long: boolean}>} tools - Running tools by call id.
 * @property {Map<string, string>} waits - Open waits by request id, to their kind.
 * @property {number} lastProgress - Time of the last real progress.
 * @property {number} retryUntil - When the current retry's known backoff ends.
 * @property {boolean} stalled - Whether the desk is stalled.
 * @property {number} strain - Current strain.
 * @property {number} strainAt - Time strain was last decayed to.
 * @property {string|null} lastFail - Signature of the last failed run.
 * @property {boolean} editedSinceFail - Whether an edit finished since that failure.
 * @property {number} frustratedAt - Time of the last frustration signal.
 * @property {string} state - The dominant state last emitted.
 * @property {string} key - State and detail last emitted, to emit each change once.
 */

/**
 * @param {Partial<ActivityTunables>} [tunables] - Overrides of {@link ACTIVITY_DEFAULTS}.
 * @returns {{ apply: (ev: ActivityEvent) => ActivityOutput[], advance: (t: number) => ActivityOutput[],
 *   snapshot: () => { desk: string, state: string, detail?: string, busyness: number, strain: number }[],
 *   forget: (desk: string) => void }} The model.
 */
export function createActivityModel(tunables = {}) {
  const tun = { ...ACTIVITY_DEFAULTS, ...tunables };
  /** @type {Map<string, DeskFacts>} */
  const desks = new Map();

  /**
   * @param {string} desk
   * @returns {DeskFacts} The desk's facts, created on first mention.
   */
  function factsOf(desk) {
    let s = desks.get(desk);
    if (!s) {
      s = {
        desk, phase: 'idle', busy: 0, tools: new Map(), waits: new Map(), lastProgress: -Infinity, retryUntil: -Infinity,
        stalled: false, strain: 0, strainAt: 0, lastFail: null, editedSinceFail: false, frustratedAt: -Infinity,
        state: 'idle', key: 'idle|',
      };
      desks.set(desk, s);
    }
    return s;
  }

  /**
   * @param {DeskFacts} s
   * @returns {{ state: string, detail?: string }} The dominant state.
   */
  function dominant(s) {
    if (s.waits.size) return { state: 'waiting', detail: s.waits.values().next().value };
    if (s.phase === 'retrying') return { state: 'retrying' };
    if (s.stalled) return { state: 'stalled' };
    if (s.tools.size) {
      /** @type {{cat: string, long: boolean}|null} */
      let best = null;
      for (const tool of s.tools.values()) {
        if (!best || (TOOL_RANK[tool.cat] ?? 0) > (TOOL_RANK[best.cat] ?? 0)) best = tool;
      }
      if (best && best.cat === 'run' && best.long) return { state: 'long' };
      return { state: best && best.cat in TOOL_RANK ? best.cat : 'other' };
    }
    return { state: PHASE_STATE[s.phase] ?? 'idle' };
  }

  /**
   * @param {DeskFacts} s
   * @param {number} t
   * @param {ActivityOutput[]} out
   */
  function emitState(s, t, out) {
    const { state, detail } = dominant(s);
    const key = `${state}|${detail ?? ''}`;
    if (key === s.key) return;
    out.push({ type: 'state', desk: s.desk, t, state, prev: s.state, detail });
    s.state = state;
    s.key = key;
  }

  /**
   * @param {DeskFacts} s
   * @param {number} t
   */
  function decayStrain(s, t) {
    if (s.strain > 0 && t > s.strainAt) s.strain *= 0.5 ** ((t - s.strainAt) / tun.strainHalfLife);
    s.strainAt = Math.max(s.strainAt, t);
  }

  /**
   * Real progress: resets the stall clock and clears a stall.
   * @param {DeskFacts} s
   * @param {number} t
   */
  function progress(s, t) {
    s.lastProgress = t;
    s.stalled = false;
  }

  /**
   * @param {DeskFacts} s
   * @param {number} t
   * @param {ActivityOutput[]} out
   */
  function levels(s, t, out) {
    out.push({ type: 'levels', desk: s.desk, t, busyness: s.busy, strain: s.strain });
  }

  /**
   * @param {DeskFacts} s
   * @param {number|undefined} tps
   */
  function setTps(s, tps) {
    if (tps === undefined) return;
    s.busy += (busynessOf(tps) - s.busy) * 0.5;
  }

  /**
   * @param {DeskFacts} s
   * @param {number} t
   * @param {boolean} ok
   * @param {string|undefined} sig
   * @param {ActivityOutput[]} out
   */
  function runEnded(s, t, ok, sig, out) {
    if (ok) {
      s.strain = Math.max(0, s.strain - 1.5);
      s.lastFail = null;
    } else {
      // Running the same thing again with nothing changed weighs more.
      const same = !!sig && s.lastFail === sig && !s.editedSinceFail;
      s.strain += same ? 1.5 : 1;
      s.lastFail = sig ?? null;
      s.editedSinceFail = false;
      if (s.strain >= tun.frustrateAt && t - s.frustratedAt >= tun.frustrateCooldown) {
        s.frustratedAt = t;
        out.push({ type: 'signal', desk: s.desk, t, kind: 'frustrated', detail: { strain: s.strain } });
      }
    }
    levels(s, t, out);
  }

  return {
    /**
     * Time-driven transitions (long, stall) up to `t`.
     * @param {number} t
     * @returns {ActivityOutput[]} Transitions.
     */
    advance(t) {
      /** @type {ActivityOutput[]} */
      const out = [];
      for (const s of desks.values()) {
        for (const tool of s.tools.values()) {
          if (tool.cat === 'run' && !tool.long && t - tool.start >= tun.longAfter) tool.long = true;
        }
        const allowance = s.phase === 'preparing' ? tun.stallPreparing : tun.stallStreaming;
        if (!s.stalled && !s.tools.size && !s.waits.size && STALLABLE.has(s.phase) && t - s.lastProgress >= allowance) {
          s.stalled = true;
          out.push({ type: 'signal', desk: s.desk, t, kind: 'stalled' });
        }
        emitState(s, t, out);
      }
      return out;
    },

    /**
     * Apply one event at its time. Call {@link advance} to the event's time first.
     * @param {ActivityEvent} ev
     * @returns {ActivityOutput[]} Transitions.
     */
    apply(ev) {
      /** @type {ActivityOutput[]} */
      const out = [];
      const t = ev.t;
      const s = factsOf(ev.desk);
      decayStrain(s, t);
      switch (ev.e) {
        case 'phase':
          s.phase = ev.v;
          if (ev.v !== 'idle') progress(s, t);
          setTps(s, ev.tps);
          if (ev.tps !== undefined) levels(s, t, out);
          break;
        case 'flow':
          if (ev.tps > 0) progress(s, t);
          setTps(s, ev.tps);
          levels(s, t, out);
          break;
        case 'retry':
          // A known backoff: no stall while it runs (the phase excludes it).
          s.phase = 'retrying';
          s.retryUntil = t + (ev.backoff ?? 0);
          break;
        case 'tool.start':
          s.tools.set(ev.id, { cat: ev.cat, start: t, sig: ev.sig, long: false });
          progress(s, t);
          out.push({ type: 'gesture', desk: s.desk, t, kind: `start:${ev.cat}` });
          break;
        case 'tool.end': {
          const tool = s.tools.get(ev.id);
          if (!tool) break;
          s.tools.delete(ev.id);
          progress(s, t);
          const ok = ev.ok !== false;
          out.push({ type: 'gesture', desk: s.desk, t, kind: `end:${tool.cat}`, detail: { ok, long: tool.long } });
          if (tool.cat === 'edit') s.editedSinceFail = true;
          if (tool.cat === 'run' && !ev.cancelled) runEnded(s, t, ok, tool.sig, out);
          break;
        }
        case 'waiting':
          s.waits.set(ev.id, ev.kind);
          out.push({ type: 'signal', desk: s.desk, t, kind: 'waiting', detail: ev.kind });
          break;
        case 'waiting.clear':
          if (s.waits.delete(ev.id)) {
            progress(s, t);
            out.push({ type: 'signal', desk: s.desk, t, kind: 'answered' });
          }
          break;
        case 'turn':
          s.phase = 'idle';
          s.tools.clear();
          s.waits.clear();
          s.stalled = false;
          s.strain = 0;
          s.lastFail = null;
          out.push({ type: 'signal', desk: s.desk, t, kind: ev.result });
          levels(s, t, out);
          break;
        default:
          break;
      }
      emitState(s, t, out);
      return out;
    },

    /**
     * Each desk's current state, for a late listener or a rebuilt room.
     * @returns {{ desk: string, state: string, detail?: string, busyness: number, strain: number }[]} Desks.
     */
    snapshot() {
      return [...desks.values()].map((s) => ({ desk: s.desk, ...dominant(s), busyness: s.busy, strain: s.strain }));
    },

    /**
     * Drop a desk that has closed, so it is not in a later snapshot.
     * @param {string} desk - The desk.
     */
    forget(desk) {
      desks.delete(desk);
    },
  };
}
