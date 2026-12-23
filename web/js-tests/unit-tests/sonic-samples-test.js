//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A soundscape's recordings (`juggler/soundscape`'s `loadSamples`). What goes
 * wrong here goes wrong silently: a file decoded once per room instead of once,
 * a missing file that stops the soundscape starting rather than falling back to
 * synthesis, or a recording an offline render never hears. Each case loads the
 * tiny fixture `fixtures/soundscape-sample.wav` (0.1 s of 440 Hz at 8 kHz).
 * @module unit-tests/sonic-samples-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape, { loadSamples, NO_SAMPLES } from '../../sdk/soundscape.js';
import { sampleOr, ping, level } from '../../sdk/soundscape-kit.js';
import { createRoom } from '../../js/services/sonic/room.js';

const RATE = 22050;

/**
 * @param {number} seconds
 * @param {number} [rate]
 * @returns {OfflineAudioContext} A stereo offline context.
 */
const offline = (seconds, rate = RATE) => new window.OfflineAudioContext(2, Math.ceil(rate * seconds), rate);

/**
 * @param {AudioBuffer} buf
 * @returns {number} Peak of every channel, in dBFS.
 */
function peakDb(buf) {
  let peak = 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) for (const x of buf.getChannelData(ch)) peak = Math.max(peak, Math.abs(x));
  return 20 * Math.log10(peak + 1e-20);
}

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

  // Decodes are shared across the page, so each run names its files afresh.
  const run_ = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const tone = new URL(`../fixtures/soundscape-sample.wav?run=${run_}`, import.meta.url).href;
  const gone = new URL(`../fixtures/no-such-sample.wav?run=${run_}`, import.meta.url).href;
  /** @type {Map<string, number>} */
  const reads = new Map();
  /**
   * Fetch, counting reads per URL.
   * @param {string} url
   * @returns {Promise<ArrayBuffer>} Its bytes.
   */
  const counting = async (url) => {
    reads.set(url, (reads.get(url) ?? 0) + 1);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  };
  class Recorded extends Soundscape {
    static MANIFEST = { id: 'recorded', name: 'Recorded', version: '1.0.0', description: 'Plays a recording' };
    /** @type {Record<string, string>|undefined} */
    static SAMPLES = { tone, gone };
    /**
     * @param {import('juggler/soundscape').SoundscapeHost} _host
     * @returns {import('juggler/soundscape').SoundEnsemble} Nothing.
     */
    createEnsemble(_host) {
      return { createPerformer: () => ({ setState() {}, gesture() {}, signal() {}, setLevels() {}, restore() {}, dispose() {} }), advance() {}, roomChanged() {}, dispose() {} };
    }
  }

  /** @type {{slot: string, url: string, error: unknown}[]} */
  const logged = [];
  const log = (/** @type {{slot: string, url: string, error: unknown}} */ e) => { logged.push(e); };

  await run('a recording loads, decoded at the context\'s rate; a missing one is logged and absent', async () => {
    const bank = await loadSamples(Recorded, offline(1), { fetch: counting, log });
    const buf = bank.get('tone');
    assert(buf !== null && bank.has('tone'), 'the fixture did not load');
    assert(buf?.sampleRate === RATE, `decoded at ${buf?.sampleRate} Hz, not the context's ${RATE}`);
    assert(Math.abs((buf?.duration ?? 0) - 0.1) < 0.01, `decoded ${buf?.duration} s of a 0.1 s file`);
    assert(bank.get('gone') === null && !bank.has('gone'), 'a missing file is in the bank');
    assert(bank.get('never-named') === null, 'a slot never named is in the bank');
    assert(logged.length === 1 && logged[0]?.slot === 'gone', `logged: ${logged.map((e) => e.slot).join(', ')}`);
  });

  await run('a decode is shared at one rate, made again at another; a failed file is tried again', async () => {
    await loadSamples(Recorded, offline(1), { fetch: counting, log });
    assert(reads.get(tone) === 1, `the fixture was read ${reads.get(tone)} times at one rate`);
    assert(reads.get(gone) === 2, `the missing file was read ${reads.get(gone)} times; a failure must not be cached`);
    const other = await loadSamples(Recorded, offline(1, 16000), { fetch: counting, log });
    assert(reads.get(tone) === 2 && other.get('tone')?.sampleRate === 16000, 'a second rate did not decode its own copy');
  });

  await run('bytes that do not decode are logged and absent, and the load still resolves', async () => {
    const junk = `${tone}&junk`;
    class Junk extends Recorded {
      static SAMPLES = { junk };
    }
    /** @type {string[]} */
    const slots = [];
    const bank = await loadSamples(Junk, offline(1), { fetch: async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, log: (e) => { slots.push(e.slot); } });
    assert(bank.get('junk') === null, 'undecodable bytes are in the bank');
    assert(slots.join() === 'junk', `logged: ${slots.join()}`);
  });

  await run('a soundscape with no SAMPLES gets the empty bank, reading nothing', async () => {
    const before = reads.size;
    class Bare extends Recorded {
      static SAMPLES = undefined;
    }
    assert(await loadSamples(Bare, offline(1), { fetch: counting }) === NO_SAMPLES, 'not the empty bank');
    assert(reads.size === before, 'something was read');
  });

  /**
   * Render a signal on a soundscape that plays slot `slot` through
   * `sampleOr`, noting which path played.
   * @param {string} slot
   * @returns {Promise<{ used: string, peak: number }>} The path, and the render's peak.
   */
  async function renderSlot(slot) {
    let used = '';
    class Player extends Recorded {
      /**
       * @param {import('juggler/soundscape').SoundscapeHost} host
       * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
       */
      createEnsemble(host) {
        const sound = sampleOr(host, slot, (dest, o) => {
          used = 'synth';
          return ping(host.ctx, dest, { when: o.when, midi: 69, gain: o.gain ?? 1, decay: 0.1 });
        });
        return {
          createPerformer: (_seed, { buses }) => ({
            setState() {}, gesture() {}, setLevels() {}, restore() {}, dispose() {},
            signal: (_kind, when) => {
              used ||= 'sample';
              sound(buses.signal, { when, gain: level('signal', 10) });
            },
          }),
          advance() {}, roomChanged() {}, dispose() {},
        };
      }
    }
    const ctx = offline(1);
    const samples = await loadSamples(Player, ctx, { fetch: counting, log: () => {} });
    const room = createRoom({ ctx, soundscape: new Player(), soundscapeId: '@test/player', samples, acquire: () => () => {} });
    room.apply({ desk: 'a', t: 0, type: 'signal', kind: 'done' }, 0.2);
    room.advance(1);
    return { used, peak: peakDb(await ctx.startRendering()) };
  }

  await run('an offline render plays the recording; a missing one plays the stand-in', async () => {
    const real = await renderSlot('tone');
    assert(real.used === 'sample', `the recording's slot played ${real.used}`);
    assert(real.peak > -40, `the recording rendered at only ${real.peak.toFixed(1)} dBFS`);
    const standIn = await renderSlot('gone');
    assert(standIn.used === 'synth', `a missing recording played ${standIn.used}`);
    assert(standIn.peak > -40, `the stand-in rendered at only ${standIn.peak.toFixed(1)} dBFS`);
  });

  return { passed, failed, errors };
}
