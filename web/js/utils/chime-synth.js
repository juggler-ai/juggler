//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import { acquireAudio, audioSink, runOnContext } from './audio-engine.js';
import { markForTranslation } from '../../sdk/lib/i18n.js';

/**
 * Chime synth — generates the "needs your attention" notification tone with
 * Web Audio, no samples. Rather than a single struck note, the chime plays a
 * short **pattern**: one to four notes scheduled in sequence, each voiced by a
 * selectable **sound** (a set of partials + waveform + envelope) under an
 * exponential-decay envelope. Every note also blooms in from just above pitch —
 * a subtle downward micro-glide that gives the voice life instead of a dead
 * static tone.
 *
 * The public surface is three concrete choices the settings UI exposes directly:
 *  - `pattern` — the *tune*: an id into a curated {@link PATTERNS} table of ~36
 *    named musical motifs (lone notes at various pitches → 2/3/4-note figures,
 *    consonant through deliberately atonal), each carrying its own base pitch and
 *    timing. Shown as a popup menu.
 *  - `sound` — the *timbre*: an id into a {@link SOUNDS} table of distinct voices
 *    (bell, music box, marimba, glass, pluck, …). Shown as a popup menu.
 *  - `volume` — 0..1 output level. Shown as a rotary.
 *
 * All the DSP (frequencies, partial ratios, pattern tables, envelope timing)
 * lives here and is clamped into a tasteful band so no choice can make the chime
 * sound broken or alarming. Unknown ids fall back to the defaults.
 * @module utils/chime-synth
 */

/**
 * @typedef {object} ChimeParams
 * @property {string} pattern - Id into {@link PATTERNS} — the tune (pitch + timing baked in).
 * @property {string} sound   - Id into {@link SOUNDS} — the timbre voicing each note.
 * @property {number} volume  - 0..1, output level.
 */

/**
 * Pleasant, balanced default chime — a pentatonic three-note figure voiced as
 * the rounded retro blip at a comfortable volume.
 * @type {ChimeParams}
 */
export const CHIME_DEFAULTS = Object.freeze({
  pattern: 'pentatonic',
  sound: 'retro',
  volume: 0.6,
});


/**
 * Reference pitch: A4 = 440 Hz. A pattern's `root` is a semitone offset from
 * here, and each note's `s` is a further offset from that root — so every note
 * lands on an equal-tempered chromatic pitch (never between notes, which reads
 * as out-of-tune) inside a tasteful, non-piercing register (~220–1320 Hz).
 */
const A4_HZ = 440;

/**
 * @typedef {object} PatternNote
 * @property {number} s  - Semitone offset from the pattern's root.
 * @property {number} [a] - Accent (relative level, default 1).
 * @property {number} [g] - Glide-from offset in semitones: the note starts `g`
 *   above its target and slides down into it. Small values just add life; a
 *   larger value is an audible downward portamento finish.
 */
/**
 * @typedef {object} ChimePattern
 * @property {string} id      - Stable identifier stored in prefs.
 * @property {string} name    - Human-facing label shown in the popup menu.
 * @property {number} root    - Semitone offset of the pattern's base note from A4.
 * @property {number} spacing - Seconds between successive note onsets.
 * @property {number} decay   - Per-note exponential decay time, seconds.
 * @property {ReadonlyArray<PatternNote>} notes - The motif, in play order.
 */

/**
 * Curated pattern table — the "tune" popup. ~36 named motifs, grouped lone →
 * 2-note → 3-note → 4-note, each a self-contained musical figure with its own
 * pitch (`root`) and timing (`spacing`/`decay`). Names are deliberately playful.
 * Kept inside a tasteful register (roots + offsets ~ -12..+19 semitones from A4).
 *
 * Each group ends with its dissonant entries — tritones, whole-tone and
 * diminished runs, chromatic clusters, wide atonal leaps. Those intervals are
 * chosen, not mistyped: a chime is a two-second event that has to stay
 * distinguishable from every other sound a desktop makes, and an unresolved shape
 * does that better than another major triad. They are still bound by the same
 * register and level limits as the rest, so none of them is harsh — just odd.
 * @type {ReadonlyArray<ChimePattern>}
 */
const PATTERNS = Object.freeze(/** @type {ReadonlyArray<ChimePattern>} */ ([
  // ── Lone notes, various pitches ──────────────────────────────────────
  { id: 'lone-bell',   name: markForTranslation('Lone Bell'),   root: 0,   spacing: 0.1,  decay: 0.5,  notes: [{ s: 0 }] },
  { id: 'droplet',     name: markForTranslation('Droplet'),     root: 5,   spacing: 0.1,  decay: 0.32, notes: [{ s: 0 }] },
  { id: 'halo',        name: markForTranslation('Halo'),        root: 9,   spacing: 0.1,  decay: 0.4,  notes: [{ s: 0 }] },
  { id: 'pip',         name: markForTranslation('Pip'),         root: 14,  spacing: 0.1,  decay: 0.16, notes: [{ s: 0 }] },
  { id: 'deep-ping',   name: markForTranslation('Deep Ping'),   root: -12, spacing: 0.1,  decay: 0.45, notes: [{ s: 0 }] },
  { id: 'needlepoint', name: markForTranslation('Needlepoint'), root: 19,  spacing: 0.1,  decay: 0.13, notes: [{ s: 0 }] },
  // ── Two notes ────────────────────────────────────────────────────────
  { id: 'ascend',      name: markForTranslation('Ascend'),      root: 0,   spacing: 0.11, decay: 0.3,  notes: [{ s: 0 }, { s: 7 }] },
  { id: 'descend',     name: markForTranslation('Descend'),     root: 7,   spacing: 0.11, decay: 0.3,  notes: [{ s: 0 }, { s: -7 }] },
  { id: 'leap',        name: markForTranslation('Leap'),        root: 0,   spacing: 0.12, decay: 0.32, notes: [{ s: 0 }, { s: 12 }] },
  { id: 'doorbell',    name: markForTranslation('Doorbell'),    root: 9,   spacing: 0.16, decay: 0.4,  notes: [{ s: 0 }, { s: -4 }] },
  { id: 'sigh',        name: markForTranslation('Sigh'),        root: 8,   spacing: 0.13, decay: 0.34, notes: [{ s: 0 }, { s: -3 }] },
  { id: 'nudge',       name: markForTranslation('Nudge'),       root: 0,   spacing: 0.09, decay: 0.2,  notes: [{ s: 0 }, { s: 2 }] },
  { id: 'knock-knock', name: markForTranslation('Knock Knock'), root: 4,   spacing: 0.1,  decay: 0.18, notes: [{ s: 0 }, { s: 0 }] },
  { id: 'sixth-sense', name: markForTranslation('Sixth Sense'), root: 0,   spacing: 0.12, decay: 0.34, notes: [{ s: 0 }, { s: 9 }] },
  // The interval that refuses to settle — halfway up the octave, belonging to no key.
  { id: 'tritone',     name: markForTranslation('Tritone'),     root: 0,   spacing: 0.12, decay: 0.32, notes: [{ s: 0 }, { s: 6 }] },
  // ── Three notes ──────────────────────────────────────────────────────
  { id: 'major-triad', name: markForTranslation('Major Triad'), root: 0,   spacing: 0.1,  decay: 0.3,  notes: [{ s: 0 }, { s: 4 }, { s: 7 }] },
  { id: 'minor-mood',  name: markForTranslation('Minor Mood'),  root: 0,   spacing: 0.1,  decay: 0.32, notes: [{ s: 0 }, { s: 3 }, { s: 7 }] },
  { id: 'ta-da',       name: markForTranslation('Ta-Da'),       root: 0,   spacing: 0.13, decay: 0.34, notes: [{ s: 0, a: 0.85 }, { s: 7 }, { s: 12 }] },
  { id: 'cascade',     name: markForTranslation('Cascade'),     root: 12,  spacing: 0.09, decay: 0.26, notes: [{ s: 0 }, { s: -5 }, { s: -8 }] },
  { id: 'little-turn', name: markForTranslation('Little Turn'), root: 5,   spacing: 0.09, decay: 0.24, notes: [{ s: 0 }, { s: 2 }, { s: 0 }] },
  { id: 'bounce',      name: markForTranslation('Bounce'),      root: 0,   spacing: 0.1,  decay: 0.26, notes: [{ s: 0 }, { s: 12 }, { s: 0, g: 5 }] },
  { id: 'question',    name: markForTranslation('Question?'),   root: 0,   spacing: 0.11, decay: 0.3,  notes: [{ s: 0 }, { s: 4 }, { s: 5 }] },
  { id: 'pentatonic',  name: markForTranslation('Pentatonic'),  root: 0,   spacing: 0.1,  decay: 0.3,  notes: [{ s: 0 }, { s: 2 }, { s: 7 }] },
  { id: 'suspended',   name: markForTranslation('Suspended'),   root: 0,   spacing: 0.11, decay: 0.32, notes: [{ s: 0 }, { s: 5 }, { s: 7 }] },
  // Three notes inside a tritone, played fast enough to land as one sour stab.
  { id: 'cluster',     name: markForTranslation('Cluster'),     root: 0,   spacing: 0.07, decay: 0.3,  notes: [{ s: 0 }, { s: 1 }, { s: 6 }] },
  // ── Four notes ───────────────────────────────────────────────────────
  { id: 'sparkle',     name: markForTranslation('Sparkle'),     root: 0,   spacing: 0.09, decay: 0.26, notes: [{ s: 0 }, { s: 4 }, { s: 7 }, { s: 12 }] },
  { id: 'skip',        name: markForTranslation('Skip'),        root: 0,   spacing: 0.09, decay: 0.26, notes: [{ s: 0 }, { s: 2 }, { s: 4 }, { s: 7 }] },
  { id: 'music-box',   name: markForTranslation('Music Box'),   root: 12,  spacing: 0.1,  decay: 0.28, notes: [{ s: 0 }, { s: -5 }, { s: -8 }, { s: -12 }] },
  { id: 'fountain',    name: markForTranslation('Fountain'),    root: 0,   spacing: 0.08, decay: 0.24, notes: [{ s: 0 }, { s: 7 }, { s: 12 }, { s: 16 }] },
  { id: 'wander',      name: markForTranslation('Wander'),      root: 0,   spacing: 0.1,  decay: 0.28, notes: [{ s: 0 }, { s: 5 }, { s: 3 }, { s: 7 }] },
  { id: 'pixie-dust',  name: markForTranslation('Pixie Dust'),  root: 7,   spacing: 0.08, decay: 0.22, notes: [{ s: 0 }, { s: 5 }, { s: 7 }, { s: 12 }] },
  { id: 'staircase',   name: markForTranslation('Staircase'),   root: -5,  spacing: 0.1,  decay: 0.3,  notes: [{ s: 0 }, { s: 4 }, { s: 7 }, { s: 11 }] },
  // Even whole steps — the scale with no leading note, so it never arrives anywhere.
  { id: 'whole-tone',  name: markForTranslation('Whole Tone'),  root: 0,   spacing: 0.09, decay: 0.26, notes: [{ s: 0 }, { s: 2 }, { s: 4 }, { s: 6 }] },
  // Stacked minor thirds: symmetrical, rootless, and faintly ominous.
  { id: 'diminished',  name: markForTranslation('Diminished'),  root: 0,   spacing: 0.09, decay: 0.28, notes: [{ s: 0 }, { s: 3 }, { s: 6 }, { s: 9 }] },
  // Wide alternating leaps that cross over themselves instead of climbing.
  { id: 'zigzag',      name: markForTranslation('Zigzag'),      root: 0,   spacing: 0.09, decay: 0.26, notes: [{ s: 0 }, { s: 11 }, { s: 2 }, { s: 9 }] },
  // Chromatic slide apart, the last note dropping an octave on an audible glide.
  { id: 'unravel',     name: markForTranslation('Unravel'),     root: 12,  spacing: 0.095, decay: 0.26, notes: [{ s: 0 }, { s: -1 }, { s: -4 }, { s: -12, g: 4 }] },
]));

/**
 * @typedef {object} ChimeSound
 * @property {string} id       - Stable identifier stored in prefs.
 * @property {string} name     - Human-facing label shown in the popup menu.
 * @property {OscillatorType} wave - Oscillator waveform voicing every partial.
 * @property {ReadonlyArray<readonly [number, number]>} partials - `[ratio, level]`
 *   pairs relative to the note's fundamental. The set of ratios (harmonic vs
 *   inharmonic) is most of what gives a voice its character.
 * @property {number} [attack]     - Strike time, seconds (default 0.005).
 * @property {number} [decayScale] - Multiplier on the pattern's decay (default 1).
 * @property {number} [gain]       - Loudness trim so voices sit at a similar level (default 1).
 * @property {number} [lowpassRatio] - If set, a lowpass at `fundamental × ratio`
 *   (clamped) tames a bright waveform (square/sawtooth) into something round.
 */

/**
 * Curated sound table — the "timbre" popup. Each voice differs audibly in
 * waveform, partial structure, envelope and/or filtering, so every entry is
 * worth its place. `gain` trims are hand-tuned so switching voices doesn't jump
 * in loudness; bright waveforms (square/sawtooth) are rounded by a lowpass.
 * @type {ReadonlyArray<ChimeSound>}
 */
const SOUNDS = Object.freeze(/** @type {ReadonlyArray<ChimeSound>} */ ([
  // Metallic struck bell — inharmonic partials, the original voice.
  { id: 'bell',      name: markForTranslation('Bell'),       wave: 'sine',     partials: [[1, 1], [2.76, 0.18], [5.4, 0.08]], gain: 1 },
  // Bright, glassy, quick to fade — a wind-up music box.
  { id: 'music-box', name: markForTranslation('Music Box'),  wave: 'sine',     partials: [[1, 1], [3, 0.3], [6, 0.14]], attack: 0.004, decayScale: 0.7, gain: 0.85 },
  // Woody mallet — the strong 4th-harmonic bar of a marimba, plucky and dry.
  { id: 'marimba',   name: markForTranslation('Marimba'),    wave: 'triangle', partials: [[1, 1], [4, 0.25], [10, 0.05]], attack: 0.004, decayScale: 0.8, gain: 0.9 },
  // Icy, shimmering, slightly inharmonic — struck glass with a long tail.
  { id: 'glass',     name: markForTranslation('Glass'),      wave: 'sine',     partials: [[1, 1], [2.4, 0.2], [3.8, 0.14], [7.2, 0.06]], decayScale: 1.2, gain: 0.85 },
  // Plucked string — a filtered sawtooth with a short, snappy decay.
  { id: 'pluck',     name: markForTranslation('Pluck'),      wave: 'sawtooth', partials: [[1, 1]], attack: 0.004, decayScale: 0.55, gain: 0.5, lowpassRatio: 6 },
  // Clean, soft sine — the gentlest, least attention-grabbing voice.
  { id: 'pure',      name: markForTranslation('Pure Tone'),  wave: 'sine',     partials: [[1, 1]], decayScale: 1.1, gain: 1.1 },
  // Stacked harmonics with a slow swell — a small reed organ.
  { id: 'organ',     name: markForTranslation('Organ'),      wave: 'sine',     partials: [[1, 1], [2, 0.5], [3, 0.3], [4, 0.15]], attack: 0.02, decayScale: 1.3, gain: 0.5 },
  // Chiptune blip — a rounded square wave, short and retro.
  { id: 'retro',     name: markForTranslation('Retro'),      wave: 'square',   partials: [[1, 1]], attack: 0.004, decayScale: 0.6, gain: 0.42, lowpassRatio: 8 },
  // Crystalline — pure fundamental plus high harmonics, bright and delicate.
  { id: 'crystal',   name: markForTranslation('Crystal'),    wave: 'sine',     partials: [[1, 0.9], [4, 0.4], [9, 0.15]], decayScale: 0.9, gain: 0.8 },
  // Tuned bronze — partials at no whole-number ratio, so the note shimmers
  // against itself the way a struck gong does.
  { id: 'gamelan',   name: markForTranslation('Gamelan'),    wave: 'sine',     partials: [[1, 1], [3.46, 0.45], [6.7, 0.2]], decayScale: 1.1, gain: 0.72 },
  // Irrational partials (√2, and two further primes' worth of nothing) beating
  // hard against the fundamental: the least musical voice here, on purpose.
  { id: 'clang',     name: markForTranslation('Clang'),      wave: 'triangle', partials: [[1, 1], [1.41, 0.6], [2.3, 0.35], [3.72, 0.18]], decayScale: 0.9, gain: 0.55 },
  // Odd harmonics only, eased in rather than struck — a stopped pipe or a reed.
  { id: 'hollow',    name: markForTranslation('Hollow'),     wave: 'sine',     partials: [[1, 1], [3, 0.3], [5, 0.18], [7, 0.08]], attack: 0.018, decayScale: 1.25, gain: 0.77 },
  // Two partials a whisker apart, beating slowly against each other — the chorus
  // of a detuned pair, moving for the whole length of the note.
  { id: 'shimmer',   name: markForTranslation('Shimmer'),    wave: 'sine',     partials: [[1, 1], [1.006, 0.9], [2.01, 0.3]], decayScale: 1.3, gain: 0.55 },
  // An octave below the written note carries the weight; the rest is overtone.
  { id: 'undertone', name: markForTranslation('Undertone'),  wave: 'sine',     partials: [[0.5, 0.8], [1, 1], [2, 0.2]], decayScale: 1.1, gain: 0.6 },
  // Filtered sawtooth with a slow, deliberate swell — drawn rather than struck.
  { id: 'bowed',     name: markForTranslation('Bowed'),      wave: 'sawtooth', partials: [[1, 1]], attack: 0.05, decayScale: 1.4, gain: 0.4, lowpassRatio: 4 },
]));

/** @type {ReadonlyMap<string, ChimePattern>} */
const PATTERN_BY_ID = new Map(PATTERNS.map((p) => [p.id, p]));
/** @type {ReadonlyMap<string, ChimeSound>} */
const SOUND_BY_ID = new Map(SOUNDS.map((s) => [s.id, s]));

/**
 * Resolve a pattern id to its definition, falling back to the default pattern
 * for an unknown/stale id (so a removed pattern never breaks playback).
 * @param {string} id
 * @returns {ChimePattern} The named pattern, or the default.
 */
function getPattern(id) {
  return PATTERN_BY_ID.get(id) || /** @type {ChimePattern} */ (PATTERN_BY_ID.get(CHIME_DEFAULTS.pattern));
}

/**
 * Resolve a sound id to its definition, falling back to the default voice for an
 * unknown/stale id.
 * @param {string} id
 * @returns {ChimeSound} The named sound, or the default.
 */
function getSound(id) {
  return SOUND_BY_ID.get(id) || /** @type {ChimeSound} */ (SOUND_BY_ID.get(CHIME_DEFAULTS.sound));
}

/**
 * The pattern menu: `{ id, name }` for every pattern, in table order. The
 * settings popup is built from this — the DSP stays private to this module.
 * @returns {Array<{id: string, name: string}>} Pattern options for the UI.
 */
export function chimePatterns() {
  return PATTERNS.map((p) => ({ id: p.id, name: p.name }));
}

/**
 * The sound menu: `{ id, name }` for every voice, in table order.
 * @returns {Array<{id: string, name: string}>} Sound options for the UI.
 */
export function chimeSounds() {
  return SOUNDS.map((s) => ({ id: s.id, name: s.name }));
}

/**
 * Pick one entry's id from a table at random, excluding `exclude` when that still
 * leaves something to choose from (a table of one, or an `exclude` that isn't in
 * the table, falls back to the whole table rather than returning nothing).
 * @param {ReadonlyArray<{id: string}>} table - The table to choose from.
 * @param {string|undefined} exclude - Id to leave out of the draw.
 * @param {() => number} rand - RNG returning 0..1.
 * @returns {string} The chosen id.
 * @private
 */
function pickOther(table, exclude, rand) {
  const remaining = table.filter((e) => e.id !== exclude);
  const pool = remaining.length ? remaining : table;
  // Math.random() is [0, 1), but an injected RNG returning exactly 1 must not
  // index past the end and hand back undefined.
  const i = Math.min(pool.length - 1, Math.floor(Math.max(0, rand()) * pool.length));
  // In range by construction — the clamp above, over a pool that is non-empty
  // because both callers pass a populated table constant.
  return /** @type {{id: string}} */ (pool[i]).id;
}

/**
 * Roll a chime voice at random — the settings Random button. Both the pattern and
 * the sound are guaranteed to differ from the ones passed in, so a click always
 * lands on something audibly new instead of silently re-rolling what is already
 * selected. Volume is not touched: that is the user's comfort level, not part of
 * the chime's character.
 *
 * Pure (the RNG is injected), so "never what you already had" is testable.
 * @param {Partial<ChimeParams>} [current] - The voice in use, excluded from the roll.
 * @param {() => number} [rand] - RNG returning 0..1.
 * @returns {{pattern: string, sound: string}} The rolled pattern and sound ids.
 */
export function randomChimeVoice(current = {}, rand = Math.random) {
  return {
    pattern: pickOther(PATTERNS, current.pattern, rand),
    sound: pickOther(SOUNDS, current.sound, rand),
  };
}

/** Default per-note bloom: start this many semitones sharp and settle to pitch. */
const BLOOM_SEMITONES = 0.32;

/**
 * Linear-interpolate `v` (clamped to 0..1) into the [lo, hi] band.
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 * @returns {number} The interpolated value within [lo, hi].
 */
function lerp(v, lo, hi) {
  return lo + Math.max(0, Math.min(1, v)) * (hi - lo);
}

/**
 * Semitone offset → frequency multiplier (equal temperament).
 * @param {number} semitones
 * @returns {number} The frequency ratio 2^(semitones/12).
 */
function semis(semitones) {
  return Math.pow(2, semitones / 12);
}

/**
 * @typedef {object} ChimeNote
 * @property {number} freq      - Target frequency of the note's fundamental, Hz.
 * @property {number} fromFreq  - Frequency the note glides in from, Hz.
 * @property {number} at        - Onset time relative to the start of the chime, s.
 * @property {number} glide     - Time to settle from `fromFreq` to `freq`, s.
 * @property {number} decay     - Exponential decay time, s.
 * @property {number} level     - Per-note level (accent), 0..1.
 */

/**
 * Translate the chosen params into a concrete, schedulable plan: the resolved
 * pattern as a list of notes, the resolved voice, the master gain, and the total
 * duration. Unknown pattern/sound ids fall back to the defaults. Pure (no
 * AudioContext) so it can be unit-tested.
 * @param {ChimeParams} p
 * @returns {{notes: ChimeNote[], gain: number, duration: number, sound: ChimeSound}} The schedulable chime plan.
 */
export function mapChimeParams(p) {
  const pattern = getPattern(p.pattern);
  const sound = getSound(p.sound);

  // The pattern owns pitch (root, chromatic) and timing (spacing/decay); the
  // voice can stretch the decay (`decayScale`). Output level keeps headroom so
  // stacked partials never clip, trimmed per-voice so switching sounds doesn't
  // jump in loudness.
  const f0 = A4_HZ * semis(pattern.root);
  const spacing = pattern.spacing;
  const decay = pattern.decay * (sound.decayScale ?? 1);
  const gain = lerp(p.volume, 0, 0.45) * (sound.gain ?? 1);

  const bloomGlide = Math.min(0.045, spacing * 0.5);

  const notes = pattern.notes.map((n, i) => {
    const freq = f0 * semis(n.s);
    const g = n.g ?? BLOOM_SEMITONES;
    return {
      freq,
      fromFreq: freq * semis(g),
      at: i * spacing,
      // A large, deliberate glide (e.g. `bounce`'s drop finish) settles over the
      // note's own decay; the subtle bloom settles almost instantly.
      glide: n.g ? Math.min(decay, 0.18) : bloomGlide,
      decay,
      level: n.a ?? 1,
    };
  });

  const last = notes[notes.length - 1];
  const duration = last ? last.at + 0.005 + last.decay : 0;
  return { notes, gain, duration, sound };
}

/**
 * Play one chime with the given abstract parameters, on the shared audio engine
 * (see {@link module:utils/audio-engine.runOnContext}): at once on a running
 * context, otherwise once a parked or wedged one has been recovered, so a chime
 * firing against a parked session still sounds instead of being lost against a
 * frozen clock. No-op (reported) when Web Audio is unavailable. Each call builds
 * a fresh, self-disposing voice graph — there is no persistent state to leak.
 * @param {Partial<ChimeParams>} [params] - Overrides merged over CHIME_DEFAULTS.
 * @returns {void}
 */
export function playChime(params = {}) {
  const plan = mapChimeParams({ ...CHIME_DEFAULTS, ...params });
  runOnContext((ac) => scheduleChime(ac, plan), 'playChime');
}

/**
 * Build and start the self-disposing voice graph for one chime on a *running*
 * context. The motif is scheduled relative to `ac.currentTime` read here, so this
 * must run only once the context is live — otherwise the notes pin to a clock that
 * isn't advancing (the whole reason {@link module:utils/audio-engine.runOnContext} waits for `running`).
 * @param {AudioContext} ac - A running context.
 * @param {{notes: ChimeNote[], gain: number, duration: number, sound: ChimeSound}} plan - The mapped chime plan.
 * @returns {void}
 * @private
 */
function scheduleChime(ac, { notes, gain, duration, sound }) {
  const release = acquireAudio('chime');
  const start = ac.currentTime;
  const attack = sound.attack ?? 0.005; // near-instant strike by default
  const wave = sound.wave ?? 'sine';
  const partials = sound.partials;

  // Shared master so `volume` scales the whole motif and the stacked notes share
  // one route to the speakers — on Apple via the media-element sink, which
  // survives the sleep/wake wedge that silences ac.destination; elsewhere
  // ac.destination itself (see audioSink).
  const master = ac.createGain();
  master.gain.value = gain;
  master.connect(audioSink(ac));

  /**
   * Schedule one note: its strike envelope plus the partials voicing it, each
   * gliding in from `fromFreq` to `freq`. When the voice specifies a
   * `lowpassRatio`, the summed partials pass through a per-note lowpass tuned to
   * the note's pitch, rounding off a bright waveform.
   * @param {ChimeNote} note
   */
  const playNote = (note) => {
    const t0 = start + note.at;
    const end = t0 + attack + note.decay;

    // Exponential-decay envelope. exponentialRamp can't reach 0, so we strike to
    // a small floor and ramp to a near-silent target, then hard-stop.
    const env = ac.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(note.level, t0 + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, end);

    // Optional per-note lowpass (env → filter → master); otherwise env → master.
    /** @type {BiquadFilterNode|null} */
    let lp = null;
    if (sound.lowpassRatio) {
      lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.max(600, Math.min(14000, note.freq * sound.lowpassRatio));
      env.connect(lp);
      lp.connect(master);
    } else {
      env.connect(master);
    }

    for (const [ratio, level] of partials) {
      const osc = ac.createOscillator();
      osc.type = wave;
      osc.frequency.setValueAtTime(note.fromFreq * ratio, t0);
      osc.frequency.exponentialRampToValueAtTime(note.freq * ratio, t0 + note.glide);
      const g = ac.createGain();
      g.gain.value = level;
      osc.connect(g);
      g.connect(env);
      osc.start(t0);
      osc.stop(end + 0.05);
      osc.onended = () => {
        osc.disconnect();
        g.disconnect();
      };
    }

    // Drop the note's envelope (and filter) once its tail has rung out.
    setTimeout(() => {
      try {
        env.disconnect();
        if (lp) lp.disconnect();
      } catch { /* already gone */ }
    }, (note.at + attack + note.decay + 0.1) * 1000 + 50);
  };

  notes.forEach(playNote);

  const motifMs = (duration + 0.1) * 1000 + 50;

  // Tear the shared master down once the whole motif has finished, and release
  // this chime's hold on the engine: off Apple the context parks when the last
  // holder lets go, so a burst of overlapping chimes parks exactly once, after
  // the last motif.
  setTimeout(() => {
    try {
      master.disconnect();
    } catch { /* already gone */ }
    release();
  }, motifMs);
}
