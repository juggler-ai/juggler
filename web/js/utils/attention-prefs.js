//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The attention preferences: what this machine plays and shows when a
 * conversation needs the user, and the ambient sound it plays while agents work.
 *
 * One choice says what is heard, {@link SoundMode}: nothing, the chime, or
 * Soundtrack (ambient activity sounds, services/sonic/soundtrack.js, which carry
 * the alerts as cues of their own). The header bell's menu and the settings
 * both set it. Each sound keeps its own voice settings whichever mode is in
 * force: the chime's, because Soundtrack falls back to it, and Soundtrack's set
 * and volume.
 *
 * These preferences belong to the machine (the `machine` realm,
 * services/prefs.js): every desktop window on this computer shares them, so they
 * need not be set again in the next project, and a phone or laptop viewing
 * remotely keeps its own — muting a phone must not mute the desktop it dialled
 * into.
 *
 * Everything is read synchronously from the realm's cache, merged over the
 * defaults and validated field by field, so the bell and the settings render
 * eagerly; {@link ATTENTION_PREFS_EVENT} tells them when the prefs change, here
 * or in another window ({@link followAttentionPrefs}).
 * @module utils/attention-prefs
 */

import { CHIME_DEFAULTS, chimePatterns, chimeSounds, randomChimeVoice } from './chime-synth.js';
import { unlockAudio } from './audio-engine.js';
import { cachedMachinePref, setMachinePref, reconcilePref } from '../services/prefs.js';
import { DEFAULT_SOUNDSCAPE } from '../services/sonic/soundscapes.js';

const PREFS_KEY = 'juggler-attention';
/** Fired on window whenever the prefs change, so the bell and the settings stay in sync. */
export const ATTENTION_PREFS_EVENT = 'juggler:attention-prefs-changed';

/**
 * What this machine hears: `off`, `chimes` (the chime on an alert) or
 * `soundtrack` (ambient activity sounds, with alerts as their cues).
 * @typedef {'off'|'chimes'|'soundtrack'} SoundMode
 */

/** The sound modes, in the order the bell and the settings offer them. */
export const SOUND_MODES = /** @type {readonly SoundMode[]} */ (Object.freeze(['off', 'chimes', 'soundtrack']));

/** @typedef {import('./chime-synth.js').ChimeParams} ChimeParams */

/**
 * @typedef {object} SoundtrackPrefs
 * @property {string} soundscape - The chosen soundscape, as `<extension id>/<soundscape id>`.
 * @property {number} volume - Room volume, 0..1.
 */

/**
 * @typedef {object} AttentionPrefs
 * @property {SoundMode} soundMode - What is heard.
 * @property {boolean} notify - Raise an out-of-app attention signal on alert: a
 *   dock-icon bounce in the desktop app, or a ● on this browser tab's title in a
 *   browser. Independent of the in-app conversation-tab highlight.
 * @property {boolean} tabHighlight - Let a conversation's sidebar tab change
 *   appearance to get noticed: the alert blink and standing tint. Off leaves the
 *   tab's colour alone (its status circle still says what state it is in); the
 *   conversation is still flagged, so the other surfaces and jump-to-attention
 *   are unaffected.
 * @property {boolean} tabReorder - Let a conversation's tab float up the list in
 *   this window when it comes to rest, parks on an approval, or the user sends
 *   to it (read by `Session.bumpConversation`). Off pins the order to whatever
 *   the user last dragged it to.
 * @property {ChimeParams} chime - Abstract chime voice parameters.
 * @property {SoundtrackPrefs} soundtrack - Soundtrack's soundscape and volume.
 */

/**
 * Defaults: the chime and every visual surface on, Soundtrack's soundscape Orrery. A
 * conversation that needs the user is the one thing this app has to be able to
 * tell them, and a chime nobody hears until they go looking for the setting is
 * the same as no chime at all — so the audible alert is opt-out, not opt-in.
 * Sound being on before any click has happened is what the attention manager's
 * first-gesture arming exists for. `notify` is on for the same reason and costs
 * nothing (no permission prompt — a Dock bounce or a mark on the tab title).
 *
 * Exported frozen so a test can assert the shipped defaults directly.
 * @type {Readonly<AttentionPrefs>}
 */
export const DEFAULT_ATTENTION_PREFS = Object.freeze({
  soundMode: /** @type {SoundMode} */ ('chimes'),
  notify: true,
  tabHighlight: true,
  tabReorder: true,
  chime: { ...CHIME_DEFAULTS },
  soundtrack: { soundscape: DEFAULT_SOUNDSCAPE, volume: 0.6 },
});

/**
 * The stored sound mode. A blob written before the mode existed has only the
 * `sound` on/off of the chime, which says `off` or `chimes`.
 * @param {Record<string, unknown>} stored - The stored blob.
 * @returns {SoundMode} The mode.
 */
function storedSoundMode(stored) {
  const mode = /** @type {SoundMode} */ (stored.soundMode);
  if (SOUND_MODES.includes(mode)) return mode;
  return stored.sound === false ? 'off' : DEFAULT_ATTENTION_PREFS.soundMode;
}

/**
 * Read the current prefs, merged over defaults so a partial or older stored blob
 * still yields a complete object.
 * @returns {AttentionPrefs} The merged, complete prefs object.
 */
export function getAttentionPrefs() {
  /** @type {unknown} */
  const raw = cachedMachinePref(PREFS_KEY, null);
  const stored = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  // Validate each chime field against its live schema, so a stale value from an
  // older build (a removed pattern or sound id) is dropped for the default
  // rather than riding through into prefs and desyncing the settings popups.
  const rawChime = stored.chime;
  const storedChime = rawChime && typeof rawChime === 'object' ? /** @type {Record<string, unknown>} */ (rawChime) : {};
  const validPatterns = new Set(chimePatterns().map((p) => p.id));
  const validSounds = new Set(chimeSounds().map((s) => s.id));
  const vol = storedChime.volume;
  const chime = /** @type {ChimeParams} */ ({
    pattern: typeof storedChime.pattern === 'string' && validPatterns.has(storedChime.pattern) ? storedChime.pattern : DEFAULT_ATTENTION_PREFS.chime.pattern,
    sound: typeof storedChime.sound === 'string' && validSounds.has(storedChime.sound) ? storedChime.sound : DEFAULT_ATTENTION_PREFS.chime.sound,
    volume: typeof vol === 'number' ? Math.max(0, Math.min(1, vol)) : DEFAULT_ATTENTION_PREFS.chime.volume,
  });
  const rawSoundtrack = stored.soundtrack;
  const storedSoundtrack = rawSoundtrack && typeof rawSoundtrack === 'object' ? /** @type {Record<string, unknown>} */ (rawSoundtrack) : {};
  const { soundscape, volume } = storedSoundtrack;
  const soundtrack = {
    soundscape: typeof soundscape === 'string' && soundscape ? soundscape : DEFAULT_ATTENTION_PREFS.soundtrack.soundscape,
    volume: typeof volume === 'number' && Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : DEFAULT_ATTENTION_PREFS.soundtrack.volume,
  };
  const flag = (/** @type {keyof AttentionPrefs} */ key) => (typeof stored[key] === 'boolean' ? /** @type {boolean} */ (stored[key]) : /** @type {boolean} */ (DEFAULT_ATTENTION_PREFS[key]));
  return {
    soundMode: storedSoundMode(stored),
    notify: flag('notify'),
    tabHighlight: flag('tabHighlight'),
    tabReorder: flag('tabReorder'),
    chime,
    soundtrack,
  };
}

/**
 * Persist a partial update and tell listeners. The stored blob also carries
 * `sound`, the chime's on/off that a build without sound modes reads, so a
 * window not yet reloaded or a downgrade hears the choice as nearly as it can.
 * @param {Partial<AttentionPrefs>} patch - The fields to change; `chime` and `soundtrack` merge.
 * @returns {AttentionPrefs} The merged, saved prefs.
 */
export function saveAttentionPrefs(patch) {
  const prev = getAttentionPrefs();
  const next = {
    ...prev,
    ...patch,
    chime: { ...prev.chime, ...patch.chime },
    soundtrack: { ...prev.soundtrack, ...patch.soundtrack },
  };
  void setMachinePref(PREFS_KEY, { ...next, sound: next.soundMode !== 'off' });
  window.dispatchEvent(new CustomEvent(ATTENTION_PREFS_EVENT, { detail: next }));
  return next;
}

/**
 * Follow the prefs from this window: read them from the machine realm, and hear
 * {@link ATTENTION_PREFS_EVENT} when they arrive late or another window changes
 * them.
 * @returns {Promise<unknown>} Resolves once the realm has been read.
 */
export function followAttentionPrefs() {
  return reconcilePref('machine', PREFS_KEY, ATTENTION_PREFS_EVENT);
}

/** @returns {SoundMode} What this machine hears. */
export function getSoundMode() {
  return getAttentionPrefs().soundMode;
}

/**
 * Choose what this machine hears — the bell's menu and the settings. The choice
 * is made with a click, the gesture autoplay policy wants before anything
 * sounds, so any mode but `off` unlocks audio within it.
 * @param {SoundMode} mode - The mode.
 * @returns {void}
 */
export function setSoundMode(mode) {
  if (!SOUND_MODES.includes(mode)) return;
  if (mode !== 'off') unlockAudio();
  saveAttentionPrefs({ soundMode: mode });
}

/**
 * Choose Soundtrack with this soundscape, as one choice (the bell's soundscape
 * rows): one save, so listeners never see the mode without the soundscape.
 * Made with a click, so it unlocks audio, as {@link setSoundMode} does.
 * @param {string} soundscape - The soundscape's key, `<extension id>/<soundscape id>`.
 * @returns {void}
 */
export function chooseSoundscape(soundscape) {
  unlockAudio();
  saveAttentionPrefs({ soundMode: 'soundtrack', soundtrack: { ...getAttentionPrefs().soundtrack, soundscape } });
}

/** @returns {boolean} Whether this window may float tabs up the list. */
export function isTabReorderEnabled() {
  return getAttentionPrefs().tabReorder;
}

/**
 * Set whether a conversation's tab may float up the tab list in this window.
 * Read by `Session.bumpConversation`; existing order is left as it is.
 * @param {boolean} on
 * @returns {void}
 */
export function setTabReorderEnabled(on) {
  saveAttentionPrefs({ tabReorder: !!on });
}

/**
 * Update one chime parameter: `pattern`/`sound` (a menu id, string) or `volume`
 * (0..1, number).
 * @param {keyof ChimeParams} name
 * @param {string|number} value
 * @returns {void}
 */
export function setChimeParam(name, value) {
  saveAttentionPrefs({ chime: { ...getAttentionPrefs().chime, [name]: value } });
}

/**
 * Reset every chime parameter back to {@link CHIME_DEFAULTS} in one save. The
 * resulting {@link ATTENTION_PREFS_EVENT} re-syncs the settings rotaries.
 * @returns {void}
 */
export function resetChimeParams() {
  saveAttentionPrefs({ chime: { ...CHIME_DEFAULTS } });
}

/**
 * Roll a random chime voice — a new pattern and sound, neither of them the one
 * already selected (see {@link module:utils/chime-synth.randomChimeVoice}).
 * Volume is left where the user set it. Saved in one write, so the resulting
 * {@link ATTENTION_PREFS_EVENT} re-syncs both settings menus at once.
 * @returns {void}
 */
export function randomizeChimeParams() {
  const chime = getAttentionPrefs().chime;
  saveAttentionPrefs({ chime: { ...chime, ...randomChimeVoice(chime) } });
}

/**
 * Change Soundtrack's soundscape or volume.
 * @param {Partial<SoundtrackPrefs>} patch - The fields to change.
 * @returns {void}
 */
export function setSoundtrackPrefs(patch) {
  saveAttentionPrefs({ soundtrack: { ...getAttentionPrefs().soundtrack, ...patch } });
}
