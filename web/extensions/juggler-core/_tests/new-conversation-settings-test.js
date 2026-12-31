//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation the agent opens takes from the one that opened it.
 *
 *  - `Conversation.copySettingsTo`, between two real conversations: the model
 *    config whole (a thinking level on the same model included), the system
 *    prompt as edited, and the conversation-scoped permission rules.
 *  - The `new_conversation` tool's execute, against a stub session whose
 *    create hands back a real conversation: the strategy it asks the create
 *    for, the skills it loads (and in what order against a parked message),
 *    and how the three per-project settings (settings, model, strategy) each
 *    turn their part on or off.
 *
 * The engine realm the tool really runs in is out of the integration
 * harness's reach (see `new-conversation-tool-seeds-message`), so the session
 * is stubbed here rather than the conversations.
 * @module unit-tests/new-conversation-settings-test
 */

import NewConversationContextItem from '../context-items/new-conversation-context-item.js';
import NewConversationCommandType from '../commands/new-conversation-command-type.js';
import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  releaseTestConversation,
  assert
} from '../../../js-tests/utilities/test-helpers.js';
import { createToolActionMessage, TOOL_STATES } from '../../../sdk/lib/message.js';
import {
  AGENT_CONVERSATIONS_START_FRESH_META_KEY,
  AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY,
  AGENT_CONVERSATIONS_INHERIT_STRATEGY_META_KEY
} from '../../../js/services/agent-conversation-settings.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run the suite.
 * @param {{fixtureDir: string}} _ctx - Test context (unused)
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

  await initializeRegistries();
  const session = await createTestSession();
  /** @type {string[]} */
  const created = [];

  /**
   * A real conversation this suite releases when it is done.
   * @returns {Promise<any>} The conversation
   */
  async function newConversation() {
    const conv = await createTestConversation(session);
    created.push(conv.id);
    return conv;
  }

  /**
   * The system-prompt item of a conversation's root thread.
   * @param {any} conv - Conversation
   * @returns {any} The item
   */
  function promptItem(conv) {
    const item = conv.rootMessageThread.contextItems.find((/** @type {any} */ ci) => ci.type === 'system-prompt');
    if (!item) throw new Error('conversation has no system-prompt item');
    return item;
  }

  let loadSeq = 0;
  // Every create the stub session has been asked for, counted where a call
  // that throws afterwards cannot hide it.
  let createCalls = 0;

  /**
   * Record a finished `skill` call in a thread, as the engine leaves it.
   * @param {any} thread - Message thread
   * @param {string} name - Skill name
   * @param {{isError?: boolean}} [opts] - Outcome
   */
  function recordLoad(thread, name, { isError = false } = {}) {
    thread.addEvent(createToolActionMessage({
      toolUseId: `tu-inherit-${++loadSeq}`,
      toolName: 'skill',
      toolInput: { name },
      state: TOOL_STATES.COMPLETED,
      result: {
        content: isError ? 'boom' : `Skill: ${name}`,
        isError,
        fullResult: { success: !isError, result: isError ? { error: 'boom' } : { name, alreadyLoaded: false } }
      }
    }));
  }

  /**
   * A conversation to open from: on the read-only strategy, a thinking level
   * on its model, an edited system prompt, a conversation-scoped rule, and one
   * skill loaded (plus one that failed to load).
   * @returns {Promise<any>} The conversation
   */
  async function sourceConversation() {
    const src = await newConversation();
    const root = src.rootMessageThread;
    root.setStrategy('read-only');
    root.modelConfig = { provider: 'test-provider', model: 'test-model', thinking: 'high' };
    const prompt = promptItem(src);
    root.updateContextItem(prompt.id, { data: { ...prompt.data, text: 'SOURCE PROMPT', isModified: true } });
    root.addRule('execute', { kind: 'glob', value: 'env echo *', scope: 'conversation' });
    recordLoad(root, 'pdf-tools');
    recordLoad(root, 'broken-skill', { isError: true });
    return src;
  }

  /**
   * Run the tool from `src`'s root thread against a stub session whose create
   * returns `dest`, recording what it asked for.
   * @param {any} src - The opening conversation
   * @param {any} dest - The conversation the create "makes"
   * @param {Record<string, unknown>} params - Tool params
   * @param {Record<string, unknown>} [meta] - The stub session's metadata
   * @returns {Promise<{createOpts: any[], sends: Array<{text: string, opts: any, lastType: string}>, result: any}>} What it did, and the tool's result
   */
  async function runTool(src, dest, params, meta = {}) {
    /** @type {any[]} */
    const createOpts = [];
    /** @type {Array<{text: string, opts: any, lastType: string}>} */
    const sends = [];
    dest.sendMessage = async (/** @type {string} */ text, /** @type {any} */ _tid, /** @type {any} */ mt, /** @type {any} */ opts) => {
      const items = mt.items;
      sends.push({ text, opts, lastType: String(items[items.length - 1]?.get?.('type') ?? '') });
      return null;
    };
    const stubSession = {
      getMetadata: (/** @type {string} */ key) => meta[key],
      createConversation: async (/** @type {string} */ _name, /** @type {any} */ opts) => {
        createOpts.push(opts);
        createCalls++;
        return dest.id;
      },
      getConversation: () => dest,
      getConversationName: () => 'Opened'
    };
    const item = new NewConversationContextItem(/** @type {any} */ ({
      id: 'new-conversation', session: stubSession, conversation: src, messageThread: src.rootMessageThread
    }));
    const result = await item.execute(params);
    return { createOpts, sends, result };
  }

  await test('copySettingsTo carries the model whole, the edited system prompt and conversation rules', async () => {
    const src = await sourceConversation();
    // Same model, no thinking level: only the level tells the copy apart.
    const dest = await newConversation();
    src.copySettingsTo(dest, src.rootMessageThread);
    const cfg = dest.rootMessageThread.modelConfig;
    assert(cfg?.model === 'test-model' && cfg?.thinking === 'high', `thinking level not carried: ${JSON.stringify(cfg)}`);
    const data = promptItem(dest).data;
    assert(data.text === 'SOURCE PROMPT' && data.isModified === true, `system prompt not carried: ${JSON.stringify(data)}`);
    const rules = dest.rootMessageThread.getAllRules();
    assert(rules.some((/** @type {any} */ r) => r.itemType === 'execute' && r.value === 'env echo *'),
      `conversation rule not carried: ${JSON.stringify(rules)}`);
  });

  await test('by default the tool opens on the default strategy, with the caller\'s model and settings, and loads its skills with the message', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { createOpts, sends } = await runTool(src, dest, { message: 'carry on' });
    assert(createOpts[0]?.strategyId === '', `create should be left to the default strategy; got ${JSON.stringify(createOpts[0])}`);
    assert(promptItem(dest).data.text === 'SOURCE PROMPT', 'the system prompt should be copied');
    assert(dest.rootMessageThread.modelConfig?.thinking === 'high', 'settings should be copied before the first message');
    assert(sends.length === 1 && sends[0]?.text === 'carry on', `expected one send of the message; got ${JSON.stringify(sends)}`);
    const skills = sends[0]?.opts?.skills;
    assert(JSON.stringify(skills) === '["pdf-tools"]', `expected the loaded skill (not the failed one); got ${JSON.stringify(skills)}`);
  });

  await test('with autostart off, the message is parked first and the skills load after it without a turn', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { sends } = await runTool(src, dest, { message: 'wait for me', autostart: false });
    assert(sends.length === 1, `expected one skills-only send; got ${JSON.stringify(sends)}`);
    assert(sends[0]?.text === '', `the skills-only send must carry no text; got ${JSON.stringify(sends[0]?.text)}`);
    assert(JSON.stringify(sends[0]?.opts?.skills) === '["pdf-tools"]', `wrong skills: ${JSON.stringify(sends[0]?.opts)}`);
    assert(sends[0]?.lastType === 'user', `the parked message must be in place before the skills load; last item was ${sends[0]?.lastType}`);
  });

  // The worker stamps every item it writes, but never writes this one: the
  // engine parks it, and Continue only gives it a transaction. Undated, it
  // reads as 01-01 00:00 in a digest and as no activity in the recency scan.
  await test('with autostart off, the parked message carries the time it was written', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const before = Date.now();
    await runTool(src, dest, { message: 'dated', autostart: false });
    const parked = dest.rootMessageThread.items.find((/** @type {any} */ it) => it.get?.('type') === 'user');
    const stamp = String(parked?.get?.('timestamp') ?? '');
    const ms = new Date(stamp).getTime();
    assert(!isNaN(ms) && ms >= before - 1000 && ms <= Date.now() + 1000, `the parked message's timestamp: ${JSON.stringify(stamp)}`);
  });

  await test('with the strategy setting on, the tool opens on the caller\'s strategy', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { createOpts } = await runTool(src, dest, { message: 'carry on' }, { [AGENT_CONVERSATIONS_INHERIT_STRATEGY_META_KEY]: true });
    assert(createOpts[0]?.strategyId === 'read-only', `create should be asked for the caller's strategy; got ${JSON.stringify(createOpts[0])}`);
  });

  await test('with the model set to the default, the settings are copied but the model is not', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    await runTool(src, dest, { message: 'carry on' }, { [AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY]: false });
    assert(dest.rootMessageThread.modelConfig?.thinking === undefined, `the model must not be copied; got ${JSON.stringify(dest.rootMessageThread.modelConfig)}`);
    assert(promptItem(dest).data.text === 'SOURCE PROMPT', 'the system prompt should still be copied');
  });

  await test('with copying off but the model inherited, only the model is copied', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { sends } = await runTool(src, dest, { message: 'carry on' },
      { [AGENT_CONVERSATIONS_START_FRESH_META_KEY]: true, [AGENT_CONVERSATIONS_INHERIT_MODEL_META_KEY]: true });
    assert(dest.rootMessageThread.modelConfig?.thinking === 'high', `the model should be copied; got ${JSON.stringify(dest.rootMessageThread.modelConfig)}`);
    assert(promptItem(dest).data.text !== 'SOURCE PROMPT', 'the system prompt must not be copied');
    assert(!sends[0]?.opts?.skills, `no skills should be loaded; got ${JSON.stringify(sends[0]?.opts)}`);
  });

  await test('with the setting off, the tool copies nothing and loads no skills', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { createOpts, sends } = await runTool(src, dest, { message: 'fresh start' }, { [AGENT_CONVERSATIONS_START_FRESH_META_KEY]: true });
    assert(createOpts[0]?.strategyId === '', `no strategy should be asked for; got ${JSON.stringify(createOpts[0])}`);
    assert(dest.rootMessageThread.modelConfig?.thinking === undefined, 'the model must not be copied');
    assert(!sends[0]?.opts?.skills, `no skills should be loaded; got ${JSON.stringify(sends[0]?.opts)}`);
  });

  await test('a parked conversation still loads the start skills its group gave it', async () => {
    // A parked conversation's turn starts from Continue, which never sends, so
    // a group's start skills would otherwise never load in it.
    const src = await sourceConversation();
    const dest = await newConversation();
    dest.setStartSkills(['tdd']);
    const { sends } = await runTool(src, dest, { message: 'wait', autostart: false }, { [AGENT_CONVERSATIONS_START_FRESH_META_KEY]: true });
    assert(sends.length === 1 && sends[0]?.text === '', `expected one skills-only send; got ${JSON.stringify(sends)}`);
  });

  /**
   * Run `fn` with the tool's model resolver answering `answer`, recording what
   * it was asked.
   * @param {any} answer - What the resolver resolves with
   * @param {() => Promise<void>} fn - The body
   * @returns {Promise<Array<{spec: string, caller: any}>>} The resolver's calls
   */
  async function withResolver(answer, fn) {
    /** @type {Array<{spec: string, caller: any}>} */
    const calls = [];
    const real = NewConversationContextItem.resolveAgentModel;
    NewConversationContextItem.resolveAgentModel = async (/** @type {string} */ spec, /** @type {any} */ caller) => {
      calls.push({ spec, caller });
      return answer;
    };
    try {
      await fn();
    } finally {
      NewConversationContextItem.resolveAgentModel = real;
    }
    return calls;
  }

  await test('a model the tool asks for is resolved against the caller\'s and wins over the copy', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const chosen = { provider: 'test-provider', model: 'test-cheap', thinking: 'low' };
    const calls = await withResolver({ model: chosen }, async () => {
      await runTool(src, dest, { message: 'scan it', model: 'cheap' });
    });
    assert(calls.length === 1 && calls[0]?.spec === 'cheap', `resolver calls: ${JSON.stringify(calls)}`);
    assert(calls[0]?.caller?.model === 'test-model' && calls[0]?.caller?.thinking === 'high',
      `resolved against ${JSON.stringify(calls[0]?.caller)}, want the caller's model`);
    const cfg = dest.rootMessageThread.modelConfig;
    assert(JSON.stringify(cfg) === JSON.stringify(chosen), `new conversation runs on ${JSON.stringify(cfg)}, want ${JSON.stringify(chosen)}`);
  });

  await test('a fallback standing in for the tier is what the agent is told it got', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const fallback = 'no advanced model is set, using the default test-provider/test-model';
    /** @type {any} */
    let outcome = null;
    await withResolver({ model: { provider: 'test-provider', model: 'test-model', thinking: 'high' }, fallback }, async () => {
      outcome = await runTool(src, dest, { message: 'design it', model: 'advanced' });
    });
    assert(outcome?.result?.model === `advanced: ${fallback}`,
      `result says it runs on ${JSON.stringify(outcome?.result?.model)}, want the fallback`);
  });

  await test('a refused model opens no conversation and tells the agent why', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    /** @type {any} */
    let thrown = null;
    const createsBefore = createCalls;
    await withResolver({ refusal: 'the user lets agents choose only the cheap model' }, async () => {
      try {
        await runTool(src, dest, { message: 'design it', model: 'advanced' });
      } catch (e) {
        thrown = e;
      }
    });
    assert(thrown && String(thrown.message).includes('only the cheap model'), `expected the refusal to be thrown; got ${thrown}`);
    assert(createCalls === createsBefore, `no conversation should be created; ${createCalls - createsBefore} were`);
  });

  await test('/new opens the conversation in the workspace it was typed in', async () => {
    /** @type {any[]} */
    const createOpts = [];
    const stubSession = {
      createConversation: async (/** @type {string} */ _name, /** @type {any} */ opts) => { createOpts.push(opts); return 'conv_x'; }
    };
    const command = new NewConversationCommandType(/** @type {any} */ ({
      messageThread: { conversation: { session: stubSession, workspaceId: 'ws_group' } }
    }));
    await command.execute([]);
    assert(createOpts[0]?.workspaceId === 'ws_group', `create asked for ${JSON.stringify(createOpts[0])}, want the group`);
  });

  for (const id of created) {
    await releaseTestConversation(session, id, 'new-conversation-settings-test');
  }

  return { passed, failed, errors };
}
