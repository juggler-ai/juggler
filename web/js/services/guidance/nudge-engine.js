//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The nudge engine — the only place that decides whether a piece of guidance
 * is shown. It reads the catalogue ({@link module:services/guidance/nudge-catalogue}),
 * the usage record ({@link module:services/guidance/usage-signals}) and its own
 * small state (dismissals, which teaching hints have started, the off switch),
 * and answers one question per surface: which hint, if any, goes here now.
 *
 * The rules, so that guidance helps a newcomer without nagging anyone else:
 * - **Retirement.** An entry whose `feature` is known is done with — someone
 *   who uses the thing a hint suggests has learnt it. "Known" is the feature
 *   catalogue's (services/guidance/feature-catalogue.js), the same the help
 *   guide reads: usage, what the app's state shows (feature-probes.js), or the
 *   person saying so in the guide (guide-state.js). The app provides that
 *   judgement ({@link provideFeatureKnowledge}).
 * - **One at a time.** A surface gets at most one hint, the first eligible in
 *   catalogue order. While a turn is running there, only a hint about how long
 *   it has run (`turnLongerThan`) may show, once the turn passes it; the view
 *   asks again when that moment comes ({@link NudgeEngine} `nextChangeIn`).
 * - **Dismissal is per scope.** `user` (every project), `project` (this one —
 *   stored in the project realm, so "not for this project" means exactly that),
 *   `conversation` (this conversation, this page — a hint about the state in
 *   front of you, which is no business of any other window), or `thread` (as
 *   `conversation`, but this one thread of it — a hint about one thread's own
 *   state says nothing about its siblings'). A `cooldownMs` makes a dismissal
 *   lapse.
 * - **The teaching budget.** A teaching hint starts at most once per
 *   {@link TEACH_GAP_MS} after another started, and lapses
 *   {@link TEACH_LIFETIME_MS} after it started.
 * - **Returning users are not taught.** Someone who used the app before the
 *   usage record began has used it in ways the record never saw.
 * - **Back-off.** After two teaching hints are dismissed the next thing on a
 *   teaching surface is the offer to switch them off, made once.
 * - **The off switch** (Settings › Appearance) silences tips and teaching, and
 *   leaves situational hints as their bare action buttons — except one marked
 *   `hiddenWhenOff`, which is silenced too.
 *
 * Persisted state is the `User` preference `juggler-guidance`
 * (`{off?, dismissed, started, teachDismissals, offered?}`) and the `Project`
 * preference of the same name (`{dismissed}`).
 * @module services/guidance/nudge-engine
 */

import keyShortcutManager from '../key-shortcut-manager.js';
import {
  cachedUserPref, setUserPref, cachedProjectPref, setProjectPref, notifyPrefChanged, reconcilePref,
} from '../prefs.js';
import { NUDGES } from './nudge-catalogue.js';
import { usage } from './usage-signals.js';
import { facts as appFacts } from './facts.js';

/** @typedef {import('./nudge-catalogue.js').NudgeEntry} NudgeEntry */
/** @typedef {import('./nudge-catalogue.js').NudgeContext} NudgeContext */
/** @typedef {import('./nudge-catalogue.js').NudgeAction} NudgeAction */

/** The preference name, in both the user and the project realm. */
const PREF_NAME = 'juggler-guidance';

/** The preference an older build kept the tips switch in. */
const LEGACY_TIPS_PREF = 'juggler-tips';

/** Fired on `window` when guidance state changes, here or in another window. */
export const GUIDANCE_CHANGED_EVENT = 'juggler:guidance-changed';

/** The least time between two teaching hints starting. */
export const TEACH_GAP_MS = 24 * 60 * 60 * 1000;

/** How long a teaching hint stays up, from when it was first shown. */
export const TEACH_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;

/** Teaching dismissals that bring the offer to switch them off. */
const BACK_OFF_AFTER = 2;

/**
 * @typedef {object} UserGuidanceState
 * @property {true} [off] - Tips and teaching hints are switched off.
 * @property {Record<string, number>} dismissed - id → when.
 * @property {Record<string, number>} started - teaching id → when first shown.
 * @property {number} teachDismissals - Teaching hints the user has closed.
 * @property {true} [offered] - The off-switch offer has been answered.
 */

/**
 * A hint to draw.
 * @typedef {object} Nudge
 * @property {string} id - The catalogue entry's id.
 * @property {NudgeEntry['kind']} kind - The entry's kind.
 * @property {string} [title] - English.
 * @property {string} body - English.
 * @property {Record<string, string|number>} [params] - What the view fills into the body's placeholders.
 * @property {NudgeAction[]} actions - Its buttons.
 * @property {boolean} compact - Draw only the actions.
 */

/**
 * @typedef {object} NudgeEngine
 * @property {(surface: string, ctx: NudgeContext) => Nudge|null} nudgeFor - The one hint for a surface now.
 * @property {(surface: string, ctx: NudgeContext) => number|null} nextChangeIn - Milliseconds until time alone can
 *   change that answer, or null.
 * @property {(id: string) => void} noteShown - A view drew it: start a teaching hint's clock.
 * @property {(id: string, ctx: NudgeContext) => void} dismiss - The user closed it.
 * @property {(action: NudgeAction) => void} runAction - Carry out a built-in action.
 * @property {() => boolean} shown - Whether tips and teaching hints are on.
 * @property {(on: boolean) => void} setShown - Switch them on or off.
 * @property {(id: string) => boolean} isTipLearnt - Whether a tip has been learnt by doing.
 * @property {(ctx: NudgeContext) => NudgeEntry[]} tips - The tips in the rotation here, lead ones first.
 */

/**
 * @param {any} raw
 * @returns {UserGuidanceState} A well-formed state.
 */
function normaliseUser(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    ...(r.off === true ? { off: true } : {}),
    dismissed: r.dismissed && typeof r.dismissed === 'object' ? { ...r.dismissed } : {},
    started: r.started && typeof r.started === 'object' ? { ...r.started } : {},
    teachDismissals: Number(r.teachDismissals) || 0,
    ...(r.offered === true ? { offered: true } : {}),
  };
}

/**
 * The first guidance state for someone who had the older tips preference:
 * its off switch carries over (its seen set is the usage record's business).
 * @param {any} legacyTips - The raw `juggler-tips` value.
 * @returns {UserGuidanceState|null} The seeded state, or null with nothing to carry.
 */
export function migrateLegacyGuidance(legacyTips) {
  if (!legacyTips || typeof legacyTips !== 'object') return null;
  return normaliseUser(legacyTips.off === true ? { off: true } : {});
}

/**
 * An engine over a catalogue, usage and storage the caller supplies. The app
 * has one (the exports below); tests make their own.
 * @param {object} opts
 * @param {ReadonlyArray<NudgeEntry>} opts.catalogue
 * @param {{count: (e: string) => number, any: (p: string) => boolean, isVeteran: () => boolean}} opts.usage
 * @param {{load: () => any, save: (s: any) => void}} opts.user - The user-realm state.
 * @param {{load: () => any, save: (s: any) => void}} opts.project - The project-realm state.
 * @param {(featureId: string) => boolean} [opts.known] - Whether a feature is known, which retires the entries teaching it.
 * @param {{get: (name: string, key: string|undefined) => any}} [opts.facts] - What the page has found out.
 * @param {(action: NudgeAction) => boolean} [opts.canRun] - Whether the app can carry out an action here; one it
 *   cannot is not drawn.
 * @param {() => number} [opts.now]
 * @param {() => void} [opts.onChange]
 * @returns {NudgeEngine} The engine.
 */
export function createNudgeEngine({
  catalogue, usage: u, user, project, facts = { get: () => undefined }, known = () => false, canRun = () => true,
  now = Date.now, onChange = () => {},
}) {
  /**
   * Conversation- and thread-scoped dismissals, keyed by {@link pageKey} → when.
   * Page-lived.
   */
  const conversationDismissed = new Map();

  /**
   * The key a page-lived dismissal is stored under: the conversation, and for
   * `thread` scope the thread within it (the root is '').
   * @param {NudgeEntry} entry
   * @param {NudgeContext} ctx
   * @returns {string} The key.
   */
  const pageKey = (entry, ctx) => {
    const key = `${entry.id}\n${ctx.conversationId ?? ''}`;
    return entry.scope === 'thread' ? `${key}\n${ctx.thread?.threadItemId ?? ''}` : key;
  };

  const readUser = () => normaliseUser(user.load());
  /** @returns {{dismissed: Record<string, number>}} The project state. */
  const readProject = () => {
    const raw = project.load();
    return { dismissed: raw && typeof raw.dismissed === 'object' && raw.dismissed ? { ...raw.dismissed } : {} };
  };
  /** @param {UserGuidanceState} s */
  const writeUser = (s) => { user.save(s); onChange(); };

  /**
   * @param {NudgeEntry} entry
   * @returns {boolean} Whether the feature it teaches is known.
   */
  const retired = (entry) => {
    if (!entry.feature) return false;
    return Array.isArray(entry.feature) ? entry.feature.every((f) => known(f)) : known(entry.feature);
  };

  /**
   * @param {NudgeContext} ctx
   * @returns {number|null} How long the turn running there has run, or null when none is, or its start is unknown.
   */
  const turnAge = (ctx) => (ctx.turnActive && typeof ctx.turnStartedAt === 'number' ? now() - ctx.turnStartedAt : null);

  /**
   * Whether an entry may show at all here, before its timing and its `when`:
   * not retired, dismissed or silenced by the off switch.
   * @param {NudgeEntry} entry
   * @param {NudgeContext} ctx
   * @param {UserGuidanceState} state
   * @returns {boolean} True when nothing rules it out.
   */
  const open = (entry, ctx, state) => !retired(entry) && !dismissed(entry, ctx, state)
    && !(entry.hiddenWhenOff && state.off === true)
    && !(entry.kind === 'teach' && !teachable(entry, state));

  /**
   * Its actions, less any the app cannot carry out here, and less its links
   * to the guide when it is drawn as buttons for someone who knows already.
   * @param {NudgeEntry} entry
   * @param {boolean} compact
   * @returns {NudgeAction[]} The buttons to draw.
   */
  const actionsOf = (entry, compact) => (entry.actions ?? [])
    .filter((a) => canRun(a) && !(compact && a.run === 'open-help'));

  /**
   * @param {number|undefined} at - When it was dismissed.
   * @param {NudgeEntry} entry
   * @returns {boolean} Whether that dismissal still holds.
   */
  const holds = (at, entry) => typeof at === 'number' && (entry.cooldownMs === undefined || now() - at < entry.cooldownMs);

  /**
   * @param {NudgeEntry} entry
   * @param {NudgeContext} ctx
   * @param {UserGuidanceState} state
   * @returns {boolean} Whether a dismissal covers it here.
   */
  const dismissed = (entry, ctx, state) => {
    switch (entry.scope ?? 'user') {
      case 'conversation':
      case 'thread': return holds(conversationDismissed.get(pageKey(entry, ctx)), entry);
      case 'project': return holds(readProject().dismissed[entry.id], entry);
      default: return holds(state.dismissed[entry.id], entry);
    }
  };

  /**
   * @param {NudgeEntry} entry
   * @param {boolean} compact
   * @param {NudgeContext} ctx - Where it is shown, for its body's placeholders.
   * @returns {Nudge} What the view draws.
   */
  const materialise = (entry, compact, ctx) => ({
    id: entry.id,
    kind: entry.kind,
    ...(entry.title ? { title: entry.title } : {}),
    body: entry.body,
    ...(entry.bodyParams ? { params: entry.bodyParams(ctx) } : {}),
    actions: actionsOf(entry, compact),
    compact,
  });

  /**
   * @param {UserGuidanceState} state
   * @returns {boolean} Whether teaching is backing off for the offer.
   */
  const offerDue = (state) => state.teachDismissals >= BACK_OFF_AFTER && !state.offered && state.off !== true;

  /**
   * @param {NudgeEntry} entry
   * @param {UserGuidanceState} state
   * @returns {boolean} Whether the teaching rules let it show.
   */
  const teachable = (entry, state) => {
    if (state.off === true || u.isVeteran() || offerDue(state)) return false;
    const t = now();
    const started = state.started[entry.id];
    if (typeof started === 'number') return t - started <= TEACH_LIFETIME_MS;
    return !Object.entries(state.started).some(([id, at]) => id !== entry.id && t - at < TEACH_GAP_MS);
  };

  return {
    /**
     * The one hint for a surface now, or null.
     * @param {string} surface
     * @param {NudgeContext} ctx
     * @returns {Nudge|null} The hint to draw.
     */
    nudgeFor(surface, ctx) {
      const state = readUser();
      const age = turnAge(ctx);
      for (const entry of catalogue) {
        if (entry.surface !== surface || entry.kind === 'tip') continue;
        // While a turn runs only an entry about the turn's length may show, and only once it is due.
        if (ctx.turnActive) {
          if (entry.turnLongerThan === undefined || age === null || age < entry.turnLongerThan) continue;
        } else if (entry.turnLongerThan !== undefined) continue;
        if (entry.kind === 'offer') {
          if (offerDue(state)) return materialise(entry, false, ctx);
          continue;
        }
        if (!open(entry, ctx, state)) continue;
        if (!entry.when?.(ctx, /** @type {any} */ (u), facts)) continue;
        const compact = entry.kind === 'situational' && (state.off === true || entry.compactWhen?.(/** @type {any} */ (u)) === true);
        // A hint that is all buttons, none of which can be carried out here, says nothing worth showing.
        if (entry.actions?.length && actionsOf(entry, compact).length === 0) continue;
        return materialise(entry, compact, ctx);
      }
      return null;
    },

    /**
     * How long until the answer for a surface can change by time alone: until
     * the running turn reaches the next `turnLongerThan` an entry is waiting
     * on. The view asks once after each answer and looks again then, so a turn
     * that only grows longer still brings its hint.
     * @param {string} surface
     * @param {NudgeContext} ctx
     * @returns {number|null} Milliseconds, or null when nothing is waiting on the clock.
     */
    nextChangeIn(surface, ctx) {
      const age = turnAge(ctx);
      if (age === null) return null;
      const state = readUser();
      let soonest = null;
      for (const entry of catalogue) {
        if (entry.surface !== surface || entry.turnLongerThan === undefined || age >= entry.turnLongerThan) continue;
        if (!open(entry, ctx, state) || !entry.when?.(ctx, /** @type {any} */ (u), facts)) continue;
        const wait = entry.turnLongerThan - age;
        if (soonest === null || wait < soonest) soonest = wait;
      }
      return soonest;
    },

    /**
     * A view drew this hint: start a teaching hint's clock.
     * @param {string} id
     * @returns {void}
     */
    noteShown(id) {
      const entry = catalogue.find((e) => e.id === id);
      if (entry?.kind !== 'teach') return;
      const state = readUser();
      if (typeof state.started[id] === 'number') return;
      state.started[id] = now();
      writeUser(state);
    },

    /**
     * The user closed this hint.
     * @param {string} id
     * @param {NudgeContext} ctx
     * @returns {void}
     */
    dismiss(id, ctx) {
      const entry = catalogue.find((e) => e.id === id);
      if (!entry) return;
      if (entry.kind === 'offer') {
        // Closing the offer is declining it: keep the hints, and ask no more.
        const state = readUser();
        state.offered = true;
        writeUser(state);
        return;
      }
      const scope = entry.scope ?? 'user';
      if (scope === 'conversation' || scope === 'thread') {
        conversationDismissed.set(pageKey(entry, ctx), now());
        onChange();
        return;
      }
      if (scope === 'project') {
        const p = readProject();
        p.dismissed[id] = now();
        project.save(p);
        onChange();
        return;
      }
      const state = readUser();
      state.dismissed[id] = now();
      if (entry.kind === 'teach') state.teachDismissals++;
      writeUser(state);
    },

    /**
     * Carry out a built-in action (the view runs commands itself).
     * @param {NudgeAction} action
     * @returns {void}
     */
    runAction(action) {
      if (action.run === 'turn-off-guidance') {
        const state = readUser();
        state.offered = true;
        state.off = true;
        writeUser(state);
      } else if (action.run === 'keep-guidance') {
        const state = readUser();
        state.offered = true;
        writeUser(state);
      }
    },

    /** @returns {boolean} Whether tips and teaching hints are on. */
    shown() { return readUser().off !== true; },

    /**
     * Switch tips and teaching hints on or off.
     * @param {boolean} on
     * @returns {void}
     */
    setShown(on) {
      const state = readUser();
      if (on) delete state.off; else state.off = true;
      writeUser(state);
    },

    /**
     * @param {string} id - A tip's id.
     * @returns {boolean} Whether it has been learnt by doing.
     */
    isTipLearnt(id) {
      const entry = catalogue.find((e) => e.id === id);
      return !!entry && retired(entry);
    },

    /**
     * The tips in the rotation here: every tip whose `when` (if any) holds, the
     * `lead` ones first, otherwise in catalogue order.
     * @param {NudgeContext} ctx
     * @returns {NudgeEntry[]} The tip entries.
     */
    tips(ctx) {
      const live = catalogue.filter((e) => e.kind === 'tip' && (!e.when || e.when(ctx, /** @type {any} */ (u), facts)));
      return [...live.filter((e) => e.lead), ...live.filter((e) => !e.lead)];
    },
  };
}

/**
 * Whether a feature is known, as the app works it out: the usage record, the
 * probes and the guide state, over the feature catalogue. Provided by the app
 * (app.js) rather than imported here, because the probes read through the
 * registries, which a page with no import map (the sessions page, whose
 * Settings reach this module) cannot load. Until it is provided, nothing is
 * known and no hint is retired.
 * @type {(featureId: string) => boolean}
 */
let featureKnown = () => false;

/**
 * Give the app's engine its feature knowledge. Called once by the app.
 * @param {(featureId: string) => boolean} known
 * @returns {void}
 */
export function provideFeatureKnowledge(known) {
  featureKnown = known;
  notifyPrefChanged(GUIDANCE_CHANGED_EVENT);
}

/**
 * Whether the app can carry out a hint's action here, provided by the app for
 * the same reason as {@link featureKnown}: it asks the registries (is there a
 * Help pin to open?). Until provided, every action can run.
 * @type {(action: NudgeAction) => boolean}
 */
let actionSupported = () => true;

/**
 * Give the app's engine its answer to which actions can run. Called once by the app.
 * @param {(action: NudgeAction) => boolean} canRun
 * @returns {void}
 */
export function provideActionSupport(canRun) {
  actionSupported = canRun;
  notifyPrefChanged(GUIDANCE_CHANGED_EVENT);
}

const appEngine = createNudgeEngine({
  catalogue: NUDGES,
  usage,
  facts: appFacts,
  known: (featureId) => featureKnown(featureId),
  canRun: (action) => actionSupported(action),
  user: {
    load: () => cachedUserPref(PREF_NAME, null) ?? migrateLegacyGuidance(cachedUserPref(LEGACY_TIPS_PREF, null)),
    save: (s) => { void setUserPref(PREF_NAME, s); },
  },
  project: {
    load: () => cachedProjectPref(PREF_NAME, null),
    save: (s) => { void setProjectPref(PREF_NAME, s); },
  },
  onChange: () => notifyPrefChanged(GUIDANCE_CHANGED_EVENT),
});

/**
 * @param {string} surface
 * @param {NudgeContext} ctx
 * @returns {Nudge|null} The one hint for that surface now.
 */
export function nudgeFor(surface, ctx) { return appEngine.nudgeFor(surface, ctx); }

/**
 * @param {string} surface
 * @param {NudgeContext} ctx
 * @returns {number|null} Milliseconds until time alone can change what that surface shows, or null.
 */
export function nudgeNextChangeIn(surface, ctx) { return appEngine.nextChangeIn(surface, ctx); }

/**
 * @param {string} id
 * @returns {void}
 */
export function noteNudgeShown(id) { appEngine.noteShown(id); }

/**
 * @param {string} id
 * @param {NudgeContext} ctx
 * @returns {void}
 */
export function dismissNudge(id, ctx) { appEngine.dismiss(id, ctx); }

/**
 * @param {NudgeAction} action
 * @returns {void}
 */
export function runGuidanceAction(action) { appEngine.runAction(action); }

/** @returns {boolean} Whether tips and teaching hints are on (Settings › Appearance). */
export function guidanceShown() { return appEngine.shown(); }

/**
 * @param {boolean} on
 * @returns {void}
 */
export function setGuidanceShown(on) { appEngine.setShown(on); }

/**
 * @param {string} id
 * @returns {boolean} Whether a tip has been learnt by doing.
 */
export function isTipLearnt(id) { return appEngine.isTipLearnt(id); }

/**
 * A tip ready for display.
 * @typedef {object} Tip
 * @property {string} id - The catalogue entry's id.
 * @property {'shortcut'|'feature'} kind - Shortcut tips render a live key glyph.
 * @property {string} title - English; the view translates it.
 * @property {string} body - English; the view translates it.
 * @property {string} [shortcutId] - The KeyShortcutManager id, formatted live by the view.
 * @property {true} [lead] - The strip opens on it.
 * @property {NudgeAction[]} [actions] - Its buttons; each runs a `command`.
 */

/**
 * Every tip in the rotation for a context, in priority order, with shortcut
 * titles read live from the shortcut table. A tip for a shortcut not bound on
 * this platform is dropped: it exists to teach a keystroke, and there is none
 * to teach.
 * @param {NudgeContext} [ctx] - Where the strip is; a tip with a `when` needs one.
 * @returns {Tip[]} The tips.
 */
export function allTips(ctx = {}) {
  /** @type {Tip[]} */
  const tips = [];
  for (const entry of appEngine.tips(ctx)) {
    if (!entry.shortcutId) {
      tips.push({
        id: entry.id, kind: 'feature', title: entry.title ?? '', body: entry.body,
        ...(entry.lead ? { lead: true } : {}),
        ...(entry.actions?.length ? { actions: entry.actions } : {}),
      });
      continue;
    }
    const def = keyShortcutManager.all().find((d) => d.id === entry.shortcutId);
    if (!def || keyShortcutManager.getBindings(entry.shortcutId).length === 0) continue;
    tips.push({ id: entry.id, kind: 'shortcut', title: def.label, body: entry.body, shortcutId: entry.shortcutId });
  }
  return tips;
}

// Ask for this person's (and this project's) state at boot. Reads are
// synchronous from the cache by design: a hint drawn from slightly stale state
// costs less than one that cannot draw until a round trip finishes.
if (typeof document !== 'undefined') {
  void reconcilePref('user', PREF_NAME, GUIDANCE_CHANGED_EVENT);
  void reconcilePref('user', LEGACY_TIPS_PREF, GUIDANCE_CHANGED_EVENT);
  void reconcilePref('project', PREF_NAME, GUIDANCE_CHANGED_EVENT).catch(() => {});
}
