//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Usage signals — the one record of what this person has done in the app, kept
 * so guidance can stop explaining what they already know. It is the only place
 * usage is counted: feature code reports an event with {@link recordUsage} at a
 * choke point (the shortcut dispatcher, the slash-command handler, the composer's
 * send path) and never decides anything about guidance itself.
 * What the counts mean is the feature catalogue's business
 * ({@link module:services/guidance/feature-catalogue}), which the nudges and
 * the help guide both read.
 *
 * The record stays on this machine's settings file, in the `User` realm of
 * services/prefs.js (it is a fact about the person, shared by their windows).
 * Nothing sends it anywhere.
 *
 * It is deliberately small, because a `ui` preference has a size cap and every
 * change is a settings write:
 * - event names are a closed set ({@link isUsageEvent}): a fixed list plus
 *   `shortcut:<id>`, `slash:<id>` and `pin:<type>`, the last three added only
 *   while the record is under {@link ID_EVENTS_BUDGET_BYTES};
 * - a count saturates at {@link COUNT_CAP}, and distinct days at
 *   {@link DAY_CAP} — no guidance needs a larger number, and a saturated
 *   counter on a day already known writes nothing;
 * - counts from two windows recorded at once can lose an increment. Guidance
 *   only asks "ever", "a few times" or "on a few days", so that is harmless.
 *
 * A store writes nothing until it has read what was stored (see
 * {@link createUsageStore}'s `hydrate`), so a window whose cache is still empty
 * cannot replace the record with a fresh one; nor over a record it cannot read
 * (a newer build's), or none when the read never reached the server.
 * @module services/guidance/usage-signals
 */

import { getUserPref, cachedUserPref, setUserPref, notifyPrefChanged, reconcilePref, userPrefsReached } from '../prefs.js';

/** The user preference holding the record. */
const PREF_NAME = 'juggler-usage';

/** Preferences an older build kept, read once to seed the first record. */
const LEGACY_TIPS_PREF = 'juggler-tips';
const LEGACY_WORD_OF_MOUTH_PREF = 'juggler-word-of-mouth-usage';

/** Fired on `window` whenever the record changes, here or in another window. */
export const USAGE_CHANGED_EVENT = 'juggler:usage-changed';

/** The largest count kept for one event. */
const COUNT_CAP = 50;

/** The most distinct local days counted for one event. */
const DAY_CAP = 14;

/**
 * Events with no id part, each recorded at the one place the user's action is
 * committed. `shortcut:<id>` (a key shortcut that acted), `slash:<id>` (a
 * slash command that ran) and `pin:<type>` (a pin the user added) complete the
 * set. Work the agent does (a sub-thread it starts, a skill or memory tool it
 * calls) runs in the engine, which keeps no record; what the user sees of it
 * is recorded instead (`thread:open`).
 */
const FIXED_EVENTS = new Set([
  'composer:send',      // a message the user wrote in a composer and sent (not a slash command)
  'composer:steer',     // such a message sent to a thread whose turn was running, so it is queued into it
  'composer:skill',     // a send that asked for a skill by `$name`
  'attach:image',       // an image pasted, dropped or picked into a composer
  'attach:file',        // a non-image file dropped or picked into a composer
  'conversation:new',   // a conversation started from the conversation bar or its shortcut
  'conversation:fork',  // a conversation branched from one of its messages
  'conversation:bin',   // a conversation moved to the Bin
  'thread:open',        // a sub-thread opened to look at
  'strategy:switch',    // a conversation's strategy changed by the user
  'model:pick',         // a model chosen in the model picker, or by cycling
  'workspace:create',   // a workspace made from the conversation bar
  'command:define',     // a new slash command saved in the command editor
  'tool:approve',       // a tool call approved at its prompt
  'tool:always',        // a tool call approved with "don't ask again"
  'task:stop',          // a background task stopped from the tasks pin
  'turn:stop',          // a running turn or its tools stopped
  'transcript:mode',    // a transcript mode (Detailed, Grouped, Quiet) chosen from the header's menu
  'pair:approve',       // a device asking to connect let in from this machine (Settings → Connectivity)
  'pair:code',          // a pairing code minted by hand on this machine (Settings → Connectivity)
]);

const ID_PREFIXES = ['shortcut:', 'slash:', 'pin:'];

/**
 * The size the record may reach by adding an `<prefix>:<id>` event: past it a
 * new one is not added (counters already kept go on counting). The ids are
 * open-ended — a person may define any number of commands — while the fixed
 * events are not, so this leaves room for every fixed event saturated under
 * the 8 KB cap on a `ui` preference (cmd/juggler/core/ui_prefs.go).
 */
const ID_EVENTS_BUDGET_BYTES = 6 * 1024;

/** The most records kept for replay while the store may not write. */
const MAX_UNSAVED = 500;

/**
 * @param {string} name
 * @returns {boolean} Whether `name` is an event this store keeps.
 */
export function isUsageEvent(name) {
  if (typeof name !== 'string') return false;
  if (FIXED_EVENTS.has(name)) return true;
  return ID_PREFIXES.some((p) => name.startsWith(p) && /^[a-z0-9][a-z0-9-]*$/i.test(name.slice(p.length)));
}


/**
 * One event's counter: `n` the count, `f` first use (epoch ms), `d` distinct
 * local days, `ld` the last of them (`YYYY-MM-DD`).
 * @typedef {{n: number, f: number, d: number, ld: string}} Counter
 */

/**
 * @typedef {object} UsageState
 * @property {1} v - Shape version.
 * @property {number} since - When this record was started (epoch ms).
 * @property {true} [veteran] - The record was started for someone who had used
 *   an older build, whose usage it never saw.
 * @property {Record<string, Counter>} e - Counters by event name.
 */

/**
 * @param {number} ms
 * @returns {string} The local calendar day, `YYYY-MM-DD`.
 */
function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * @param {any} raw
 * @returns {UsageState|null} A well-formed state, or null for anything else.
 */
function normalise(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1 || !raw.e || typeof raw.e !== 'object') return null;
  /** @type {Record<string, Counter>} */
  const e = {};
  for (const [name, c] of Object.entries(raw.e)) {
    if (!isUsageEvent(name) || !c || typeof c !== 'object') continue;
    const counter = /** @type {any} */ (c);
    e[name] = {
      n: Math.min(COUNT_CAP, Math.max(0, Number(counter.n) || 0)),
      f: Number(counter.f) || 0,
      d: Math.min(DAY_CAP, Math.max(0, Number(counter.d) || 0)),
      ld: typeof counter.ld === 'string' ? counter.ld : '',
    };
  }
  return {
    v: 1,
    since: Number(raw.since) || 0,
    ...(raw.veteran === true ? { veteran: true } : {}),
    e,
  };
}

/**
 * The first record for someone this store has never seen, built from what an
 * older build kept: the tips "seen" set (each a shortcut that was used) and the
 * word-of-mouth send days. Either existing means they used the app before this
 * record began, so the record is marked `veteran`.
 * @param {{tips: any, wordOfMouth: any}} legacy - The raw legacy preferences, or nulls.
 * @param {number} now
 * @returns {UsageState} The seeded record.
 */
export function migrateLegacyUsage({ tips, wordOfMouth }, now) {
  /** @type {UsageState} */
  const state = { v: 1, since: now, e: {} };
  const hadTips = !!tips && typeof tips === 'object';
  const hadSends = !!wordOfMouth && Array.isArray(wordOfMouth.days);
  if (hadTips || hadSends) state.veteran = true;
  if (hadTips && Array.isArray(tips.seen)) {
    for (const id of tips.seen) {
      const name = `shortcut:${id}`;
      if (isUsageEvent(name)) state.e[name] = { n: 1, f: now, d: 1, ld: localDay(now) };
    }
  }
  if (hadSends && wordOfMouth.days.length > 0) {
    const days = wordOfMouth.days.filter((/** @type {any} */ d) => typeof d === 'string');
    state.e['composer:send'] = {
      n: Math.min(COUNT_CAP, days.length),
      f: Number(wordOfMouth.first) || now,
      d: Math.min(DAY_CAP, days.length),
      ld: days[days.length - 1] || '',
    };
  }
  return state;
}

/**
 * A usage store over storage the caller supplies. The app has one, bound to
 * preferences (the exports below); tests make their own.
 *
 * Until {@link hydrate} is called the store answers from what it has recorded
 * so far and writes nothing; `hydrate` replays those records onto the stored
 * state and then writes once, unless there is nothing it may write over (see
 * `hydrate`).
 * @param {object} opts
 * @param {(state: UsageState) => void} opts.save - Persist the whole state.
 * @param {() => number} [opts.now] - Clock (epoch ms).
 * @param {boolean} [opts.strict] - Throw on an unknown event name (tests); otherwise it is ignored.
 * @param {() => void} [opts.onChange] - Called after every change.
 * @returns {{
 *   record: (event: string) => void,
 *   count: (event: string) => number,
 *   first: (event: string) => number|null,
 *   days: (event: string) => number,
 *   any: (prefix: string) => boolean,
 *   isVeteran: () => boolean,
 *   ledger: () => UsageState,
 *   hydrate: (stored: any, legacy?: {tips: any, wordOfMouth: any}, read?: {reached?: boolean}) => void,
 *   reload: (stored: any) => void,
 * }} The store.
 */
export function createUsageStore({ save, now = Date.now, strict = false, onChange = () => {} }) {
  /** @type {UsageState} */
  let state = { v: 1, since: now(), e: {} };
  let hydrated = false;
  // Whether it may write: hydrated over a record it can read, or over none
  // when the read reached the server.
  let writable = false;
  // Records not yet written: made before hydrating, or while it may not write.
  // Replayed onto the record it can write over, once it has one.
  /** @type {Array<{event: string, at: number}>} */
  let early = [];

  /**
   * Apply one record to `state`.
   * @param {string} event
   * @param {number} at
   * @returns {boolean} Whether anything changed.
   */
  const apply = (event, at) => {
    const day = localDay(at);
    const c = state.e[event];
    if (!c) {
      const fresh = { n: 1, f: at, d: 1, ld: day };
      if (!FIXED_EVENTS.has(event)
        && JSON.stringify(state).length + JSON.stringify({ [event]: fresh }).length > ID_EVENTS_BUDGET_BYTES) return false;
      state.e[event] = fresh;
      return true;
    }
    let changed = false;
    if (c.n < COUNT_CAP) { c.n++; changed = true; }
    if (c.ld !== day) {
      c.ld = day;
      if (c.d < DAY_CAP) c.d++;
      changed = true;
    }
    return changed;
  };

  const store = {
    /**
     * @param {string} event
     * @returns {void}
     */
    record(event) {
      if (!isUsageEvent(event)) {
        if (strict) throw new Error(`unknown usage event: ${event}`);
        return;
      }
      const at = now();
      if (!writable && early.length < MAX_UNSAVED) early.push({ event, at });
      if (!apply(event, at)) return;
      if (writable) save(state);
      onChange();
    },
    /**
     * @param {string} event
     * @returns {number} How often it has happened (saturating).
     */
    count(event) { return state.e[event]?.n ?? 0; },
    /**
     * @param {string} event
     * @returns {number|null} When it first happened, or null.
     */
    first(event) { return state.e[event]?.f ?? null; },
    /**
     * @param {string} event
     * @returns {number} On how many distinct local days it has happened (saturating).
     */
    days(event) { return state.e[event]?.d ?? 0; },
    /**
     * @param {string} prefix - e.g. `slash:`.
     * @returns {boolean} Whether any event under `prefix` has happened.
     */
    any(prefix) { return Object.entries(state.e).some(([k, c]) => k.startsWith(prefix) && c.n > 0); },
    /** @returns {boolean} Whether this record began for someone who already used the app. */
    isVeteran() { return state.veteran === true; },
    /** @returns {UsageState} The whole record, as kept; read it, never change it. */
    ledger() { return state; },
    /**
     * Adopt the stored state (or, when nothing is stored, the one seeded from
     * the legacy preferences), replay what was recorded meanwhile, and write.
     *
     * Two records are never written over: one this build cannot read (a newer
     * build's), and the absent one a read that never reached the server
     * reports. The store then counts in memory only, until {@link reload}
     * brings a record it can read.
     * @param {any} stored - The stored preference, or null.
     * @param {{tips: any, wordOfMouth: any}} [legacy]
     * @param {{reached?: boolean}} [read] - `reached`: whether the read that
     *   returned `stored` reached the server (default true).
     * @returns {void}
     */
    hydrate(stored, legacy, { reached = true } = {}) {
      const known = normalise(stored);
      const absent = stored === null || stored === undefined;
      const base = known ?? (absent && reached && legacy ? migrateLegacyUsage(legacy, now()) : null);
      state = base ?? { v: 1, since: now(), e: {} };
      hydrated = true;
      writable = known !== null || (absent && reached);
      for (const { event, at } of early) apply(event, at);
      if (writable) {
        early = [];
        if (JSON.stringify(state) !== JSON.stringify(stored ?? null)) save(state);
      }
      onChange();
    },
    /**
     * Take a newer stored state written by another window, or the first
     * readable one when hydrating found none to write over; that one takes
     * what was counted meanwhile, and is written.
     * @param {any} stored
     * @returns {void}
     */
    reload(stored) {
      const next = normalise(stored);
      if (!next || !hydrated) return;
      state = next;
      if (!writable) {
        writable = true;
        for (const { event, at } of early) apply(event, at);
        early = [];
        save(state);
      }
      onChange();
    },
  };
  return store;
}

const appStore = createUsageStore({
  save: (state) => { void setUserPref(PREF_NAME, state); },
  onChange: () => notifyPrefChanged(USAGE_CHANGED_EVENT),
});

/**
 * Report that this person did something. The only way usage reaches guidance.
 * @param {string} event - A name {@link isUsageEvent} accepts.
 * @returns {void}
 */
export function recordUsage(event) { appStore.record(event); }

/**
 * @param {string} event
 * @returns {number} How often it has happened (saturating at {@link COUNT_CAP}).
 */
export function usageCount(event) { return appStore.count(event); }

/**
 * @param {string} event
 * @returns {number|null} When it first happened (epoch ms), or null.
 */
export function usageFirst(event) { return appStore.first(event); }

/**
 * @param {string} event
 * @returns {number} Distinct local days it happened on (saturating at {@link DAY_CAP}).
 */
export function usageDays(event) { return appStore.days(event); }

/**
 * @param {string} prefix
 * @returns {boolean} Whether any event under `prefix` has happened.
 */
function anyUsage(prefix) { return appStore.any(prefix); }

/** @returns {boolean} Whether this person used the app before usage was recorded. */
function isVeteranUser() { return appStore.isVeteran(); }

/**
 * The app's whole record, for reading signals over it (feature-ranker.js).
 * Read it; never change it.
 * @returns {UsageState} The record.
 */
export function usageLedger() { return appStore.ledger(); }

/** The read-only view of the app's record that guidance rules are given. */
export const usage = Object.freeze({
  count: usageCount,
  first: usageFirst,
  days: usageDays,
  any: anyUsage,
  isVeteran: isVeteranUser,
});

/** @typedef {typeof usage} UsageView */

/**
 * What prefs.js fires when another window changes the stored record. Not
 * {@link USAGE_CHANGED_EVENT}: the store fires that itself after adopting it,
 * and one name for both would have every change re-read itself forever.
 */
const STORED_CHANGED_EVENT = 'juggler:usage-stored-changed';

// Read the stored record (and, the first time, the legacy preferences it is
// seeded from) at boot; another window's change arrives as a preference event.
if (typeof document !== 'undefined') {
  void Promise.all([
    getUserPref(PREF_NAME, null),
    getUserPref(LEGACY_TIPS_PREF, null),
    getUserPref(LEGACY_WORD_OF_MOUTH_PREF, null),
  ]).then(([stored, tips, wordOfMouth]) => {
    appStore.hydrate(stored, { tips, wordOfMouth }, { reached: userPrefsReached() });
    window.addEventListener(STORED_CHANGED_EVENT, () => appStore.reload(cachedUserPref(PREF_NAME, null)));
    void reconcilePref('user', PREF_NAME, STORED_CHANGED_EVENT);
  }).catch(() => { /* No record this page; guidance stays as for a new user. */ });
}
