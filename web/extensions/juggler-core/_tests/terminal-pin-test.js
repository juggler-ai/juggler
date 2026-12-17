//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Terminal pin tests — what the pin asks the server for, and what the agent's
 * requests become.
 *
 * The terminal itself is the server's (cmd/juggler/term, whose tests run a
 * real shell); here the terminal tool and the terminals service are stand-ins,
 * so what is asserted is the pin's half: which terminal it starts and where,
 * that an agent's command is handed over once and then dropped from the
 * config, that what it draws is acknowledged in the server's units, and what
 * an ended or missing terminal does. The agent descriptor's half is that its
 * answers are the same every time it is asked, since the tool asks twice.
 * @module _tests/terminal-pin-test
 */

import TerminalPin from '../pins/terminal-pin.js';
import descriptor from '../pins/terminal-pin.meta.js';
import { utf8Length } from '../lib/terminal-xterm.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { isMac } from 'juggler/ui';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run the Terminal pin tests.
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test label.
   * @param {() => Promise<void>|void} fn - Test body.
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  const normalize = /** @type {NonNullable<typeof descriptor.normalize>} */ (descriptor.normalize);
  const identity = /** @type {NonNullable<typeof descriptor.identity>} */ (descriptor.identity);
  const revisit = /** @type {NonNullable<typeof descriptor.revisit>} */ (descriptor.revisit);
  const origin = { conversationId: 'conv-1', root: '/proj' };

  // --- the agent's requests -------------------------------------------------

  await test('a request normalizes the same way every time it is asked', () => {
    const request = { command: 'npm test\n', cwd: 'web' };
    const a = /** @type {any} */ (normalize(request, origin));
    const b = /** @type {any} */ (normalize(request, origin));
    assert(JSON.stringify(a) === JSON.stringify(b), `two answers: ${JSON.stringify(a)} / ${JSON.stringify(b)}`);
    assert(/^agent[0-9a-f]{16}$/.test(a.termId), `terminal id ${a.termId}`);
    assert(a.cwd === '/proj/web', `a relative folder is the root's: ${a.cwd}`);
    assert(a.typeIn?.text === 'npm test', `the command, without the line break that would run it: ${JSON.stringify(a.typeIn)}`);
  });

  await test('a conversation reuses its terminal, and a name keeps another apart', () => {
    const first = /** @type {any} */ (normalize({ command: 'ls' }, origin));
    const second = /** @type {any} */ (normalize({ command: 'pwd' }, origin));
    const named = /** @type {any} */ (normalize({ name: 'server' }, origin));
    const elsewhere = /** @type {any} */ (normalize({}, { conversationId: 'conv-2', root: '/proj' }));
    assert(identity(first) === identity(second), 'two requests of one conversation are one terminal');
    assert(identity(named) !== identity(first), 'a named terminal is another');
    assert(identity(elsewhere) !== identity(first), 'another conversation has its own');
  });

  await test('a stored config reads back as the same terminal', () => {
    const stored = { termId: 'term0123', profile: '/bin/bash', typeIn: { text: 'x', nonce: 'n' } };
    const again = /** @type {any} */ (normalize(stored, origin));
    assert(identity(again) === 'term0123', `the user's terminal keeps its id: ${identity(again)}`);
    assert(again.typeIn?.nonce === 'n', 'its pending command is left as it was');
  });

  await test('asking an open terminal to type a command types it once per request', () => {
    const existing = { termId: 'agentx', typedNonce: 'n0', label: 'zsh' };
    const requested = /** @type {any} */ (normalize({ command: 'make' }, origin));
    const once = /** @type {any} */ (revisit(existing, requested));
    const twice = /** @type {any} */ (revisit({ ...existing, typedNonce: once.typeIn.nonce }, requested));
    assert(once.typeIn.text === 'make' && once.label === 'zsh', `revisited to ${JSON.stringify(once)}`);
    assert(once.typeIn.nonce !== twice.typeIn.nonce, 'the same command asked for again is a new request');
    assert(revisit(existing, /** @type {any} */ (normalize({}, origin))) === null, 'with nothing to type, the pin is only shown');
  });

  // --- the pin --------------------------------------------------------------

  const pin = new TerminalPin();

  await test('a terminal pin needs a project, and the board may hold many', () => {
    assert(pin.canAdd(/** @type {any} */ ({ project: { path: '' } })) === 'No project', 'expected the reason');
    assert(pin.canAdd(/** @type {any} */ ({ project: { path: '/p' } })) === true, 'a project is all it needs');
    assert(pin.allowsMultiple && pin.retainsMount, 'many terminals, each kept mounted');
    assert(pin.normalizeConfig({ termId: '../x' }) === null, 'a config naming no terminal is refused');
  });

  /**
   * Mount the pin over stand-ins for the terminal tool and the terminals service.
   * @param {Record<string, unknown>} config - The pin's config.
   * @param {{failEnsures?: number}} [options] - How many `ensure`s fail first.
   * @returns {any} Its body, controller, and what it asked for.
   */
  function mount(config, { failEnsures = 0 } = {}) {
    let failsLeft = failEnsures;
    const body = document.createElement('div');
    body.style.cssText = 'width: 40rem; height: 20rem;';
    document.body.appendChild(body);
    const abort = new AbortController();
    /** @type {{operation: string, params: any, options: any}[]} */
    const calls = [];
    /** @type {any[]} */
    const writes = [];
    /** @type {any[]} */
    const opened = [];
    /** @type {any[]} */
    const streams = [];
    /** @type {number[]} */
    const fontSet = [];
    const font = { offset: 0, set: fontSet, listeners: /** @type {Set<() => void>} */ (new Set()) };
    const services = {
      ops: {
        client: async (/** @type {string} */ tool, /** @type {string} */ operation, /** @type {any} */ params, /** @type {any} */ options) => {
          assert(tool === 'terminal', `called ${tool}`);
          calls.push({ operation, params, options });
          if (operation === 'profiles') return { profiles: [{ id: '/bin/zsh', label: 'zsh', default: true }, { id: '/bin/bash', label: 'bash' }] };
          if (operation === 'ensure' && failsLeft > 0) {
            failsLeft--;
            throw new Error('Couldn\u2019t start the terminal: no shell');
          }
          if (operation === 'ensure') return { termId: params.termId, label: 'zsh', running: true };
          return {};
        },
      },
      terminals: {
        attach: (/** @type {string} */ termId, /** @type {any} */ handlers) => {
          const stream = { termId, handlers, input: /** @type {string[]} */ ([]), drawn: 0, closed: false, sizes: /** @type {number[][]} */ ([]) };
          streams.push(stream);
          return {
            input: (/** @type {string} */ d) => stream.input.push(d),
            resize: (/** @type {number} */ c, /** @type {number} */ r) => stream.sizes.push([c, r]),
            drawn: (/** @type {number} */ n) => { stream.drawn += n; },
            close: () => { stream.closed = true; },
          };
        },
        fontOffset: () => font.offset,
        setFontOffset: (/** @type {number} */ n) => {
          font.offset = n;
          font.set.push(n);
          for (const listener of font.listeners) listener();
        },
        onFontChange: (/** @type {() => void} */ listener) => {
          font.listeners.add(listener);
          return () => font.listeners.delete(listener);
        },
      },
      workspaces: { followed: () => 'ws1' },
      app: { openPin: async (/** @type {string} */ type, /** @type {any} */ cfg) => { opened.push({ type, cfg }); return true; } },
    };
    let actionsAsked = 0;
    let descriptionsAsked = 0;
    const controller = /** @type {any} */ (pin.mount(body, /** @type {any} */ ({
      pin: { id: 'pin_term', type: 'terminal', config },
      active: { project: { path: '/proj', displayName: 'proj' }, conversation: null, thread: null },
      services,
      signal: abort.signal,
      updateConfig: async (/** @type {any} */ next, /** @type {any} */ options) => { writes.push({ next, options }); },
      actionsChanged: () => { actionsAsked++; },
      descriptionChanged: () => { descriptionsAsked++; },
    })));
    return {
      body, controller, calls, writes, opened, streams, font,
      actionsAsked: () => actionsAsked,
      descriptionsAsked: () => descriptionsAsked,
      stream: () => streams[streams.length - 1],
      ensures: () => calls.filter((c) => c.operation === 'ensure'),
      failNext: () => { failsLeft++; },
      teardown: () => {
        controller.teardown?.();
        abort.abort();
        body.remove();
      },
    };
  }

  await test('an agent\u2019s command is handed to the server once, then dropped from the config', async () => {
    const m = mount({ termId: 'agentabc', cwd: '/proj/web', typeIn: { text: 'npm test', nonce: 'n1' } });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach to its terminal');
      const [ensure] = m.ensures();
      assert(ensure.params.termId === 'agentabc' && ensure.params.cwd === '/proj/web', `ensured ${JSON.stringify(ensure.params)}`);
      assert(ensure.params.typeIn?.nonce === 'n1', 'the command goes with the request');
      assert(ensure.options.workspace === 'ws1', `started in the followed workspace: ${ensure.options.workspace}`);
      await waitFor(() => m.writes.length > 0 || null, 'the config to be written down');
      const { next, options } = m.writes[0];
      assert(options?.inPlace, 'written in place, not as a new thing to show');
      assert(!('typeIn' in next) && next.typedNonce === 'n1' && next.label === 'zsh', `config now ${JSON.stringify(next)}`);
    } finally {
      m.teardown();
    }
    assert(m.stream().closed, 'teardown stops watching');
  });

  await test('what is drawn is acknowledged in UTF-8 bytes, history included', async () => {
    const m = mount({ termId: 'term1' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      const history = 'before ☃\r\n';
      const data = '€ now\r\n';
      m.stream().handlers.output({ termId: 'term1', reset: true, history, data, cols: 80, rows: 24 });
      const owed = utf8Length(history) + utf8Length(data);
      await waitFor(() => m.stream().drawn === owed || null, () => `${owed} bytes acknowledged (have ${m.stream().drawn})`);
      assert(owed === history.length + data.length + 4, 'the snowman and the euro are three bytes each');
    } finally {
      m.teardown();
    }
  });

  await test('an ended shell says so, and Enter starts a new one', async () => {
    const m = mount({ termId: 'term2' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      m.stream().handlers.exit({ termId: 'term2', exitCode: 3 });
      const banner = /** @type {HTMLElement} */ (m.body.querySelector('.terminal-pin__banner'));
      assert(!banner.classList.contains('hidden') && banner.textContent?.includes('3'), `banner: ${banner.textContent}`);
      const textarea = /** @type {HTMLTextAreaElement} */ (m.body.querySelector('textarea'));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
      await waitFor(() => m.ensures().some((/** @type {any} */ c) => c.params.restart) || null, 'a restart to be asked for');
      assert(m.stream().input.length === 0, `nothing typed into the ended shell: ${JSON.stringify(m.stream().input)}`);
    } finally {
      m.teardown();
    }
  });

  await test('a terminal the server does not have is started again', async () => {
    const m = mount({ termId: 'term3' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      m.stream().handlers.exit({ termId: 'term3', exitCode: 0, missing: true });
      await waitFor(() => (m.ensures().length === 2 && m.streams.length === 2) || null, 'it to be ensured and attached again');
      assert(m.streams[0].closed, 'the view of the terminal that went is closed');
    } finally {
      m.teardown();
    }
  });

  await test('Try again after a terminal failed to start shows the terminal it starts', async () => {
    const m = mount({ termId: 'term8' }, { failEnsures: 1 });
    try {
      const banner = /** @type {HTMLElement} */ (m.body.querySelector('.terminal-pin__banner'));
      await waitFor(() => (banner.classList.contains('terminal-pin__banner--error') && !banner.classList.contains('hidden')) || null,
        'the failure to be shown');
      assert(m.streams.length === 0, 'nothing to watch yet');
      /** @type {HTMLButtonElement} */ (banner.querySelector('button')).click();
      await waitFor(() => m.stream() || null, () => `the terminal to be watched once started (ensured ${m.ensures().length} times)`);
      await waitFor(() => (m.stream().sizes.length > 0) || null, 'the terminal to be told its size');
      assert(banner.classList.contains('hidden'), 'the failure is no longer shown');
    } finally {
      m.teardown();
    }
  });

  await test('a terminal that went and then failed to start is watched once Try again starts it', async () => {
    const m = mount({ termId: 'term9' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      // The pin's terminal went, and could not be started again.
      m.failNext();
      m.stream().handlers.exit({ termId: 'term9', exitCode: 0, missing: true });
      const banner = /** @type {HTMLElement} */ (m.body.querySelector('.terminal-pin__banner'));
      await waitFor(() => (banner.classList.contains('terminal-pin__banner--error') && !banner.classList.contains('hidden')) || null,
        'the failure to be shown');
      /** @type {HTMLButtonElement} */ (banner.querySelector('button')).click();
      await waitFor(() => (m.streams.length === 2 && !m.stream().closed) || null, 'the started terminal to be watched again');
    } finally {
      m.teardown();
    }
  });

  await test('New is a menu of one terminal per shell, each opened in the same workspace', async () => {
    const m = mount({ termId: 'term4', profile: '/bin/zsh' });
    try {
      await waitFor(() => m.actionsAsked() > 0 || null, 'the shells to be listed');
      const fresh = m.controller.getActions().find((/** @type {any} */ a) => a.id === 'new');
      assert(fresh?.primary, `New is shown: ${JSON.stringify(fresh)}`);
      assert(typeof fresh.run !== 'function', 'New does nothing on its own: it only opens its menu');
      assert(fresh.menu.map((/** @type {any} */ a) => a.id).join(',') === 'new:/bin/zsh,new:/bin/bash',
        `one choice per shell: ${fresh.menu.map((/** @type {any} */ a) => a.id)}`);
      const [zsh, bash] = fresh.menu;
      await zsh.run();
      await bash.run();
      const [same, other] = m.opened;
      assert(same.type === 'terminal' && same.cfg.profile === '/bin/zsh', `the zsh choice opened ${JSON.stringify(same.cfg)}`);
      assert(other.cfg.profile === '/bin/bash' && other.cfg.workspace === 'ws1', `the bash choice opened ${JSON.stringify(other.cfg)}`);
      assert(/^term[0-9a-f]{24}$/.test(other.cfg.termId) && other.cfg.termId !== 'term4' && other.cfg.termId !== same.cfg.termId, 'each a terminal of its own');
    } finally {
      m.teardown();
    }
  });

  await test('the text size is −, 100% and + buttons, and the − and + say the size', async () => {
    const m = mount({ termId: 'term7' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      const find = (/** @type {string} */ id) => m.controller.getActions().find((/** @type {any} */ a) => a.id === id);
      const smaller = find('smaller');
      const larger = find('larger');
      assert(smaller?.icon === 'text-smaller' && larger?.icon === 'text-larger',
        `drawn as glyphs: ${smaller?.icon}/${larger?.icon}`);
      assert(smaller.shortcut && larger.shortcut, 'with the keys that do the same');
      const before = Number(/(\d+)/.exec(larger.title || '')?.[1]);
      assert(before > 0 && smaller.title.includes(String(before)), `the tooltips say the size: "${smaller.title}" / "${larger.title}"`);
      const ids = m.controller.getActions().map((/** @type {any} */ a) => a.id);
      assert(ids.indexOf('smaller') + 1 === ids.indexOf('reset-size') && ids.indexOf('reset-size') + 1 === ids.indexOf('larger'),
        `100% sits between − and +: ${ids}`);
      const reset = find('reset-size');
      assert(reset.primary && /^100\s?%$/.test(reset.label.replace(/\u00a0|\u202f/g, ' ')) && reset.shortcut,
        `a button of its own, saying 100%, with its keys: ${JSON.stringify(reset)}`);
      assert(reset.disabled, 'dimmed while the text is already at 100%');
      assert(!ids.includes('actual-size'), `no "Actual size" in the menu: ${ids}`);
      larger.run();
      assert(find('larger').title.includes(String(before + 1)), `and follow it: "${find('larger').title}"`);
      assert(!find('reset-size').disabled, 'offered once the size moved');
      find('reset-size').run();
      assert(m.font.offset === 0 && find('reset-size').disabled, `and puts it back: offset ${m.font.offset}`);
    } finally {
      m.teardown();
    }
  });

  await test('the toolbar says where the shell is, or that it ended, and offers Restart then', async () => {
    const m = mount({ termId: 'term6' });
    try {
      await waitFor(() => m.stream() || null, 'the pin to attach');
      m.stream().handlers.output({ termId: 'term6', reset: true, data: '$ ', cols: 80, rows: 24, cwd: '/srv/app' });
      assert(m.controller.describe().subtitle === '/srv/app', `after the replay: ${JSON.stringify(m.controller.describe())}`);
      const told = m.descriptionsAsked();
      m.stream().handlers.status({ termId: 'term6', cwd: '/srv/app/web' });
      assert(m.controller.describe().subtitle === '/srv/app/web' && m.descriptionsAsked() > told, 'a move is shown at once');
      const copy = m.controller.getActions().find((/** @type {any} */ a) => a.id === 'copy-cwd');
      assert(copy && !copy.disabled, 'the directory can be copied');

      assert(!m.controller.getActions().some((/** @type {any} */ a) => a.id === 'restart-ended'), 'no Restart while the shell runs');
      m.stream().handlers.exit({ termId: 'term6', exitCode: 2 });
      assert(m.controller.describe().subtitle === 'Exited with code 2', `once ended: ${JSON.stringify(m.controller.describe())}`);
      assert(m.controller.getActions().find((/** @type {any} */ a) => a.id === 'restart-ended')?.primary, 'Restart is shown once it ends');
    } finally {
      m.teardown();
    }
  });

  await test('the text size follows the zoom and this machine\u2019s offset, and the size keys step it', async () => {
    const m = mount({ termId: 'term5' });
    const root = document.documentElement;
    const rootSize = root.style.fontSize;
    /** @type {string[]} */
    const reachedPage = [];
    const onPage = (/** @type {Event} */ e) => { reachedPage.push(e.type); };
    document.addEventListener('keydown', onPage);
    window.addEventListener('juggler:zoom-in', onPage);
    try {
      await waitFor(() => (m.stream()?.sizes.length ? m.stream() : null), 'the pin to size its terminal');
      const cols = () => m.stream().sizes.at(-1)[0];
      const plain = cols();
      const textarea = /** @type {HTMLTextAreaElement} */ (m.body.querySelector('textarea'));
      const key = (/** @type {string} */ k, /** @type {string} */ code) => {
        const e = new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true, metaKey: isMac(), ctrlKey: !isMac() });
        textarea.dispatchEvent(e);
        return e;
      };

      for (let i = 0; i < 4; i++) assert(key('=', 'Equal').defaultPrevented, 'the key is kept from the page');
      assert(JSON.stringify(m.font.set) === '[1,2,3,4]', `stepped to ${JSON.stringify(m.font.set)}`);
      assert(cols() < plain, `larger text fits fewer columns: ${cols()} of ${plain}`);
      assert(reachedPage.length === 0, `the window's zoom never heard the key: ${reachedPage}`);
      key('0', 'Digit0');
      assert(m.font.offset === 0 && cols() === plain, `back to the app's size: offset ${m.font.offset}, ${cols()} of ${plain}`);
      assert(m.stream().input.length === 0, `nothing typed into the shell: ${JSON.stringify(m.stream().input)}`);

      // The window's zoom changes the size it starts from.
      root.style.fontSize = '150%';
      for (const listener of m.font.listeners) listener();
      assert(cols() < plain, `zoomed in, it fits fewer columns: ${cols()} of ${plain}`);
      root.style.fontSize = rootSize;
      for (const listener of m.font.listeners) listener();
      assert(cols() === plain, `zoomed back: ${cols()} of ${plain}`);

      // The menu's Zoom In sizes the terminal's text while it has the keys.
      textarea.focus();
      window.dispatchEvent(new CustomEvent('juggler:zoom-in'));
      assert(m.font.offset === 1 && !reachedPage.includes('juggler:zoom-in'), `the menu stepped it to ${m.font.offset}, page heard ${reachedPage}`);
      textarea.blur();
      window.dispatchEvent(new CustomEvent('juggler:zoom-in'));
      assert(m.font.offset === 1 && reachedPage.includes('juggler:zoom-in'), 'without the keys, the menu zooms the window');
    } finally {
      root.style.fontSize = rootSize;
      document.removeEventListener('keydown', onPage);
      window.removeEventListener('juggler:zoom-in', onPage);
      m.teardown();
    }
    assert(m.font.listeners.size === 0, 'teardown stops listening for the size');
  });

  return { passed, failed, errors };
}
