//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The situations a soundscape has to handle, as data: each a name, a note on
 * what to listen for, the desks it uses and its timed activity events. The
 * Soundscape Lab plays them through the activity model (`lab.js`), and the
 * settings Preview plays the first, {@link SINGLE_TURN}.
 *
 * Times are scenario seconds. An event at or before 0 is already under way
 * when the scenario starts: it is taken up silently, as a window that opens
 * while agents work takes them up. Nobody is looking at a scenario's desks,
 * so whoever plays one calls each `waiting`, as an alert would.
 * @module services/sonic/scenarios
 */

import { markForTranslation } from '../../../sdk/lib/i18n.js';

/** @typedef {import('./activity-model.js').ActivityEvent} ActivityEvent */

/**
 * @typedef {object} ScenarioDesk
 * @property {string} id - Its id, which is also its seed.
 * @property {string} [parentId] - The desk it is a sub-thread of.
 * @property {number} [depth] - Sub-thread depth: 0 for a desk of its own.
 */

/**
 * @typedef {object} Scenario
 * @property {string} id - Stable id (the agent names it to `pin_to_pinboard`).
 * @property {string} name - Its name, marked for translation.
 * @property {string} listenFor - What to listen for, marked for translation.
 * @property {ScenarioDesk[]} desks - The desks it plays on, parents first.
 * @property {ActivityEvent[]} events - Its events, sorted by time.
 * @property {number} length - Seconds it lasts, its tail included.
 */

/** The single turn's id: the settings Preview plays it. */
const SINGLE_TURN = 'single-turn';

/** Builds one scenario's events. */
class Script {
  constructor() {
    /** @type {ActivityEvent[]} */
    this.events = [];
  }

  /**
   * An event.
   * @param {string} desk
   * @param {number} t
   * @param {Record<string, unknown>} ev
   * @returns {this} The script.
   */
  at(desk, t, ev) {
    this.events.push(/** @type {ActivityEvent} */ ({ t, desk, ...ev }));
    return this;
  }

  /**
   * A phase.
   * @param {string} desk
   * @param {number} t
   * @param {string} v
   * @param {number} [tps]
   * @returns {this} The script.
   */
  phase(desk, t, v, tps) {
    return this.at(desk, t, { e: 'phase', v, ...(tps === undefined ? {} : { tps }) });
  }

  /**
   * A tool call from `from` to `to`.
   * @param {string} desk
   * @param {string} id
   * @param {string} cat
   * @param {number} from
   * @param {number} to
   * @param {{ ok?: boolean, sig?: string, cancelled?: boolean }} [opts]
   * @returns {this} The script.
   */
  tool(desk, id, cat, from, to, { ok = true, sig, cancelled } = {}) {
    this.at(desk, from, { e: 'tool.start', id, cat, ...(sig ? { sig } : {}) });
    return this.at(desk, to, { e: 'tool.end', id, ok, ...(cancelled ? { cancelled } : {}) });
  }

  /**
   * A wait for the user, cleared at `cleared` unless that is omitted.
   * @param {string} desk
   * @param {string} id
   * @param {'question'|'approval'} kind
   * @param {number} from
   * @param {number} [cleared]
   * @returns {this} The script.
   */
  wait(desk, id, kind, from, cleared) {
    this.at(desk, from, { e: 'waiting', id, kind });
    return cleared === undefined ? this : this.at(desk, cleared, { e: 'waiting.clear', id });
  }

  /**
   * The end of a turn.
   * @param {string} desk
   * @param {number} t
   * @param {'done'|'failed'|'cancelled'} [result]
   * @returns {this} The script.
   */
  turn(desk, t, result = 'done') {
    return this.at(desk, t, { e: 'turn', result });
  }

  /**
   * A stretch of ordinary work from `from` to `to`: thinking, then writing
   * between tool calls that cycle through reads, searches, edits and runs.
   * @param {string} desk
   * @param {number} from
   * @param {number} to
   * @param {number} offset - Where in the cycle to begin, so desks differ.
   * @returns {this} The script.
   */
  work(desk, from, to, offset) {
    const cycle = ['read', 'search', 'edit', 'read', 'run', 'edit'];
    this.phase(desk, from, 'thinking', 20 + (offset % 3) * 5);
    this.phase(desk, from + 1.5, 'streaming', 30 + (offset % 4) * 6);
    let t = from + 2.5;
    for (let i = 0; t + 2 < to; i++) {
      const cat = cycle[(i + offset) % cycle.length] ?? 'read';
      const span = cat === 'run' ? 3 : 1.2 + ((i + offset) % 3) * 0.4;
      this.tool(desk, `${desk}-${i}`, cat, t, t + span);
      t += span + 0.8 + ((i * 7 + offset) % 5) * 0.3;
      this.at(desk, t - 0.4, { e: 'flow', tps: 28 + ((i + offset) % 5) * 5 });
    }
    return this;
  }

  /** @returns {ActivityEvent[]} The events, sorted by time. */
  sorted() {
    return this.events.sort((a, b) => a.t - b.t);
  }
}

/**
 * @param {number} n
 * @returns {ScenarioDesk[]} Desks `s1`…`sn`.
 */
const desksOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}` }));

/**
 * The preview's turn, about 27 seconds: thinking, a read, a search, an edit, a
 * failing test run twice (frustration), a question answered, a fix that
 * passes, then done.
 * @param {string} desk
 * @returns {ActivityEvent[]} Its events.
 */
function singleTurn(desk) {
  const s = new Script();
  s.phase(desk, 0.5, 'preparing');
  s.phase(desk, 1.5, 'thinking', 25);
  s.at(desk, 3, { e: 'flow', tps: 28 });
  s.at(desk, 4.4, { e: 'flow', tps: 22 });
  s.tool(desk, 'r1', 'read', 5.2, 6.4);
  s.tool(desk, 's1', 'search', 6.8, 8.2);
  s.tool(desk, 'r2', 'read', 8.6, 9.4);
  s.phase(desk, 9.8, 'streaming', 40);
  s.at(desk, 10.8, { e: 'flow', tps: 46 });
  s.tool(desk, 'e1', 'edit', 11.4, 12.8);
  // The same test fails twice with nothing changed between: frustration.
  s.tool(desk, 'x1', 'run', 13.2, 15.4, { ok: false, sig: 'test' });
  s.tool(desk, 'x2', 'run', 16, 18, { ok: false, sig: 'test' });
  s.wait(desk, 'q1', 'question', 18.6, 21.2);
  s.tool(desk, 'e2', 'edit', 21.6, 22.8);
  s.tool(desk, 'x3', 'run', 23.2, 24.8, { sig: 'test' });
  s.phase(desk, 25.2, 'streaming', 40);
  s.at(desk, 26, { e: 'flow', tps: 38 });
  s.turn(desk, 27);
  return s.sorted();
}

/**
 * The scenario that plays the preview's turn, on `desk`.
 * @param {string} [desk] - The desk to play it on.
 * @returns {Scenario} The scenario.
 */
export function singleTurnScenario(desk = 's1') {
  return {
    id: SINGLE_TURN,
    name: markForTranslation('A single turn'),
    listenFor: markForTranslation('The whole palette in order: thinking, reading, editing, a test failing twice, a question, done.'),
    desks: [{ id: desk }],
    events: singleTurn(desk),
    length: 31,
  };
}

/** @returns {Scenario[]} Every scenario, in the order the lab lists them. */
function build() {
  /** @type {Scenario[]} */
  const list = [singleTurnScenario()];
  /**
   * @param {Omit<Scenario, 'events'>} head
   * @param {(s: Script) => void} write
   */
  const add = (head, write) => {
    const s = new Script();
    write(s);
    list.push({ ...head, events: s.sorted() });
  };

  add({
    id: 'back-and-forth', name: markForTranslation('Quick back-and-forth'),
    listenFor: markForTranslation('Done after done after done: it should not grow tiring.'),
    desks: desksOf(1), length: 24,
  }, (s) => {
    for (const start of [0.5, 7.5, 14.5]) {
      s.phase('s1', start, 'preparing');
      s.phase('s1', start + 0.8, 'thinking', 24);
      s.phase('s1', start + 2.2, 'streaming', 44);
      s.turn('s1', start + 4.5);
    }
  });

  add({
    id: 'test-fix', name: markForTranslation('Test-fix loop'),
    listenFor: markForTranslation('Strain building to going round in circles, then easing once the test passes.'),
    desks: desksOf(1), length: 27,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 22);
    s.phase('s1', 1.5, 'streaming', 38);
    s.tool('s1', 'x1', 'run', 2, 5, { ok: false, sig: 'test' });
    s.tool('s1', 'x2', 'run', 6, 9, { ok: false, sig: 'test' });
    s.tool('s1', 'e1', 'edit', 10, 11.5);
    s.tool('s1', 'x3', 'run', 12, 15, { ok: false, sig: 'test' });
    s.tool('s1', 'e2', 'edit', 15.8, 17);
    s.tool('s1', 'x4', 'run', 17.5, 20.5, { sig: 'test' });
    s.phase('s1', 21, 'streaming', 40);
    s.turn('s1', 23);
  });

  add({
    id: 'long-build', name: markForTranslation('Long build'),
    listenFor: markForTranslation('How a long run keeps pace over a minute, and a failed ending against a passing one.'),
    desks: desksOf(1), length: 154,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 22);
    s.tool('s1', 'b1', 'run', 1.5, 71.5, { ok: false, sig: 'build' });
    s.phase('s1', 72, 'streaming', 36);
    s.tool('s1', 'e1', 'edit', 73, 74.5);
    s.tool('s1', 'b2', 'run', 75.5, 145.5, { sig: 'build' });
    s.phase('s1', 146, 'streaming', 40);
    s.turn('s1', 149);
  });

  add({
    id: 'question-waiting', name: markForTranslation('Question left waiting'),
    listenFor: markForTranslation('The call, its recalls a while apart, then silence: never a nag.'),
    desks: desksOf(1), length: 110,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 24);
    s.phase('s1', 2, 'streaming', 40);
    s.wait('s1', 'q1', 'question', 4);
  });

  add({
    id: 'approval-question', name: markForTranslation('Approval, then a question'),
    listenFor: markForTranslation('The two calls are clearly different: a knock for approval, an open question.'),
    desks: desksOf(1), length: 24,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 24);
    s.phase('s1', 2, 'streaming', 40);
    s.wait('s1', 'a1', 'approval', 3, 8);
    s.tool('s1', 'x1', 'run', 8.5, 10.5);
    s.phase('s1', 11, 'streaming', 40);
    s.wait('s1', 'q1', 'question', 12.5, 17.5);
    s.phase('s1', 18, 'streaming', 42);
    s.turn('s1', 20);
  });

  add({
    id: 'stall', name: markForTranslation('Stall and recovery'),
    listenFor: markForTranslation('The stall is noticeable but not alarming, and work resumes cleanly.'),
    desks: desksOf(1), length: 38,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 25);
    // Heartbeats without progress: the model stalls 20 s after the last progress.
    for (const t of [5, 10, 15, 20, 25]) s.at('s1', t, { e: 'flow', tps: 0 });
    s.at('s1', 28, { e: 'flow', tps: 30 });
    s.phase('s1', 29, 'streaming', 40);
    s.turn('s1', 34);
  });

  add({
    id: 'retrying', name: markForTranslation('Retrying'),
    listenFor: markForTranslation('Backoffs of 2, 4 and 8 seconds: sparse but alive.'),
    desks: desksOf(1), length: 25,
  }, (s) => {
    s.phase('s1', 0.5, 'streaming', 36);
    s.at('s1', 2, { e: 'retry', backoff: 2 });
    s.phase('s1', 4, 'streaming', 30);
    s.at('s1', 4.5, { e: 'retry', backoff: 4 });
    s.phase('s1', 8.5, 'streaming', 30);
    s.at('s1', 9, { e: 'retry', backoff: 8 });
    s.phase('s1', 17, 'streaming', 40);
    s.turn('s1', 21);
  });

  add({
    id: 'compacting', name: markForTranslation('Compacting'),
    listenFor: markForTranslation('One long compaction: it should recur, not drone.'),
    desks: desksOf(1), length: 48,
  }, (s) => {
    s.phase('s1', 0.5, 'streaming', 40);
    s.phase('s1', 2, 'compacting');
    s.phase('s1', 40, 'streaming', 40);
    s.turn('s1', 44);
  });

  add({
    id: 'sub-threads', name: markForTranslation('Sub-threads'),
    listenFor: markForTranslation('A sub-thread, and its own, sound related to the desk that started them: smaller, higher.'),
    desks: [{ id: 's1' }, { id: 's1/1', parentId: 's1', depth: 1 }, { id: 's1/1/1', parentId: 's1/1', depth: 2 }],
    length: 22,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 24);
    s.phase('s1', 1.5, 'streaming', 36);
    s.phase('s1/1', 3, 'thinking', 24);
    s.tool('s1/1', 'r1', 'read', 4, 5);
    s.phase('s1/1', 6, 'streaming', 40);
    s.phase('s1/1/1', 6.5, 'thinking', 22);
    s.tool('s1/1/1', 's1', 'search', 7.5, 9);
    s.phase('s1/1/1', 9.5, 'streaming', 44);
    s.turn('s1/1', 12);
    s.turn('s1/1/1', 13.5);
    s.at('s1', 14, { e: 'flow', tps: 40 });
    s.turn('s1', 17.5);
  });

  add({
    id: 'busy-room', name: markForTranslation('Busy room'),
    listenFor: markForTranslation('Eight desks at once: the texture thins with the crowd, and the desks never clash.'),
    desks: desksOf(8), length: 52,
  }, (s) => {
    for (let i = 0; i < 8; i++) {
      const desk = `s${i + 1}`;
      const start = 0.5 + i * 1.5;
      s.work(desk, start, 38 + i, i);
      s.turn(desk, 40 + i);
    }
  });

  add({
    id: 'call-busy', name: markForTranslation('Call in a busy room'),
    listenFor: markForTranslation('Six desks working, one asks a question: the call cuts through.'),
    desks: desksOf(6), length: 34,
  }, (s) => {
    for (let i = 0; i < 6; i++) {
      const desk = `s${i + 1}`;
      if (i === 0) {
        s.phase(desk, 0.5, 'thinking', 24);
        s.phase(desk, 2, 'streaming', 40);
        s.wait(desk, 'q1', 'question', 12, 22);
        s.phase(desk, 22.5, 'streaming', 40);
        s.turn(desk, 27);
      } else {
        s.work(desk, 0.5 + i, 28, i);
        s.turn(desk, 29 + i * 0.3);
      }
    }
  });

  add({
    id: 'everyone-finishes', name: markForTranslation('Everyone finishes'),
    listenFor: markForTranslation('Five desks done within a second: staggered, never piled up.'),
    desks: desksOf(5), length: 16,
  }, (s) => {
    for (let i = 0; i < 5; i++) {
      const desk = `s${i + 1}`;
      s.phase(desk, 0.5 + i * 0.5, 'streaming', 34 + i * 4);
      s.turn(desk, 10 + i * 0.2);
    }
  });

  add({
    id: 'first-to-start', name: markForTranslation('First to start'),
    listenFor: markForTranslation('Silence, then one desk starts: the bed fades in.'),
    desks: desksOf(1), length: 20,
  }, (s) => {
    s.phase('s1', 4, 'preparing');
    s.phase('s1', 5, 'thinking', 24);
    s.phase('s1', 7, 'streaming', 40);
    s.tool('s1', 'e1', 'edit', 9, 10.5);
    s.turn('s1', 15);
  });

  add({
    id: 'joining', name: markForTranslation('Joining mid-work'),
    listenFor: markForTranslation('Desks already working are taken up in silence, then their work carries on.'),
    desks: desksOf(3), length: 18,
  }, (s) => {
    // Under way before the scenario starts: taken up silently.
    s.phase('s1', -6, 'streaming', 40);
    s.at('s1', -3, { e: 'tool.start', id: 'x1', cat: 'run' });
    s.phase('s2', -5, 'thinking', 26);
    s.phase('s3', -4, 'streaming', 34);
    s.at('s3', -2, { e: 'tool.start', id: 'e1', cat: 'edit' });
    s.at('s1', 4, { e: 'tool.end', id: 'x1', ok: true });
    s.at('s3', 2, { e: 'tool.end', id: 'e1', ok: true });
    s.phase('s2', 5, 'streaming', 40);
    s.turn('s3', 9);
    s.turn('s1', 11);
    s.turn('s2', 13);
  });

  add({
    id: 'cancelled', name: markForTranslation('Cancelled'),
    listenFor: markForTranslation('A turn stopped mid-run: short, and not alarming.'),
    desks: desksOf(1), length: 13,
  }, (s) => {
    s.phase('s1', 0.5, 'thinking', 24);
    s.phase('s1', 2, 'streaming', 40);
    s.tool('s1', 'x1', 'run', 4, 9, { ok: false, cancelled: true });
    s.turn('s1', 9, 'cancelled');
  });

  return list;
}

/** Every scenario, in the order the lab lists them. */
export const SCENARIOS = Object.freeze(build());

/**
 * @param {string} id
 * @returns {Scenario|undefined} The scenario with that id.
 */
export function findScenario(id) {
  return SCENARIOS.find((s) => s.id === id);
}

/**
 * The event a scenario's next stretch starts with, for "next" and Skip.
 * @param {Scenario} scenario
 * @param {number} after - Scenario seconds already played.
 * @returns {ActivityEvent|undefined} The first event after `after`.
 */
export function nextScenarioEvent(scenario, after) {
  return scenario.events.find((ev) => ev.t > after);
}
