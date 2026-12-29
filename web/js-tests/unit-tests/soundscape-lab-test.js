//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Soundscape Lab engine tests. What goes wrong here is silent: a button that
 * plays a different purpose from the one it names, a reload that keeps playing
 * the old code (or plays every desk's entry again), a sound the room held back
 * with nothing saying why, and a mute on the live soundscape that outlives the lab.
 * The room is real, on an `OfflineAudioContext`; the soundscape records its
 * calls.
 * @module unit-tests/soundscape-lab-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape, { SOUND_PURPOSES, findSoundPurpose, loadSamples } from '../../sdk/soundscape.js';
import { extractErrorMessage as extractMessage } from '../../sdk/lib/error-utils.js';
import { createActivityModel } from '../../js/services/sonic/activity-model.js';
import { checkLabSoundscape, createLab, renderScenario, silentPurposes, wavFile } from '../../js/services/sonic/lab.js';
import { SCENARIOS, findScenario } from '../../js/services/sonic/scenarios.js';
import labMeta from '../../extensions/juggler-core/pins/soundscape-lab-pin.meta.js';
import { createRoom } from '../../js/services/sonic/room.js';
import { createLiveMute } from '../../js/services/sonic/live-mute.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {{ ensemble: number, desk: number, fn: string, args: any[] }} Call */
/** @typedef {import('../../js/services/sonic/lab.js').LabDesk} LabDesk */
/** @typedef {import('../../js/services/sonic/lab.js').LabTraceEntry} LabTraceEntry */
/** @typedef {import('../../js/services/sonic/lab.js').LabFault} LabFault */

/**
 * A soundscape class whose performers record every call into `calls`.
 * @param {Call[]} calls - Where calls go.
 * @param {{ throwOn?: string }} [options] - A performer call that throws.
 * @returns {typeof Soundscape} The class.
 */
function recordingSoundscape(calls, { throwOn } = {}) {
  let ensembles = 0;
  return class RecordingSoundscape extends Soundscape {
    static MANIFEST = {
      id: 'recording', name: 'Recording', version: '1.0.0', description: 'Records its calls', gestures: ['start:*', 'end:run'],
    };

    /** @returns {import('juggler/soundscape').SoundEnsemble} An ensemble that records. */
    createEnsemble() {
      const ensemble = ++ensembles;
      let desks = 0;
      return {
        createPerformer: () => {
          const desk = ++desks;
          /**
           * @param {string} fn
           * @returns {(...args: any[]) => void} A recorder.
           */
          const r = (fn) => (...args) => {
            if (fn === throwOn) throw new Error(`${fn} broke`);
            calls.push({ ensemble, desk, fn, args });
          };
          return {
            setState: r('setState'), gesture: r('gesture'), signal: r('signal'), setLevels: r('setLevels'), restore: r('restore'), dispose: r('dispose'),
          };
        },
        advance: () => {},
        roomChanged: () => {},
        dispose: () => { calls.push({ ensemble, desk: 0, fn: 'disposeEnsemble', args: [] }); },
      };
    }
  };
}

/**
 * A soundscape that plays a short tone for each state, gesture or signal in
 * `kinds` (a state's when it is entered) and nothing for anything else.
 * @param {string[]} kinds - What sounds.
 * @returns {typeof Soundscape} The class.
 */
function tonesOn(kinds) {
  return class Tones extends Soundscape {
    static MANIFEST = { id: 'tones', name: 'Tones', version: '1.0.0', description: 'Beeps for some', gestures: ['start:*', 'end:run'] };

    /**
     * @param {{ ctx: BaseAudioContext }} host
     * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
     */
    createEnsemble({ ctx }) {
      return {
        createPerformer: (_seed, { buses }) => {
          /**
           * @param {string} kind
           * @param {number} when
           * @param {AudioNode} bus
           */
          const beep = (kind, when, bus) => {
            if (!kinds.includes(kind)) return;
            const osc = ctx.createOscillator();
            const g = ctx.createGain();
            g.gain.value = 0.3;
            osc.connect(g).connect(bus);
            osc.start(when);
            osc.stop(when + 0.3);
          };
          return {
            setState: (state, when) => beep(state, when, buses.texture),
            gesture: (kind, when) => beep(kind, when, buses.gesture),
            signal: (kind, when) => beep(kind, when, buses.signal),
            setLevels: () => {},
            restore: () => {},
            dispose: () => {},
          };
        },
        advance: () => {},
        roomChanged: () => {},
        dispose: () => {},
      };
    }
  };
}

/**
 * A lab on an offline context, with everything outside it a fake.
 * @param {typeof Soundscape} SoundscapeClass - What it plays.
 * @param {import('../../js/services/sonic/live-mute.js').LiveMute} [liveMute] - A real mute, in place of the counting one.
 * @param {Partial<import('../../js/services/sonic/lab.js').LabDeps>} [deps] - Real parts in place of the fakes.
 * @returns {any} The rig.
 */
function labRig(SoundscapeClass, liveMute, deps = {}) {
  const ac = new window.OfflineAudioContext(2, 22050, 22050);
  /** @type {(() => void)[]} */
  const laters = [];
  const counting = { holds: 0, releases: 0, hold() { counting.holds++; }, release() { counting.releases++; } };
  const mute = liveMute ?? counting;
  /** @type {string[]} */
  const reports = [];
  /**
   * @param {() => void} fn
   * @returns {() => void} Its cancel.
   */
  const later = (fn) => { laters.push(fn); return () => { const i = laters.indexOf(fn); if (i >= 0) laters.splice(i, 1); }; };
  const lab = createLab({
    runOnContext: (fn) => fn(/** @type {AudioContext} */ (/** @type {unknown} */ (ac))),
    onContextRebuilt: () => () => {},
    audioSink: (c) => c.destination,
    createRoom: (opts) => createRoom({ ...opts, acquire: () => () => {}, later }),
    loadSamples: async () => ({ get: () => null, has: () => false }),
    every: () => () => {},
    later,
    report: (source) => { reports.push(source); },
    mute,
    wallNow: () => 1234,
    random: () => 0.5,
    ...deps,
  });
  lab.setSoundscape({ key: 'test/recording', name: 'Recording', SoundscapeClass });
  return { ac, lab, laters, mute, reports, runLaters() { for (const fn of laters.splice(0)) fn(); } };
}

/**
 * @param {Call[]} calls
 * @param {string} fn
 * @param {number} [ensemble]
 * @returns {Call[]} The calls to `fn` (on one ensemble's performers).
 */
const callsTo = (calls, fn, ensemble) => calls.filter((c) => c.fn === fn && (ensemble === undefined || c.ensemble === ensemble));

/**
 * @param {string} id
 * @returns {import('juggler/soundscape').SoundPurpose} The purpose.
 */
const purposeOf = (id) => {
  const p = SOUND_PURPOSES.find((x) => x.id === id);
  if (!p) throw new Error(`no purpose ${id}`);
  return p;
};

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

  await run('every purpose has a unique id, a known group, and is found again from its own call', () => {
    const ids = new Set(SOUND_PURPOSES.map((p) => p.id));
    assert(ids.size === SOUND_PURPOSES.length, 'two purposes share an id');
    for (const p of SOUND_PURPOSES) {
      assert(['needs-you', 'finished', 'off', 'working'].includes(p.group), `${p.id} is in group ${p.group}`);
      assert(findSoundPurpose(p.type, p.kind, p.detail)?.id === p.id, `${p.id}'s own call finds ${findSoundPurpose(p.type, p.kind, p.detail)?.id}`);
    }
    assert(findSoundPurpose('signal', 'frustrated', { strain: 4 })?.id === 'frustrated', 'frustrated at another strain was not found');
    assert(findSoundPurpose('gesture', 'end:run', { ok: false, long: true })?.id === undefined, 'a failed long run matched a purpose it is not');
  });

  await run('a button reaches the performer exactly: a state with its prev and detail, a gesture and a signal with theirs', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, mute } = labRig(recordingSoundscape(calls));
    lab.state('lab-1', 'waiting', 'approval');
    lab.state('lab-1', 'edit');
    lab.gesture('lab-1', 'end:run', { ok: false, long: false });
    lab.signal('lab-1', 'call', 'question');
    const states = callsTo(calls, 'setState').map((c) => `${c.args[2].prev}>${c.args[0]}:${c.args[2].detail ?? ''}`);
    assert(states.join(' ') === 'idle>waiting:approval waiting>edit:', `states: ${states.join(' ')}`);
    const g = callsTo(calls, 'gesture')[0];
    assert(g?.args[0] === 'end:run' && g.args[2]?.ok === false && g.args[2]?.long === false, `gesture: ${JSON.stringify(g?.args)}`);
    const s = callsTo(calls, 'signal')[0];
    assert(s?.args[0] === 'call' && s.args[2] === 'question', `signal: ${JSON.stringify(s?.args)}`);
    assert(mute.holds === 1, `the live soundscape was muted ${mute.holds} times`);
    lab.dispose();
  });

  await run('a gesture the soundscape does not declare, or the room holds back, says why in the trace', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab } = labRig(recordingSoundscape(calls));
    lab.gesture('lab-1', 'end:edit', { ok: true, long: false });
    lab.gesture('lab-1', 'start:edit');
    lab.gesture('lab-1', 'start:web');
    const why = lab.trace().filter((/** @type {LabTraceEntry} */ e) => e.cls === 'gesture' && e.played === false).map((/** @type {LabTraceEntry} */ e) => `${e.kind}=${e.why}`);
    assert(why.includes('end:edit=not declared'), `trace: ${why.join(', ')}`);
    assert(why.includes('start:web=room busy'), `trace: ${why.join(', ')}`);
    assert(callsTo(calls, 'gesture').map((c) => c.args[0]).join(',') === 'start:edit', `played: ${callsTo(calls, 'gesture').map((c) => c.args[0])}`);
    lab.dispose();
  });

  await run('a sound auditioned twice plays twice: an audition is outside the gesture budget the room holds live gestures to', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab } = labRig(recordingSoundscape(calls));
    lab.audition(purposeOf('start-read'), { desk: 'lab-1', inContext: false });
    lab.audition(purposeOf('start-read'), { desk: 'lab-1', inContext: false });
    assert(callsTo(calls, 'gesture').length === 2, `auditioned twice, played ${callsTo(calls, 'gesture').length} times`);
    lab.gesture('lab-1', 'start:read');
    assert(callsTo(calls, 'gesture').length === 2, 'a live read just after another was not folded into it');
    lab.dispose();
  });

  await run('Answered auditioned alone is heard against the wait it ends, taken up silently first', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab } = labRig(recordingSoundscape(calls));
    lab.audition(purposeOf('answered'), { desk: 'lab-1', inContext: false });
    const order = calls.filter((c) => c.fn === 'restore' || c.fn === 'signal').map((c) => (c.fn === 'restore' ? `restore:${c.args[0].state}` : `signal:${c.args[0]}`));
    assert(order.join(' ').endsWith('restore:waiting signal:answered'), `calls: ${order.join(' ')}`);
    assert(callsTo(calls, 'setState').length === 0, 'the wait was played, not taken up silently');
    lab.dispose();
  });

  await run('the silence probe names the purposes a soundscape plays as silence, and only those', async () => {
    const quiet = await silentPurposes(recordingSoundscape([]));
    const offered = SOUND_PURPOSES.filter((p) => p.type !== 'gesture' || p.kind.startsWith('start:') || p.kind === 'end:run');
    assert(quiet.size === offered.length, `a soundscape that plays nothing is silent for ${quiet.size} of ${offered.length}`);
    assert(!quiet.has('end-edit-failed') && !quiet.has('end-edit'), 'a gesture the soundscape does not declare was probed');
    const Beeping = tonesOn(['writing', 'done', 'answered', 'start:read']);
    const beeping = await silentPurposes(Beeping);
    for (const id of ['writing', 'done', 'answered', 'start-read']) assert(!beeping.has(id), `${id} sounds, but was called silent`);
    for (const id of ['idle', 'failed', 'thinking']) assert(beeping.has(id), `${id} is silent, but was not called so`);
    assert(await silentPurposes(Beeping) === beeping, 'the probe ran again on a class it had measured');
  });

  await run('a reload under the same key builds a room on the new class and takes up every desk silently', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, runLaters } = labRig(recordingSoundscape(calls));
    const sub = lab.addDesk({ parentId: 'lab-1' });
    lab.state('lab-1', 'edit');
    lab.state(sub, 'thinking');
    const before = calls.length;
    /** @type {Call[]} */
    const fresh = [];
    const Reloaded = recordingSoundscape(fresh);
    lab.refresh([{ key: 'test/recording', name: 'Recording', SoundscapeClass: Reloaded }]);
    assert(lab.status().soundscape?.SoundscapeClass === Reloaded && lab.status().reloadedAt === 1234, 'the lab did not take up the reloaded class');
    const restored = callsTo(fresh, 'restore').map((c) => c.args[0].state).sort().join(',');
    assert(restored === 'edit,thinking', `the new room restored ${restored}`);
    const heard = fresh.filter((c) => ['setState', 'gesture', 'signal'].includes(c.fn));
    assert(heard.length === 0, `the reload was heard: ${heard.map((c) => c.fn).join(',')}`);
    assert(calls.slice(before).every((c) => c.fn !== 'setState' && c.fn !== 'signal'), 'the old class played on');
    runLaters();
    assert(callsTo(calls, 'disposeEnsemble').length === 1, 'the old room was never let go');
    lab.refresh([{ key: 'test/recording', name: 'Recording', SoundscapeClass: Reloaded }]);
    assert(callsTo(fresh, 'restore').length === 2, 'a refresh with nothing reloaded rebuilt the room');
    lab.dispose();
  });

  await run('in context the other desks work first and the sound follows the lead-in; played again, it plays again at once', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, runLaters } = labRig(recordingSoundscape(calls));
    lab.audition(purposeOf('failed'), { desk: 'lab-1', inContext: true });
    assert(lab.desks().length === 3, `${lab.desks().length} desks in context`);
    assert(lab.desks().every((/** @type {LabDesk} */ desk) => desk.state !== 'idle'), `desk states: ${lab.desks().map((/** @type {LabDesk} */ desk) => desk.state)}`);
    assert(callsTo(calls, 'signal').length === 0, 'the sound did not wait for the room');
    runLaters();
    assert(callsTo(calls, 'signal').map((c) => c.args[0]).join(',') === 'failed', `signals: ${callsTo(calls, 'signal').map((c) => c.args[0])}`);
    lab.audition(purposeOf('failed'), { desk: 'lab-1', inContext: true });
    assert(callsTo(calls, 'signal').length === 2, 'played again, it did not play again at once');
    lab.audition(purposeOf('call-question'), { desk: 'lab-1', inContext: false });
    assert(lab.desks().filter((/** @type {LabDesk} */ desk) => desk.id !== 'lab-1').every((/** @type {LabDesk} */ desk) => desk.state === 'idle'), 'Solo left other desks working');
    assert(callsTo(calls, 'signal').at(-1)?.args[2] === 'question', 'Solo did not play the question');
    lab.dispose();
  });

  await run('a scenario plays through the activity model in order on its own desks, calls its wait, and lets its desks go at the end', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, runLaters } = labRig(recordingSoundscape(calls));
    /** @type {import('../../js/services/sonic/scenarios.js').Scenario} */
    const scenario = {
      id: 'test', name: 'Test', listenFor: '', desks: [{ id: 's1' }], length: 10,
      events: /** @type {import('../../js/services/sonic/activity-model.js').ActivityEvent[]} */ ([
        { t: -1, desk: 's1', e: 'phase', v: 'streaming', tps: 30 },
        { t: 1, desk: 's1', e: 'tool.start', id: 'r1', cat: 'read' },
        { t: 2, desk: 's1', e: 'tool.end', id: 'r1', ok: true },
        { t: 3, desk: 's1', e: 'waiting', id: 'q1', kind: 'question' },
        { t: 4, desk: 's1', e: 'waiting.clear', id: 'q1' },
        { t: 5, desk: 's1', e: 'turn', result: 'done' },
      ]),
    };
    lab.playScenario(scenario);
    // lab-1 is the first performer; the scenario's s1 the second.
    const restored = callsTo(calls, 'restore').find((c) => c.desk === 2);
    assert(restored?.args[0].state === 'writing', `s1 was taken up as ${restored?.args[0].state}`);
    for (let i = 0; i < 20 && lab.scenario(); i++) lab.skipScenario();
    assert(lab.scenario() === null, 'Skip never reached the end');
    const on = (/** @type {string} */ fn) => calls.filter((c) => c.fn === fn && c.desk === 2);
    const states = on('setState').map((c) => `${c.args[2].prev}>${c.args[0]}${c.args[2].detail ? `:${c.args[2].detail}` : ''}`);
    assert(states.join(' ') === 'writing>read read>writing writing>waiting:question waiting>writing writing>idle', `states: ${states.join(' ')}`);
    const signals = on('signal').map((c) => `${c.args[0]}${typeof c.args[2] === 'string' ? `:${c.args[2]}` : ''}`);
    assert(signals.join(' ') === 'waiting:question call:question answered done', `signals: ${signals.join(' ')}`);
    assert(on('gesture').map((c) => c.args[0]).join(',') === 'start:read', `gestures: ${on('gesture').map((c) => c.args[0])}`);
    // Its done is let ring out before its desk goes.
    assert(on('dispose').length === 0, 'the scenario\u2019s desk went before its done had rung');
    runLaters();
    assert(on('dispose').length === 1, 'the scenario kept its desk after it ended');
    const mine = calls.filter((c) => c.desk === 1 && ['setState', 'gesture', 'signal'].includes(c.fn));
    assert(mine.length === 0 && lab.desks().length === 1 && lab.desks()[0]?.state === 'idle', `the lab's own desk was played: ${mine.map((c) => c.fn)}`);
    lab.dispose();
  });

  await run('an example sequence renders offline as the lab plays it, and saves as a 16-bit WAV', async () => {
    /** @type {Call[]} */
    const calls = [];
    /** @type {import('../../js/services/sonic/scenarios.js').Scenario} */
    const scenario = {
      id: 'test', name: 'Test', listenFor: '', desks: [{ id: 's1' }], length: 10,
      events: /** @type {import('../../js/services/sonic/activity-model.js').ActivityEvent[]} */ ([
        { t: -1, desk: 's1', e: 'phase', v: 'streaming', tps: 30 },
        { t: 1, desk: 's1', e: 'tool.start', id: 'r1', cat: 'read' },
        { t: 2, desk: 's1', e: 'tool.end', id: 'r1', ok: true },
        { t: 3, desk: 's1', e: 'waiting', id: 'q1', kind: 'question' },
        { t: 4, desk: 's1', e: 'waiting.clear', id: 'q1' },
        { t: 5, desk: 's1', e: 'turn', result: 'done' },
      ]),
    };
    const { buffer, faults } = await renderScenario(recordingSoundscape(calls), scenario, { sampleRate: 8000 });
    assert(faults.length === 0, `faults: ${faults.join('; ')}`);
    assert(buffer.numberOfChannels === 2 && buffer.length === 8000 * 13, `${buffer.numberOfChannels} channels, ${buffer.length} frames`);
    assert(callsTo(calls, 'restore')[0]?.args[0].state === 'writing', `s1 was taken up as ${callsTo(calls, 'restore')[0]?.args[0].state}`);
    const states = callsTo(calls, 'setState').map((c) => `${c.args[2].prev}>${c.args[0]}${c.args[2].detail ? `:${c.args[2].detail}` : ''}@${c.args[1].toFixed(2)}`);
    assert(states.join(' ') === 'writing>read@1.08 read>writing@2.08 writing>waiting:question@3.08 waiting>writing@4.08 writing>idle@5.08', `states: ${states.join(' ')}`);
    const signals = callsTo(calls, 'signal').map((c) => `${c.args[0]}${typeof c.args[2] === 'string' ? `:${c.args[2]}` : ''}`);
    assert(signals.join(' ') === 'waiting:question call:question answered done', `signals: ${signals.join(' ')}`);
    assert(callsTo(calls, 'dispose').length === 1 && callsTo(calls, 'disposeEnsemble').length === 1, 'the render kept its desk or its ensemble');

    const tiny = new window.OfflineAudioContext(2, 3, 8000).createBuffer(2, 3, 8000);
    tiny.getChannelData(0).set([0, 1, -1]);
    tiny.getChannelData(1).set([0.5, -0.5, 2]);
    const wav = new DataView(await wavFile(tiny).arrayBuffer());
    const tag = (/** @type {number} */ at) => String.fromCharCode(...[0, 1, 2, 3].map((i) => wav.getUint8(at + i)));
    assert(tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt ' && tag(36) === 'data', 'not a RIFF WAVE file');
    assert(wav.byteLength === 44 + 12 && wav.getUint32(4, true) === 36 + 12 && wav.getUint32(40, true) === 12, `sizes: ${wav.byteLength}, ${wav.getUint32(4, true)}, ${wav.getUint32(40, true)}`);
    assert(wav.getUint16(22, true) === 2 && wav.getUint32(24, true) === 8000 && wav.getUint16(34, true) === 16, 'wrong format fields');
    const pcm = [0, 1, 2, 3, 4, 5].map((i) => wav.getInt16(44 + i * 2, true));
    assert(pcm.join(',') === '0,16383,32767,-16384,-32768,32767', `interleaved samples: ${pcm.join(',')}`);
  });

  await run('every scenario is well formed and still reaches the moment it exists to demonstrate', () => {
    /** @type {Record<string, string[]>} */
    const shows = {
      'single-turn': ['signal:frustrated', 'signal:waiting', 'signal:done'],
      'back-and-forth': ['signal:done'],
      'test-fix': ['signal:frustrated', 'gesture:end:run:ok'],
      'long-build': ['state:long', 'gesture:end:run:failed', 'gesture:end:run:ok'],
      'question-waiting': ['signal:waiting'],
      'approval-question': ['state:waiting:approval', 'state:waiting:question'],
      stall: ['signal:stalled', 'state:writing'],
      retrying: ['state:retrying'],
      compacting: ['state:compacting'],
      'sub-threads': ['signal:done'],
      'busy-room': ['gesture:start:edit', 'gesture:start:run'],
      'call-busy': ['signal:waiting'],
      'everyone-finishes': ['signal:done'],
      'first-to-start': ['state:preparing'],
      joining: ['signal:done'],
      cancelled: ['signal:cancelled'],
    };
    assert(SCENARIOS.length === Object.keys(shows).length, `${SCENARIOS.length} scenarios, ${Object.keys(shows).length} checked`);
    for (const sc of SCENARIOS) {
      const desks = new Set(sc.desks.map((d) => d.id));
      assert(sc.events.every((ev, i) => desks.has(ev.desk) && (i === 0 || ev.t >= (sc.events[i - 1]?.t ?? 0))), `${sc.id}: events unsorted or on a desk it does not name`);
      assert((sc.events.at(-1)?.t ?? 0) < sc.length, `${sc.id} ends before its last event`);
      const model = createActivityModel();
      /** @type {import('../../js/services/sonic/activity-model.js').ActivityOutput[]} */
      const outs = [];
      for (const ev of sc.events) outs.push(...model.advance(ev.t), ...model.apply(ev));
      outs.push(...model.advance(sc.length));
      const seen = new Set(outs.filter((o) => o.t > 0).map((o) => {
        if (o.type === 'state') return `state:${o.state}${o.detail ? `:${o.detail}` : ''}`;
        if (o.type === 'gesture') return `gesture:${o.kind}${o.detail ? `:${o.detail.ok ? 'ok' : 'failed'}` : ''}`;
        return o.type === 'signal' ? `signal:${o.kind}` : 'levels';
      }));
      for (const want of shows[sc.id] ?? ['(unknown scenario)']) assert(seen.has(want), `${sc.id} never reaches ${want}`);
    }
    const finished = findScenario('everyone-finishes');
    assert(finished?.events.filter((ev) => ev.e === 'turn').length === 5, 'Everyone finishes does not finish five desks');
    const offered = /** @type {any} */ (labMeta.parameters)?.properties?.scenario?.enum ?? [];
    assert(offered.join(',') === SCENARIOS.map((sc) => sc.id).join(','), `the agent is offered ${offered.join(',')}`);
  });

  await run('a soundscape that throws is shown with its call, and switched off after the limit', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, reports } = labRig(recordingSoundscape(calls, { throwOn: 'signal' }));
    for (let i = 0; i < 3; i++) lab.signal('lab-1', 'done');
    const status = lab.status();
    assert(status.faults.some((/** @type {LabFault} */ f) => f.call === 'signal' && f.message === 'signal broke'), `faults: ${JSON.stringify(status.faults)}`);
    assert(status.disabled, 'the room did not switch the soundscape off');
    assert(reports.includes('sonic'), 'the switch-off was not reported as usual');
    lab.restart();
    assert(!lab.status().disabled && lab.status().faults.length === 0, 'Restart did not build a fresh room');
    lab.dispose();
  });

  await run('stopping lets the live soundscape be heard again, and so does a soundscape that cannot be built', () => {
    /** @type {Call[]} */
    const calls = [];
    const { lab, mute } = labRig(recordingSoundscape(calls));
    lab.state('lab-1', 'writing');
    lab.stop();
    assert(mute.holds === 1 && mute.releases === 1, `holds ${mute.holds}, releases ${mute.releases}`);
    assert(lab.desks()[0]?.state === 'idle', 'a stopped desk kept working');
    class Broken extends recordingSoundscape(calls) {
      constructor() {
        super();
        throw new Error('no');
      }
    }
    const b = labRig(Broken);
    b.lab.state('lab-1', 'writing');
    assert(b.mute.holds === b.mute.releases, `a broken soundscape left the mute held (${b.mute.holds}/${b.mute.releases})`);
    assert(b.lab.status().faults[0]?.call === 'constructor' && !b.lab.status().playing, 'the broken soundscape was not shown');
    b.lab.dispose();
  });

  await run('a mute held in one window mutes the others, and never outlives the window that holds it', async () => {
    const locks = fakeLocks();
    const bus = fakeChannels();
    const a = createLiveMute({ locks: locks.manager('a'), channel: bus.open('a'), report: () => {} });
    const b = createLiveMute({ locks: locks.manager('b'), channel: bus.open('b'), report: () => {} });
    await settle();
    assert(!a.muted && !b.muted, 'muted before anyone held it');
    a.hold();
    await settle();
    assert(a.muted && b.muted, `after hold: a=${a.muted} b=${b.muted}`);
    const c = createLiveMute({ locks: locks.manager('c'), channel: bus.open('c'), report: () => {} });
    await settle();
    assert(c.muted, 'a window opened during the mute did not learn of it');
    a.release();
    await settle();
    assert(!a.muted && !b.muted && !c.muted, `after release: a=${a.muted} b=${b.muted} c=${c.muted}`);
    a.hold();
    await settle();
    assert(b.muted, 'the second hold did not mute');
    locks.unload('a');
    await settle();
    assert(!b.muted && !c.muted, 'the mute outlived the window that held it');
  });

  await run('a sound choice in another window stops the lab that holds the mute, and the live soundscape is heard everywhere', async () => {
    const locks = fakeLocks();
    const bus = fakeChannels();
    const a = createLiveMute({ locks: locks.manager('a'), channel: bus.open('a'), report: () => {} });
    const b = createLiveMute({ locks: locks.manager('b'), channel: bus.open('b'), report: () => {} });
    /** @type {Call[]} */
    const calls = [];
    const { lab } = labRig(recordingSoundscape(calls), a);
    lab.state('lab-1', 'writing');
    await settle();
    assert(a.muted && b.muted && lab.status().playing, `while the lab plays: a=${a.muted} b=${b.muted} playing=${lab.status().playing}`);
    b.requestRelease();
    await settle();
    assert(!lab.status().playing, 'the lab in the holding window played on');
    assert(!a.muted && !b.muted, `after the request: a=${a.muted} b=${b.muted}`);
    lab.state('lab-1', 'writing');
    await settle();
    assert(b.muted, 'the lab could not mute again after being stopped');
    a.requestRelease();
    await settle();
    assert(!lab.status().playing && !a.muted && !b.muted, 'a request in the holding window itself left the mute held');
    lab.dispose();
    const c = createLiveMute({ locks: locks.manager('c'), channel: bus.open('c'), report: () => {} });
    c.hold();
    await settle();
    b.requestRelease();
    await settle();
    assert(!b.muted && !c.muted, 'a holder with no lab ignored the request');
  });

  await run('a soundscape that prepares its context is built only once prepare has finished, and a prepare that fails is logged', async () => {
    /** @type {Call[]} */
    const calls = [];
    const Base = recordingSoundscape(calls);
    /** @type {unknown[]} */
    const prepared = [];
    let finish = () => {};
    class Preparing extends Base {
      /**
       * @param {BaseAudioContext} ctx
       * @returns {Promise<void>} Resolves when `finish` is called.
       */
      static prepare(ctx) {
        prepared.push(ctx);
        return new Promise((resolve) => { finish = () => resolve(undefined); });
      }
    }
    const { lab, ac } = labRig(Preparing, undefined, { loadSamples });
    lab.state('lab-1', 'writing');
    await settle();
    assert(prepared.length === 1 && prepared[0] === ac, `prepare ran ${prepared.length} times, on the lab's context: ${prepared[0] === ac}`);
    assert(calls.length === 0, `the soundscape was built before prepare finished: ${calls.map((c) => c.fn)}`);
    finish();
    await settle();
    assert(callsTo(calls, 'setState').map((c) => c.args[0]).join(',') === 'writing', `after prepare: ${calls.map((c) => c.fn)}`);
    lab.dispose();

    /** @type {unknown[]} */
    const logged = [];
    const Failing = class extends Base {
      /** @returns {Promise<void>} Never: there is no worklet. */
      static prepare() { return Promise.reject(new Error('no worklet')); }
    };
    const bank = await loadSamples(Failing, ac, { log: ({ error }) => { logged.push(error); } });
    assert(!bank.has('anything') && logged.length === 1 && extractMessage(logged[0]) === 'no worklet', `logged: ${logged.map(extractMessage)}`);
  });

  await run('Check lists in plain words each rule a soundscape breaks, and passes the rules it keeps', async () => {
    /** @type {number[]} */
    const progress = [];
    const silent = await checkLabSoundscape(recordingSoundscape([]), { onProgress: (done, total) => progress.push(done / total) });
    const failures = silent.failures.join('\n');
    assert(/^Silent for 1[34]\.\d s while retrying, 0\.0 s in \(the limit is 8 s\)$/m.test(failures), `no liveness failure for retrying in:\n${failures}`);
    assert(/^No sound from the signals call \(question\)/m.test(failures), `no failure for the silent call in:\n${failures}`);
    assert(!/waiting|idle desk|restor/i.test(failures), `a silent soundscape broke the rules of silence:\n${failures}`);
    assert(silent.passed >= 3 && silent.failed >= 3, `passed ${silent.passed}, failed ${silent.failed}`);
    assert(progress.at(-1) === 1, `progress ended at ${progress.at(-1)}`);
    const broken = await checkLabSoundscape(recordingSoundscape([], { throwOn: 'signal' }));
    assert(broken.failures.some((f) => f.startsWith('Threw while checking that every signal sounds: signal broke')), `a throw was not named:\n${broken.failures.join('\n')}`);
  });

  // The lab must always come to rest: a lab that shows Playing with no room
  // holds the live soundscape's mute for as long as the window stays open.
  /** @returns {import('../../js/services/sonic/live-mute.js').LiveMute} A real mute with no other windows. */
  const loneMute = () => createLiveMute({ locks: null, channel: null, report: () => {} });

  await run('audio that cannot be started stops the lab and gives live sound back', () => {
    const mute = loneMute();
    const { lab } = labRig(recordingSoundscape([]), mute, { runOnContext: (_fn, _label, options) => options?.onGiveUp() });
    lab.state('lab-1', 'edit');
    assert(!lab.status().playing, 'the lab shows as playing with no audio');
    assert(!mute.muted, 'the live soundscape stayed muted');
    lab.dispose();
  });

  await run('recordings that fail, or a room that throws, stop the lab and give live sound back', async () => {
    const mute = loneMute();
    const Recorded = class extends recordingSoundscape([]) {
      static SAMPLES = { take: 'https://example.invalid/take.webm' };
    };
    const failing = labRig(Recorded, mute, { loadSamples: () => Promise.reject(new Error('the disk is gone')) });
    failing.lab.state('lab-1', 'edit');
    await settle();
    assert(!failing.lab.status().playing && !mute.muted, `after a failed load: playing=${failing.lab.status().playing}, muted=${mute.muted}`);
    failing.lab.dispose();
    const throwing = labRig(recordingSoundscape([]), mute, { createRoom: () => { throw new Error('no analyser'); } });
    throwing.lab.state('lab-1', 'edit');
    assert(!throwing.lab.status().playing && !mute.muted, `after a room threw: playing=${throwing.lab.status().playing}, muted=${mute.muted}`);
    assert(throwing.lab.status().faults.some((/** @type {LabFault} */ f) => f.call === 'createRoom'), 'the failed build was not shown');
    throwing.lab.dispose();
  });

  await run('a soundscape chosen while another loads is the one built', async () => {
    /** @type {Call[]} */
    const first = [];
    /** @type {Call[]} */
    const second = [];
    const First = class extends recordingSoundscape(first) {
      static SAMPLES = { take: 'https://example.invalid/first.webm' };
    };
    const Second = class extends recordingSoundscape(second) {
      static SAMPLES = { take: 'https://example.invalid/second.webm' };
    };
    /** @type {{ cls: unknown, resolve: (bank: import('juggler/soundscape').SampleBank) => void }[]} */
    const loads = [];
    const { lab } = labRig(First, undefined, {
      loadSamples: (cls) => new Promise((resolve) => { loads.push({ cls, resolve }); }),
    });
    lab.state('lab-1', 'edit');
    assert(loads.length === 1 && loads[0]?.cls === First, 'the first soundscape did not start loading');
    lab.setSoundscape({ key: 'test/second', name: 'Second', SoundscapeClass: Second });
    assert(loads.some((l) => l.cls === Second), 'switching while one loaded never loaded the new choice');
    for (const l of loads.splice(0)) l.resolve({ get: () => null, has: () => false });
    await settle();
    assert(callsTo(first, 'restore').length === 0 && callsTo(first, 'setState').length === 0, 'the soundscape switched away from was built');
    assert(callsTo(second, 'restore').length > 0 || callsTo(second, 'setState').length > 0, 'the new choice was never built');
    assert(lab.status().playing, 'the lab stopped');
    lab.dispose();
  });

  await run('the lab says which recordings play and which fall back to their stand-in, and why', async () => {
    const Recorded = class extends recordingSoundscape([]) {
      static SAMPLES = { stream: 'https://example.invalid/stream.webm', knock: 'https://example.invalid/knock.webm' };
    };
    const { lab } = labRig(Recorded, undefined, {
      loadSamples: async (_cls, _ac, options) => {
        options?.log?.({ slot: 'knock', url: 'https://example.invalid/knock.webm', error: new Error('HTTP 404') });
        return { get: () => null, has: (/** @type {string} */ slot) => slot === 'stream' };
      },
    });
    lab.state('lab-1', 'edit');
    await settle();
    const heard = lab.status().recordings.map((/** @type {{slot: string, loaded: boolean}} */ r) => `${r.slot}=${r.loaded ? 'recording' : 'stand-in'}`).join(' ');
    assert(heard === 'stream=recording knock=stand-in', `recordings: ${heard || '(none shown)'}`);
    assert(lab.status().faults.some((/** @type {LabFault} */ f) => f.call?.includes('knock') && f.message === 'HTTP 404'), 'the failed file was not shown as a fault');
    lab.dispose();
  });

  await run('a soundscape whose extension goes away stops playing, and the lab forgets it', () => {
    /** @type {Call[]} */
    const calls = [];
    const mute = loneMute();
    const { lab, runLaters } = labRig(recordingSoundscape(calls), mute);
    lab.state('lab-1', 'edit');
    assert(lab.status().playing && mute.muted, 'precondition: playing');
    lab.refresh([]);
    assert(!lab.status().playing && lab.status().soundscape === null, `after the extension went: playing=${lab.status().playing}, soundscape=${lab.status().soundscape?.key}`);
    assert(!mute.muted, 'the live soundscape stayed muted');
    runLaters();
    assert(callsTo(calls, 'disposeEnsemble').length === 1, 'the gone soundscape was never let go');
    lab.dispose();
  });

  return { passed, failed, errors };
}

/** Let lock grants and channel messages run out. */
async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

/**
 * Web Locks for one origin, shared by fake windows: a holder and a queue per
 * name, granted a microtask later; a window's page going drops its locks.
 * @returns {{ manager: (win: string) => import('../../js/services/sonic/sound-owner.js').LockManagerLike, unload: (win: string) => void }} The locks.
 */
function fakeLocks() {
  /** @typedef {{ win: string, cb: (lock: unknown) => unknown, resolve: (v: unknown) => void, reject: (e: unknown) => void, release?: () => void }} Req */
  /** @type {Req|null} */
  let holder = null;
  /** @type {Req[]} */
  const queue = [];
  /** @param {Req} req */
  const grant = (req) => {
    holder = req;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (holder === req) {
        holder = null;
        const next = queue.shift();
        if (next) grant(next);
      }
    };
    req.release = () => { finish(); req.reject(new DOMException('gone', 'AbortError')); };
    void Promise.resolve().then(() => req.cb({})).then((v) => { finish(); req.resolve(v); }, (e) => { finish(); req.reject(e); });
  };
  return {
    manager: (win) => ({
      request(_name, options, cb) {
        return new Promise((resolve, reject) => {
          /** @type {Req} */
          const req = { win, cb, resolve, reject };
          if (!holder) grant(req);
          else {
            queue.push(req);
            options.signal?.addEventListener('abort', () => {
              const i = queue.indexOf(req);
              if (i >= 0) {
                queue.splice(i, 1);
                reject(new DOMException('Aborted', 'AbortError'));
              }
            });
          }
        });
      },
    }),
    unload(win) {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i]?.win === win) queue.splice(i, 1);
      if (holder?.win === win) holder.release?.();
    },
  };
}

/**
 * BroadcastChannels between fake windows: a post reaches every other window a microtask later.
 * @returns {{ open: (win: string) => import('../../js/services/sonic/live-mute.js').MuteChannel }} The bus.
 */
function fakeChannels() {
  /** @type {{ win: string, fn: ((m: unknown) => void)|null }[]} */
  const ends = [];
  return {
    open(win) {
      const end = { win, fn: /** @type {((m: unknown) => void)|null} */ (null) };
      ends.push(end);
      return {
        post(message) {
          for (const other of ends) if (other !== end) void Promise.resolve().then(() => other.fn?.(message));
        },
        listen(fn) { end.fn = fn; },
      };
    },
  };
}
