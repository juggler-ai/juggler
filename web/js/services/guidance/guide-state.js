//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Guide state — what the person has told the help guide about themselves:
 * the level they chose, the features they said they know ("I know this"),
 * the ones they put aside ("Not now"), and how often each was suggested. The
 * ranker ({@link module:services/guidance/feature-ranker}) reads it, and so
 * does the nudge engine: a feature someone says they know retires its hints.
 *
 * It is the `User` preference `juggler-guide`, kept in this machine's settings
 * file beside `juggler-guidance` and `juggler-usage`. Every map is keyed by a
 * feature id, so it stays as small as the catalogue.
 * @module services/guidance/guide-state
 */

import { cachedUserPref, getUserPref, setUserPref, notifyPrefChanged, reconcilePref, userPrefsReached } from '../prefs.js';

/** @typedef {import('./feature-ranker.js').GuideState} GuideState */

const PREF_NAME = 'juggler-guide';

/** Fired on `window` when guide state changes, here or in another window. */
export const GUIDE_CHANGED_EVENT = 'juggler:guide-changed';

const LEVELS = new Set(['new', 'some', 'expert']);

/**
 * @param {any} raw
 * @returns {Record<string, number>} The numeric entries of a map.
 */
function numbers(raw) {
  /** @type {Record<string, number>} */
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/**
 * @param {any} raw - The stored value, or anything else.
 * @returns {GuideState} A well-formed state.
 */
function normaliseGuideState(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    ...(LEVELS.has(r.level) ? { level: r.level } : {}),
    known: numbers(r.known),
    dismissed: numbers(r.dismissed),
    shown: numbers(r.shown),
  };
}

/**
 * What the guide reads and writes of what the person told it.
 * @typedef {object} GuideStore
 * @property {() => GuideState} state - The state as it stands.
 * @property {(level: 'new'|'some'|'expert'|null) => void} setLevel - How they describe themselves; null forgets it.
 * @property {(featureId: string, known?: boolean) => void} markKnown - "I know this", or its undoing.
 * @property {(featureId: string) => void} dismiss - "Not now": not suggested again.
 * @property {(featureIds: string[]) => void} noteShown - The guide showed these suggestions.
 * @property {() => void} reset - "Reset what Help thinks I know".
 */

/**
 * A guide store over storage the caller supplies. The app has one (the
 * exports below); tests make their own.
 * @param {object} opts
 * @param {() => any} opts.load - The stored value, or null.
 * @param {(value: GuideState|null) => void} opts.save - Store it; null forgets it.
 * @param {() => void} [opts.onChange] - Called after every write.
 * @param {() => number} [opts.now]
 * @param {Promise<unknown>} [opts.loaded] - Settles once `load` returns what
 *   was stored. A change made sooner waits for it, so a write never starts from
 *   an empty cache and replaces the stored state; one it rejects is dropped.
 *   Absent, `load` is taken as ready.
 * @returns {GuideStore} The store.
 */
export function createGuideStore({ load, save, onChange = () => {}, now = Date.now, loaded }) {
  const state = () => normaliseGuideState(load());
  let ready = !loaded;
  /** @type {Promise<unknown>|undefined} */
  const read = loaded?.then(() => { ready = true; });
  read?.catch(() => {});
  /** @param {(s: GuideState) => void} change */
  const update = (change) => {
    const apply = () => {
      const s = state();
      change(s);
      save(s);
      onChange();
    };
    if (ready || !read) apply();
    else void read.then(apply, () => {});
  };
  return {
    state,
    setLevel(level) {
      update((s) => { if (level && LEVELS.has(level)) s.level = level; else delete s.level; });
    },
    markKnown(featureId, known = true) {
      update((s) => { if (known) s.known[featureId] = now(); else delete s.known[featureId]; });
    },
    dismiss(featureId) {
      update((s) => { s.dismissed[featureId] = now(); });
    },
    noteShown(featureIds) {
      if (featureIds.length === 0) return;
      update((s) => { for (const id of featureIds) s.shown[id] = (s.shown[id] ?? 0) + 1; });
    },
    reset() {
      const apply = () => { save(null); onChange(); };
      if (ready || !read) apply();
      else void read.then(apply, () => {});
    },
  };
}

/**
 * The app's store: the `User` preference, announced on {@link GUIDE_CHANGED_EVENT}.
 * A change waits for the preference to be read, and is dropped when that read
 * never reached the server: an empty cache then says nothing about what is stored.
 */
export const appGuideStore = createGuideStore({
  load: () => cachedUserPref(PREF_NAME, null),
  save: (value) => { void setUserPref(PREF_NAME, value); },
  onChange: () => notifyPrefChanged(GUIDE_CHANGED_EVENT),
  loaded: typeof document === 'undefined' ? undefined : getUserPref(PREF_NAME, null).then(() => {
    if (!userPrefsReached()) throw new Error('settings could not be read');
  }),
});

if (typeof document !== 'undefined') {
  void reconcilePref('user', PREF_NAME, GUIDE_CHANGED_EVENT).catch(() => {});
}
