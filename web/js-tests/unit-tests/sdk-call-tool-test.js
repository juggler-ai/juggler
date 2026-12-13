//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests: `callTool` in `juggler/ops`, the one way an extension's context
 * item reaches an operation the server registered (Go's `ops.Register`) under
 * a tool id the SDK has no named wrapper for.
 *
 * What would break silently without it: a context item calling through its
 * scoped `this.ops.callTool` must send its own grant and workspace (left out,
 * the op runs in the project and looks as if it worked), must use the agent's
 * entry (the client's would let a tool call reach a tool registered for the
 * user alone), and must reach whatever tool id it names. The last two are
 * asked of the real server: a registered tool answers, and the git tool —
 * registered for the user's client alone — is refused.
 *
 * A command's `this.ops` is held to the same scope, read from the thread it
 * was typed into: that thread's grant and its conversation's workspace travel,
 * and with no grant the real server refuses a path outside the project.
 * @module unit-tests/sdk-call-tool
 */

import { assert } from '../utilities/test-helpers.js';
import ContextItem from '../../sdk/context-item.js';
import CommandType from '../../sdk/command-type.js';
import * as sdkOps from '../../sdk/ops.js';

/** The agent's entry for op calls. */
const AGENT_ENTRY = '/api/ops/call';

/** A context item whose scope is fixed, so what reaches the wire can be read. */
class ProbeContextItem extends ContextItem {
  static MANIFEST = {
    id: 'call-tool-probe',
    name: 'Call Tool Probe',
    version: '1.0.0',
    description: 'Calls a registered tool by id'
  };

  /** @returns {string[]} The grant this probe works with. */
  getToolAllowedRoots() { return ['/granted/elsewhere']; }

  /** @returns {string} The workspace this probe works in. */
  getWorkspaceId() { return 'ws_call_tool'; }
}

/**
 * A probe item, built on stand-ins: nothing here reads the conversation.
 * @returns {ProbeContextItem} The item.
 */
function probe() {
  const stand = /** @type {any} */ ({});
  return new ProbeContextItem(/** @type {any} */ ({ id: 'probe_1', session: stand, conversation: stand, messageThread: stand }));
}

/** A command: it has no scope of its own, only the thread it was typed into. */
class ProbeCommandType extends CommandType {
  static MANIFEST = {
    id: 'call-tool-probe-command',
    name: 'Call Tool Probe Command',
    version: '1.0.0',
    description: 'Calls a registered tool by id'
  };
}

/**
 * A probe command on a stand-in thread.
 * @param {{grant?: string[], working?: string, bound?: string}} [scope] - The thread's grant, and its conversation's workspaces
 * @returns {ProbeCommandType} The command.
 */
function probeCommand({ grant = [], working, bound } = {}) {
  const conversation = { id: 'conv_probe', workingWorkspaceId: working, workspaceId: bound };
  const messageThread = /** @type {any} */ ({ conversation, getExplicitAllowedPaths: () => grant });
  return new ProbeCommandType({ messageThread });
}

/**
 * Run `call` against a fetch that records the request and answers success.
 * @param {() => Promise<any>} call - The call.
 * @returns {Promise<{url: string, body: any, aborted: boolean, answer: any}>} What was sent, and what the call resolved with.
 */
async function sentBy(call) {
  const real = window.fetch;
  /** @type {{url: string, body: any, aborted: boolean}|null} */
  let sent = null;
  window.fetch = /** @type {any} */ (async (/** @type {any} */ input, /** @type {any} */ init) => {
    sent = { url: String(input), body: JSON.parse(init.body), aborted: !!init.signal?.aborted };
    return new window.Response(JSON.stringify({ success: true, data: { echoed: true } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  let answer;
  try {
    answer = await call();
  } finally {
    window.fetch = real;
  }
  if (!sent) throw new Error('callTool sent nothing');
  return { .../** @type {any} */ (sent), answer };
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Test label.
   * @param {() => Promise<void>} fn - Test body.
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  await run('juggler/ops exports callTool, and a context item has it on its ops', async () => {
    assert(typeof /** @type {any} */ (sdkOps).callTool === 'function', 'juggler/ops has no callTool export');
    assert(typeof /** @type {any} */ (probe().ops).callTool === 'function', 'a context item\'s ops have no callTool');
  });

  await run('a context item\'s callTool sends the tool, its operation and its own scope to the agent\'s entry', async () => {
    const controller = new AbortController();
    controller.abort();
    const sent = await sentBy(() => /** @type {any} */ (probe().ops).callTool('some-registered-tool', 'list', { days: 30, exclude: ['c1'] }, controller.signal)
      .catch((/** @type {any} */ e) => { if (e?.name !== 'AbortError') throw e; }));
    assert(sent.url === AGENT_ENTRY, `went to ${sent.url}, not the agent's entry`);
    assert(sent.body.toolId === 'some-registered-tool', `toolId was ${JSON.stringify(sent.body.toolId)}`);
    assert(sent.body.operation === 'list', `operation was ${JSON.stringify(sent.body.operation)}`);
    assert(JSON.stringify(sent.body.params) === JSON.stringify({ days: 30, exclude: ['c1'] }),
      `params were ${JSON.stringify(sent.body.params)}`);
    assert(JSON.stringify(sent.body.allowedPaths) === JSON.stringify(['/granted/elsewhere']),
      `the item's grant did not travel, got ${JSON.stringify(sent.body.allowedPaths)}`);
    assert(sent.body.workspaceId === 'ws_call_tool', `the item's workspace did not travel, got ${JSON.stringify(sent.body.workspaceId)}`);
    assert(sent.aborted, 'the caller\'s signal never reached the request');
  });

  await run('callTool resolves with the operation\'s answer', async () => {
    const sent = await sentBy(() => /** @type {any} */ (sdkOps).callTool('some-registered-tool', 'list', {}));
    assert(sent.answer?.echoed === true, `resolved with ${JSON.stringify(sent.answer)}`);
    assert(sent.body.allowedPaths === undefined && sent.body.workspaceId === undefined,
      'the unscoped export sent a scope it was not given');
  });

  await run('the real server answers a registered tool called by id', async () => {
    const answer = await /** @type {any} */ (sdkOps).callTool('read-file', 'stat', { path: '.' });
    assert(answer?.exists === true, `stat of the project answered ${JSON.stringify(answer)}`);
  });

  await run('a command\'s callTool sends its thread\'s grant and its conversation\'s workspace to the agent\'s entry', async () => {
    const cmd = probeCommand({ grant: ['/granted/for/command'], working: 'ws_working', bound: 'ws_bound' });
    const sent = await sentBy(() => /** @type {any} */ (cmd).ops.callTool('some-registered-tool', 'quick', { days: 7 }));
    assert(sent.url === AGENT_ENTRY, `went to ${sent.url}, not the agent's entry`);
    assert(sent.body.toolId === 'some-registered-tool' && sent.body.operation === 'quick',
      `sent ${sent.body.toolId}/${sent.body.operation}`);
    assert(JSON.stringify(sent.body.allowedPaths) === JSON.stringify(['/granted/for/command']),
      `the thread's grant did not travel, got ${JSON.stringify(sent.body.allowedPaths)}`);
    assert(sent.body.workspaceId === 'ws_working',
      `the workspace the conversation works in did not travel, got ${JSON.stringify(sent.body.workspaceId)}`);
    assert(sent.answer?.echoed === true, `resolved with ${JSON.stringify(sent.answer)}`);
  });

  await run('a command on a thread with no grant is held to the project by the real server', async () => {
    const cmd = probeCommand();
    const inside = await /** @type {any} */ (cmd).ops.stat({ path: '.' });
    assert(inside?.exists === true, `stat of the project answered ${JSON.stringify(inside)}`);
    /** @type {any} */
    let refusal = null;
    try {
      await /** @type {any} */ (cmd).ops.stat({ path: '../outside-the-project' });
    } catch (e) {
      refusal = e;
    }
    assert(refusal, 'a command read a path outside the project with no grant');
    assert(/is outside/.test(String(refusal?.message)), `refused for another reason: ${refusal?.message}`);
  });

  await run('the real server refuses a tool registered for the user\'s client alone', async () => {
    /** @type {any} */
    let refusal = null;
    try {
      await /** @type {any} */ (sdkOps).callTool('git', 'status', {});
    } catch (e) {
      refusal = e;
    }
    assert(refusal, 'callTool ran the git tool, which only the user\'s client may call');
    assert(/is not one of the agent's tools/.test(String(refusal?.message)),
      `refused for another reason: ${refusal?.message}`);
  });

  return { passed, failed, errors };
}
