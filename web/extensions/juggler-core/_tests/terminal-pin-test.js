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

import TerminalPin, { __setShellSettingForTests } from '../pins/terminal-pin.js';
import descriptor from '../pins/terminal-pin.meta.js';
import { __setXtermImportForTests, fittedFontSize, loadXterm, terminalOptions, themeFrom, utf8Length } from '../lib/terminal-xterm.js';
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

  // The Default shell setting, kept here rather than in the user's settings.
  /** @type {Record<string, any>} */
  const settings = {};
  /** @type {any[]} */
  const settingWrites = [];
  const restoreShellSetting = __setShellSettingForTests({
    get: async ({ extId }) => {
      assert(extId === '@juggler/core', `read the settings of ${extId}`);
      return { ...settings };
    },
    set: async (params) => {
      settingWrites.push(params);
      Object.assign(settings, params.values);
      return { ...settings };
    },
  });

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
   * @param {{failEnsures?: number, conptyBuild?: number}} [options] - How many
   *   `ensure`s fail first, and the Windows build whose ConPTY the shell is on.
   * @returns {any} Its body, controller, and what it asked for.
   */
  function mount(config, { failEnsures = 0, conptyBuild = 0 } = {}) {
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
          if (operation === 'ensure') return { termId: params.termId, label: 'zsh', running: true, ...(conptyBuild ? { conptyBuild } : {}) };
          return {};
        },
      },
      terminals: {
        attach: (/** @type {string} */ termId, /** @type {any} */ handlers) => {
          // sizes: each box reported, as [cols, rows, claimed].
          const stream = { termId, handlers, input: /** @type {string[]} */ ([]), drawn: 0, closed: false, sizes: /** @type {[number, number, boolean][]} */ ([]) };
          streams.push(stream);
          return {
            input: (/** @type {string} */ d) => stream.input.push(d),
            report: (/** @type {number} */ c, /** @type {number} */ r, /** @type {{claim?: boolean}} */ o) => stream.sizes.push([c, r, !!o?.claim]),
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
      /**
       * The stream, once the pin watches its terminal; a pin that failed to
       * start says why at once rather than leave the wait to run out.
       * @returns {any} The stream, or undefined while it is still starting.
       */
      attached: () => {
        const banner = /** @type {HTMLElement|null} */ (body.querySelector('.terminal-pin__banner--error:not(.hidden)'));
        if (!streams.length && banner) throw new Error(`the pin failed to start: ${banner.textContent?.trim()}`);
        return streams[streams.length - 1];
      },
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
      await waitFor(() => m.attached() || null, 'the pin to attach to its terminal');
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
      await waitFor(() => m.attached() || null, 'the pin to attach');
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

  /**
   * The answer the terminal types back to a cursor-position query: where its
   * cursor is, which shows the size it is drawing at.
   * @param {any} m - The mounted pin.
   * @param {string} termId - Its terminal.
   * @param {string} data - Output that moves the cursor, then asks.
   * @returns {Promise<string>} The answer.
   */
  async function cursorAfter(m, termId, data) {
    const before = m.stream().input.length;
    m.stream().handlers.output({ termId, data });
    await waitFor(() => m.stream().input.length > before || null, () => `an answer to ${JSON.stringify(data)}`);
    return m.stream().input.slice(before).join('');
  }

  await test('a replay is drawn at the size it was printed at, and its queries are not answered again', async () => {
    const m = mount({ termId: 'term10' });
    try {
      await waitFor(() => m.stream()?.sizes.length ? m.stream() : null, 'the pin to report its box');
      const box = m.stream().sizes.at(-1);
      assert(box[0] > 30, `the box fits more than the replay's columns: ${JSON.stringify(box)}`);
      // Printed on a 20-column terminal: a move to column 25 stops at 20. And
      // a cursor query its viewer answered then, which is not to be again.
      const data = '\x1b[6n\x1b[1;25H';
      m.stream().handlers.output({ termId: 'term10', reset: true, data, cols: 20, rows: 5 });
      await waitFor(() => m.stream().drawn === data.length || null, 'the replay to be drawn');
      const answer = await cursorAfter(m, 'term10', '\x1b[6n');
      assert(answer === '\x1b[1;20R', `only the live query is answered, from column 20: ${JSON.stringify(answer)}`);
      assert(m.stream().sizes.length === 1, `a replay is no box to report: ${JSON.stringify(m.stream().sizes)}`);
    } finally {
      m.teardown();
    }
  });

  await test('the terminal draws at the size the server says, from where it says it, whatever its box', async () => {
    const m = mount({ termId: 'term11' });
    // What the box is measured from, for a failure to name: the root size moves
    // with zoom (body and text alike), the face's status with a font landing.
    const measuredFrom = () => JSON.stringify({
      root: getComputedStyle(document.documentElement).fontSize,
      mono: [...document.fonts].filter((f) => f.family.includes('JetBrains')).map((f) => `${f.weight} ${f.status}`),
    });
    try {
      await waitFor(() => m.stream()?.sizes.length ? m.stream() : null, 'the pin to report its box');
      const box = m.stream().sizes.at(-1);
      const atMount = measuredFrom();
      m.stream().handlers.output({ termId: 'term11', reset: true, data: 'x', cols: 20, rows: 5 });
      await waitFor(() => m.stream().drawn === 1 || null, 'the replay to be drawn');
      // Printed at 20 columns, a move to column 50 stops at 20; the size then
      // grows, and the cursor stays where the move left it.
      const h = m.stream().handlers;
      h.output({ termId: 'term11', data: '\x1b[1;50H' });
      h.size({ termId: 'term11', cols: 120, rows: 30 });
      const inOrder = await cursorAfter(m, 'term11', '\x1b[6n');
      assert(inOrder === '\x1b[1;20R', `the move is drawn at the size it was printed at: ${JSON.stringify(inOrder)}`);
      // At 120 columns — wider than the box — column 100 is there to move to.
      assert(box[0] < 100, `the box is narrower than the move: ${JSON.stringify(box)}`);
      const wide = await cursorAfter(m, 'term11', '\x1b[1;100H\x1b[6n');
      assert(wide === '\x1b[1;100R', `drawn at the server's 120 columns: ${JSON.stringify(wide)}`);
      assert(m.stream().sizes.length === 1, `being told a size reports no box: ${JSON.stringify(m.stream().sizes)}`);
      // Drawn smaller to fit, it still measures its box at the text asked for,
      // so claiming the terminal never asks for more than the box holds.
      m.controller.show();
      const claimed = m.stream().sizes.at(-1);
      assert(claimed[2] && claimed[0] === box[0] && claimed[1] === box[1],
        `claimed at its own box: ${JSON.stringify(m.stream().sizes)}; measured at mount from ${atMount}, at show from ${measuredFrom()}`);
    } finally {
      m.teardown();
    }
  });

  await test('a box is reported as it changes, and claimed when the terminal is turned to', async () => {
    const m = mount({ termId: 'term12' });
    try {
      await waitFor(() => m.stream()?.sizes.length ? m.stream() : null, 'the pin to report its box');
      assert(m.stream().sizes.every((/** @type {any[]} */ s) => !s[2]), `mounting claims nothing: ${JSON.stringify(m.stream().sizes)}`);
      const textarea = /** @type {HTMLTextAreaElement} */ (m.body.querySelector('textarea'));
      textarea.dispatchEvent(new window.FocusEvent('focus'));
      assert(m.stream().sizes.at(-1)[2] === true, `focus claims: ${JSON.stringify(m.stream().sizes)}`);
      m.font.offset = 3;
      for (const listener of m.font.listeners) listener();
      const grown = m.stream().sizes.at(-1);
      assert(grown[2] === false && grown[0] < m.stream().sizes[0][0], `larger text is a smaller box, not claimed: ${JSON.stringify(m.stream().sizes)}`);
      m.controller.show();
      assert(m.stream().sizes.at(-1)[2] === true, `being shown claims: ${JSON.stringify(m.stream().sizes)}`);
    } finally {
      m.teardown();
    }
  });

  await test('the theme is read without a canvas, and a canvas that cannot be read costs a colour, not the terminal', () => {
    // WebKit can refuse to read a canvas back (InvalidStateError, seen on a
    // saturated macOS runner, every time). A throw out of themeFrom would leave
    // every Terminal pin in the window unable to start; and the theme's own
    // colours, written as hex, need no canvas at all.
    const el = document.createElement('div');
    el.style.cssText = '--bg-primary: #0a141e; --text-primary: hsl(0 100% 50%); --accent-blue: color-mix(in oklch, red 40%, blue);';
    document.body.appendChild(el);
    const proto = Object.getPrototypeOf(document.createElement('canvas').getContext('2d'));
    const real = proto.getImageData;
    proto.getImageData = /** @type {any} */ (() => {
      throw new DOMException('The object is in an invalid state.', 'InvalidStateError');
    });
    try {
      /** @type {any} */
      let theme;
      try {
        theme = themeFrom(el);
      } catch (/** @type {any} */ e) {
        assert(false, `an unreadable canvas threw out of themeFrom: ${e.message}`);
      }
      assert(theme.background === 'rgba(10, 20, 30, 1)', `a hex colour is read without a canvas: ${JSON.stringify(theme)}`);
      assert(theme.foreground === 'rgba(255, 0, 0, 1)', `an hsl() colour is read without a canvas: ${JSON.stringify(theme)}`);
    } finally {
      proto.getImageData = real;
      el.remove();
    }
  });

  await test('xterm.js that failed to load is fetched again, not taken from the failure', async () => {
    // A browser may keep a module's failed fetch for the page's life (WebKit
    // before 27.3, Chromium before 156), so importing the same address again
    // fails without asking: one dropped request would leave every Terminal
    // pin in the window dead until it reloads.
    /** @type {string[]} */
    const asked = [];
    let fail = true;
    const restore = __setXtermImportForTests(async (url) => {
      asked.push(url);
      if (fail || asked.filter((u) => u === url).length > 1) throw new TypeError(`Importing a module script failed: ${url}`);
      return { Terminal: 'T', FitAddon: 'F', Unicode11Addon: 'U', WebLinksAddon: 'W' };
    });
    try {
      let failed = false;
      await loadXterm().catch(() => { failed = true; });
      assert(failed, 'the first load should fail');
      fail = false;
      const firstTry = asked.splice(0);
      const loaded = await loadXterm().catch((/** @type {Error} */ e) => e);
      assert(!(loaded instanceof Error), `the next pin's load should work once the server answers, got ${loaded}`);
      assert(asked.length === 4 && asked.every((url) => !firstTry.includes(url)),
        `each module should be fetched from an address it never failed at: first ${JSON.stringify(firstTry)}, then ${JSON.stringify(asked)}`);
    } finally {
      restore();
    }
  });

  await test('a new shell clearing the screen keeps what was restored above it, to scroll back to', async () => {
    const { Terminal } = await loadXterm();
    const term = new Terminal({ ...terminalOptions({ mac: false }), cols: 40, rows: 10 });
    const written = (/** @type {string} */ s) => new Promise((resolve) => { term.write(s, resolve); });
    try {
      await written('old line one\r\nold line two\r\n-- restored --\r\n');
      // What a shell started on Windows' ConPTY prints first.
      await written('\x1b[?25l\x1b[2J\x1b[m\x1b[H$ ');
      const buffer = term.buffer.active;
      /** @type {string[]} */
      const lines = [];
      for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
      const kept = ['old line one', 'old line two', '-- restored --'].filter((line) => lines.includes(line));
      assert(kept.length === 3, `the restored lines are kept: ${JSON.stringify(lines)}`);
      const prompt = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true);
      assert(prompt === '$ ' || prompt === '$', `the new prompt is on a screen of its own: ${JSON.stringify(prompt)}`);
    } finally {
      term.dispose();
    }
  });

  await test('a restored history\u2019s divider takes one row, and a ConPTY\u2019s terminal grows as a ConPTY does', async () => {
    const m = mount({ termId: 'term13' }, { conptyBuild: 26100 });
    try {
      await waitFor(() => m.attached() || null, 'the pin to attach');
      const h = m.stream().handlers;
      // Ten columns: the divider's words are far wider, and still take one
      // row. The server puts the shell's prompt on the row below it, row 3.
      h.output({ termId: 'term13', reset: true, history: 'old\r\n', divider: true, data: '\r\n$ ', cols: 10, rows: 4 });
      const placed = await cursorAfter(m, 'term13', '\x1b[6n');
      assert(placed === '\x1b[3;3R', `the prompt is on the row below the divider: ${JSON.stringify(placed)}`);
      // Shrunk, the top row goes into what scrolls back; grown again, a
      // ConPTY takes nothing back from it, and neither does its terminal.
      h.output({ termId: 'term13', data: '\r\nx\r\n$ ' });
      h.size({ termId: 'term13', cols: 10, rows: 3 });
      h.size({ termId: 'term13', cols: 10, rows: 6 });
      const grown = await cursorAfter(m, 'term13', '\x1b[6n');
      assert(grown === '\x1b[3;3R', `the prompt stays on row 3 as a ConPTY's does: ${JSON.stringify(grown)}`);
    } finally {
      m.teardown();
    }
  });

  await test('Clear clears the terminal on the server too, which keeps it for every view and a restart', async () => {
    const m = mount({ termId: 'term14' });
    try {
      await waitFor(() => m.attached() || null, 'the pin to attach');
      const clear = m.controller.getActions().find((/** @type {any} */ a) => a.id === 'clear');
      clear.run();
      const asked = m.calls.filter((/** @type {any} */ c) => c.operation === 'clear');
      assert(asked.length === 1 && asked[0].params.termId === 'term14', `asked ${JSON.stringify(asked)}`);
    } finally {
      m.teardown();
    }
  });

  await test('a grid larger than the box is drawn smaller, down to the smallest text', () => {
    assert(fittedFontSize(13, { cols: 80, rows: 24 }, { cols: 80, rows: 24 }, 6) === 13, 'the same size is drawn as asked');
    assert(fittedFontSize(13, { cols: 120, rows: 40 }, { cols: 80, rows: 24 }, 6) === 13, 'a larger box is not drawn larger');
    assert(fittedFontSize(13, { cols: 80, rows: 24 }, { cols: 160, rows: 24 }, 6) === 6, `half the columns: ${fittedFontSize(13, { cols: 80, rows: 24 }, { cols: 160, rows: 24 }, 6)}`);
    assert(fittedFontSize(16, { cols: 100, rows: 30 }, { cols: 100, rows: 40 }, 6) === 12, 'by rows too, rounded down');
    assert(fittedFontSize(13, { cols: 40, rows: 20 }, { cols: 200, rows: 60 }, 6) === 6, 'never below the smallest');
    assert(fittedFontSize(13, null, { cols: 200, rows: 60 }, 6) === 13, 'with no box yet, as asked');
  });

  await test('an ended shell says so, and Enter starts a new one', async () => {
    const m = mount({ termId: 'term2' });
    try {
      await waitFor(() => m.attached() || null, 'the pin to attach');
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
      await waitFor(() => m.attached() || null, 'the pin to attach');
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
      await waitFor(() => m.attached() || null, 'the pin to attach');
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
      assert(fresh.menu.filter((/** @type {any} */ a) => !a.group).map((/** @type {any} */ a) => a.id).join(',') === 'new:/bin/zsh,new:/bin/bash',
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

  await test('New also chooses the default shell, ticking the one in effect and saving the setting', async () => {
    for (const key of Object.keys(settings)) delete settings[key];
    settingWrites.length = 0;
    const m = mount({ termId: 'term13', profile: '/bin/zsh' });
    const other = mount({ termId: 'term14', profile: '/bin/zsh' });
    try {
      await waitFor(() => (m.actionsAsked() > 0 && other.actionsAsked() > 0) || null, 'the shells to be listed');
      const defaults = () => m.controller.getActions().find((/** @type {any} */ a) => a.id === 'new')
        .menu.filter((/** @type {any} */ a) => a.group);
      const listed = defaults();
      assert(listed.map((/** @type {any} */ a) => `${a.label}:${a.checked}`).join(',') === 'zsh:true,bash:false',
        `with none chosen, the server's default is ticked: ${JSON.stringify(listed)}`);
      assert(listed.every((/** @type {any} */ a) => a.group === 'Default shell'), 'under one caption');
      const told = other.actionsAsked();
      await listed[1].run();
      assert(settingWrites.length === 1 && settingWrites[0].extId === '@juggler/core' && settingWrites[0].scope === 'global'
        && settingWrites[0].values.defaultShell === '/bin/bash', `saved as the setting: ${JSON.stringify(settingWrites)}`);
      assert(defaults().map((/** @type {any} */ a) => a.checked).join(',') === 'false,true', 'the tick moves');
      assert(other.actionsAsked() > told, 'every terminal\u2019s menu is told');
    } finally {
      m.teardown();
      other.teardown();
    }
  });

  await test('a terminal that names no shell starts the default shell chosen, and one that names a shell starts that', async () => {
    for (const key of Object.keys(settings)) delete settings[key];
    settings.defaultShell = '/bin/bash';
    const m = mount({ termId: 'term15' });
    const named = mount({ termId: 'term16', profile: '/bin/zsh' });
    try {
      await waitFor(() => (m.ensures().length && named.ensures().length) || null, 'both terminals to be started');
      assert(m.ensures()[0].params.profile === '/bin/bash', `started ${JSON.stringify(m.ensures()[0].params.profile)}`);
      assert(named.ensures()[0].params.profile === '/bin/zsh', `the named shell: ${JSON.stringify(named.ensures()[0].params.profile)}`);
    } finally {
      m.teardown();
      named.teardown();
      delete settings.defaultShell;
    }
  });

  await test('the settings page lists the shells this computer has for Default shell', async () => {
    const choices = await TerminalPin.settingChoices({
      client: async (/** @type {string} */ tool, /** @type {string} */ operation) => {
        assert(tool === 'terminal' && operation === 'profiles', `asked ${tool} ${operation}`);
        return { profiles: [{ id: 'pwsh', label: 'PowerShell', default: true }, { id: 'wsl:Ubuntu', label: 'Ubuntu (WSL)' }] };
      },
    });
    assert(JSON.stringify(choices) === JSON.stringify({ defaultShell: [{ value: 'pwsh', label: 'PowerShell' }, { value: 'wsl:Ubuntu', label: 'Ubuntu (WSL)' }] }),
      `choices: ${JSON.stringify(choices)}`);
  });

  await test('the text size is −, 100% and + buttons, and the − and + say the size', async () => {
    const m = mount({ termId: 'term7' });
    try {
      await waitFor(() => m.attached() || null, 'the pin to attach');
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
      await waitFor(() => m.attached() || null, 'the pin to attach');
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
      // Dispatched as the menu does (menuEventJS, cmd/juggler-app/menu.go);
      // the page's listener was added before the pin's, as the app's is at boot.
      const menuZoomIn = () => document.dispatchEvent(new CustomEvent('juggler:zoom-in', { bubbles: true }));
      textarea.focus();
      menuZoomIn();
      assert(m.font.offset === 1 && !reachedPage.includes('juggler:zoom-in'), `the menu stepped it to ${m.font.offset}, page heard ${reachedPage}`);
      textarea.blur();
      menuZoomIn();
      assert(m.font.offset === 1 && reachedPage.includes('juggler:zoom-in'), 'without the keys, the menu zooms the window');
    } finally {
      root.style.fontSize = rootSize;
      document.removeEventListener('keydown', onPage);
      window.removeEventListener('juggler:zoom-in', onPage);
      m.teardown();
    }
    assert(m.font.listeners.size === 0, 'teardown stops listening for the size');
  });

  // Each test catches its own failure, so this is always reached.
  restoreShellSetting();

  return { passed, failed, errors };
}
