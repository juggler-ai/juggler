//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The soundscape kit's manners and its documented example. The pacer is what
 * keeps every soundscape's liveness rule and the recaller what stops a call
 * repeating for ever; both fail silently, so they are pinned here by their
 * calls. The example in the kit's header is what a soundscape author copies
 * first, so it is taken from the source as written and rendered.
 * @module unit-tests/soundscape-kit-test
 */

import { assert } from '../utilities/test-helpers.js';
import { loadSamples, NO_SAMPLES } from '../../sdk/soundscape.js';
import {
  createPacer, createRecaller, LIVENESS_GAP, STALLED_GAP, RECALLS, RECALL_EVERY, clampHz, MAX_HZ, noise,
  thump, tone, lfo, wander, play, sampleOr, MIN_ATTACK,
} from '../../sdk/soundscape-kit.js';
import { createRoom } from '../../js/services/sonic/room.js';

const RATE = 16000;

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts of passed/failed cases and any error messages.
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

  await run('the pacer steps within the gap while running, never while waiting or idle', () => {
    /** @type {[number, string][]} */
    const steps = [];
    // A step that asks for an hour between marks, or for none at all.
    const pacer = createPacer({ step: (t, s) => { steps.push([t, s]); return s === 'run' ? Infinity : t + 3600; } });
    pacer.set('run', 0);
    pacer.tick(30);
    pacer.set('waiting', 30);
    pacer.tick(100);
    pacer.set('stalled', 100);
    pacer.tick(160);
    pacer.set('idle', 160);
    pacer.tick(300);
    const at = (/** @type {string} */ s) => steps.filter(([, st]) => st === s).map(([t]) => t);
    const run_ = at('run');
    assert(run_.length >= 4 && run_.every((t, i) => i === 0 || t - (run_[i - 1] ?? 0) <= LIVENESS_GAP + 1e-9), `run steps: ${run_.join(', ')}`);
    const stalled = at('stalled');
    assert(stalled.length >= 3 && stalled.every((t, i) => i === 0 || t - (stalled[i - 1] ?? 0) <= STALLED_GAP + 1e-9), `stalled steps: ${stalled.join(', ')}`);
    assert(steps.every(([, s]) => s !== 'waiting' && s !== 'idle'), 'a step ran while waiting or idle');
  });

  await run('the pacer keeps a step\'s own quicker rhythm, and resume moves the next step', () => {
    /** @type {number[]} */
    const steps = [];
    const pacer = createPacer({ step: (t) => { steps.push(t); return t + 1; } });
    pacer.set('writing', 0);
    pacer.tick(5);
    assert(steps.length === 5, `${steps.length} steps in 5 s of a one-second rhythm`);
    pacer.resume(10);
    pacer.tick(10.5);
    assert(steps.at(-1) === 10, `resume did not move the next step to 10 (last ${steps.at(-1)})`);
  });

  await run('the recaller repeats the call RECALLS times, then stops; cancel stops it early', () => {
    /** @type {[number, number][]} */
    const plays = [];
    const r = createRecaller({ play: (when, n) => { plays.push([when, n]); } });
    r.call(1, 'question');
    r.tick(1000);
    assert(plays.length === 1 + RECALLS, `${plays.length} plays`);
    assert(plays.every(([t, n]) => t === 1 + n * RECALL_EVERY), `plays: ${JSON.stringify(plays)}`);
    assert(!r.pending, 'still pending after its recalls');
    plays.length = 0;
    r.call(2000, 'approval');
    r.cancel();
    r.tick(3000);
    assert(plays.length === 1, 'a cancelled call recalled');
  });

  await run('pitches fold into the band and noise is cached per context', () => {
    assert(clampHz(5000) <= MAX_HZ && clampHz(5000) > MAX_HZ / 2, `5 kHz folded to ${clampHz(5000)}`);
    const ctx = new window.OfflineAudioContext(1, 100, RATE);
    assert(noise(ctx, 'pink') === noise(ctx, 'pink'), 'pink noise made twice for one context');
    assert(noise(ctx, 'pink') !== noise(ctx, 'brown'), 'two colours share a buffer');
  });

  /**
   * Render `seconds` of mono audio built by `build` at `rate`.
   * @param {number} rate
   * @param {number} seconds
   * @param {(ctx: OfflineAudioContext, out: AudioNode) => void} build
   * @returns {Promise<Float32Array>} The samples.
   */
  const renderMono = async (rate, seconds, build) => {
    const ctx = new window.OfflineAudioContext(1, Math.ceil(rate * seconds), rate);
    const out = ctx.createGain();
    out.connect(ctx.destination);
    build(ctx, out);
    return (await ctx.startRendering()).getChannelData(0);
  };
  /**
   * @param {Float32Array} d
   * @param {number} rate
   * @param {number} from
   * @param {number} to
   * @returns {{ peak: number, rms: number, min: number, max: number, crossings: number }} What `d` does between two times.
   */
  const stats = (d, rate, from, to) => {
    let peak = 0; let sum = 0; let min = Infinity; let max = -Infinity; let crossings = 0;
    const lo = Math.floor(from * rate); const hi = Math.min(d.length, Math.floor(to * rate));
    for (let i = lo; i < hi; i++) {
      const x = d[i] ?? 0;
      peak = Math.max(peak, Math.abs(x)); sum += x * x; min = Math.min(min, x); max = Math.max(max, x);
      if (i > lo && (d[i - 1] ?? 0) < 0 && x >= 0) crossings++;
    }
    return { peak, rms: Math.sqrt(sum / Math.max(1, hi - lo)), min, max, crossings };
  };
  const db = (/** @type {number} */ x) => 20 * Math.log10(x + 1e-20);

  await run('noise is as loud in a band at every sample rate', async () => {
    // A filtered burst measured in an offline render at a low rate must be
    // as loud as it plays live, or every level set from a render is wrong.
    /** @type {[import('../../sdk/soundscape-kit.js').NoiseColour, BiquadFilterType, number][]} */
    const bands = [['white', 'bandpass', 1000], ['pink', 'bandpass', 600], ['brown', 'lowpass', 120]];
    /** @type {string[]} */
    const off = [];
    for (const [colour, type, hz] of bands) {
      /** @type {number[]} */
      const levels = [];
      for (const rate of [11025, 48000]) {
        const d = await renderMono(rate, 2, (ctx, out) => {
          const src = ctx.createBufferSource();
          src.buffer = noise(ctx, colour);
          const f = ctx.createBiquadFilter();
          f.type = type;
          f.frequency.value = hz;
          f.Q.value = type === 'bandpass' ? 2 : 0.7;
          src.connect(f).connect(out);
          src.start(0);
        });
        levels.push(db(stats(d, rate, 0.2, 2).rms));
      }
      const [low = 0, high = 0] = levels;
      if (Math.abs(low - high) > 1.5) off.push(`${colour} ${type} ${hz} Hz: ${low.toFixed(1)} dB at 11025, ${high.toFixed(1)} dB at 48000`);
    }
    assert(off.length === 0, off.join('; '));
  });

  await run('a thump\'s body reaches what a laptop speaker plays', async () => {
    // Above 150 Hz is all a small speaker plays of a thump; a body far under
    // the sine is a thump nobody on a laptop hears.
    const rate = 16000;
    const d = await renderMono(rate, 1, (ctx, out) => {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 150;
      hp.Q.value = 0.7;
      hp.connect(out);
      thump(ctx, hp, { when: 0.1, gain: 0.5 });
    });
    const above = db(stats(d, rate, 0, 1).peak) - db(0.5);
    assert(above > -10, `a thump's body above 150 Hz peaks ${above.toFixed(1)} dB under its gain`);
  });

  await run('a tone keeps no harmonic above the band, and never attacks faster than the band allows', async () => {
    // A square is what a bleep or buzzer reaches for, and an oscillator's own
    // square runs to the sample rate's limit: past the band, and harsh.
    const rate = 22050;
    const d = await renderMono(rate, 1, (ctx, out) => {
      tone(ctx, out, { when: 0.1, hz: 1200, gain: 0.5, wave: 'square', duration: 0.6, attack: 0.001 });
    });
    /**
     * @param {number} hz
     * @returns {number} How strongly the held part sounds `hz` (one DFT bin).
     */
    const at = (hz) => {
      let re = 0;
      let im = 0;
      for (let i = Math.floor(0.2 * rate); i < Math.floor(0.6 * rate); i++) {
        const w = (2 * Math.PI * hz * i) / rate;
        re += (d[i] ?? 0) * Math.cos(w);
        im += (d[i] ?? 0) * Math.sin(w);
      }
      return Math.hypot(re, im);
    };
    const [first, third, fifth, seventh] = [at(1200), at(3600), at(6000), at(8400)];
    assert(third > first * 0.2, `a square's third harmonic at ${db(third / first).toFixed(1)} dB against its fundamental`);
    assert(fifth < first * 0.01 && seventh < first * 0.01, `harmonics above the band at ${db(fifth / first).toFixed(1)} and ${db(seventh / first).toFixed(1)} dB`);
    const early = stats(d, rate, 0.1, 0.1 + MIN_ATTACK / 2).peak;
    assert(early < 0.35, `peaked at ${early.toFixed(2)} of 0.5 within ${MIN_ATTACK / 2} s of its start`);
  });

  await run('an lfo swings its parameter, follows its rate and stops', async () => {
    const rate = 8000;
    const d = await renderMono(rate, 4, (ctx, out) => {
      const one = ctx.createConstantSource();
      const g = ctx.createGain();
      one.connect(g).connect(out);
      one.start(0);
      const l = lfo(ctx, g.gain, { when: 0, rate: 2, depth: 0.5 });
      l.rate(8, 1.5, 0.01);
      l.stop(3);
    });
    const slow = stats(d.map((x) => x - 1), rate, 0, 1.4);
    const fast = stats(d.map((x) => x - 1), rate, 1.6, 2.9);
    const after = stats(d, rate, 3.1, 4);
    assert(Math.abs(slow.max - 0.5) < 0.03 && Math.abs(slow.min + 0.5) < 0.03, `swung ${slow.min.toFixed(2)}..${slow.max.toFixed(2)} round its value, not ±0.5`);
    assert(slow.crossings === 2 && fast.crossings >= 9 && fast.crossings <= 11, `${slow.crossings} cycles at 2 Hz in 1.4 s, ${fast.crossings} at 8 Hz in 1.3 s`);
    assert(Math.abs(after.min - 1) < 1e-3 && Math.abs(after.max - 1) < 1e-3, `still swinging after stop (${after.min.toFixed(3)}..${after.max.toFixed(3)})`);
  });

  await run('a wander swings its parameter at random, the same at every sample rate, and stops', async () => {
    // Measured offline at a low rate and played live at another: a wander
    // that read its rate in samples would move differently in each.
    /**
     * @param {number} rate
     * @param {string} seed
     * @returns {Promise<Float32Array>} A gain of 1 wandering 3 values a second by 0.5, stopped at 6 s.
     */
    const curve = (rate, seed) => renderMono(rate, 8, (ctx, out) => {
      const one = ctx.createConstantSource();
      const g = ctx.createGain();
      one.connect(g).connect(out);
      one.start(0);
      wander(ctx, g.gain, { when: 0, rate: 3, depth: 0.5, seed }).stop(6);
    });
    const [low, high, other] = [await curve(4000, 'a'), await curve(8000, 'a'), await curve(8000, 'b')];
    /**
     * @param {Float32Array} d
     * @param {number} rate
     * @param {number} t
     * @returns {number} The value at `t`.
     */
    const at = (d, rate, t) => d[Math.floor(t * rate)] ?? 0;
    let apart = 0;
    let seeds = 0;
    for (let t = 0.5; t < 5.5; t += 0.05) {
      apart = Math.max(apart, Math.abs(at(low, 4000, t) - at(high, 8000, t)));
      seeds = Math.max(seeds, Math.abs(at(high, 8000, t) - at(other, 8000, t)));
    }
    const swing = stats(high.map((x) => x - 1), 8000, 0.5, 5.5);
    // The smoothing rings out over a few tenths of a second after the stop.
    const after = stats(high, 8000, 7, 8);
    assert(swing.max - swing.min > 0.4 && swing.max < 0.6 && swing.min > -0.6, `swung ${swing.min.toFixed(2)}..${swing.max.toFixed(2)} round its value, for a depth of 0.5`);
    assert(swing.crossings >= 3 && swing.crossings <= 15, `crossed its value ${swing.crossings} times in 5 s at 3 values a second`);
    assert(apart < 0.03, `wandered ${apart.toFixed(3)} apart at 4000 and 8000 Hz`);
    assert(seeds > 0.2, `two seeds wandered alike (at most ${seeds.toFixed(3)} apart)`);
    assert(Math.abs(after.min - 1) < 1e-3 && Math.abs(after.max - 1) < 1e-3, `still wandering after stop (${after.min.toFixed(3)}..${after.max.toFixed(3)})`);
  });

  await run('a played loop follows rate and level; a synthesised stand-in ignores both', async () => {
    const rate = 8000;
    const d = await renderMono(rate, 2, (ctx, out) => {
      const buf = ctx.createBuffer(1, rate, rate);
      buf.getChannelData(0).forEach((_, i, a) => { a[i] = Math.sin((2 * Math.PI * 100 * i) / rate); });
      const voice = play(buf, out, { when: 0, loop: true, gain: 1 });
      voice.rate(2, 0.6, 0.01);
      voice.level(0.25, 1.2, 0.01);
    });
    const before = stats(d, rate, 0.1, 0.5);
    const faster = stats(d, rate, 0.7, 1.1);
    const quieter = stats(d, rate, 1.4, 2);
    assert(Math.abs(faster.crossings - 2 * before.crossings) <= 2, `${before.crossings} cycles before rate(2), ${faster.crossings} after`);
    assert(Math.abs(quieter.peak - 0.25) < 0.03, `peak ${quieter.peak.toFixed(3)} after level(0.25)`);
    // No recording: the stand-in's end comes back, and rate/level are there and do nothing.
    const ctx = new window.OfflineAudioContext(1, 100, rate);
    const voice = sampleOr({ samples: NO_SAMPLES }, 'engine', () => 1.5)(ctx.createGain(), { when: 0 });
    voice.rate(2, 0);
    voice.level(0.5, 0);
    assert(voice.end === 1.5, `the stand-in's end came back as ${voice.end}`);
  });

  await run('the example in the kit\'s header runs as written', async () => {
    const src = await (await fetch(new URL('../../sdk/soundscape-kit.js', import.meta.url))).text();
    const block = /```javascript\n([\s\S]*?)\n \* ```/.exec(src)?.[1];
    assert(Boolean(block), 'no example found in the kit\'s header');
    // The example resolves its recording from its own module; a blob URL has
    // no path to resolve from, so this page's stands in (the file is absent,
    // which the example must survive).
    const code = (block ?? '').split('\n').map((l) => l.replace(/^ \* ?/, '')).join('\n')
      .replaceAll('import.meta.url', JSON.stringify(location.href));
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    let mod;
    try {
      mod = await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const Example = mod.default;
    const ctx = new window.OfflineAudioContext(2, RATE * 30, RATE);
    const samples = await loadSamples(Example, ctx, { log: () => {} });
    /** @type {unknown[]} */
    const faults = [];
    const room = createRoom({ ctx, soundscape: new Example(), soundscapeId: '@test/tick', samples, acquire: () => () => {}, report: (_s, e) => { faults.push(e); } });
    room.apply({ desk: 'a', t: 0, type: 'state', state: 'writing', prev: 'idle' }, 0.5);
    room.advance(10);
    room.apply({ desk: 'a', t: 0, type: 'state', state: 'waiting', prev: 'writing', detail: 'question' }, 10);
    room.apply({ desk: 'a', t: 0, type: 'signal', kind: 'call', detail: 'question' }, 10);
    room.advance(30);
    const buf = await ctx.startRendering();
    assert(faults.length === 0, `the example threw: ${faults.map(String).join('; ')}`);
    /**
     * @param {number} from
     * @param {number} to
     * @returns {number} Peak in dBFS.
     */
    const peak = (from, to) => {
      let p = 0;
      for (let ch = 0; ch < 2; ch++) {
        const d = buf.getChannelData(ch);
        for (let i = Math.floor(from * RATE); i < Math.floor(to * RATE); i++) p = Math.max(p, Math.abs(d[i] ?? 0));
      }
      return 20 * Math.log10(p + 1e-20);
    };
    assert(peak(0.5, 10) > -60, `the example's work made no sound (${peak(0.5, 10).toFixed(1)} dBFS)`);
    assert(peak(10, 13) > -40, `the example's call made no sound (${peak(10, 13).toFixed(1)} dBFS)`);
  });

  return { passed, failed, errors };
}
