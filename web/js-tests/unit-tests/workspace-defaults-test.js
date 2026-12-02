//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a conversation started in a workspace takes from the workspace's
 * defaults (`model/conversation-seeder.js`), and the start skills it loads
 * with its first message (`Conversation.sendMessage`).
 *
 * All of it is silent when wrong: a conversation seeded from the project's
 * defaults instead of its group's works, on the wrong strategy or prompt, and
 * a start skill that never loads leaves nothing on screen to miss. The
 * conversations are real; the session the seeder reads is a stand-in holding
 * only the defaults it asks for.
 * @module unit-tests/workspace-defaults-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  releaseTestConversation,
  assert
} from '../utilities/test-helpers.js';
import { seedCreationDefaults, reseedIdentityForStrategy } from '../../js/model/conversation-seeder.js';
import { isFileEditingAllowed, setFileEditingAllowed } from '../../js/services/file-editing-permission.js';
import { BUILTIN_DEFAULT_ID } from '../../sdk/lib/system-prompt-registry.js';
import strategyRegistry from '../../js/registries/strategy-registry.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passing assertions.
 * @property {number} failed - Number of failing assertions.
 * @property {string[]} errors - Collected error messages.
 */

const WS = 'ws_defaults_probe';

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
   * @param {string} name - Test name
   * @param {() => Promise<void>|void} fn - Body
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
   * A session stand-in: the project's metadata, and one workspace's defaults.
   * @param {Record<string, unknown>} meta - Session metadata
   * @param {Record<string, unknown>|null} defaults - The workspace's defaults
   * @returns {any} The stand-in
   */
  function sessionWith(meta, defaults) {
    return {
      getMetadata: (/** @type {string} */ key) => meta[key],
      workspaceSettings: (/** @type {string} */ id) => (id === WS
        ? { defaults, permissions: { rules: [], allowedPaths: [] } }
        : null)
    };
  }

  /**
   * The system-prompt item's data on a conversation's root thread.
   * @param {any} conv - Conversation
   * @returns {Record<string, any>} Its data
   */
  function prompt(conv) {
    return conv.rootMessageThread.contextItems.find((/** @type {any} */ ci) => ci.type === 'system-prompt')?.data ?? {};
  }

  // Two registered strategies other than the built-in default, to tell the
  // project's choice from the group's.
  const others = strategyRegistry.getAllManifests().map((m) => m.id).filter((id) => id !== 'default');
  const [projectStrategy, groupStrategy] = others;

  try {
    await test('there are two strategies to tell apart', () => {
      assert(!!projectStrategy && !!groupStrategy, `need two non-default strategies, have ${JSON.stringify(others)}`);
    });

    await test('a group\'s strategy beats the project\'s, and a creator\'s own beats the group\'s', async () => {
      const meta = { defaultStrategyId: projectStrategy };
      const inGroup = await newConversation();
      await seedCreationDefaults(sessionWith(meta, { strategyId: groupStrategy }), inGroup, { workspaceId: WS });
      assert(inGroup.rootMessageThread.getEffectiveStrategyId() === groupStrategy,
        `in the group: ${inGroup.rootMessageThread.getEffectiveStrategyId()}, want the group's ${groupStrategy}`);

      const inProject = await newConversation();
      await seedCreationDefaults(sessionWith(meta, { strategyId: groupStrategy }), inProject, { workspaceId: '' });
      assert(inProject.rootMessageThread.getEffectiveStrategyId() === projectStrategy,
        `in the project: ${inProject.rootMessageThread.getEffectiveStrategyId()}, want the project's ${projectStrategy}`);

      const named = await newConversation();
      await seedCreationDefaults(sessionWith(meta, { strategyId: groupStrategy }), named, { workspaceId: WS, strategyId: 'default' });
      assert(named.rootMessageThread.getEffectiveStrategyId() === 'default',
        `named by its creator: ${named.rootMessageThread.getEffectiveStrategyId()}, want 'default'`);
    });

    await test('a group strategy that is no longer installed falls back to the project\'s', async () => {
      const conv = await newConversation();
      await seedCreationDefaults(sessionWith({ defaultStrategyId: projectStrategy }, { strategyId: 'uninstalled-strategy' }), conv, { workspaceId: WS });
      assert(conv.rootMessageThread.getEffectiveStrategyId() === projectStrategy,
        `seeded ${conv.rootMessageThread.getEffectiveStrategyId()}, want the project's ${projectStrategy}`);
    });

    await test('a group\'s preset is the identity, and a switch before the first message keeps it', async () => {
      const conv = await newConversation();
      const defaults = { systemPrompt: { presetId: 'minimal' } };
      await seedCreationDefaults(sessionWith({}, defaults), conv, { workspaceId: WS });
      assert(prompt(conv).selectedPresetId === 'minimal' && prompt(conv).text,
        `seeded ${JSON.stringify(prompt(conv))}, want the group's preset`);

      // The re-seed asks the conversation's own session about its binding.
      const realWorkspaces = session.workspaces;
      const realBinding = conv.workspaceId;
      session.workspaces = [...(realWorkspaces ?? []), { id: WS, kind: 'local', root: session.projectPath, state: 'ready', available: true, defaults }];
      conv.workspaceId = WS;
      try {
        conv.rootMessageThread.setStrategy(groupStrategy);
        await reseedIdentityForStrategy(conv);
        assert(prompt(conv).selectedPresetId === 'minimal',
          `after a switch the identity is ${prompt(conv).selectedPresetId}, want the group's preset kept`);
      } finally {
        conv.workspaceId = realBinding;
        session.workspaces = realWorkspaces;
      }
    });

    await test('a group\'s own prompt text is seeded as an edit nothing re-seeds over', async () => {
      const conv = await newConversation();
      await seedCreationDefaults(sessionWith({}, { systemPrompt: { text: 'GROUP WORDS' } }), conv, { workspaceId: WS });
      const data = prompt(conv);
      assert(data.text === 'GROUP WORDS' && data.isModified === true,
        `seeded ${JSON.stringify(data)}, want the group's text as an edit`);
      assert(data.selectedPresetId === BUILTIN_DEFAULT_ID || !data.seeded, 'a group text must not read as a seed');
    });

    await test('file edits: the group\'s on or off wins, and unset leaves the project\'s', async () => {
      const cases = [
        { project: false, group: true, want: true },
        { project: true, group: false, want: false },
        { project: true, group: undefined, want: true },
        { project: false, group: undefined, want: false }
      ];
      for (const { project, group, want } of cases) {
        const conv = await newConversation();
        // As a conversation is before its one seeding: the lane's own session
        // seeded this one when it made it.
        setFileEditingAllowed(conv.rootMessageThread, false);
        const defaults = group === undefined ? {} : { fileEditing: group };
        await seedCreationDefaults(sessionWith({ defaultFileEditingOn: project }, defaults), conv, { workspaceId: WS });
        const got = isFileEditingAllowed(conv.rootMessageThread);
        assert(got === want, `project ${project}, group ${group}: edits ${got}, want ${want}`);
      }
    });

    await test('start skills load with the first message the worker takes, and only then', async () => {
      const conv = await newConversation();
      await seedCreationDefaults(sessionWith({}, { startSkills: ['tdd', 'code-review'] }), conv, { workspaceId: WS });
      assert(JSON.stringify(conv.startSkills) === '["tdd","code-review"]', `pending ${JSON.stringify(conv.startSkills)}`);

      /** @type {any[][]} */
      const sent = [];
      let ready = false;
      const realWorkerManager = conv._workerManager;
      conv._workerManager = {
        ...realWorkerManager,
        isWorkerReady: () => ready,
        sendMessage: (/** @type {any[]} */ ...args) => { sent.push(args); }
      };
      conv.rootMessageThread.modelConfig = { provider: 'test-provider', model: 'test-model' };
      try {
        // Refused: nothing reached the worker, so the skills still wait.
        const refused = await conv.sendMessage('first try', null, conv.rootMessageThread, { consumeComposer: false });
        assert(refused !== null, 'the send was meant to be refused');
        assert(conv.startSkills.length === 2, `a refused send used up the start skills: ${JSON.stringify(conv.startSkills)}`);

        ready = true;
        await conv.sendMessage('hello', null, conv.rootMessageThread, { consumeComposer: false, skills: ['pdf-tools', 'tdd'] });
        assert(JSON.stringify(sent[0]?.[4]) === '["pdf-tools","tdd","code-review"]',
          `first send carried ${JSON.stringify(sent[0]?.[4])}, want its own skills then the start skills, once each`);
        assert(conv.startSkills.length === 0, `start skills still pending after the first send: ${JSON.stringify(conv.startSkills)}`);

        await conv.sendMessage('again', null, conv.rootMessageThread, { consumeComposer: false });
        assert(!sent[1]?.[4]?.length, `the second send carried ${JSON.stringify(sent[1]?.[4])}`);
      } finally {
        conv._workerManager = realWorkerManager;
      }
    });
  } finally {
    for (const id of created) {
      await releaseTestConversation(session, id, 'workspace-defaults-test');
    }
  }

  return { passed, failed, errors };
}
