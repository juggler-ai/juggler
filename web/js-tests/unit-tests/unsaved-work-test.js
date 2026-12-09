//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests: what a page holds unsaved, and the browser tab's guard over it
 * (services/unsaved-work.js).
 *
 * A browser tab has no app to ask before it goes, so closing or reloading one
 * holding an unsaved file edit must have the browser ask — and only then: a tab
 * that asks with nothing to lose teaches its user to click through. A desktop
 * window is asked by the app's close handshake, and must not be asked twice.
 * A tab going anyway sends the copies still settling, so the edit comes back.
 * @module unit-tests/unsaved-work-test
 */

import { assert } from '../utilities/test-helpers.js';
import {
  registerUnsavedWork, listUnsavedWork, installUnloadGuard, confirmLeavingUnsavedWork,
} from '../../js/services/unsaved-work.js';
import { saveEditRecovery, discardEditRecovery } from '../../js/services/edit-recovery.js';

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

  /** @returns {Event} A beforeunload as the browser sends one. */
  const beforeUnload = () => new Event('beforeunload', { cancelable: true });

  await test('the registry names what each source holds, and a source that throws holds nothing', () => {
    const stopA = registerUnsavedWork(() => ['a.txt']);
    const stopB = registerUnsavedWork(() => { throw new Error('cannot tell'); });
    const stopC = registerUnsavedWork(() => ['c.txt']);
    try {
      assert(JSON.stringify(listUnsavedWork()) === '["a.txt","c.txt"]', `got ${JSON.stringify(listUnsavedWork())}`);
    } finally {
      stopA(); stopB(); stopC();
    }
    assert(listUnsavedWork().length === 0, 'a source removed is no longer asked');
  });

  await test('a browser tab holding unsaved work has the browser ask before it goes', () => {
    const target = new window.EventTarget();
    const stopGuard = installUnloadGuard({ target, isDesktop: () => false });
    try {
      const idle = beforeUnload();
      target.dispatchEvent(idle);
      assert(!idle.defaultPrevented, 'a tab with nothing unsaved must close unasked');

      const stop = registerUnsavedWork(() => ['idempotency.js']);
      try {
        const dirty = beforeUnload();
        target.dispatchEvent(dirty);
        assert(dirty.defaultPrevented, 'a tab holding an unsaved edit must ask before it goes');
      } finally {
        stop();
      }
    } finally {
      stopGuard();
    }
  });

  await test('a desktop window is asked by the app, not by the browser', () => {
    const target = new window.EventTarget();
    const stopGuard = installUnloadGuard({ target, isDesktop: () => true });
    const stop = registerUnsavedWork(() => ['idempotency.js']);
    try {
      const event = beforeUnload();
      target.dispatchEvent(event);
      assert(!event.defaultPrevented, 'a desktop window must not ask a second time');
    } finally {
      stop();
      stopGuard();
    }
  });

  await test('a page going anyway sends the copy still settling', async () => {
    const target = new window.EventTarget();
    const stopGuard = installUnloadGuard({ target, isDesktop: () => false });
    const real = window.fetch;
    /** @type {any[]} */
    const sent = [];
    window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ opts) => {
      if (String(url).includes('/edit-recovery')) {
        sent.push({ method: opts?.method, keepalive: opts?.keepalive === true, text: opts?.body ? JSON.parse(opts.body).text : '' });
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
      return real(url, opts);
    });
    try {
      saveEditRecovery('/tmp/unsaved-work/hide.txt', () => ({ text: 'typed', saved: 'saved', hash: 'h' }));
      target.dispatchEvent(new Event('pagehide'));
      assert(sent.length === 1 && sent[0].method === 'PUT' && sent[0].keepalive && sent[0].text === 'typed',
        `the settling copy must go on a request that outlives the page, got ${JSON.stringify(sent)}`);
    } finally {
      await discardEditRecovery('/tmp/unsaved-work/hide.txt');
      window.fetch = real;
      stopGuard();
    }
  });

  await test('leaving a project asks only when something is unsaved, and keeping working stays', async () => {
    /** @type {string[]} */
    const asked = [];
    const ask = async (/** @type {string} */ message) => { asked.push(message); return false; };
    assert(await confirmLeavingUnsavedWork(ask) === true && asked.length === 0, 'nothing unsaved goes ahead unasked');
    const stop = registerUnsavedWork(() => ['idempotency.js']);
    try {
      assert(await confirmLeavingUnsavedWork(ask) === false, 'keeping working must not leave');
      assert(asked.length === 1 && String(asked[0]).includes('idempotency.js'), `the file is named, got ${JSON.stringify(asked)}`);
      assert(await confirmLeavingUnsavedWork(async () => true) === true, 'leaving anyway leaves');
    } finally {
      stop();
    }
  });

  return { passed, failed, errors };
}
