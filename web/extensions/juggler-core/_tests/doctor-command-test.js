//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests: /doctor runs the server's scan, adds what only the window can
 * see, and sends the brief as one turn; it sends nothing when the scan cannot
 * be had.
 *
 * The scan itself — what it finds, and that it never quotes a config file —
 * is the Go doctor package's, tested there.
 * @module unit-tests/doctor-command-test
 */

import DoctorCommandType, {
  DOCTOR_PROMPT_HEAD, DOCTOR_PROMPT_TAIL, clientFindings, mergeBrief,
} from '../commands/doctor-command-type.js';

/**
 * Run /doctor with `callTool` answering as given, on a thread that records
 * what is sent.
 * @param {(tool: string, op: string) => Promise<any>} callTool - The stub op
 * @returns {Promise<{result: any, sent: any[][], calls: string[]}>} What happened
 */
async function runDoctor(callTool) {
  /** @type {any[][]} */
  const sent = [];
  /** @type {string[]} */
  const calls = [];
  const thread = {
    threadItemId: 't1',
    conversation: { sendMessage: async (/** @type {any[]} */ ...args) => { sent.push(args); } },
  };
  const cmd = new DoctorCommandType({ messageThread: /** @type {any} */ (thread) });
  Object.defineProperty(cmd, 'ops', {
    value: {
      callTool: (/** @type {string} */ tool, /** @type {string} */ op) => {
        calls.push(`${tool}.${op}`);
        return callTool(tool, op);
      },
    },
  });
  const result = await cmd.execute();
  return { result, sent, calls };
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated results
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Case name
   * @param {() => Promise<void>} fn - The case
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  await test('the scan brief is sent once, between the instructions', async () => {
    const brief = '- [error] config.parse:/c/settings.json: settings.json is not valid JSON (line 2, column 3)\n';
    const { result, sent, calls } = await runDoctor(async () => ({ problems: 1, agent: brief }));
    if (calls.join() !== 'doctor.scan') throw new Error(`called ${calls.join()}`);
    if (result?.error) throw new Error(`reported an error: ${result.message}`);
    if (sent.length !== 1) throw new Error(`sent ${sent.length} messages`);
    const [prompt, threadItemId, , options] = /** @type {any[]} */ (sent[0]);
    if (!prompt.startsWith(DOCTOR_PROMPT_HEAD) || !prompt.endsWith(DOCTOR_PROMPT_TAIL)) throw new Error('prompt is not head + brief + tail');
    if (!prompt.includes(brief.trimEnd())) throw new Error('prompt is missing the brief');
    if (threadItemId !== 't1') throw new Error(`sent to ${threadItemId}`);
    if (options?.slashCommand?.name !== 'doctor') throw new Error('not marked as /doctor');
  });

  await test('a clean scan still asks for the instruction-file review', async () => {
    const { sent } = await runDoctor(async () => ({ problems: 0, agent: '- No problems found.\n' }));
    if (sent.length !== 1) throw new Error(`sent ${sent.length} messages`);
  });

  await test('a failed scan sends nothing and says why', async () => {
    const { result, sent } = await runDoctor(async () => { throw new Error('9'); });
    if (sent.length) throw new Error('sent a message');
    if (!result?.error || !String(result.message).includes('9')) throw new Error(`result ${JSON.stringify(result)}`);
  });

  await test('the window\'s findings go above the passed line and replace "no problems"', async () => {
    const brief = '- No problems found.\n- Passed: Git is installed.\n';
    const merged = mergeBrief(brief, ['- [warn] x.y: something']);
    if (merged !== '- [warn] x.y: something\n- Passed: Git is installed.\n') throw new Error(`merged:\n${merged}`);
    if (mergeBrief(brief, []) !== brief) throw new Error('a brief with nothing to add was changed');
  });

  await test('a saved rule no tool honours where it is kept is reported', async () => {
    const thread = {
      getPermissionScopePolicy: (/** @type {string} */ itemType) => (itemType === 'write-file' ? { allowedScopes: ['conversation'] } : null),
      conversation: {
        session: { metadata: { sessionPermissionRules: [
          { id: 'inert', itemType: 'write-file', kind: 'allow-path', value: 'src', scope: 'session' },
          { id: 'fine', itemType: 'bash', kind: 'allow-prefix', value: 'ls', scope: 'session' },
        ] } },
        getMetadata: () => [{ id: 'blank', itemType: '', kind: '', value: 'x' }],
      },
    };
    const lines = (await clientFindings(/** @type {any} */ (thread))).filter(l => l.includes('permissions.'));
    const ids = lines.map(l => l.match(/permissions\.ineffective:(\w+)/)?.[1]).join();
    if (ids !== 'inert,blank') throw new Error(`reported ${ids}:\n${lines.join('\n')}`);
    if (lines.some(l => l.includes('allow-prefix'))) throw new Error('a working rule was reported');
  });

  await test('the prompt never asks the agent to open a config file, and says what to do without AskUserQuestion', async () => {
    for (const phrase of ['not with a shell command', 'AskUserQuestion is not among your tools', 'multiSelect', '.cursorrules', '~/.agents']) {
      if (!DOCTOR_PROMPT_TAIL.includes(phrase)) throw new Error(`prompt lacks "${phrase}"`);
    }
  });

  await test('an answer with no brief sends nothing', async () => {
    const { result, sent } = await runDoctor(async () => ({ findings: [] }));
    if (sent.length) throw new Error('sent a message');
    if (!result?.error) throw new Error('reported no error');
  });

  return { passed, failed, errors };
}
