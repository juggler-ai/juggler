//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { validateManifest } from './lib/manifest.js';
import { markForTranslation } from './lib/i18n.js';

/**
 * Soundscapes — the voices of ambient activity sounds.
 * @module sdk/soundscape
 */

// ============================================================================
// Vocabulary
// ============================================================================

/**
 * The dominant states a desk can be in, most urgent first. A soundscape that has no
 * sound of its own for a state should treat it like the nearest one it has
 * (`web` like `search`, `other` like `read`, `preparing` like `thinking`).
 * Later versions may add states; a soundscape plays an unknown one as `other`.
 * - `waiting` — a question or approval waits on the user (detail: `question` | `approval`)
 * - `retrying` — a failed request is being retried after a backoff
 * - `stalled` — no progress for a while, with nothing to explain it
 * - `long` — a `run` tool that has been going for some seconds
 * - `run`, `edit`, `web`, `search`, `read`, `other` — a tool of that category is running
 * - `compacting` — the conversation is being compacted
 * - `thinking`, `writing` — the model is reasoning, or writing its answer
 * - `preparing` — a request is on its way and nothing has come back yet
 * - `idle` — nothing is happening at this desk
 * @type {readonly string[]}
 */
export const SOUND_STATES = Object.freeze([
  'waiting', 'retrying', 'stalled', 'long', 'run', 'edit', 'web', 'search', 'read', 'other',
  'compacting', 'thinking', 'writing', 'preparing', 'idle',
]);

/**
 * Tool categories, as gestures name them: `start:<category>` when a tool
 * starts, `end:<category>` when it ends (with {@link GestureDetail}). Any other
 * category arrives as `other`.
 * @type {readonly string[]}
 */
export const SOUND_TOOL_CATEGORIES = Object.freeze(['run', 'edit', 'web', 'search', 'read', 'other']);

/**
 * Signals: the moments a listener should notice.
 * - `call` — the user is wanted at this desk's conversation: the one signal
 *   that is an alert, heard only when the user is not already looking at it
 *   (detail: `question` | `approval` for a wait, `done` | `failed` |
 *   `cancelled` for a turn that came to rest). A soundscape calls here and nowhere
 *   else; one with nothing to add to a turn's own `done`/`failed`/`cancelled`
 *   may let that stand.
 * - `waiting` — the desk began waiting on the user (detail: `question` |
 *   `approval`). Its state says the same; whether it is news is the `call`'s
 *   to say, so a soundscape should not call on it.
 * - `answered` — the wait was answered
 * - `stalled` — the desk stopped making progress
 * - `frustrated` — the same thing keeps failing (detail: `{ strain }`)
 * - `done`, `failed`, `cancelled` — how the turn ended
 * Later versions may add signals; a soundscape ignores one it does not know.
 * @type {readonly string[]}
 */
export const SOUND_SIGNALS = Object.freeze([
  'call', 'waiting', 'answered', 'stalled', 'frustrated', 'done', 'failed', 'cancelled',
]);

// ============================================================================
// Purposes
// ============================================================================

/**
 * What a sound asks of whoever hears it, which is how the purposes are grouped
 * for a listener: `needs-you` (an agent is waiting on you), `finished` (a turn
 * came to rest), `off` (something may need a look), `working` (nothing to do).
 * Names are English source, shown through `t()`.
 * @type {readonly {id: string, name: string}[]}
 */
export const SOUND_PURPOSE_GROUPS = Object.freeze([
  { id: 'needs-you', name: markForTranslation('Needs you') },
  { id: 'finished', name: markForTranslation('Finished') },
  { id: 'off', name: markForTranslation('Something\u2019s off') },
  { id: 'working', name: markForTranslation('Working') },
].map((g) => Object.freeze(g)));

/**
 * One thing a soundscape supplies a sound for.
 * @typedef {object} SoundPurpose
 * @property {string} id - Kebab-case, stable: what `MANIFEST.sounds` is keyed by.
 * @property {string} group - One of {@link SOUND_PURPOSE_GROUPS}.
 * @property {'state'|'gesture'|'signal'} type - Which performer call makes it.
 * @property {string} kind - The state, gesture kind or signal that calls it.
 * @property {string|GestureDetail|{strain: number}} [detail] - What the call carries.
 * @property {string} name - What a listener calls it (English source).
 * @property {string} meaning - What it tells a listener, and whether to act (English source).
 * @property {string} character - What its sound must be like, for whoever makes it (English source).
 */

/**
 * @param {string} id
 * @param {string} group
 * @param {'state'|'gesture'|'signal'} type
 * @param {string} kind
 * @param {string|GestureDetail|{strain: number}|undefined} detail
 * @param {string} name
 * @param {string} meaning
 * @param {string} character
 * @returns {Readonly<SoundPurpose>} The purpose.
 */
const purpose = (id, group, type, kind, detail, name, meaning, character) => Object.freeze({
  id, group, type, kind, ...(detail === undefined ? {} : { detail }), name, meaning, character,
});

/**
 * Every purpose a soundscape supplies sounds for: the host's list, the same for
 * every soundscape. A soundscape makes the sounds and never redefines what they
 * are for. Each says what calls it (a state, a gesture or a signal, with its
 * detail), a listener's name and meaning for it, and the **character** its
 * sound must have, which is the contract the other docs here point at. A
 * soundscape may describe its own sound for a purpose in `MANIFEST.sounds`.
 *
 * Grouped by {@link SOUND_PURPOSE_GROUPS}, in that order. Texts are English
 * source, shown through `t()`.
 * @type {readonly Readonly<SoundPurpose>[]}
 */
export const SOUND_PURPOSES = Object.freeze([
  // Needs you
  purpose('call-question', 'needs-you', 'signal', 'call', 'question',
    markForTranslation('Asking you a question'),
    markForTranslation('An agent has asked you something and can\u2019t go on until you answer. Go to its conversation.'),
    markForTranslation('Should sound like a question: open, unresolved, inviting a reply. It must cut through a busy room.')),
  purpose('call-approval', 'needs-you', 'signal', 'call', 'approval',
    markForTranslation('Waiting for your approval'),
    markForTranslation('An agent wants your OK before it acts. Its conversation is waiting.'),
    markForTranslation('Should sound like a knock: someone waiting at the door, clearly different from a question.')),
  purpose('waiting-question', 'needs-you', 'state', 'waiting', 'question',
    markForTranslation('Still waiting for an answer'),
    markForTranslation('A question is still open. The agent stays paused until you answer it.'),
    markForTranslation('Should sound held and patient, quieter than the call: a reminder, never a nag. Silence is fine.')),
  purpose('waiting-approval', 'needs-you', 'state', 'waiting', 'approval',
    markForTranslation('Still waiting for approval'),
    markForTranslation('An approval is still open. The agent stays paused until you allow or deny it.'),
    markForTranslation('Should sound held and patient, quieter than the call, and unlike a waiting question. Silence is fine.')),
  purpose('began-waiting-question', 'needs-you', 'signal', 'waiting', 'question',
    markForTranslation('Paused on a question'),
    markForTranslation('An agent paused to ask you something. If you aren\u2019t looking, the call that follows is the part to act on.'),
    markForTranslation('Should be slight or silent: the call says whether this is news, so never call here.')),
  purpose('began-waiting-approval', 'needs-you', 'signal', 'waiting', 'approval',
    markForTranslation('Paused for approval'),
    markForTranslation('An agent paused for your OK. If you aren\u2019t looking, the call that follows is the part to act on.'),
    markForTranslation('Should be slight or silent: the call says whether this is news, so never call here.')),
  // Finished
  purpose('done', 'finished', 'signal', 'done', undefined,
    markForTranslation('Finished'),
    markForTranslation('A turn finished. Read it when you\u2019re ready.'),
    markForTranslation('Should sound finished: resolved, satisfied, brief.')),
  purpose('failed', 'finished', 'signal', 'failed', undefined,
    markForTranslation('Failed'),
    markForTranslation('A turn ended in an error. Look at its conversation.'),
    markForTranslation('Should sound error-y: clearly wrong, distinct from done. The most noticeable sound after a call.')),
  purpose('cancelled', 'finished', 'signal', 'cancelled', undefined,
    markForTranslation('Cancelled'),
    markForTranslation('A turn was stopped before it finished. Nothing more to do.'),
    markForTranslation('Should sound short and not alarming: a stop, not a failure.')),
  purpose('call-done', 'finished', 'signal', 'call', 'done',
    markForTranslation('Finished while you were away'),
    markForTranslation('A turn finished in a conversation you weren\u2019t looking at.'),
    markForTranslation('Should sound like a gentle summons that also says done, or nothing, letting the turn\u2019s own done stand.')),
  purpose('call-failed', 'finished', 'signal', 'call', 'failed',
    markForTranslation('Failed while you were away'),
    markForTranslation('A turn ended in an error in a conversation you weren\u2019t looking at. Worth a look.'),
    markForTranslation('Should sound like a summons that also says something went wrong, or nothing, letting the turn\u2019s own failed stand.')),
  purpose('call-cancelled', 'finished', 'signal', 'call', 'cancelled',
    markForTranslation('Cancelled while you were away'),
    markForTranslation('A turn was stopped in a conversation you weren\u2019t looking at.'),
    markForTranslation('Should be quiet, or nothing, letting the turn\u2019s own cancelled stand.')),
  // Something's off
  purpose('stalled', 'off', 'signal', 'stalled', undefined,
    markForTranslation('Stalled'),
    markForTranslation('An agent has made no progress for a while. Worth a look.'),
    markForTranslation('Noticeable but not alarming: something has gone quiet that shouldn\u2019t have.')),
  purpose('still-stalled', 'off', 'state', 'stalled', undefined,
    markForTranslation('Still stalled'),
    markForTranslation('The agent is still making no progress.'),
    markForTranslation('Should sound sparse and uneasy, quieter than the stall itself, and keep marking time while it lasts.')),
  purpose('retrying', 'off', 'state', 'retrying', undefined,
    markForTranslation('Retrying'),
    markForTranslation('A request failed and is being tried again after a pause. It usually recovers by itself.'),
    markForTranslation('Should sound sparse but alive: waiting it out, not giving up.')),
  purpose('frustrated', 'off', 'signal', 'frustrated', { strain: 2.5 },
    markForTranslation('Going round in circles'),
    markForTranslation('The same thing keeps failing. The agent may need your help.'),
    markForTranslation('Should sound like rising strain, growing with strain: dissonant, not an alarm.')),
  purpose('end-run-failed', 'off', 'gesture', 'end:run', { ok: false, long: false },
    markForTranslation('Command failed'),
    markForTranslation('A command the agent ran failed. Often part of normal work, like a failing test.'),
    markForTranslation('Should sound like something went wrong, without alarm: noticeable, not urgent.')),
  purpose('end-edit-failed', 'off', 'gesture', 'end:edit', { ok: false, long: false },
    markForTranslation('Edit failed'),
    markForTranslation('An edit didn\u2019t apply. The agent usually tries again.'),
    markForTranslation('Should sound like a small miss, quieter than a failed command.')),
  purpose('end-web-failed', 'off', 'gesture', 'end:web', { ok: false, long: false },
    markForTranslation('Web lookup failed'),
    markForTranslation('A web fetch or search didn\u2019t work.'),
    markForTranslation('Should sound like a small miss, quieter than a failed command.')),
  purpose('end-search-failed', 'off', 'gesture', 'end:search', { ok: false, long: false },
    markForTranslation('Search failed'),
    markForTranslation('A search of the project didn\u2019t work.'),
    markForTranslation('Should sound like a small miss, quieter than a failed command.')),
  purpose('end-read-failed', 'off', 'gesture', 'end:read', { ok: false, long: false },
    markForTranslation('Read failed'),
    markForTranslation('A file couldn\u2019t be read.'),
    markForTranslation('Should sound like a small miss, quieter than a failed command.')),
  purpose('end-other-failed', 'off', 'gesture', 'end:other', { ok: false, long: false },
    markForTranslation('Tool failed'),
    markForTranslation('A tool the agent used failed.'),
    markForTranslation('Should sound like a small miss, quieter than a failed command.')),
  // Working
  purpose('writing', 'working', 'state', 'writing', undefined,
    markForTranslation('Writing'),
    markForTranslation('An agent is writing its answer. Nothing to do.'),
    markForTranslation('Should sound busy: work is going on, and more of it as busyness rises.')),
  purpose('thinking', 'working', 'state', 'thinking', undefined,
    markForTranslation('Thinking'),
    markForTranslation('An agent is reasoning before it answers. Nothing to do.'),
    markForTranslation('Should sound occupied but quieter than writing: work happening out of sight.')),
  purpose('preparing', 'working', 'state', 'preparing', undefined,
    markForTranslation('Getting ready'),
    markForTranslation('A request is on its way to the model and nothing has come back yet.'),
    markForTranslation('Should sound like anticipation: sparse, lighter than thinking.')),
  purpose('reading', 'working', 'state', 'read', undefined,
    markForTranslation('Reading'),
    markForTranslation('An agent is reading files.'),
    markForTranslation('Should sound light and quick: glancing, not labouring.')),
  purpose('searching', 'working', 'state', 'search', undefined,
    markForTranslation('Searching'),
    markForTranslation('An agent is searching the project.'),
    markForTranslation('Should sound like looking around: light, a little restless.')),
  purpose('on-the-web', 'working', 'state', 'web', undefined,
    markForTranslation('On the web'),
    markForTranslation('An agent is fetching or searching the web.'),
    markForTranslation('Should sound like reaching out: further away than a search of the project.')),
  purpose('editing', 'working', 'state', 'edit', undefined,
    markForTranslation('Editing'),
    markForTranslation('An agent is changing files.'),
    markForTranslation('Should sound like making something: deliberate, more present than reading.')),
  purpose('running', 'working', 'state', 'run', undefined,
    markForTranslation('Running a command'),
    markForTranslation('An agent is running a command, such as a build or the tests.'),
    markForTranslation('Should sound like a machine at work: steady and purposeful.')),
  purpose('long-run', 'working', 'state', 'long', undefined,
    markForTranslation('Long command'),
    markForTranslation('A command has been running for a while. Nothing to do.'),
    markForTranslation('Should sound like waiting on a machine: patient, still alive.')),
  purpose('other-tool', 'working', 'state', 'other', undefined,
    markForTranslation('Using a tool'),
    markForTranslation('An agent is using a tool.'),
    markForTranslation('Should sound like light work, as reading does.')),
  purpose('compacting', 'working', 'state', 'compacting', undefined,
    markForTranslation('Compacting'),
    markForTranslation('An agent is condensing its conversation to make room. It carries on afterwards.'),
    markForTranslation('Should sound recurring, not a drone: tidying up.')),
  purpose('idle', 'working', 'state', 'idle', undefined,
    markForTranslation('Idle'),
    markForTranslation('Nothing is happening in this conversation.'),
    markForTranslation('Should be silent, or nearly: an idle room is a quiet room.')),
  purpose('answered', 'working', 'signal', 'answered', undefined,
    markForTranslation('Answered'),
    markForTranslation('You answered a question or approval, and the agent carries on.'),
    markForTranslation('Should sound like release: brief, resolving the wait.')),
  purpose('start-run', 'working', 'gesture', 'start:run', undefined,
    markForTranslation('Command started'),
    markForTranslation('An agent started a command.'),
    markForTranslation('Should sound like a machine starting. It is the one gesture the room never thins.')),
  purpose('start-edit', 'working', 'gesture', 'start:edit', undefined,
    markForTranslation('Edit started'),
    markForTranslation('An agent started changing a file.'),
    markForTranslation('Should sound brief and deliberate.')),
  purpose('start-web', 'working', 'gesture', 'start:web', undefined,
    markForTranslation('Web lookup started'),
    markForTranslation('An agent started a web fetch or search.'),
    markForTranslation('Should sound brief, and further away than a search.')),
  purpose('start-search', 'working', 'gesture', 'start:search', undefined,
    markForTranslation('Search started'),
    markForTranslation('An agent started searching the project.'),
    markForTranslation('Should sound brief and light: the room folds a burst of them into one.')),
  purpose('start-read', 'working', 'gesture', 'start:read', undefined,
    markForTranslation('Read started'),
    markForTranslation('An agent started reading a file.'),
    markForTranslation('Should sound brief and light: the room folds a burst of them into one.')),
  purpose('start-other', 'working', 'gesture', 'start:other', undefined,
    markForTranslation('Tool started'),
    markForTranslation('An agent started using a tool.'),
    markForTranslation('Should sound brief and light.')),
  purpose('end-run', 'working', 'gesture', 'end:run', { ok: true, long: false },
    markForTranslation('Command finished'),
    markForTranslation('A command finished and worked.'),
    markForTranslation('Should sound like a small success: brief, and unlike a failed command.')),
  purpose('end-run-long', 'working', 'gesture', 'end:run', { ok: true, long: true },
    markForTranslation('Long command finished'),
    markForTranslation('A command that ran for a while finished and worked.'),
    markForTranslation('Should sound like relief after a wait: a little more than a short command\u2019s end.')),
  purpose('end-edit', 'working', 'gesture', 'end:edit', { ok: true, long: false },
    markForTranslation('Edit done'),
    markForTranslation('An edit applied.'),
    markForTranslation('Should sound brief, or nothing: most soundscapes play only starts here.')),
  purpose('end-web', 'working', 'gesture', 'end:web', { ok: true, long: false },
    markForTranslation('Web lookup done'),
    markForTranslation('A web fetch or search came back.'),
    markForTranslation('Should sound brief, or nothing: most soundscapes play only starts here.')),
  purpose('end-search', 'working', 'gesture', 'end:search', { ok: true, long: false },
    markForTranslation('Search done'),
    markForTranslation('A search of the project came back.'),
    markForTranslation('Should sound brief, or nothing: most soundscapes play only starts here.')),
  purpose('end-read', 'working', 'gesture', 'end:read', { ok: true, long: false },
    markForTranslation('Read done'),
    markForTranslation('A file was read.'),
    markForTranslation('Should sound brief, or nothing: most soundscapes play only starts here.')),
  purpose('end-other', 'working', 'gesture', 'end:other', { ok: true, long: false },
    markForTranslation('Tool done'),
    markForTranslation('A tool finished.'),
    markForTranslation('Should sound brief, or nothing: most soundscapes play only starts here.')),
]);

/**
 * The purpose a performer call serves: what a trace entry or a heard sound
 * was for. Gestures match on their `ok`/`long`, `frustrated` on any strain,
 * and an unknown state, gesture or signal on nothing.
 * @param {'state'|'gesture'|'signal'} type - Which performer call.
 * @param {string} kind - Its state, gesture kind or signal.
 * @param {unknown} [detail] - What it carried.
 * @returns {Readonly<SoundPurpose>|null} The purpose, or null.
 */
export function findSoundPurpose(type, kind, detail) {
  return SOUND_PURPOSES.find((p) => {
    if (p.type !== type || p.kind !== kind) return false;
    if (typeof p.detail === 'string') return p.detail === detail;
    if (p.detail && 'ok' in p.detail) {
      const d = /** @type {Partial<GestureDetail>} */ (detail ?? {});
      return p.detail.ok === (d.ok !== false) && p.detail.long === !!d.long;
    }
    return true;
  }) ?? null;
}

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Soundscape manifest — static metadata describing a soundscape.
 * @typedef {object} SoundscapeManifest
 * @property {string} id - Soundscape identifier, kebab-case (e.g. 'orrery'). The
 *   user's choice is stored as `<extension id>/<id>` (`@me/chimes/bells`), so
 *   changing either drops it back to the default soundscape.
 * @property {string} name - Human-readable name, shown in the soundscape picker.
 * @property {string} version - Semantic version
 * @property {string} description - One sentence: what the soundscape sounds like.
 * @property {string} [author] - Who wrote it
 * @property {string[]} [gestures] - The gestures the soundscape has sounds for, as
 *   kinds (`start:run`) or wildcards (`start:*`). The room sends only these,
 *   and only these take up its gesture budget, so a gesture the soundscape would
 *   ignore never crowds out one it plays. Omitted: every gesture.
 * @property {Record<string, string>} [sounds] - What this soundscape's sound for
 *   a purpose is like, in a few words a listener can recognise ("a bamboo
 *   knock"), keyed by {@link SoundPurpose} id. Shown beside the host's name and
 *   meaning for the purpose. Mark each with `markForTranslation()` so it lands
 *   in the extension's own catalogue. Optional, and so is each purpose.
 */

/**
 * Seeded random numbers. The same seed gives the same sequence, which keeps a
 * desk sounding like itself and a render repeatable.
 * @typedef {object} SoundRng
 * @property {() => number} next - A number in [0, 1).
 * @property {(lo: number, hi: number) => number} range - A number in [lo, hi).
 * @property {(lo: number, hi: number) => number} int - An integer in [lo, hi].
 * @property {<T>(items: readonly T[]) => T} pick - One of `items`.
 * @property {(p: number) => boolean} chance - True with probability `p`.
 * @property {(label: string) => SoundRng} fork - An independent stream derived from this seed and `label`.
 */

/**
 * Where one desk's sound goes. Each bus is an input the soundscape connects its own
 * nodes into — reverb included, so tails follow what the room does to the bus.
 * The room places the desk (pan), mutes it, fades and stops it, and caps and
 * limits the sum; the soundscape never sees beyond these inputs.
 * @typedef {object} DeskBuses
 * @property {AudioNode} texture - Continuous work sound. The room scales it as
 *   desks join and ducks it under signals.
 * @property {AudioNode} gesture - Short figures for tool starts and ends.
 * @property {AudioNode} signal - Signals. Never ducked.
 */

/**
 * What the room gives a soundscape.
 * @typedef {object} SoundscapeHost
 * @property {BaseAudioContext} ctx - The context to create nodes in. It may be
 *   an `OfflineAudioContext` (the settings preview, level checks, tests). Never
 *   read `ctx.currentTime` to decide when to play: schedule only at the times
 *   the room passes.
 * @property {AudioNode} bed - Input for sound that belongs to the room rather
 *   than any desk (a drone under everyone). Centred, ducked under signals.
 * @property {(seed: string) => SoundRng} rng - Seeded random numbers.
 * @property {(entry: object) => void} log - Diagnostic log; entries appear in
 *   the room's trace, never to the user.
 * @property {SampleBank} samples - The recordings the soundscape's
 *   {@link Soundscape.SAMPLES} named that loaded, already decoded at this
 *   context's sample rate.
 */

/**
 * The decoded recordings of one soundscape, by slot.
 * @typedef {object} SampleBank
 * @property {(slot: string) => AudioBuffer|null} get - The slot's recording,
 *   or null when the soundscape names no file for it or the file did not load.
 * @property {(slot: string) => boolean} has - Whether `get(slot)` is a recording.
 */

/**
 * How a desk relates to the others.
 * @typedef {object} PerformerOptions
 * @property {DeskBuses} buses - Where this desk's sound goes.
 * @property {string} [parentSeed] - For a sub-thread, its parent conversation's
 *   seed, so it can sound related to it.
 * @property {number} [depth] - Sub-thread depth: 0 for a conversation, 1 for its sub-thread, and so on.
 */

/**
 * What a tool's end carried.
 * @typedef {object} GestureDetail
 * @property {boolean} ok - Whether the tool succeeded.
 * @property {boolean} long - Whether it ran long (a `run` past the long mark).
 */

/**
 * A desk's state, for {@link SoundPerformer#restore}.
 * @typedef {object} PerformerSnapshot
 * @property {string} state - One of {@link SOUND_STATES}.
 * @property {string} [detail] - The state's detail (`question` | `approval` for `waiting`).
 * @property {number} busyness - 0..1.
 * @property {number} strain - 0 or more.
 */

/**
 * One desk's instrument. Every time it is given is an audio time on
 * `host.ctx`, never earlier than the last one it was given.
 * @typedef {object} SoundPerformer
 * @property {(state: string, when: number, info: {prev: string, detail?: string}) => void} setState -
 *   The dominant state changed. Play its entry, if it has one, at `when`.
 * @property {(kind: string, when: number, detail?: GestureDetail) => void} gesture -
 *   `start:<category>` or `end:<category>`. The room has already decided this
 *   one plays (it coalesces bursts, spaces gestures and thins a crowd).
 * @property {(kind: string, when: number, detail?: string|{strain: number}) => void} signal -
 *   One of {@link SOUND_SIGNALS}, at `when`. The room has already staggered it
 *   clear of other desks' signals and ducks texture under it.
 * @property {(busyness: number, strain: number, when: number) => void} setLevels -
 *   How busy the desk is (0..1, from token rate) and how strained (0 or more).
 * @property {(snapshot: PerformerSnapshot, when: number) => void} restore -
 *   Take up a state silently, without its entry or any signal: after a resync,
 *   or when someone starts listening to a desk already at work.
 * @property {() => void} dispose - The desk left. Stop and disconnect everything.
 */

/**
 * Facts about the whole room. Counts only, never which desks.
 * @typedef {object} RoomFacts
 * @property {number} working - Desks not idle.
 * @property {number} waiting - Desks waiting on the user.
 */

/**
 * One instance of a soundscape, shared by every desk in the room: whatever the desks
 * have in common (a harmony, a tempo, a bed) lives here.
 * @typedef {object} SoundEnsemble
 * @property {(seed: string, options: PerformerOptions) => SoundPerformer} createPerformer -
 *   A desk joined. `seed` is stable for the conversation: derive the desk's
 *   character from it alone.
 * @property {(until: number) => void} advance - Schedule everything due before
 *   audio time `until`. The room calls it ahead of the clock; nothing may be
 *   scheduled past `until` except the tails of what starts before it.
 * @property {(facts: RoomFacts, when: number) => void} roomChanged - The room's counts changed.
 * @property {() => void} dispose - The room stopped. Stop and disconnect everything.
 */

/**
 * Check a soundscape class's manifest and samples. Throws with a message naming the class.
 * @param {typeof Soundscape} ctor - The soundscape class
 * @throws {Error} When the manifest cannot be acted on as written
 */
export function validateSoundscapeManifest(ctor) {
  validateManifest(ctor);
  const className = ctor?.name || 'Soundscape';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(ctor.MANIFEST.id))) {
    throw new Error(`${className}.MANIFEST.id must be kebab-case (got "${ctor.MANIFEST.id}")`);
  }
  const gestures = ctor.MANIFEST.gestures;
  if (gestures !== undefined && (!Array.isArray(gestures) ||
      !gestures.every((g) => typeof g === 'string' && /^(?:start|end):(?:\*|[a-z][a-z0-9-]*)$/.test(g)))) {
    throw new Error(`${className}.MANIFEST.gestures must be an array of gesture kinds like "start:run" or "end:*"`);
  }
  const sounds = /** @type {unknown} */ (ctor.MANIFEST.sounds);
  if (sounds !== undefined) {
    if (sounds === null || typeof sounds !== 'object' || Array.isArray(sounds)) {
      throw new Error(`${className}.MANIFEST.sounds must map purpose ids to short labels`);
    }
    for (const [id, label] of Object.entries(sounds)) {
      if (!SOUND_PURPOSES.some((p) => p.id === id)) {
        throw new Error(`${className}.MANIFEST.sounds has "${id}", which is not a sound purpose (see SOUND_PURPOSES)`);
      }
      if (typeof label !== 'string' || !label.trim()) {
        throw new Error(`${className}.MANIFEST.sounds["${id}"] must be a non-empty string`);
      }
    }
  }
  const samples = /** @type {unknown} */ (ctor.SAMPLES);
  if (samples !== undefined && (samples === null || typeof samples !== 'object' || Array.isArray(samples) ||
      !Object.entries(samples).every(([slot, url]) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slot) && typeof url === 'string' && url))) {
    throw new Error(`${className}.SAMPLES must map kebab-case slot names to URLs`);
  }
  if (typeof ctor.prototype.createEnsemble !== 'function' ||
      ctor.prototype.createEnsemble === Soundscape.prototype.createEnsemble) {
    throw new Error(`${className} must implement createEnsemble()`);
  }
}

// ============================================================================
// Soundscape Base Class
// ============================================================================

/**
 * Soundscape - base class for the voices of ambient activity sounds.
 *
 * The room hears what every conversation (a desk) is doing and turns it into
 * calls on a soundscape: one ensemble for the room, one performer per desk. The room
 * owns the policy — which gestures play, when signals start, ducking, crowd
 * scaling, mute, fade, the limiter — so a soundscape only makes sounds, and every soundscape
 * gets the same manners.
 *
 * Soundscapes run in the viewer only. Two rules keep one renderable offline, so the
 * settings preview, level checks and tests run the code that ships:
 * schedule only at the times you are given (never read `currentTime`), and
 * connect only to the buses the host hands you (never `ctx.destination`).
 * A soundscape that throws repeatedly is switched off for the session; the attention
 * chime is unaffected. `juggler/soundscape-kit` holds the sound primitives,
 * levels, pitch and manners every soundscape shares; use it rather than
 * writing your own.
 *
 * **Recordings.** A soundscape may name files it ships in `static SAMPLES`, a
 * slot → URL map resolved from the module itself, so it works from any
 * extension: `{ rain: new URL('./rain/rain.webm', import.meta.url).href }`.
 * Before `createEnsemble` the room (and the preview, and tests) awaits
 * {@link loadSamples}, so `createEnsemble` stays synchronous and an offline
 * render hears what a live one does. A file that fails to load or decode is
 * logged and absent: `host.samples.get(slot)` is null and the soundscape
 * synthesises instead (the kit's `sampleOr`), so a missing file never stops
 * it starting. A slot with no file is simply left out.
 *
 * **Format: Opus in WebM (`.webm`), 48 kHz.** It is the one compressed format
 * `decodeAudioData` reads in all three of the app's web views with nothing
 * extra installed: WebKit on macOS 14+ (its own WebM parser), WebView2
 * (Chromium decodes Opus natively), and WebKitGTK, which decodes through
 * GStreamer and needs only plugins-base (`opusdec`) and plugins-good
 * (`matroskademux`), both hard dependencies of WebKitGTK on Debian and Ubuntu.
 * The rest fall short somewhere: AAC (`.m4a`) needs GStreamer's libav or bad
 * plugins, which a stock Ubuntu lacks; Ogg (Vorbis or Opus) decodes in WebKit
 * on macOS only from 15.4; MP3 decodes everywhere but engines disagree on
 * trimming its encoder padding, so loops click and onsets drift by ~25 ms (it
 * is the fallback for a one-shot). WAV and FLAC decode everywhere and are
 * gapless, at several times the size: fine for a loop of a second or two.
 * Loop a recording with `loopStart`/`loopEnd` set inside the audio, not from
 * its very ends, as no engine is promised to trim Opus's pre-skip exactly.
 *
 * ```javascript
 * import Soundscape from 'juggler/soundscape';
 *
 * export default class BellsSoundscape extends Soundscape {
 *   static MANIFEST = {
 *     id: 'bells',
 *     name: 'Bells',
 *     version: '1.0.0',
 *     description: 'A small bell for each signal, and silence while work goes on'
 *   };
 *
 *   createEnsemble({ ctx }) {
 *     const ring = (bus, when, hz) => {
 *       const osc = ctx.createOscillator();
 *       const env = ctx.createGain();
 *       osc.frequency.value = hz;
 *       env.gain.setValueAtTime(0.3, when);
 *       env.gain.exponentialRampToValueAtTime(0.001, when + 1.5);
 *       osc.connect(env).connect(bus);
 *       osc.start(when);
 *       osc.stop(when + 1.5);
 *     };
 *     return {
 *       createPerformer: (seed, { buses }) => ({
 *         setState() {},
 *         gesture() {},
 *         signal: (kind, when) => {
 *           // A wait is called by `call`; `waiting` and `answered` only say so.
 *           if (kind === 'waiting' || kind === 'answered') return;
 *           ring(buses.signal, when, kind === 'failed' ? 220 : 880);
 *         },
 *         setLevels() {},
 *         restore() {},
 *         dispose() {}
 *       }),
 *       advance() {},
 *       roomChanged() {},
 *       dispose() {}
 *     };
 *   }
 * }
 * ```
 *
 * Reference:
 * - `static MANIFEST: SoundscapeManifest`
 * - `static SAMPLES?: Record<string, string>` — slot → URL of a recording it ships
 * - `static prepare?(ctx) → Promise<void>` — readies a context first (an AudioWorklet, WASM)
 * - `createEnsemble(host: SoundscapeHost) → SoundEnsemble`
 * - `loadSamples(SoundscapeClass, ctx, options?) → Promise<SampleBank>` (export) — prepare, then the recordings
 * - `needsLoading(SoundscapeClass) → boolean` (export) — whether `loadSamples` has anything to do
 * - `NO_SAMPLES: SampleBank` (export) — the bank with nothing in it
 * @class
 * @abstract
 */
class Soundscape {
  /**
   * Soundscape manifest (static property set by subclasses)
   * @type {SoundscapeManifest}
   * @static
   */
  static MANIFEST;

  /**
   * The recordings it ships: slot → URL, resolved from the module
   * (`new URL('./x.webm', import.meta.url).href`). Optional.
   * @type {Record<string, string>|undefined}
   * @static
   */
  static SAMPLES;

  /**
   * Make a context ready before the soundscape is built on it: load an
   * AudioWorklet module (`await ctx.audioWorklet.addModule(new URL('./x-worklet.js',
   * import.meta.url))`), compile WASM DSP. Optional. Awaited with the
   * recordings ({@link loadSamples}), once per context and class, on live and
   * offline contexts alike: the live soundscape, the settings preview, the Soundscape
   * Lab and `checkSoundscape` all wait for it. A reloaded class prepares the
   * same context again, where its worklet processor is already registered, so
   * catch that `addModule` rejection rather than fail on it.
   * @type {((ctx: BaseAudioContext) => Promise<void>)|undefined}
   * @static
   */
  static prepare;

  constructor() {
    if (new.target === Soundscape) {
      throw new Error('Soundscape is an abstract class and cannot be instantiated directly');
    }
    validateSoundscapeManifest(/** @type {typeof Soundscape} */ (this.constructor));
  }

  /**
   * Create the room's instance of this soundscape. Override.
   * @abstract
   * @param {SoundscapeHost} _host - The context, buses and helpers the room provides
   * @returns {SoundEnsemble} The ensemble
   */
  createEnsemble(_host) {
    throw new Error('createEnsemble() not implemented');
  }
}

// ============================================================================
// Samples
// ============================================================================

/** @type {SampleBank} */
export const NO_SAMPLES = Object.freeze({ get: () => null, has: () => false });

/**
 * Decoded recordings, by sample rate and URL: every room, preview and test
 * that loads one file at one rate shares one decode.
 * @type {Map<string, Promise<AudioBuffer>>}
 */
const decoded = new Map();

/**
 * @typedef {object} LoadSamplesOptions
 * @property {(url: string) => Promise<ArrayBuffer>} [fetch] - Reads a file's
 *   bytes. Defaults to `fetch`; tests stand in their own.
 * @property {(entry: {slot: string, url: string, error: unknown}) => void} [log] -
 *   Hears each file that failed to load or decode, and a `prepare` that failed
 *   (`slot` is `prepare`). Defaults to `console.warn`.
 */

/**
 * Read a file's bytes with `fetch`, failing on an HTTP error.
 * @param {string} url - The file.
 * @returns {Promise<ArrayBuffer>} Its bytes.
 */
async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}

/**
 * Each context's finished or running `prepare`, by soundscape class.
 * @type {WeakMap<BaseAudioContext, WeakMap<object, Promise<void>>>}
 */
const preparedOn = new WeakMap();

/**
 * Whether a soundscape has anything to load before it can be built: recordings
 * or a `prepare` hook. A host builds one that has neither at once.
 * @param {{SAMPLES?: Record<string, string>, prepare?: (ctx: BaseAudioContext) => Promise<void>}} SoundscapeClass - The soundscape class.
 * @returns {boolean} Whether {@link loadSamples} has work to do.
 */
export function needsLoading(SoundscapeClass) {
  return typeof SoundscapeClass.prepare === 'function' || Object.keys(SoundscapeClass.SAMPLES ?? {}).length > 0;
}

/**
 * Everything a soundscape needs on a context before it is built: its
 * `prepare(ctx)` (an AudioWorklet module, WASM), once per context, then the
 * recordings it names in `SAMPLES`, decoded at `ctx`'s sample rate. Never
 * rejects: a `prepare` that fails is logged (its `slot` is `prepare`) and the
 * soundscape is built anyway, to fail where it uses what was not prepared; a
 * file that fails is logged and left out of the bank (and tried again by the
 * next load), so the soundscape plays its synthesised stand-in. Decodes are
 * shared by URL and sample rate. A soundscape with no `SAMPLES` resolves to
 * {@link NO_SAMPLES}.
 * @param {{SAMPLES?: Record<string, string>, prepare?: (ctx: BaseAudioContext) => Promise<void>}} SoundscapeClass - The soundscape class.
 * @param {BaseAudioContext} ctx - The context it will play on.
 * @param {LoadSamplesOptions} [options] - Stand-ins for tests.
 * @returns {Promise<SampleBank>} The bank to hand the soundscape as `host.samples`.
 */
export async function loadSamples(SoundscapeClass, ctx, { fetch: read = fetchBytes, log } = {}) {
  const warn = log ?? ((e) => console.warn(`[soundscape] ${e.slot === 'prepare' ? 'prepare' : `sample "${e.slot}" (${e.url})`} did not load:`, e.error));
  const prepare = SoundscapeClass.prepare;
  if (typeof prepare === 'function') {
    let byClass = preparedOn.get(ctx);
    if (!byClass) {
      byClass = new WeakMap();
      preparedOn.set(ctx, byClass);
    }
    let pending = byClass.get(SoundscapeClass);
    if (!pending) {
      pending = Promise.resolve().then(() => prepare.call(SoundscapeClass, ctx));
      byClass.set(SoundscapeClass, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (byClass.get(SoundscapeClass) === pending) byClass.delete(SoundscapeClass);
      warn({ slot: 'prepare', url: '', error });
    }
  }
  const entries = Object.entries(SoundscapeClass.SAMPLES ?? {});
  if (entries.length === 0) return NO_SAMPLES;
  /** @type {Map<string, AudioBuffer>} */
  const got = new Map();
  await Promise.all(entries.map(async ([slot, url]) => {
    const key = `${ctx.sampleRate}|${url}`;
    let pending = decoded.get(key);
    if (!pending) {
      pending = read(url).then((bytes) => ctx.decodeAudioData(bytes));
      decoded.set(key, pending);
    }
    try {
      got.set(slot, await pending);
    } catch (error) {
      if (decoded.get(key) === pending) decoded.delete(key);
      warn({ slot, url, error });
    }
  }));
  return Object.freeze({
    get: (/** @type {string} */ slot) => got.get(slot) ?? null,
    has: (/** @type {string} */ slot) => got.has(slot),
  });
}

export default Soundscape;
