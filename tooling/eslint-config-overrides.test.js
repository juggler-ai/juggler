//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Cases for tooling/eslint.config.js's no-restricted-syntax overrides. Run by
 * `make lint-js` from the repo root; exits 1 naming every case that disagrees.
 *
 * Flat config replaces a rule's options outright, so a block that sets
 * no-restricted-syntax for its files drops every guard it does not restate.
 * Each case lints a snippet as if it were a file one override covers, through
 * the real config, and checks that a guard the override does not exempt still
 * fires there — and that the one it does exempt does not.
 */

import { log } from 'node:console';
import process from 'node:process';
import { ESLint } from 'eslint';

const eslint = new ESLint({ overrideConfigFile: 'tooling/eslint.config.js', cwd: process.cwd() });

// One violation of each guarded group, and a fragment of its message.
const WINDOW_SINGLETON = { code: 'export const bus = window.eventBus;\n', message: 'via window globals' };
const OPS_CALL = { code: "import { apiUrl } from './x.js';\nexport const u = apiUrl('/ops/call');\n", message: '/api/ops/call' };
const STRING_ERROR = { code: 'export function f(err) { return String(err); }\n', message: 'String(error)' };
const ITEMS_PUSH = { code: 'export function f(c) { c.items.push(1); }\n', message: 'Direct mutation of .items' };
const TOOL_NAME = { code: "export function f(toolName) { return toolName === 'bash'; }\n", message: 'tool-name comparison' };
const DISPATCH = { code: 'export function f(e) { document.dispatchEvent(e); }\n', message: 'document.dispatchEvent in plugins' };
const PLUGIN_ITEMS_PUSH = { code: ITEMS_PUSH.code, message: 'Direct Yjs mutations in plugins' };

// file: a path one override covers (it need not exist); fires: what must
// still be reported there; exempt: what that override deliberately allows.
const CASES = [
  { file: 'web/js/services/ops-api.js', fires: [WINDOW_SINGLETON, STRING_ERROR, ITEMS_PUSH, TOOL_NAME], exempt: [OPS_CALL] },
  { file: 'web/js/services/action-executor.js', fires: [WINDOW_SINGLETON, STRING_ERROR], exempt: [OPS_CALL] },
  { file: 'web/js/model/conversation.js', fires: [WINDOW_SINGLETON, OPS_CALL, STRING_ERROR, ITEMS_PUSH, TOOL_NAME], exempt: [] },
  { file: 'web/js/services/response-handler.js', fires: [WINDOW_SINGLETON, OPS_CALL, STRING_ERROR, TOOL_NAME], exempt: [] },
  { file: 'web/sdk/lib/error-utils.js', fires: [WINDOW_SINGLETON, OPS_CALL, TOOL_NAME], exempt: [STRING_ERROR] },
  { file: 'web/js/engine-worker-runtime.js', fires: [WINDOW_SINGLETON, OPS_CALL], exempt: [STRING_ERROR] },
  { file: 'web/extensions/juggler-core/context-items/read-history.js', fires: [WINDOW_SINGLETON, OPS_CALL, ITEMS_PUSH], exempt: [STRING_ERROR, TOOL_NAME] },
  { file: 'web/extensions/juggler-core/context-items/bash-context-item.js', fires: [WINDOW_SINGLETON, OPS_CALL, PLUGIN_ITEMS_PUSH, DISPATCH], exempt: [STRING_ERROR, TOOL_NAME] },
  { file: 'web/sdk/context-item.js', fires: [WINDOW_SINGLETON, OPS_CALL, STRING_ERROR, ITEMS_PUSH], exempt: [TOOL_NAME] },
];

/**
 * The no-restricted-syntax messages ESLint reports for code linted as file.
 * @param {string} code
 * @param {string} file
 * @returns {Promise<string[]>} The messages
 */
async function restrictedSyntax(code, file) {
  const [result] = await eslint.lintText(code, { filePath: file });
  return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-syntax').map((m) => m.message);
}

const failures = [];
for (const { file, fires, exempt } of CASES) {
  for (const v of fires) {
    const messages = await restrictedSyntax(v.code, file);
    if (!messages.some((m) => m.includes(v.message))) failures.push(`${file}: "${v.message}" not reported (got ${JSON.stringify(messages)})`);
  }
  for (const v of exempt) {
    const messages = await restrictedSyntax(v.code, file);
    if (messages.some((m) => m.includes(v.message))) failures.push(`${file}: "${v.message}" reported, but this file is exempt from it`);
  }
}

if (failures.length > 0) {
  log(`eslint config overrides: ${failures.length} case(s) disagree:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
log('eslint config overrides: all cases pass');
