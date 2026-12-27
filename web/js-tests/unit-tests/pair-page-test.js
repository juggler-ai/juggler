//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The pairing page (web/machine/pair-view.js): where a device that is not
 * paired with a Juggler server lands. A code in the address pairs at once and
 * goes on to `next`, with nothing to tap; a device already paired goes on
 * without spending the code; with no code the page asks for one, and a code
 * the server refuses is said to be refused, with the box left to try another.
 * Driven through runPairPage with a stand-in fetch and a recorded `go`.
 * @module unit-tests/pair-page-test
 */

import { assert, waitFor } from '../utilities/test-helpers.js';
import { underPseudoLocale, assertPseudoLocalized } from '../utilities/pseudo-locale.js';
import { runPairPage } from '../../machine/pair-view.js';
import { moveDeviceToName, takeMovedMarker } from '../../machine/name-move.js';
import { passwordContext, passwordScalars, bytesToBase64, base64ToBytes } from '../../machine/spake2plus.js';
import { P256Point } from '../../js/vendor/noble/noble.mjs';
import { respond } from './spake2plus-test.js';

/** A cheap PBKDF2 count for the stand-in server's password. */
const PASSWORD_ITERATIONS = 1000;

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/** The server's answer to a spent or expired code (machineserver handlePair). */
const REFUSED = {
  error: 'bad pairing code',
  message: { key: 'That code has expired or has been used. Ask for a new one.' },
};

/**
 * A stand-in for POST /api/pair: answers each call with the next of answers
 * (the last repeating), recording what was sent.
 * @param {{status: number, body: any}[]} answers
 * @returns {{fetchImpl: (input: string, init: RequestInit) => Promise<Response>, calls: {url: string, body: any}[]}} The fetch and its calls.
 */
function pairEndpoint(answers) {
  /** @type {{url: string, body: any}[]} */
  const calls = [];
  const fetchImpl = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
    calls.push({ url, body: JSON.parse(String(init.body || '{}')) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)] ?? { status: 500, body: {} };
    return /** @type {Response} */ (/** @type {unknown} */ ({
      ok: a.status >= 200 && a.status < 300,
      status: a.status,
      json: async () => a.body,
    }));
  };
  return { fetchImpl, calls };
}

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {(root: HTMLElement) => Promise<void>|void} fn - Given a fresh root in the document.
   */
  const run = async (label, fn) => {
    const root = document.createElement('main');
    document.body.appendChild(root);
    try {
      await fn(root);
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      root.remove();
    }
  };

  const config = (paired = false) => ({ paired, base: '/m', version: '1.0.0' });

  /**
   * Type into the page's box and submit it.
   * @param {HTMLElement} root
   * @param {string} typed
   */
  const submit = (root, typed) => {
    const input = /** @type {HTMLInputElement|null} */ (root.querySelector('input.pair-code'));
    const form = /** @type {HTMLFormElement|null} */ (root.querySelector('form.pair-form'));
    assert(!!input && !!form, 'the page asks for no code');
    /** @type {HTMLInputElement} */ (input).value = typed;
    /** @type {HTMLFormElement} */ (form).requestSubmit();
  };

  await run('a code in the fragment pairs with no tap and goes on to next', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { device: { id: 'd1', name: 'iPhone · Safari' }, next: '/p/abc/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(), where: { hash: '#code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 1, `redeemed ${api.calls.length} times`);
    assert(api.calls[0]?.url === '/m/api/pair', `redeemed at ${api.calls[0]?.url}`);
    assert(api.calls[0]?.body?.code === 'K7QM2XPA', `sent ${JSON.stringify(api.calls[0]?.body)}`);
    assert(went.length === 1 && went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('a code in the query (a tunnel link) pairs the same way', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { next: '/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(), where: { hash: '', search: '?code=K7QM2XPA&next=%2F' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 1 && api.calls[0]?.body?.code === 'K7QM2XPA', `sent ${JSON.stringify(api.calls)}`);
    assert(went[0] === '/m/', `went to ${JSON.stringify(went)}`);
  });

  await run('a code in the path a link\'s own fragment names (a P2P link) pairs the same way', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { next: '/p/abc/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(), where: { hash: '#fp=AAEC&/pair?code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 1 && api.calls[0]?.body?.code === 'K7QM2XPA', `sent ${JSON.stringify(api.calls)}`);
    assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('a P2P link\'s pairing page with no code goes on to the next it names', async (root) => {
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(true), where: { hash: '#fp=AAEC&/pair?next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: pairEndpoint([]).fetchImpl, framed: false,
    });
    assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('an already-paired device skips redeeming and leaves the code', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { next: '/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(true), where: { hash: '#code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 0, `spent the code: ${JSON.stringify(api.calls)}`);
    assert(went.length === 1 && went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('next is never another site', async (root) => {
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(true), where: { hash: '#next=%2F%2Fevil.example%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: pairEndpoint([]).fetchImpl, framed: false,
    });
    assert(went[0] === '/m/', `went to ${JSON.stringify(went)}`);
  });

  await run('next is never another site behind a tab, which a browser drops', async (root) => {
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: { ...config(true), base: '' }, where: { hash: '#next=%2F%09%2Fevil.example%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: pairEndpoint([]).fetchImpl, framed: false,
    });
    assert(went[0] === '/', `went to ${JSON.stringify(went)}`);
  });

  for (const typed of ['k7qm-2xpa', 'K7QM2XPA', ' K7QM 2XPA ']) {
    await run(`a typed code is accepted as "${typed}"`, async (root) => {
      const api = pairEndpoint([{ status: 201, body: { next: '/p/abc/' } }]);
      /** @type {string[]} */
      const went = [];
      await runPairPage({
        root, config: config(), where: { hash: '', search: '' },
        go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
      });
      assert(api.calls.length === 0, 'redeemed before a code was typed');
      submit(root, typed);
      await waitFor(() => went.length > 0, 'the page to go on');
      assert(api.calls.length === 1 && api.calls[0]?.body?.code === 'K7QM2XPA', `sent ${JSON.stringify(api.calls)}`);
      assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
    });
  }

  await run('with no code, the page names the computer and says how to get one', async (root) => {
    await runPairPage({
      root, config: { ...config(), name: 'Studio Mac' }, where: { hash: '', search: '' },
      go: () => {}, fetchImpl: pairEndpoint([]).fetchImpl, framed: false,
    });
    const title = root.querySelector('.pair-title')?.textContent || '';
    assert(title === 'Pair this device with Studio Mac', `titled ${JSON.stringify(title)}`);
    const text = root.textContent || '';
    assert(text.includes('Pair a device') && text.includes('Scan the QR code'), `does not say where a code comes from: ${text}`);
  });

  await run('an expired or used code says so and offers to try another', async (root) => {
    const api = pairEndpoint([{ status: 400, body: REFUSED }, { status: 201, body: { next: '/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: config(), where: { hash: '#code=K7QM2XPA&next=%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(went.length === 0, `went on with a refused code: ${JSON.stringify(went)}`);
    const error = /** @type {HTMLElement|null} */ (root.querySelector('.pair-error'));
    assert(!!error && !error.hidden, 'no error shown');
    assert((error?.textContent || '').includes('expired or has been used'), `said: ${error?.textContent}`);
    submit(root, 'ABCD-EFGH');
    await waitFor(() => went.length > 0, 'the second code to pair');
    assert(api.calls.length === 2 && api.calls[1]?.body?.code === 'ABCDEFGH', `sent ${JSON.stringify(api.calls)}`);
    assert(error?.hidden === true, 'the old error is still shown');
  });

  await run('a refused typed code says so and keeps the box', async (root) => {
    const api = pairEndpoint([{ status: 400, body: REFUSED }]);
    await runPairPage({
      root, config: config(), where: { hash: '', search: '' },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    submit(root, 'K7QM-2XPA');
    const error = /** @type {HTMLElement|null} */ (root.querySelector('.pair-error'));
    await waitFor(() => error && !error.hidden, 'the refusal to show');
    assert((error?.textContent || '').includes('expired or has been used'), `said: ${error?.textContent}`);
    const button = /** @type {HTMLButtonElement|null} */ (root.querySelector('form.pair-form button'));
    assert(!!button && !button.disabled, 'the Pair button stays disabled');
  });

  await run('framed by an older app, it names the computer, says where to update, and gives the address', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { next: '/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: { ...config(), name: 'Studio Mac' }, where: { hash: '#code=K7QM2XPA', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: true, origin: 'http://192.168.1.5:3939',
    });
    assert(api.calls.length === 0 && went.length === 0, 'paired inside a frame');
    const text = root.textContent || '';
    assert(root.querySelector('.pair-title')?.textContent === 'Update Juggler to connect to Studio Mac', `titled ${root.querySelector('.pair-title')?.textContent}`);
    assert(text.includes('Settings → Updates'), `does not say where to update: ${text}`);
    assert(root.querySelector('.pair-address code')?.textContent === 'http://192.168.1.5:3939/m/', `the address: ${root.querySelector('.pair-address code')?.textContent}`);
    assert(!!root.querySelector('.pair-address button'), 'the address has no Copy');
  });

  /**
   * A stand-in for the server's pairing routes and a desktop app's control
   * endpoint, by method and path: each answer a function of the call, which
   * may wait. Records every call.
   * @param {Record<string, (call: {url: string, init: RequestInit, body: any}) => {status: number, body?: any}|Promise<{status: number, body?: any}>>} routes
   * @returns {{fetchImpl: (input: string, init: RequestInit) => Promise<Response>, calls: {url: string, init: RequestInit, body: any}[]}} The fetch and its calls.
   */
  const routed = (routes) => {
    /** @type {{url: string, init: RequestInit, body: any}[]} */
    const calls = [];
    const fetchImpl = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const call = { url, init, body: init.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const key = `${init.method || 'GET'} ${url.split('?')[0]}`;
      const route = routes[key];
      const a = route ? await route(call) : { status: 404, body: {} };
      return /** @type {Response} */ (/** @type {unknown} */ ({
        ok: a.status >= 200 && a.status < 300,
        status: a.status,
        json: async () => a.body ?? {},
      }));
    };
    return { fetchImpl, calls };
  };

  await run('Ask to connect shows the number to type on the computer, and goes on once let in', async (root) => {
    /** @type {Array<(answer: {status: number, body: any}) => void>} */
    const polls = [];
    const api = routed({
      'POST /m/api/pair/requests': () => ({ status: 201, body: { id: 'r1', secret: 's1', number: '47', expiresAt: new Date(Date.now() + 300_000).toISOString() } }),
      'GET /m/api/pair/requests/r1': () => new Promise((resolve) => { polls.push(resolve); }),
      'POST /m/api/pair': () => ({ status: 201, body: { next: '/p/abc/' } }),
    });
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: { ...config(), name: 'Studio Mac' }, where: { hash: '#next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    const ask = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Ask to connect');
    assert(!!ask, 'no Ask to connect');
    ask?.click();
    await waitFor(() => polls.length === 1, 'the answer awaited');
    assert(api.calls[0]?.body?.next === '/p/abc/', `asked with ${JSON.stringify(api.calls[0]?.body)}`);
    assert(root.querySelector('.pair-number')?.textContent === '47', `the number: ${root.querySelector('.pair-number')?.textContent}`);
    assert((root.textContent || '').includes('On Studio Mac, or on a device already paired with it'), `says not where: ${root.textContent}`);
    const poll = api.calls[1];
    assert(/** @type {Record<string, string>} */ (poll?.init.headers || {})['X-Juggler-Request-Secret'] === 's1', 'the poll carried no secret');
    assert(!!poll?.url.endsWith('?wait=1'), `polled at ${poll?.url}`);
    polls[0]?.({ status: 200, body: { state: 'pending' } });
    await waitFor(() => polls.length === 2, 'waiting again after pending');
    polls[1]?.({ status: 200, body: { state: 'approved', code: 'K7QM2XPA', next: '/p/abc/' } });
    await waitFor(() => went.length > 0, 'gone on once let in');
    const redeemed = api.calls.find((c) => c.url === '/m/api/pair');
    assert(redeemed?.body?.code === 'K7QM2XPA', `redeemed ${JSON.stringify(redeemed?.body)}`);
    assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('a request turned away says so, and Ask again asks afresh', async (root) => {
    let asked = 0;
    const api = routed({
      'POST /m/api/pair/requests': () => { asked++; return { status: 201, body: { id: 'r1', secret: 's1', number: '47' } }; },
      'GET /m/api/pair/requests/r1': () => ({ status: 200, body: { state: 'declined' } }),
    });
    await runPairPage({
      root, config: { ...config(), name: 'Studio Mac' }, where: { hash: '', search: '' },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    [...root.querySelectorAll('button')].find((b) => b.textContent === 'Ask to connect')?.click();
    await waitFor(() => (root.textContent || '').includes('Studio Mac turned this device away.'), 'the refusal said');
    [...root.querySelectorAll('button')].find((b) => b.textContent === 'Ask again')?.click();
    await waitFor(() => asked === 2, 'asked afresh');
  });

  await run('in a desktop app window, pairing is handed to the app, never asked for here', async (root) => {
    const ctl = 'http://127.0.0.1:5555/sec/win/w1';
    const next = `/p/abc/?nativeCtl=${encodeURIComponent(ctl)}`;
    const api = routed({ [`POST ${ctl}/pair-window`]: () => ({ status: 204 }) });
    await runPairPage({
      root, config: { ...config(), name: 'Studio Mac' }, where: { hash: '', search: `?next=${encodeURIComponent(next)}` },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 1 && api.calls[0]?.url === `${ctl}/pair-window?next=${encodeURIComponent(next)}`, `called ${JSON.stringify(api.calls.map((c) => c.url))}`);
    assert(!root.querySelector('form.pair-form'), 'asked for a code in an app window');
    assert((root.querySelector('.pair-title')?.textContent || '') === 'Pairing this computer…', `titled ${root.querySelector('.pair-title')?.textContent}`);
  });

  await run('an app that will not pair the window says why, and the page asks here instead', async (root) => {
    const ctl = 'http://127.0.0.1:5555/sec/win/b1';
    const api = routed({
      [`POST ${ctl}/pair-window`]: () => ({ status: 409, body: { error: 'x', message: { key: 'Pair this computer from a Juggler window on that server, then open this again.' } } }),
    });
    await runPairPage({
      root, config: config(), where: { hash: '', search: `?next=${encodeURIComponent(`/p/x/?nativeCtl=${encodeURIComponent(ctl)}`)}` },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    const error = /** @type {HTMLElement|null} */ (root.querySelector('.pair-error'));
    assert(!!error && !error.hidden && (error.textContent || '').includes('Pair this computer from a Juggler window'), `said: ${error?.textContent}`);
    assert(!!root.querySelector('form.pair-form'), 'no code box to fall back on');
  });

  await run('a control address that is not this computer\'s is not an app\'s', async (root) => {
    const api = routed({});
    await runPairPage({
      root, config: config(), where: { hash: '', search: `?next=${encodeURIComponent(`/p/x/?nativeCtl=${encodeURIComponent('http://evil.example/win/w1')}`)}` },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 0, `called ${JSON.stringify(api.calls.map((c) => c.url))}`);
    assert(!!root.querySelector('form.pair-form'), 'the page asks for no code');
  });

  // Moving a device onto the server's .local name (machine/name-move.js): the
  // page was served at an IP address, and the name answers /api/version.
  const NAME_HOST = 'juggler-mac.local:3939';
  const VERSION_URL = `GET http://${NAME_HOST}/api/version`;
  const named = (paired = false) => ({ paired, base: '', version: '1.0.0', nameHost: NAME_HOST, machineId: 'm-1' });

  await run('an unpaired device with a code pairs here, then moves to the name through a bound ticket', async (root) => {
    const api = routed({
      [VERSION_URL]: () => ({ status: 200, body: { machineId: 'm-1' } }),
      'POST /api/pair': () => ({ status: 201, body: { next: '/p/abc/' } }),
      'POST /api/pair/ticket': () => ({ status: 200, body: { ticket: 'T1' } }),
    });
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: named(), where: { hash: '#code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.some((c) => c.url === '/api/pair' && c.body?.code === 'K7QM2XPA'), 'the code was not redeemed here');
    assert(api.calls.some((c) => c.url === '/api/pair/ticket?bind=1'), `minted ${JSON.stringify(api.calls.map((c) => c.url))}; want a bound ticket`);
    assert(went.length === 1 && went[0] === `http://${NAME_HOST}/pair/enter?ticket=T1&next=${encodeURIComponent('/p/abc/')}`, `went to ${JSON.stringify(went)}`);
  });

  // The name is not proved to be this server, so a device is never sent there
  // to type a code or a password.
  await run('an unpaired device with no code is not sent to the name to pair', async (root) => {
    const api = routed({ [VERSION_URL]: () => ({ status: 200, body: { machineId: 'm-1' } }) });
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: named(), where: { hash: '#next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(!!root.querySelector('form.pair-form'), 'the page does not ask');
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert(went.length === 0 && api.calls.length === 0, `went to ${JSON.stringify(went)}, called ${JSON.stringify(api.calls.map((c) => c.url))}`);
  });

  await run('a paired device moves to the name through a ticket, going on to next', async (root) => {
    const api = routed({
      [VERSION_URL]: () => ({ status: 200, body: { machineId: 'm-1' } }),
      'POST /api/pair/ticket': () => ({ status: 200, body: { ticket: 'T1', expiresAt: new Date(Date.now() + 60_000).toISOString() } }),
    });
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: named(true), where: { hash: '#next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    const minted = api.calls.find((c) => c.url === '/api/pair/ticket?bind=1');
    assert(minted?.init.method === 'POST' && minted.init.credentials === 'same-origin', `minted ${JSON.stringify(minted?.init)}`);
    assert(went.length === 1 && went[0] === `http://${NAME_HOST}/pair/enter?ticket=T1&next=${encodeURIComponent('/p/abc/')}`, `went to ${JSON.stringify(went)}`);
  });

  await run('the sessions page moves a paired device to the name with the notice marker', async () => {
    const api = routed({
      [VERSION_URL]: () => ({ status: 200, body: { machineId: 'm-1' } }),
      'POST /api/pair/ticket': () => ({ status: 200, body: { ticket: 'T2' } }),
    });
    /** @type {string[]} */
    const went = [];
    const moved = await moveDeviceToName(named(true), '/?open=x', { fetchImpl: api.fetchImpl, go: (url) => { went.push(url); }, mark: true });
    assert(moved, 'did not move');
    const url = new URL(went[0] || 'http://none.invalid/');
    assert(url.host === NAME_HOST && url.pathname === '/pair/enter' && url.searchParams.get('ticket') === 'T2', `went to ${JSON.stringify(went)}`);
    const next = url.searchParams.get('next') || '';
    assert(next.startsWith('/?open=x&'), `next ${next}`);
    const back = takeMovedMarker(new URL(next, 'http://x.invalid').search);
    assert(back.moved && back.search === '?open=x', `the marker read back as ${JSON.stringify(back)}`);
  });

  for (const [label, answer] of /** @type {const} */ ([
    ['another machine', () => ({ status: 200, body: { machineId: 'm-2' } })],
    ['no answer', () => Promise.reject(new TypeError('Load failed'))],
  ])) {
    await run(`no move when the name gives ${label}`, async (root) => {
      const api = routed({
        [VERSION_URL]: answer,
        'POST /api/pair': () => ({ status: 201, body: { next: '/p/abc/' } }),
        'POST /api/pair/ticket': () => ({ status: 200, body: { ticket: 'T1' } }),
      });
      /** @type {string[]} */
      const went = [];
      await runPairPage({
        root, config: named(), where: { hash: '#code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
        go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
      });
      assert(went.length === 1 && went[0] === '/p/abc/', `unpaired went to ${JSON.stringify(went)}`);
      went.length = 0;
      await runPairPage({
        root, config: named(true), where: { hash: '#next=%2Fp%2Fabc%2F', search: '' },
        go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
      });
      assert(went.length === 1 && went[0] === '/p/abc/', `paired went to ${JSON.stringify(went)}`);
      assert(!api.calls.some((c) => c.url.startsWith('/api/pair/ticket')), 'minted a ticket');
      went.length = 0;
      const moved = await moveDeviceToName(named(true), '/', { fetchImpl: api.fetchImpl, go: (url) => { went.push(url); }, mark: true });
      assert(!moved && went.length === 0, `the sessions page went to ${JSON.stringify(went)}`);
    });
  }

  // Pairing with the password: a stand-in server whose verifier is the real
  // SPAKE2+ one (respond, unit:spake2plus), set with PASSWORD.
  const PASSWORD = 'correct horse battery';
  const salt = new TextEncoder().encode('pair-page-salt-1');
  const verifier = await (async () => {
    const { w0, w1 } = await passwordScalars(PASSWORD, salt, PASSWORD_ITERATIONS);
    const w1n = BigInt(`0x${[...w1].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
    return { w0, L: P256Point.BASE.multiply(w1n).toBytes(false) };
  })();
  const withPassword = (paired = false) => ({ ...config(paired), name: 'Studio Mac', machineId: 'm-1', password: true });

  /**
   * The password routes, answering as the machine server does, and the redeem
   * route checking confirmP.
   * @returns {ReturnType<typeof routed>} The fetch and its calls.
   */
  const passwordServer = () => {
    let expected = '';
    return routed({
      'POST /m/api/pair/password': ({ body }) => {
        if (!body?.exchange) return { status: 200, body: { exchange: 'e1', salt: bytesToBase64(salt), iterations: PASSWORD_ITERATIONS } };
        const reply = respond(passwordContext('m-1'), verifier.w0, verifier.L, base64ToBytes(body.shareP));
        expected = bytesToBase64(reply.confirmP);
        return { status: 200, body: { shareV: bytesToBase64(reply.shareV), confirmV: bytesToBase64(reply.confirmV) } };
      },
      'POST /m/api/pair': ({ body }) => (body?.exchange === 'e1' && body.confirmP === expected
        ? { status: 201, body: { next: body.next } }
        : { status: 400, body: { error: 'bad-password', message: { key: 'That password did not work.' } } }),
    });
  };

  /**
   * Type a password into the page's password box and submit it.
   * @param {HTMLElement} root
   * @param {string} typed
   */
  const submitPassword = (root, typed) => {
    const input = /** @type {HTMLInputElement|null} */ (root.querySelector('input.pair-password'));
    const form = /** @type {HTMLFormElement|null} */ (root.querySelector('form.pair-password-form'));
    assert(!!input && !!form, 'the page asks for no password');
    /** @type {HTMLInputElement} */ (input).value = typed;
    /** @type {HTMLFormElement} */ (form).requestSubmit();
  };

  await run('with a password set, the right one pairs and goes on to next', async (root) => {
    const api = passwordServer();
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: withPassword(), where: { hash: '#next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(root.querySelector('.pair-title')?.textContent === 'Enter the pairing password for Studio Mac', `titled ${root.querySelector('.pair-title')?.textContent}`);
    const user = /** @type {HTMLInputElement|null} */ (root.querySelector('input[autocomplete="username"]'));
    assert(user?.value === 'Studio Mac', `the username field holds ${user?.value}`);
    assert(/** @type {HTMLInputElement|null} */ (root.querySelector('input.pair-password'))?.autocomplete === 'current-password', 'the password box is not current-password');
    const folds = [...root.querySelectorAll('details.pair-fold')];
    assert(folds.length === 2 && folds.every((d) => !/** @type {HTMLDetailsElement} */ (d).open), `the other ways in: ${folds.length}, open ${folds.map((d) => /** @type {HTMLDetailsElement} */ (d).open)}`);
    assert(!!folds[0]?.querySelector('form.pair-form') && !!folds[1]?.querySelector('.pair-ask-button'), 'the code and Ask to connect are not folded under it');
    submitPassword(root, PASSWORD);
    await waitFor(() => went.length > 0 || !!root.querySelector('.pair-password-error:not([hidden])'), 'the password to pair');
    assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}; said ${root.querySelector('.pair-password-error')?.textContent}`);
    const redeemed = api.calls.find((c) => c.url === '/m/api/pair');
    assert(redeemed?.body?.next === '/p/abc/' && !redeemed.body.code, `redeemed ${JSON.stringify(redeemed?.body)}`);
  });

  await run('a wrong password is said to be wrong, and nothing is redeemed', async (root) => {
    const api = passwordServer();
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: withPassword(), where: { hash: '', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    submitPassword(root, 'wrong horse battery');
    const error = /** @type {HTMLElement|null} */ (root.querySelector('.pair-password-error'));
    await waitFor(() => !!error && !error.hidden, 'the wrong password said');
    assert((error?.textContent || '').includes('password is wrong'), `said: ${error?.textContent}`);
    assert(!api.calls.some((c) => c.url === '/m/api/pair'), 'redeemed with a wrong password');
    assert(went.length === 0, `went to ${JSON.stringify(went)}`);
    const button = /** @type {HTMLButtonElement|null} */ (root.querySelector('form.pair-password-form button[type="submit"]'));
    assert(!!button && !button.disabled, 'Connect stays disabled');
  });

  await run('a refusal of the try shows the server\'s message', async (root) => {
    const api = routed({
      'POST /m/api/pair/password': () => ({ status: 403, body: { error: 'password-paused', message: { key: 'Password pairing is paused after too many wrong tries. Pair with a code, or ask the owner to turn it back on.' } } }),
    });
    await runPairPage({
      root, config: withPassword(), where: { hash: '', search: '' },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    submitPassword(root, PASSWORD);
    const error = /** @type {HTMLElement|null} */ (root.querySelector('.pair-password-error'));
    await waitFor(() => !!error && !error.hidden, 'the refusal said');
    assert((error?.textContent || '').includes('paused after too many wrong tries'), `said: ${error?.textContent}`);
  });

  await run('with a password set, a code in the address still pairs at once', async (root) => {
    const api = pairEndpoint([{ status: 201, body: { next: '/p/abc/' } }]);
    /** @type {string[]} */
    const went = [];
    await runPairPage({
      root, config: withPassword(), where: { hash: '#code=K7QM2XPA&next=%2Fp%2Fabc%2F', search: '' },
      go: (url) => { went.push(url); }, fetchImpl: api.fetchImpl, framed: false,
    });
    assert(api.calls.length === 1 && api.calls[0]?.body?.code === 'K7QM2XPA', `sent ${JSON.stringify(api.calls)}`);
    assert(went[0] === '/m/p/abc/', `went to ${JSON.stringify(went)}`);
  });

  await run('with a password set, a refused code opens the code fold to try another', async (root) => {
    const api = pairEndpoint([{ status: 400, body: REFUSED }]);
    await runPairPage({
      root, config: withPassword(), where: { hash: '#code=K7QM2XPA', search: '' },
      go: () => {}, fetchImpl: api.fetchImpl, framed: false,
    });
    const fold = /** @type {HTMLDetailsElement|null} */ (root.querySelector('form.pair-form')?.closest('details') || null);
    assert(!!fold?.open, 'the refused code is folded away');
    assert((fold?.querySelector('.pair-error')?.textContent || '').includes('expired or has been used'), 'the refusal is not said');
  });

  await run('en-XA: asking to connect speaks the pseudo-locale', async (root) => {
    await underPseudoLocale('pair-page-ask', async () => {
      const api = routed({
        'POST /m/api/pair/requests': () => ({ status: 201, body: { id: 'r1', secret: 's1', number: '47' } }),
        'GET /m/api/pair/requests/r1': () => new Promise(() => {}),
      });
      // Unnamed, so every word on it is a message's, the select's other branch included.
      await runPairPage({
        root, config: config(), where: { hash: '', search: '' },
        go: () => {}, fetchImpl: api.fetchImpl, framed: false,
      });
      /** @type {HTMLButtonElement|undefined} */ ([...root.querySelectorAll('.pair-ask button')][0])?.click();
      await waitFor(() => !!root.querySelector('.pair-number'), 'the number shown');
      assertPseudoLocalized(/** @type {HTMLElement} */ (root.querySelector('.pair-ask')), { skip: '.pair-number', atLeast: 3, where: 'the request waiting' });
    });
  });

  await run('en-XA: the page asks for a code in the pseudo-locale', async (root) => {
    await underPseudoLocale('pair-page-test', async () => {
      const api = pairEndpoint([{ status: 400, body: REFUSED }]);
      await runPairPage({
        root, config: config(), where: { hash: '#code=K7QM2XPA', search: '' },
        go: () => {}, fetchImpl: api.fetchImpl, framed: false,
      });
      assertPseudoLocalized(root, { skip: '.pair-code', atLeast: 4, where: 'the refused code' });
    });
  });

  return { passed, failed, errors };
}
