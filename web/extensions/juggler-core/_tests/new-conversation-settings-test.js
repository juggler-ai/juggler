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
 *    and that the per-project setting turns all of it off.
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
import { AGENT_CONVERSATIONS_START_FRESH_META_KEY } from '../../../js/services/agent-conversation-settings.js';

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
   * @returns {Promise<{createOpts: any[], sends: Array<{text: string, opts: any, lastType: string}>}>} What it did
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
        return dest.id;
      },
      getConversation: () => dest,
      getConversationName: () => 'Opened'
    };
    const item = new NewConversationContextItem(/** @type {any} */ ({
      id: 'new-conversation', session: stubSession, conversation: src, messageThread: src.rootMessageThread
    }));
    await item.execute(params);
    return { createOpts, sends };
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

  await test('the tool opens on the caller\'s strategy, with its settings, and loads its skills with the message', async () => {
    const src = await sourceConversation();
    const dest = await newConversation();
    const { createOpts, sends } = await runTool(src, dest, { message: 'carry on' });
    assert(createOpts[0]?.strategyId === 'read-only', `create should be asked for the caller's strategy; got ${JSON.stringify(createOpts[0])}`);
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
