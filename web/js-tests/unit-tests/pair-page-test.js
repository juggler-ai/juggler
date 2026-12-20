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
