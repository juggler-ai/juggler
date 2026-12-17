//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { stableHash, isTerminalId, MAX_TYPED_COMMAND } from '../lib/terminal-ids.js';

/**
 * The agent's side of the Terminal pin. Loaded in the engine worker, so it is
 * pure: no DOM, nothing at import.
 *
 * The agent gets one terminal per conversation — or one per `name`, when it
 * keeps several apart — so asking again reuses it rather than opening another.
 * A `command` is typed at that terminal's prompt for the user to read and run;
 * it is never run, because a terminal is not where the agent's commands are
 * approved. Every value here is a hash of the request, never a random one:
 * the tool normalizes a request twice, and both must agree.
 */

/**
 * Where a terminal starts: an absolute path as given, a relative one against
 * the conversation's root, '' for the root itself.
 * @param {unknown} cwd - The requested folder.
 * @param {string} root - The conversation's root, or ''.
 * @returns {string} The folder, or ''.
 */
function resolveCwd(cwd, root) {
  if (typeof cwd !== 'string') return '';
  const dir = cwd.trim();
  if (!dir) return '';
  if (dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\')) return dir;
  if (!root) return '';
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${dir.replace(/^\.[\\/]/, '')}`;
}

/**
 * The text to type for a command, or ''.
 * @param {unknown} command - The requested command.
 * @returns {string} The text.
 */
function commandText(command) {
  if (typeof command !== 'string') return '';
  return command.replace(/[\r\n]+$/, '').slice(0, MAX_TYPED_COMMAND);
}

/** @type {import('juggler/pinboard-item-type').PinAgentDescriptor} */
export default {
  id: 'terminal',
  description: 'An interactive terminal: a shell the user types into, running in the project. Open one when the user wants a terminal, or to hand them a command to run themselves — `command` is typed at the prompt and left for them to read and press Enter; it is never run for you, and you cannot read the terminal. Each conversation has its own terminal, reused by later requests; give a `name` to keep several apart.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'A command to type at the prompt for the user to run. Typed, not run: the user presses Enter.' },
      cwd: { type: 'string', description: 'The folder to start in, absolute or relative to your working root; defaults to the root. Only used when the terminal is first opened.' },
      name: { type: 'string', description: 'A short name for a terminal of its own (e.g. `server`, `tests`). Omit it to use this conversation\u2019s terminal.' },
      profile: { type: 'string', description: 'Which shell, when the user asked for one: `pwsh`, `powershell`, `cmd`, `gitbash` or `wsl:<distro>` on Windows; a shell\u2019s path such as `/bin/bash` elsewhere. Omit it for the user\u2019s default.' },
    },
    required: [],
  },
  normalize: (parameters, origin) => {
    const name = typeof parameters.name === 'string' ? parameters.name.trim().slice(0, 40) : '';
    const termId = isTerminalId(parameters.termId)
      ? /** @type {string} */ (parameters.termId)
      : `agent${stableHash(`${origin?.conversationId || ''}\n${name}`)}`;
    const cwd = resolveCwd(parameters.cwd, origin?.root || '');
    const profile = typeof parameters.profile === 'string' ? parameters.profile.trim() : '';
    const text = commandText(parameters.command);
    /** @type {Record<string, unknown>} */
    const out = { termId };
    if (name) out.name = name;
    if (profile) out.profile = profile;
    if (cwd) out.cwd = cwd;
    if (text) {
      out.typeIn = { text, nonce: stableHash(`${termId}\n${text}`) };
    } else if (parameters.typeIn && typeof parameters.typeIn === 'object') {
      // A stored config, read back to compare: its pending command stays as it is.
      out.typeIn = parameters.typeIn;
    }
    return out;
  },
  identity: (parameters) => (typeof parameters.termId === 'string' ? parameters.termId : ''),
  // Asked again with a command, the terminal already open gets it typed in. The
  // nonce chains from the last one, so the same command asked for twice is
  // typed twice — once per request.
  revisit: (existing, requested) => {
    const asked = /** @type {{text?: unknown}|undefined} */ (requested.typeIn);
    if (!asked || typeof asked.text !== 'string' || !asked.text) return null;
    const last = /** @type {{nonce?: unknown}|undefined} */ (existing.typeIn);
    const seed = typeof last?.nonce === 'string' ? last.nonce
      : (typeof existing.typedNonce === 'string' ? existing.typedNonce : '');
    const nonce = stableHash(`${seed}\n${existing.termId}\n${asked.text}`);
    return { ...existing, typeIn: { text: asked.text, nonce } };
  },
};
