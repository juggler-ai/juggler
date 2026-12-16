//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests: what a project's page knows of the machine's other sessions
 * (services/machine-feed.js), from the machine topic its own session sends
 * over the page's socket.
 *
 * The feed tells this project's session from the others by its link, lists
 * what needs the user across all of them in the sessions page's order, and
 * says whether it is available at all: not before the first snapshot, and not
 * while the session's stream or the page's socket is down.
 * @module unit-tests/machine-feed-test
 */

import { assert } from '../utilities/test-helpers.js';
import { createMachineFeed } from '../../js/services/machine-feed.js';

const NOW = Date.parse('2026-11-06T12:00:00Z');

/**
 * A session as the stream sends one.
 * @param {string} id - Its id.
 * @param {string} name - Its project folder's name.
 * @param {any[]} [items] - Its conversations that need the user.
 * @returns {any} The session.
 */
function session(id, name, items = []) {
  const waiting = items.filter((i) => i.state === 'waiting').length;
  return {
    id, project: `/work/${name}`, link: `/p/${name}-0123abcd/`, state: 'running', busy: false, startedAt: '',
    attention: { waiting, working: 0, failed: items.length - waiting, items },
  };
}

/**
 * A conversation that needs the user.
 * @param {string} id
 * @param {'waiting'|'failed'} state
 * @param {number} minutesAgo - When it began to.
 * @returns {any} The item.
 */
function need(id, state, minutesAgo) {
  return { id, name: id, state, since: new Date(NOW - minutesAgo * 60_000).toISOString() };
}

/**
 * A stand-in for the machine topic and the page's socket: the test sends
 * events as the session would, and closes the socket.
 * @returns {any} The stand-in.
 */
function stubTopic() {
  const stub = {
    /** @type {string[]} - Each topic and key subscribed to, as "topic key". */
    subscribed: [],
    unsubscribed: 0,
    /** @type {((event: unknown) => void)|null} */
    send: null,
    /** @type {(() => void)|null} */
    close: null,
    /**
     * @param {string} topic
     * @param {string} key
     * @param {(event: unknown) => void} listener
     * @returns {() => void} Unsubscribe.
     */
    subscribe: (topic, key, listener) => {
      stub.subscribed.push(`${topic} ${key}`);
      stub.send = listener;
      return () => { stub.unsubscribed++; stub.send = null; };
    },
    /**
     * @param {() => void} onLost
     * @returns {() => void} Unsubscribe.
     */
    onConnectionLost: (onLost) => {
      stub.close = onLost;
      return () => { stub.close = null; };
    },
  };
  return stub;
}

/**
 * A machine-snapshot event.
 * @param {any} snapshot
 * @returns {any} The event.
 */
function snapshotEvent(snapshot) {
  return { type: 'machine-snapshot', snapshot };
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void> | void} fn
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sessions = [
    session('s-alpha', 'alpha', [need('a-fail', 'failed', 30), need('a-wait', 'waiting', 1)]),
    session('s-beta', 'beta', [need('b-wait', 'waiting', 10)]),
    session('s-gamma', 'gamma'),
  ];
  const recents = { paths: ['/work/old'], links: { '/work/old': '/p/old-0123abcd/' }, waiting: { '/work/old': 1 } };

  await test('a snapshot tells this project from the others, and what needs the user across all', async () => {
    const stub = stubTopic();
    const feed = createMachineFeed({ link: '/p/beta-0123abcd/', key: '', subscribe: stub.subscribe, onConnectionLost: stub.onConnectionLost });
    /** @type {number} */
    let heard = 0;
    const unsubscribe = feed.subscribe(() => { heard++; });
    feed.start();
    try {
      assert(!feed.available, 'available before any snapshot');
      assert(JSON.stringify(stub.subscribed) === '["machine "]', `subscribed to ${JSON.stringify(stub.subscribed)}, want the machine topic's key ""`);
      stub.send(snapshotEvent({ sessions, recents }));
      assert(feed.available, 'not available with a snapshot in');
      assert(heard >= 1, 'subscribers not told of the snapshot');
      assert(feed.self?.id === 's-beta', `self is ${feed.self?.id}, want the session at this page's link`);
      assert(JSON.stringify(feed.sessions.map((s) => s.id)) === '["s-alpha","s-beta","s-gamma"]',
        `sessions ${JSON.stringify(feed.sessions.map((s) => s.id))}, want all of them in the machine's order`);
      assert(JSON.stringify(feed.others.map((s) => s.id)) === '["s-alpha","s-gamma"]', `others ${JSON.stringify(feed.others.map((s) => s.id))}`);
      const order = feed.needs.map((n) => `${n.s.id}:${n.item.id}`);
      assert(JSON.stringify(order) === '["s-beta:b-wait","s-alpha:a-wait","s-alpha:a-fail"]',
        `needs ${JSON.stringify(order)}, want waiting oldest first, then failed`);
      assert(feed.recents.waiting?.['/work/old'] === 1 && feed.recents.paths[0] === '/work/old', `recents ${JSON.stringify(feed.recents)}`);

      // The session's stream goes: the feed is unavailable until a snapshot is back.
      let told = heard;
      stub.send({ type: 'machine-down' });
      assert(!feed.available, 'available with the stream down');
      assert(heard > told, 'subscribers not told the feed went down');
      stub.send(snapshotEvent({ sessions, recents }));
      assert(feed.available, 'not available once a snapshot is back');

      // So does the page's socket.
      told = heard;
      stub.close();
      assert(!feed.available, 'available with the socket closed');
      assert(heard > told, 'subscribers not told the socket closed');
    } finally {
      unsubscribe();
      feed.stop();
    }
    assert(stub.unsubscribed === 1 && stub.close === null, 'stopping the feed left the topic or the socket followed');
  });

  await test('a page at no project link has no self, and every session is another', async () => {
    const stub = stubTopic();
    const feed = createMachineFeed({ link: '/', key: '', subscribe: stub.subscribe, onConnectionLost: stub.onConnectionLost });
    feed.start();
    try {
      stub.send(snapshotEvent({ sessions, recents }));
      assert(feed.self === null, `self ${feed.self?.id}, want none`);
      assert(feed.others.length === 3, `${feed.others.length} others, want 3`);
    } finally {
      feed.stop();
    }
  });

  await test('the topic key is the path the page reached the machine server under', async () => {
    const page = /** @type {{__jugglerBase?: unknown}} */ (globalThis);
    const saved = page.__jugglerBase;
    try {
      for (const [base, want] of [['/juggler/p/beta-0123abcd', '/juggler'], ['/p/beta-0123abcd', ''], ['', '']]) {
        page.__jugglerBase = base;
        const stub = stubTopic();
        const feed = createMachineFeed({ subscribe: stub.subscribe, onConnectionLost: stub.onConnectionLost });
        feed.start();
        feed.stop();
        assert(stub.subscribed[0] === `machine ${want}`, `a page at ${base || '/'} subscribed to ${stub.subscribed[0]}, want "machine ${want}"`);
      }
    } finally {
      page.__jugglerBase = saved;
    }
  });

  return { passed, failed, errors };
}
