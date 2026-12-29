//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import { fetchJson } from '../services/http.js';
import { apiUrl } from './api-url.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';

/**
 * Audio engine — the one shared AudioContext every sound in the viewer plays
 * through (the attention chime, ambient activity sounds), and everything it
 * takes to keep that context alive across autoplay policy, device changes and
 * sleep/wake on each platform:
 *  - lazy creation, and rebuilding a context resume() can't clear;
 *  - unlocking inside a user gesture ({@link unlockAudio}) and re-arming on a
 *    passive wake ({@link rearmAudio});
 *  - "recover, then schedule" for sounds that fire with no gesture
 *    ({@link runOnContext});
 *  - parking the context when nothing is playing, off Apple ({@link acquireAudio});
 *  - the Apple media-element sink that survives the sleep/wake wedge ({@link audioSink}).
 *
 * Clients hold a **lease** while they are audible. Off Apple the context parks
 * once the last lease is released, which stops its audio render thread; a new
 * lease, a real sound or a gesture revives it. On Apple it is never parked.
 * @module utils/audio-engine
 */

/** @type {AudioContext|null} Lazily created; shared for the document's life. */
let ctx = null;

/**
 * The context we suspended *because we parked it for idle* (no lease held), or
 * null — never set on Apple, see {@link keepAudioContextWarm}. It tells the
 * *automatic* wake paths ({@link wakeContext}/{@link rearmAudio}) to leave that
 * context parked, so only a real sound ({@link runOnContext}), a new lease or an
 * explicit gesture ({@link unlockAudio}) revives it. Distinct from an OS-driven
 * park (autoplay `suspended`, or `interrupted`), which those paths still recover.
 * Cleared the instant the context runs again (see {@link getAudioContext}'s
 * `onstatechange`), so a later OS/autoplay suspend can never be misclassified as
 * one we set. Held as the context itself rather than a flag so it only ever
 * describes the context we parked: a rebuilt context, or any other context handed
 * to {@link wakeContext}, is never mistaken for it.
 * @type {AudioContext|null}
 */
let idleParkedCtx = null;

/**
 * Whether to keep the shared AudioContext running for the document's life rather
 * than parking it when idle. True on Apple platforms (macOS/iOS): the app's
 * whole always-alive + media-element-sink design exists to survive a macOS
 * WKWebView sleep/wake wedge that silences audio process-wide (see
 * {@link mediaEl}), and suspending across that transition is exactly what must
 * be avoided there. Elsewhere (Linux WebKitGTK, Windows WebView2) that wedge
 * does not exist, so the context is parked when idle to stop its always-on audio
 * render thread — which otherwise spins for the whole life of the process in
 * every window even when nothing ever plays.
 *
 * Pure: platform/ua are injected (defaulting to navigator) so it is unit-testable.
 * @param {string} [platform] - navigator.platform equivalent.
 * @param {string} [ua] - navigator.userAgent equivalent.
 * @returns {boolean} True to keep the context warm (never idle-suspend).
 */
function keepAudioContextWarm(
  platform = typeof navigator !== 'undefined' ? navigator.platform || '' : '',
  ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '',
) {
  return /Mac|iPhone|iPad|iPod/i.test(`${platform} ${ua}`);
}

/**
 * Whether an automatic/passive wake (the `onstatechange` handler, or a focus/
 * visibility {@link rearmAudio}) should resume the context. A `running` context
 * needs nothing. A context WE parked for idleness (`idleParked` && `suspended`)
 * is left alone — reviving it on focus would defeat idle-suspend and re-spin the
 * audio render thread; only a real sound, a lease or a gesture revives it. Any
 * other parked state (an autoplay `suspended` we did not set, `interrupted`,
 * `closed`) is an OS/policy park that should be resumed exactly as before.
 *
 * Pure, so the guard is unit-testable without a real AudioContext.
 * @param {string} state - The context's current state.
 * @param {boolean} idleParked - Whether we suspended it for idleness.
 * @returns {boolean} True to attempt resume().
 */
export function shouldAutoResume(state, idleParked) {
  if (state === 'running') return false;
  if (idleParked && state === 'suspended') return false;
  return true;
}

/**
 * Persistent output element and the MediaStream sink feeding it — Apple platforms
 * only (elsewhere both stay null; see {@link audioSink}). There sound is routed
 * through an HTMLMediaElement rather than straight to
 * `AudioContext.destination`, because a macOS sleep/wake wedges the WKWebView's
 * Web-Audio output path **process-wide**: the shared context keeps reporting
 * `state === 'running'` with an advancing clock, yet every note is silent — a
 * fault invisible to JS (no bad state, no error), so it can't be detected or
 * recovered at the AudioContext layer. The media-element output path survives the
 * same wedge, so routing through it is the fix rather than a recovery. Created
 * lazily and started inside the {@link unlockAudio} gesture, then reused for the
 * document's life; the sink is rebound whenever the context is rebuilt.
 * @type {HTMLAudioElement|null}
 */
let mediaEl = null;
/** @type {MediaStreamAudioDestinationNode|null} Sink feeding {@link mediaEl}, rebound per context. */
let streamDest = null;

/**
 * Report an untoward audio event to the APPLICATION log — not the browser
 * console. Every failure in this module is best-effort and swallowed by design
 * (a parked context simply doesn't sound), which otherwise leaves a silent chime
 * — or a silent settings Preview — with no clue why. The desktop app's WebView
 * console is invisible in a shipped build, so a fault a real user hits would
 * leave no trace to send us; this POSTs it to the shared frontend→app-log bridge
 * (`POST /api/client/report`) tagged source="audio", at Info (`level` "info") or
 * Error ("error").
 *
 * Fire-and-forget and fully swallowed — reporting a fault must never throw back
 * into the audio path. Reserved for genuinely untoward events (a wedged/rebuilt
 * context, a resume that never recovers, a fresh context that comes up
 * `interrupted`, no Web Audio at all); routine state transitions are deliberately
 * NOT reported, so the app log — like the console — stays quiet unless something
 * actually went wrong.
 * @param {'info'|'error'} level
 * @param {string} message
 * @returns {void}
 */
function reportAudio(level, message) {
  // Reporting a fault must never surface as an error itself, and fetch may be
  // unavailable (tests/workers) — never throw into the audio path.
  void fetchJson(apiUrl('/client/report'), {
    method: 'POST',
    body: { source: 'audio', event: level, message },
    fallback: null,
  });
}

/**
 * Resume a parked context. The shared AudioContext is created once and kept for
 * the document's life, so any state other than `running` means *every* later
 * sound is scheduled against a clock that isn't advancing — i.e. silence — until
 * the app restarts. Two states park it:
 *  - `suspended`: the autoplay-policy start state, lifted by a user gesture.
 *  - `interrupted`: a non-standard WebKit state (the desktop app runs in a
 *    WKWebView). The OS audio session gets interrupted by an output-device
 *    change (headphones in/out, AirPods), system sleep/wake, or another app
 *    grabbing audio. It does **not** recover on its own.
 * Resuming on anything that isn't `running` (rather than only `suspended`) clears
 * the common cases; a stubborn `interrupted` session that resume() can't revive is
 * handled by {@link unlockAudio}, which rebuilds the context from inside a user
 * gesture (see {@link isContextWedged}). `resume()` on a `closed` context rejects
 * harmlessly — the rejection handler reports it to the app log and never rethrows.
 * @param {AudioContext} ac
 * @returns {void}
 */
export function wakeContext(ac) {
  if (!shouldAutoResume(ac.state, ac === idleParkedCtx)) return;
  const from = ac.state;
  ac.resume().then(
    () => { /* resumed to `running` — the routine case, not reported */ },
    // Stays parked until the next attempt/gesture. A rejection handler (not a
    // bare .catch) so a stuck `interrupted`/`closed` session lands in the app log,
    // while still never surfacing as an unhandled rejection.
    () => reportAudio('error', `resume() from ${from} rejected — still ${ac.state}`),
  );
}

/**
 * Is this context stuck in a state machine resume() can't clear — so a caller
 * inside a user gesture should discard it and build a fresh one rather than
 * resume it? Two states qualify:
 *  - `closed`: terminal; resume() rejects forever, so the context must be replaced.
 *  - `interrupted`: a non-standard WebKit state resume() *sometimes* can't clear;
 *    a fresh context comes up `suspended` and resumes cleanly, so replacing it is
 *    a reliable state-machine reset. NOTE: rebuilding resets the context's *state*
 *    only — it does NOT re-bind audio output to the current device. A sleep/wake
 *    can wedge the WKWebView's output path process-wide while the context still
 *    reports `running`; a fresh context inherits the same dead route (confirmed:
 *    a brand-new context was `running`, clock advancing, yet silent). That failure
 *    is handled by routing output through a media element instead (see
 *    {@link mediaEl}/{@link audioSink}), not here. `interrupted` has never been
 *    observed in this app's field logs, but the branch is kept as cheap insurance
 *    (and {@link getAudioContext}'s telemetry is the canary if it ever occurs).
 * Pure (needs no AudioContext) so the decision is unit-testable.
 * @param {{state: string} | null | undefined} ac
 * @returns {boolean} True when the context should be rebuilt, not resumed.
 */
export function isContextWedged(ac) {
  return !ac || ac.state === 'closed' || ac.state === 'interrupted';
}

/**
 * Tear down the shared context so the next {@link getAudioContext} builds a fresh
 * one. The escape hatch for a context stuck past resume() (see
 * {@link isContextWedged}); the old context is closed best-effort and its handles
 * dropped. This resets the context's state machine — it does NOT re-bind audio
 * output to the current device (a fresh context inherits the same output route).
 * @returns {void}
 * @private
 */
function recreateContext() {
  const dead = ctx;
  ctx = null;
  // Drop the media sink so the next audioSink() rebinds the element to the fresh
  // context; the element itself persists (and keeps its play() permission).
  streamDest = null;
  if (dead) {
    dead.onstatechange = null; // don't let the pending close() re-enter wakeContext
    if (dead.state !== 'closed') {
      try {
        dead.close().catch(() => { /* already closing/closed */ });
      } catch { /* close() didn't return a promise, or context already gone */ }
    }
  }
  for (const fn of rebuildListeners) {
    try { fn(); } catch { /* a listener's failure must not stop the rebuild */ }
  }
}

/** @type {Set<() => void>} Told when the shared context is discarded, so clients rebuild their graphs. */
const rebuildListeners = new Set();

/**
 * Be told when the shared context is discarded (wedged and rebuilt). A client
 * with a long-lived graph (the ambient room) rebuilds it on the next context
 * from its current state, without replaying old sounds.
 * @param {() => void} fn
 * @returns {() => void} Unsubscribe.
 */
export function onContextRebuilt(fn) {
  rebuildListeners.add(fn);
  return () => rebuildListeners.delete(fn);
}

/**
 * Park the shared context once no client holds a lease, stopping the audio
 * render thread that otherwise spins for the whole life of the process. Guarded
 * so it only ever parks the *current* running context; the resulting `suspended`
 * context is recorded in {@link idleParkedCtx} so the automatic wake paths
 * ({@link wakeContext}/{@link rearmAudio}) leave it parked until a real sound, a
 * lease or a gesture revives it. Never runs where {@link keepAudioContextWarm} is
 * true (Apple platforms). Best-effort: a failed suspend() clears the flag so
 * nothing is left wedged.
 * @returns {void}
 * @private
 */
function suspendForIdle() {
  const ac = ctx;
  if (!ac || keepAudioContextWarm() || ac.state !== 'running' || typeof ac.suspend !== 'function') return;
  idleParkedCtx = ac;
  try {
    const p = ac.suspend();
    if (p && typeof p.catch === 'function') {
      p.catch(() => { if (idleParkedCtx === ac) idleParkedCtx = null; });
    }
  } catch {
    idleParkedCtx = null; // suspend() unsupported/threw — treat as never parked
  }
}

/**
 * A set of named leases that calls `onIdle` when the last one is released.
 * Releasing twice is harmless. Pure, so the parking decision is unit-testable.
 * @param {() => void} onIdle - Called each time the set becomes empty.
 * @returns {{ acquire: (name: string) => () => void, size: () => number }} The lease set.
 */
export function createLeases(onIdle) {
  /** @type {Set<object>} */
  const held = new Set();
  return {
    acquire(name) {
      const token = { name };
      held.add(token);
      return () => {
        if (!held.delete(token)) return;
        if (held.size === 0) onIdle();
      };
    },
    size: () => held.size,
  };
}

const leases = createLeases(suspendForIdle);

/**
 * Hold the shared context awake while a client is audible. Acquiring drops any
 * idle-park, so the next sound may wake the context; the context parks again
 * (off Apple) when the last lease is released. Call the returned function once
 * the client's last sound has rung out.
 * @param {string} name - Who holds it, for debugging.
 * @returns {() => void} Release.
 */
export function acquireAudio(name) {
  idleParkedCtx = null;
  return leases.acquire(name);
}

/**
 * Resolve (lazily creating) the shared AudioContext. Returns null if Web Audio
 * is unavailable. Browsers start the context `suspended` until a user gesture;
 * callers that run inside a gesture should also call {@link unlockAudio}.
 * @returns {AudioContext|null} The shared context, or null when Web Audio is unavailable.
 */
function getAudioContext() {
  // A closed context can never resume — discard it so we build a fresh one below.
  if (ctx && ctx.state === 'closed') recreateContext();
  if (ctx) return ctx;
  const Ctor = window.AudioContext || /** @type {Window & {webkitAudioContext?: typeof AudioContext}} */ (window).webkitAudioContext;
  if (!Ctor) return null;
  let ac;
  try {
    ac = new Ctor();
  } catch {
    return null;
  }
  // Proactively heal a parked context the moment it parks: an output-device swap
  // or sleep/wake can flip the session to `suspended`/`interrupted` mid-run, and
  // resuming on that transition keeps the next sound ready without waiting for a
  // click. (A gesture still rebuilds when resume() can't clear it — see
  // unlockAudio.) Best-effort, not load-bearing: runOnContext's play-time
  // recovery (recoverThenSchedule) covers the same ground if onstatechange is
  // unsupported or never fires.
  // A fresh context normally comes up `suspended`; coming up `interrupted` would
  // mean the OS audio session is wedged below the web layer where no JS resume can
  // reach. This has never been seen in the field, and it is NOT the known
  // total-silence failure — that one comes up `running` with an advancing clock,
  // invisible here, and is handled by the media-element sink (see audioSink). We
  // still surface `interrupted` as the canary in case such a state ever occurs.
  if (ac.state === 'interrupted') {
    reportAudio('error', 'fresh AudioContext came up interrupted — OS audio session wedged below the web layer');
  }
  try {
    ac.onstatechange = () => {
      // Back to running ⇒ no longer our idle-park; drop the flag so a later OS or
      // autoplay suspend is never misread as one we set (which would wrongly keep
      // the automatic wake paths from recovering it — see shouldAutoResume).
      if (ac.state === 'running') {
        if (idleParkedCtx === ac) idleParkedCtx = null;
        if (ctx === ac) runAwaiting(ac);
      }
      // Report only the OS parking the session live; routine suspend/resume churn
      // isn't worth an app-log line.
      else if (ac.state === 'interrupted') reportAudio('info', 'audio session parked (onstatechange → interrupted)');
      wakeContext(ac);
    };
  } catch { /* onstatechange unsettable — play-time recoverThenSchedule still covers it */ }
  ctx = ac;
  return ac;
}

/**
 * Resume the AudioContext from within a user gesture (a click/keypress). Autoplay
 * policy keeps a context `suspended` until this runs at least once; wiring it to
 * the settings "preview" button and the mute toggle is enough to unlock playback
 * for the rest of the session. Safe to call repeatedly.
 * @returns {void}
 */
export function unlockAudio() {
  // An explicit gesture means the user wants audio ready now: drop any deliberate
  // idle-park so the resume/prime below can wake it.
  idleParkedCtx = null;
  let ac = getAudioContext();
  if (!ac) { reportAudio('error', 'unlockAudio: Web Audio unavailable'); return; }
  // Inside a user gesture we can afford the heavy hammer. If the context is stuck
  // past what resume() can fix — a `closed` context, or a stale `interrupted`
  // session — discard it and build a fresh one so this gesture (the settings
  // Preview button or the header bell) reliably clears the stuck state. NOTE: this
  // resets the context's state only; it does NOT restore a wedged *output* route
  // (that's handled by the media-element sink — see audioSink). It's the
  // state-machine reset the play-time resume() path can't perform alone.
  if (isContextWedged(ac)) {
    reportAudio('info', `unlockAudio: context wedged (${ac.state}) — rebuilding to reset stuck state`);
    recreateContext();
    ac = getAudioContext();
    if (!ac) { reportAudio('error', 'unlockAudio: rebuild failed — Web Audio unavailable'); return; }
  }
  // Start the media-element sink (Apple only) within this gesture so automatic
  // sounds can feed the already-playing element without a gesture of their own
  // (see audioSink).
  primeSink(ac);
  wakeContext(ac);
}

/**
 * Best-effort re-arm of an already-unlocked context, for a *passive* wake signal
 * (window focus / tab becoming visible) rather than a click. Only touches an
 * existing context — it never *creates* one: with no prior unlock gesture there's
 * nothing warmed to lose, and a fresh context would just sit `suspended` until a
 * real gesture anyway.
 *
 * This closes a gap the {@link getAudioContext} `onstatechange` handler can't
 * cover: when the OS parks the session while the app is backgrounded, the
 * resume() fired on that transition is rejected (a hidden tab isn't allowed to
 * start audio), and `onstatechange` won't fire again because the state doesn't
 * change. Retrying on the focus/visibility edge — the first moment a resume() is
 * actually permitted — revives the context so the next sound plays warm, with no
 * user click.
 * @returns {void}
 */
export function rearmAudio() {
  if (ctx) wakeContext(ctx);
}

/** Retry budget + spacing for driving a parked context to `running` at play time. */
const RECOVER_RETRIES = 3;
const RECOVER_RETRY_MS = 250;

/**
 * Drive a parked context to `running`, then schedule on it — or give up.
 *
 * An automatic sound fires with no user gesture, so at trigger time the shared
 * context may be `suspended` (autoplay start), `interrupted` (the WKWebView
 * session wedge), or `closed`. Scheduling notes straight away would pin them to a
 * clock that isn't advancing — they'd be dropped, or fire in a clump when it wakes
 * — so we resume FIRST and only schedule once the state is actually `running`:
 *  - `suspended`/`interrupted` that resume() can clear → resumes, then schedules.
 *  - `interrupted`/`closed` that resume() can't → rebuilds the context ONCE (as
 *    {@link unlockAudio} does inside a gesture) and drives the fresh one.
 *  - transient failures → retries a bounded number of times, spaced by `defer`.
 *  - exhausted → logs the terminal state, and calls `onGiveUp`. This is the
 *    residual an OS-level session wedge, or autoplay policy before any gesture,
 *    leaves: nothing in JS can start audio the OS or the browser is blocking, so
 *    we surface it rather than swallow it.
 *
 * The context factory (`rebuild`), the scheduler (`schedule`), and the retry timer
 * (`defer`) are injected so this control flow is unit-testable without a real
 * AudioContext. Every resume() has a rejection handler, so retries never surface
 * as unhandled rejections.
 * @param {AudioContext} ac - The context to drive.
 * @param {(ac: AudioContext) => void} schedule - Builds+starts the voice graph on a running context.
 * @param {() => AudioContext|null} rebuild - Discards the wedged context and returns a fresh one (or null).
 * @param {{retries?: number, defer?: (fn: () => void) => void, label?: string, onGiveUp?: () => void}} [opts] - `label` prefixes app-log lines.
 * @returns {void}
 */
export function recoverThenSchedule(ac, schedule, rebuild, { retries = RECOVER_RETRIES, defer = (fn) => setTimeout(fn, RECOVER_RETRY_MS), label = 'audio', onGiveUp = () => {} } = {}) {
  /**
   * @param {AudioContext} context - Context for this attempt (the original, or a rebuilt one).
   * @param {number} triesLeft - Remaining resume retries.
   * @param {boolean} rebuilt - Whether the one-shot rebuild has already been spent.
   */
  const attempt = (context, triesLeft, rebuilt) => {
    if (context.state === 'running') { schedule(context); return; }
    // Stuck past what resume() can fix (`closed`, or a resume-proof `interrupted`):
    // rebuild once to reset the state machine, then drive the fresh context (which
    // starts `suspended` → resume). This does not re-route wedged output (the
    // media-element sink handles that — see audioSink); it only clears a bad state.
    if (!rebuilt && isContextWedged(context)) {
      reportAudio('info', `${label}: context wedged (${context.state}) — rebuilding`);
      const fresh = rebuild();
      if (!fresh) {
        reportAudio('error', `${label}: rebuild failed — Web Audio unavailable`);
        onGiveUp();
        return;
      }
      attempt(fresh, triesLeft, true);
      return;
    }
    context.resume().then(
      () => {
        if (context.state === 'running') schedule(context);
        else if (triesLeft > 0) defer(() => attempt(context, triesLeft - 1, rebuilt));
        else {
          reportAudio('error', `${label}: gave up after ${retries} tries — state=${context.state}`);
          onGiveUp();
        }
      },
      () => {
        if (triesLeft > 0) defer(() => attempt(context, triesLeft - 1, rebuilt));
        else {
          reportAudio('error', `${label}: resume() rejected, gave up after ${retries} tries — state=${context.state}`);
          onGiveUp();
        }
      },
    );
  };
  attempt(ac, retries, false);
}

/**
 * Run `schedule` on the shared context once it is running. If it is already
 * `running` this happens at once (the healthy path — no added latency);
 * otherwise the context is recovered first (see {@link recoverThenSchedule}), so
 * a sound firing against a parked or wedged session still plays instead of
 * being lost against a frozen clock. A real sound revives an idle-parked
 * context. No-op (reported) when Web Audio is unavailable.
 * @param {(ac: AudioContext) => void} schedule - Builds and starts the sound on a running context.
 * @param {string} [label] - Prefix for app-log lines (e.g. "playChime").
 * @param {{ onGiveUp?: () => void }} [options] - `onGiveUp` hears that `schedule` will never run: no Web Audio,
 *   or a context that could not be got running. Something that shows it is playing (the settings Preview, the
 *   Soundscape Lab) stops on it rather than wait for a sound that is not coming.
 * @returns {void}
 */
export function runOnContext(schedule, label = 'audio', { onGiveUp } = {}) {
  idleParkedCtx = null;
  const ac = getAudioContext();
  if (!ac) {
    reportAudio('error', `${label}: Web Audio unavailable — sound dropped`);
    onGiveUp?.();
    return;
  }
  if (ac.state === 'running') { schedule(ac); return; }
  recoverThenSchedule(ac, schedule, () => { recreateContext(); return getAudioContext(); }, { label, ...(onGiveUp ? { onGiveUp } : {}) });
}

/** @type {Set<(ac: AudioContext) => void>} Given up on, waiting for the shared context to run. */
const awaitingRun = new Set();

/**
 * Run whatever is waiting for the shared context, now that it runs.
 * @param {AudioContext} ac - The running context.
 * @private
 */
function runAwaiting(ac) {
  const waiting = [...awaitingRun];
  awaitingRun.clear();
  for (const fn of waiting) {
    try { fn(ac); } catch (err) { reportAudio('error', `whenAudioRuns: ${extractErrorMessage(err)}`); }
  }
}

/**
 * As {@link runOnContext}, but never gives up: if the context cannot be got
 * running now (autoplay policy before any gesture, most often), `schedule` runs
 * the next time it reaches `running`, which a later gesture's
 * {@link unlockAudio} brings about. For what is still right to start late, such
 * as the ambient room; a chime minutes late is wrong, and uses runOnContext.
 * The same `schedule` waiting twice runs once.
 * @param {(ac: AudioContext) => void} schedule - Builds and starts the sound on a running context.
 * @param {string} [label] - Prefix for app-log lines.
 * @returns {void}
 */
export function whenAudioRuns(schedule, label = 'audio') {
  idleParkedCtx = null;
  const ac = getAudioContext();
  if (!ac) { reportAudio('error', `${label}: Web Audio unavailable — sound dropped`); return; }
  if (ac.state === 'running') { schedule(ac); return; }
  recoverThenSchedule(ac, schedule, () => { recreateContext(); return getAudioContext(); }, {
    label,
    onGiveUp: () => {
      const now = ctx;
      if (now?.state === 'running') schedule(now);
      else awaitingRun.add(schedule);
    },
  });
}

/**
 * Resolve the node a sound's master gain connects to. On Apple platforms that
 * is an HTMLMediaElement sink — a {@link MediaStreamAudioDestinationNode} whose
 * stream drives a persistent `<audio>` element — rather than the context's own
 * `destination`, because the media-element output path survives the process-wide
 * sleep/wake wedge that silences `AudioContext.destination` (see {@link mediaEl}).
 * The stream is a live `srcObject` (no `data:`/`blob:` URL), so it needs no
 * `media-src` in the CSP.
 *
 * Everywhere else output goes straight to `ac.destination`. That wedge does
 * not exist there, and the sink actively breaks: those platforms idle-park the
 * context between sounds (see {@link keepAudioContextWarm}), and WebKitGTK's
 * media-element pipeline holds what a resumed context feeds it — every chime
 * silent, then hours later the whole backlog played back to back.
 *
 * The sink is (re)built whenever it isn't bound to the current context — first use,
 * or after a rebuild via {@link recreateContext}. Falls back to `ac.destination`
 * where no media-element path exists (e.g. `Audio` or `createMediaStreamDestination`
 * unavailable), so playback still routes somewhere rather than throwing.
 * @param {AudioContext} ac - The running context the sound is scheduled on.
 * @param {boolean} [useMediaSink] - Whether to route through the media element; injected for tests.
 * @returns {AudioNode} The node to connect the sound's master gain to.
 */
export function audioSink(ac, useMediaSink = keepAudioContextWarm()) {
  if (!useMediaSink) return ac.destination;
  const AudioEl = /** @type {Window & {Audio?: typeof Audio}} */ (window).Audio;
  if (typeof AudioEl !== 'function' || typeof ac.createMediaStreamDestination !== 'function') {
    return ac.destination; // no media-element path — best-effort direct output
  }
  if (!streamDest || streamDest.context !== ac) {
    streamDest = ac.createMediaStreamDestination();
    const el = mediaEl ?? (mediaEl = new AudioEl());
    el.autoplay = true;
    el.srcObject = streamDest.stream;
    // Best-effort here; the unlockAudio gesture is what reliably grants playback.
    el.play().catch(() => { /* re-primed on the next unlockAudio gesture */ });
  }
  return streamDest;
}

/**
 * Build and start the output element from inside a user gesture, so later
 * *automatic* sounds (which fire with no gesture of their own) can feed the
 * already-playing element. Called by {@link unlockAudio}; a no-op where no
 * media-element path exists or the platform doesn't use one (see {@link audioSink}).
 * @param {AudioContext} ac - The context to bind the sink to.
 * @returns {void}
 * @private
 */
function primeSink(ac) {
  audioSink(ac); // (re)build + bind the element to this context
  if (mediaEl) mediaEl.play().catch(() => { /* retried on the next gesture */ });
}
