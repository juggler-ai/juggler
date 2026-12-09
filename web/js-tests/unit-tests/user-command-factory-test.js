//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * User-command factory tests.
 *
 * `user-command-factory.js` turns a declarative command definition (parsed from
 * a `.juggler/commands/*.md` file) into a runnable CommandType subclass. This
 * covers the two pure pieces — placeholder expansion and MANIFEST synthesis —
 * plus the per-run-mode behaviour of `execute()` against a minimal fake thread,
 * and the invocation grammar upstream of them (`parseInvocation`), since the
 * text a template expands against is only as faithful as that split.
 * @module unit-tests/user-command-factory-test
 */

import { expandTemplate, makeUserCommandClass, commandModelResolver } from '../../js/plugins/user-command-factory.js';
import { parseInvocation } from '../../js/services/slash-command-handler.js';
import providersCache from '../../js/services/providers-cache.js';
import { resolveUserModel } from '../../js/services/ops-api.js';
import { registerUiPort } from '../../js/services/ui-port.js';
import { assert } from '../utilities/test-helpers.js';
import { underPseudoLocale } from '../utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run user-command factory tests.
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>|void} fn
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

  // ---- parseInvocation ----

  await test('parseInvocation splits the name from its argument text', () => {
    const p = parseInvocation('/deploy app prod');
    assert(p.name === 'deploy', `name=${p.name}`);
    assert(p.rest === 'app prod', `rest=${p.rest}`);
    assert(p.args.join('|') === 'app|prod', `args=${p.args.join('|')}`);
  });

  // The whole point: a task description typed across several lines must reach
  // the template as it was written, not flattened to one line.
  await test('parseInvocation keeps a multi-line argument verbatim', () => {
    const body = 'Do the thing.\n\n## Steps\n\n* one\n* two';
    const p = parseInvocation(`/plan ${body}`);
    assert(p.name === 'plan', `name=${p.name}`);
    assert(p.rest === body, `rest=${JSON.stringify(p.rest)}`);
  });

  await test('parseInvocation treats a newline as the name separator', () => {
    const p = parseInvocation('/plan\nline one\nline two');
    assert(p.name === 'plan', `name=${p.name}`);
    assert(p.rest === 'line one\nline two', `rest=${JSON.stringify(p.rest)}`);
  });

  await test('parseInvocation on a bare command yields no arguments', () => {
    const p = parseInvocation('/clear');
    assert(p.name === 'clear', `name=${p.name}`);
    assert(p.rest === '' && p.args.length === 0, 'no args');
  });

  // ---- expandTemplate ----

  await test('positional $1..$9 expand from args', () => {
    assert(expandTemplate('Deploy $1 to $2', ['app', 'prod']) === 'Deploy app to prod', 'positional');
  });

  await test('$ARGUMENTS is the argument text as typed', () => {
    const rest = 'first line\n\n```\ncode\n```';
    assert(expandTemplate('Note: $ARGUMENTS', rest.split(/\s+/), rest) === `Note: ${rest}`, 'verbatim arguments');
  });

  await test('$ARGUMENTS falls back to joining args when no text is supplied', () => {
    assert(expandTemplate('Note: $ARGUMENTS', ['a', 'b', 'c']) === 'Note: a b c', 'arguments join');
  });

  await test('unfilled placeholders expand to empty string', () => {
    assert(expandTemplate('x=$1 y=$2', ['only']) === 'x=only y=', 'missing arg empty');
    assert(expandTemplate('$ARGUMENTS', []) === '', 'empty arguments');
  });

  await test('$$ is a literal dollar (escape)', () => {
    assert(expandTemplate('cost is $$5', []) === 'cost is $5', 'escaped dollar');
    assert(expandTemplate('$$1', ['x']) === '$1', '$$1 is literal $1, not the first arg');
  });

  await test('$10 is $1 followed by a literal 0 (single-digit placeholders)', () => {
    assert(expandTemplate('$10', ['A']) === 'A0', '$10 => arg1 + "0"');
  });

  await test('$0 is left literal (only $1..$9 are placeholders)', () => {
    assert(expandTemplate('$0', ['A']) === '$0', '$0 untouched');
  });

  await test('expandTemplate tolerates non-array args', () => {
    assert(expandTemplate('$1', /** @type {any} */ (null)) === '', 'null args => empty');
  });

  // ---- MANIFEST synthesis ----

  await test('makeUserCommandClass synthesises a valid MANIFEST', () => {
    const Cls = makeUserCommandClass({
      name: 'review-pr',
      scope: 'project',
      path: '/x/.juggler/commands/review-pr.md',
      frontmatter: { description: 'Review a PR', argsHint: '<n>', run: 'subthread', icon: 'icon-eye' },
      body: 'Review $1',
    });
    const m = /** @type {any} */ (Cls).MANIFEST;
    assert(m.id === 'review-pr', `id=${m.id}`);
    assert(m.name === 'Review Pr', `name=${m.name}`);
    assert(m.description === 'Review a PR', `description=${m.description}`);
    assert(m.icon === 'icon-eye', `icon=${m.icon}`);
    assert(m.userDefined === true, 'userDefined flag');
    assert(m.scope === 'project', `scope=${m.scope}`);
    assert(m.argsHint === '<n>', `argsHint=${m.argsHint}`);
    assert(m.runMode === 'subthread', `runMode=${m.runMode}`);
    assert(m.mutatesConversation === false, 'not mutatesConversation');
  });

  await test('MANIFEST defaults: send mode + fallback icon', () => {
    const Cls = makeUserCommandClass({
      name: 'standup', scope: 'user', path: '/x', frontmatter: { description: 'd' }, body: 'b',
    });
    const m = /** @type {any} */ (Cls).MANIFEST;
    assert(m.runMode === 'send', `runMode=${m.runMode}`);
    assert(m.icon === 'icon-slash', `icon=${m.icon}`);
  });

  // ---- execute() per run mode ----

  await test('draft mode returns a setDraft side effect with the expanded text', async () => {
    const Cls = makeUserCommandClass({
      name: 'draft-it', scope: 'user', path: '/x',
      frontmatter: { description: 'd', run: 'draft' }, body: 'Hello $1',
    });
    const cmd = new Cls({ messageThread: { conversation: {}, threadItemId: null } });
    const res = await cmd.execute(['world']);
    assert(res.handled === true, 'handled');
    assert(Array.isArray(res.sideEffects) && res.sideEffects.length === 1, 'one side effect');
    assert(res.sideEffects[0].type === 'setDraft', `type=${res.sideEffects[0].type}`);
    assert(res.sideEffects[0].data.text === 'Hello world', `text=${res.sideEffects[0].data.text}`);
  });

  await test('send mode dispatches the expanded prompt via sendMessage', async () => {
    /** @type {any} */
    let sent = null;
    const fakeThread = {
      threadItemId: 'thr-1',
      conversation: { sendMessage: (/** @type {any} */ text, /** @type {any} */ tid, /** @type {any} */ mt, /** @type {any} */ opts) => { sent = { text, tid, mt, opts }; return Promise.resolve(null); } },
    };
    const Cls = makeUserCommandClass({
      name: 'send-it', scope: 'user', path: '/x',
      frontmatter: { description: 'd', run: 'send' }, body: 'Do $1 now',
    });
    const cmd = new Cls({ messageThread: fakeThread });
    const res = await cmd.execute(['it']);
    assert(res.handled === true, 'handled');
    assert(sent && sent.text === 'Do it now', `sent text=${sent && sent.text}`);
    assert(sent.tid === 'thr-1', `threadItemId forwarded=${sent && sent.tid}`);
    const sc = sent.opts?.slashCommand;
    assert(sc?.name === 'send-it' && sc?.args === 'it', `slashCommand=${JSON.stringify(sc)}`);
  });

  await test('subthread mode calls runInThread with goal, prompt, and strategy override', async () => {
    /** @type {any} */
    let call = null;
    const fakeThread = {
      runInThread: (/** @type {any} */ opts) => { call = opts; return Promise.resolve({ threadItemId: 't', result: 'r' }); },
    };
    const Cls = makeUserCommandClass({
      name: 'review', scope: 'project', path: '/x',
      frontmatter: { description: 'd', run: 'subthread', strategy: 'read-only', goal: 'PR review' },
      body: 'Review $1',
    });
    const cmd = new Cls({ messageThread: fakeThread });
    const res = await cmd.execute(['42']);
    assert(res.handled === true, 'handled');
    assert(call && call.goal === 'PR review', `goal=${call && call.goal}`);
    assert(call.prompt === 'Review 42', `prompt=${call.prompt}`);
    assert(call.strategyId === 'read-only', `strategyId=${call.strategyId}`);
    assert(call.slashCommand?.name === 'review' && call.slashCommand?.args === '42', `slashCommand=${JSON.stringify(call.slashCommand)}`);
  });

  await test('subthread mode carries a multi-line argument into the prompt', async () => {
    /** @type {any} */
    let call = null;
    const fakeThread = {
      runInThread: (/** @type {any} */ opts) => { call = opts; return Promise.resolve({ threadItemId: 't', result: 'r' }); },
    };
    const Cls = makeUserCommandClass({
      name: 'plan', scope: 'project', path: '/x',
      frontmatter: { description: 'd', run: 'subthread' },
      body: 'Plan this:\n$ARGUMENTS',
    });
    const rest = '## Task\n\n* one\n* two';
    await new Cls({ messageThread: fakeThread }).execute(rest.split(/\s+/), rest);
    assert(call.prompt === `Plan this:\n${rest}`, `prompt=${JSON.stringify(call?.prompt)}`);
  });

  // ---- model override resolution ----

  // Two providers advertising the SAME model id is the case a bare id cannot
  // decide, so it is the shape the fixture uses throughout.
  const FAKE_PROVIDERS = [
    { name: 'openai', modelsWithContext: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }] },
    { name: 'azure', modelsWithContext: [{ id: 'gpt-5' }] },
  ];

  /**
   * Run `fn` with the providers cache standing in for a live one.
   * @param {() => Promise<void>} fn
   * @returns {Promise<void>}
   */
  async function withProviders(fn) {
    const realGet = providersCache.get;
    providersCache.get = () => /** @type {any} */ (FAKE_PROVIDERS);
    try {
      await fn();
    } finally {
      providersCache.get = realGet;
    }
  }

  /**
   * The modelConfig a subthread command hands to runInThread.
   * @param {any} frontmatter
   * @returns {Promise<any>} The modelConfig passed to runInThread.
   */
  async function modelConfigFor(frontmatter) {
    /** @type {any} */
    let call = null;
    const fakeThread = {
      runInThread: (/** @type {any} */ opts) => { call = opts; return Promise.resolve({ threadItemId: 't' }); },
    };
    const Cls = makeUserCommandClass({
      name: 'model-test', scope: 'user', path: '/x',
      frontmatter: { description: 'd', run: 'subthread', ...frontmatter }, body: 'go',
    });
    await new Cls({ messageThread: fakeThread }).execute([]);
    return call?.modelConfig;
  }

  await test('an explicit provider wins over another advertising the same model id', () => withProviders(async () => {
    const config = await modelConfigFor({ provider: 'azure', model: 'gpt-5' });
    assert(config?.provider === 'azure', `provider=${config?.provider}`);
    assert(config.model === 'gpt-5', `model=${config.model}`);
  }));

  await test('the thinking level and serving tier ride along', () => withProviders(async () => {
    const config = await modelConfigFor({ provider: 'openai', model: 'gpt-5', thinking: 'high', serviceTier: 'priority' });
    assert(config?.thinking === 'high', `thinking=${config?.thinking}`);
    assert(config.serviceTier === 'priority', `serviceTier=${config.serviceTier}`);
  }));

  await test('an absent dial is omitted, never an empty string', () => withProviders(async () => {
    const config = await modelConfigFor({ provider: 'openai', model: 'gpt-5' });
    assert(!('thinking' in config), 'thinking key must be absent');
    assert(!('serviceTier' in config), 'serviceTier key must be absent');
  }));

  await test('a bare model id falls back to the first provider advertising it', () => withProviders(async () => {
    const config = await modelConfigFor({ model: 'gpt-5' });
    assert(config?.provider === 'openai', `provider=${config?.provider}`);
  }));

  await test('a provider that no longer advertises the model falls back to the scan', () => withProviders(async () => {
    const config = await modelConfigFor({ provider: 'azure', model: 'gpt-5-mini' });
    assert(config?.provider === 'openai', `provider=${config?.provider}`);
    assert(config.model === 'gpt-5-mini', `model=${config.model}`);
  }));

  await test('no model override inherits the parent (null config)', () => withProviders(async () => {
    assert(await modelConfigFor({}) === null, 'no override => null');
  }));

  /**
   * Run `fn` with the server's model resolution answering `answer`, recording
   * what it was asked.
   * @param {any} answer - What the resolver resolves with
   * @param {() => Promise<void>} fn - The body
   * @returns {Promise<any[]>} The resolver's calls, as argument lists
   */
  async function withServerModels(answer, fn) {
    /** @type {any[]} */
    const calls = [];
    const real = commandModelResolver.resolve;
    commandModelResolver.resolve = async (/** @type {any[]} */ ...args) => { calls.push(args); return answer; };
    try {
      await withProviders(fn);
    } finally {
      commandModelResolver.resolve = real;
    }
    return calls;
  }

  /**
   * Run a subthread command, returning its result and what it handed runInThread.
   * @param {any} frontmatter
   * @returns {Promise<{result: any, call: any}>} The command result and the runInThread options, or null
   */
  async function runSubthreadCommand(frontmatter) {
    /** @type {any} */
    let call = null;
    const fakeThread = {
      modelConfig: { provider: 'openai', model: 'gpt-5', thinking: 'high' },
      runInThread: (/** @type {any} */ opts) => { call = opts; return Promise.resolve({ threadItemId: 't' }); },
    };
    const Cls = makeUserCommandClass({
      name: 'model-test', scope: 'user', path: '/x',
      frontmatter: { description: 'd', run: 'subthread', ...frontmatter }, body: 'go',
    });
    const result = await new Cls({ messageThread: fakeThread }).execute([]);
    return { result, call };
  }

  await test('a tier is resolved by the server, as the user\'s own choice, against the thread\'s model', async () => {
    /** @type {any} */
    let ran = null;
    const calls = await withServerModels({ model: { provider: 'openai', model: 'gpt-5-mini', thinking: 'low' } }, async () => {
      ran = await runSubthreadCommand({ model: 'cheap' });
    });
    assert(calls.length === 1 && calls[0][0] === 'cheap', `resolver calls: ${JSON.stringify(calls)}`);
    assert(calls[0][1]?.model === 'gpt-5', `resolved against ${JSON.stringify(calls[0][1])}, want the thread's model`);
    const config = ran.call?.modelConfig;
    assert(config?.model === 'gpt-5-mini' && config.thinking === 'low', `modelConfig=${JSON.stringify(config)}`);
  });

  /**
   * Run `fn` with a stand-in UI port, returning the notices it was asked to show.
   * @param {() => Promise<void>} fn - The body
   * @returns {Promise<string[]>} The notices, in order
   */
  async function collectNotices(fn) {
    /** @type {string[]} */
    const notices = [];
    const none = async () => null;
    const restore = registerUiPort({
      alert: none, confirm: none, prompt: none, choice: none,
      notice: (/** @type {string} */ message) => { notices.push(message); },
    });
    try {
      await fn();
    } finally {
      restore();
    }
    return notices;
  }

  // A tier that resolved only to a stand-in still runs — the user chose to run
  // the command — but the user is told once, in their own words, which model
  // it ran on, rather than finding out from the bill.
  await test('a tier answered by a fallback runs, and says what it ran on', async () => {
    /** @type {any} */
    let ran = null;
    const notices = await collectNotices(async () => {
      await withServerModels({
        model: { provider: 'openai', model: 'gpt-5' },
        fallback: 'no advanced model is set, using the default openai/gpt-5',
      }, async () => {
        ran = await runSubthreadCommand({ model: 'advanced' });
      });
    });
    assert(ran.call?.modelConfig?.model === 'gpt-5', `modelConfig=${JSON.stringify(ran.call?.modelConfig)}`);
    assert(notices.length === 1, `notices: ${JSON.stringify(notices)}`);
    const notice = notices[0];
    for (const want of ['/model-test', '"advanced"', 'gpt-5']) assert(notice.includes(want), `notice should include ${want}: ${notice}`);
    assert(!notice.includes('using the default'), `notice should not carry the model-facing note: ${notice}`);
  });

  await test('a tier the server resolved outright shows no notice', async () => {
    const notices = await collectNotices(async () => {
      await withServerModels({ model: { provider: 'openai', model: 'gpt-5-mini' } }, async () => {
        await runSubthreadCommand({ model: 'cheap' });
      });
    });
    assert(notices.length === 0, `notices: ${JSON.stringify(notices)}`);
  });

  await test('a user command resolves as the user\'s own choice, not an agent\'s', () => {
    assert(commandModelResolver.resolve === resolveUserModel, 'commands must resolve through resolveUserModel, which the agent rule does not hold');
  });

  // The server's refusal is written for a model; the user is told in their
  // own words which of these went wrong, and no thread is opened.
  /** @type {Array<[string, any, any, string[], string[]]>} */
  const unresolved = [
    ['a model nothing matches', { model: 'no-such-model' }, { refusal: 'no available model matches "no-such-model"; pass…' },
      ['no-such-model', 'nothing available matches'], ['pass…']],
    ['an ambiguous name lists its candidates', { model: 'opus' }, { refusal: '"opus" matches no single…', candidates: ['a/opus-5', 'a/opus-4'] },
      ['a/opus-5', 'a/opus-4'], ['no single']],
    ['a tier with nothing available points at Settings', { model: 'advanced' }, { refusal: 'no advanced model is available; leave `model` unset' },
      ['"advanced"', 'Settings'], ['leave `model` unset']],
  ];
  for (const [name, frontmatter, answer, wants, never] of unresolved) {
    await test(`unresolved model: ${name}`, async () => {
      /** @type {any} */
      let ran = null;
      await withServerModels(answer, async () => {
        ran = await runSubthreadCommand(frontmatter);
      });
      assert(ran.call === null, `no thread should be opened; got ${JSON.stringify(ran.call)}`);
      assert(ran.result?.handled === true && ran.result.error === true, `result=${JSON.stringify(ran.result)}`);
      const message = String(ran.result.message);
      for (const want of wants) assert(message.includes(want), `message should include ${want}: ${message}`);
      for (const not of never) assert(!message.includes(not), `message should not carry the model-facing ${not}: ${message}`);
    });
  }

  await test('unresolved model: a failed lookup says so, not that nothing matches', async () => {
    const real = commandModelResolver.resolve;
    commandModelResolver.resolve = async () => { throw new Error('connection refused'); };
    /** @type {any} */
    let ran = null;
    try {
      await withProviders(async () => { ran = await runSubthreadCommand({ model: 'cheap' }); });
    } finally {
      commandModelResolver.resolve = real;
    }
    assert(ran.call === null && ran.result?.error === true, `result=${JSON.stringify(ran.result)}`);
    assert(String(ran.result.message).includes('connection refused') && !String(ran.result.message).includes('matches'),
      `message: ${ran.result.message}`);
  });

  await test('execute with no thread is a graceful error, not a throw', async () => {
    const Cls = makeUserCommandClass({
      name: 'x', scope: 'user', path: '/x', frontmatter: { description: 'd' }, body: 'b',
    });
    const cmd = new Cls({ messageThread: undefined });
    const res = await cmd.execute([]);
    assert(res.handled === true && res.error === true, 'handled error result');
  });

  // ---- en-XA ----

  // The notice is UI text; the command's name, description and expanded prompt
  // are the user's own and stay exactly as written.
  await test('under en-XA the notice is translated and the user\'s text is not', () => underPseudoLocale('user-command-factory-test', async () => {
    const def = {
      name: 'review-pr', scope: 'user', path: '/x',
      frontmatter: { description: 'Review a PR' }, body: 'Review $1',
    };
    const Cls = makeUserCommandClass(def);
    /** @type {string[]} */
    const problems = [];

    const res = await new Cls({ messageThread: undefined }).execute([]);
    if (!isPseudoLocalized(String(res.message))) problems.push(`notice ${JSON.stringify(res.message)}`);

    const m = /** @type {any} */ (Cls).MANIFEST;
    if (m.name !== 'Review Pr') problems.push(`name ${JSON.stringify(m.name)}`);
    if (m.description !== 'Review a PR') problems.push(`description ${JSON.stringify(m.description)}`);

    /** @type {any} */
    let sent = null;
    const fakeThread = { threadItemId: null, conversation: { sendMessage: (/** @type {any} */ text) => { sent = text; return Promise.resolve(null); } } };
    await new Cls({ messageThread: fakeThread }).execute(['42']);
    if (sent !== 'Review 42') problems.push(`prompt ${JSON.stringify(sent)}`);

    assert(problems.length === 0, `under en-XA: ${JSON.stringify(problems)}`);
  }));

  return { passed, failed, errors };
}
