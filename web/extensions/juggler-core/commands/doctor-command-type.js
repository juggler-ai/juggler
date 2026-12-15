//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import CommandType from 'juggler/command-type';
import { translator, markUntranslated } from 'juggler/i18n';
import { extractErrorMessage } from 'juggler/ui';
import { failedModules, extensionToolCosts } from 'juggler/registry';
import { ineffectiveRules } from 'juggler/model';

const t = translator('@juggler/core');

/**
 * The tokens past which an extension's tools are worth naming: what they add
 * to every request before the user has typed. The bundled extensions are the
 * agent's own tools and are never named.
 */
export const HEAVY_EXTENSION_TOKENS = 10_000;

/**
 * What /doctor asks the agent to do, around the scan's findings. The model
 * reads it, so it is English; the user sees it as the message they sent, so it
 * says plainly what it asks — above all, that nothing is changed until they
 * have agreed to it.
 */
export const DOCTOR_PROMPT_HEAD = markUntranslated(
  'Check this Juggler setup and tidy it up. Juggler\'s doctor scan found the following '
  + '(severity, id, what it found, the path, a suggested fix and who makes it):\n\n');

export const DOCTOR_PROMPT_TAIL = markUntranslated(
  '\nThen:\n'
  + '1. Review the instruction files every conversation here starts with: in the project, '
  + 'AGENTS.md, AGENTS.local.md, CLAUDE.md, CLAUDE.local.md, .claude.md, .cursorrules and '
  + '.instructions; the global ones of the same names in ~/.juggler and ~/.agents; and the '
  + 'project memory, MEMORY.md in the project\'s .juggler folder. Look for what you could learn '
  + 'from the code anyway, guidance duplicated or contradicted between files, facts that are no '
  + 'longer true, and guidance only some tasks need, which belongs in a skill. Read them; change '
  + 'nothing yet.\n'
  + '2. Report briefly: problems first, worst first, each with the fix you propose; then your '
  + 'suggestions for the instruction files, quoting the lines you would cut or move. A fix '
  + 'marked "advice" or "setting" is the user\'s to make: say what to do and where, and do not '
  + 'attempt it.\n'
  + '3. If there is anything you could fix, ask with AskUserQuestion, one question: fix '
  + 'everything you can (recommended), let me pick, or leave it as it is. For "let me pick", '
  + 'ask a second question with multiSelect, one option per fix, grouping fixes when there are '
  + 'more than four. If you cannot ask — AskUserQuestion is not among your tools — report and '
  + 'stop: change nothing.\n'
  + '4. Make only the fixes that were agreed, and say what you changed.\n\n'
  + 'Rules: the instruction files and MEMORY.md are yours to read, quote and edit. Never open, '
  + 'read, search, print or quote any other file under ~/.juggler or a .juggler folder — '
  + 'credentials.json, mcp.json, the env files and the rest hold API keys and tokens — not with '
  + 'a file tool and not with a shell command. Never delete a .corrupt copy or a cache folder '
  + 'unless that was agreed. Do not commit. If the scan found no problems and the instruction '
  + 'files are fine, say so in one line and stop.');

/**
 * The message /doctor sends for a scan's English brief.
 * @param {string} brief - The scan's findings as `doctor.FormatForAgent` wrote them, with any found here.
 * @returns {string} The prompt.
 */
export function doctorPrompt(brief) {
  return DOCTOR_PROMPT_HEAD + brief.trimEnd() + '\n' + DOCTOR_PROMPT_TAIL;
}

/**
 * What only this window can see, as brief lines in the server's format:
 * extension modules that failed to load here, extensions whose tools weigh on
 * every request, and saved permission rules that do nothing. A check that
 * cannot run is left out rather than failing the scan.
 * @param {import('juggler/command-type').default['messageThread']} thread - The thread /doctor runs in
 * @returns {Promise<string[]>} One line per finding
 */
export async function clientFindings(thread) {
  /** @type {string[]} */
  const lines = [];
  try {
    for (const { path, error } of failedModules()) {
      lines.push(`- [error] extensions.module:${path}: An extension module failed to load: ${error}. `
        + 'Whatever it provides is missing. Suggested fix (edit-file): Correct the module, or turn its extension off in Settings → Extensions');
    }
  } catch (err) {
    console.warn('[doctor] failed modules:', err);
  }
  try {
    for (const { extensionId, tools, tokens } of await extensionToolCosts(/** @type {any} */ (thread))) {
      if (extensionId.startsWith('@juggler/') || tokens <= HEAVY_EXTENSION_TOKENS) continue;
      lines.push(`- [warn] extensions.heavy:${extensionId}: Extension ${extensionId} adds about ${tokens} tokens to every `
        + `turn (${tools} tool${tools === 1 ? '' : 's'}). Suggested fix (setting): Turn off the tools you don't use, or the extension, in Settings → Extensions`);
    }
  } catch (err) {
    console.warn('[doctor] extension tool costs:', err);
  }
  try {
    for (const { rule, reason } of ineffectiveRules(/** @type {any} */ (thread))) {
      const what = `a ${rule.kind || '(no kind)'} rule for ${rule.itemType || '(no tool)'} saved for ${rule.scope === 'conversation' ? 'this conversation' : `the ${rule.scope}`}`;
      const why = reason === 'wrong-scope'
        ? 'that tool honours rules only per conversation, so it does nothing'
        : 'it names no tool or kind, so it matches nothing';
      lines.push(`- [warn] permissions.ineffective:${rule.id}: ${what}: ${why}. `
        + 'Suggested fix (setting): Remove it from the conversation\'s Permissions menu');
    }
  } catch (err) {
    console.warn('[doctor] permission rules:', err);
  }
  return lines;
}

/**
 * The server's brief with the window's own findings added: they go above the
 * line of checks that passed, and a "No problems found" the server wrote is
 * dropped when there is one.
 * @param {string} brief - `doctor.FormatForAgent`'s brief
 * @param {string[]} lines - {@link clientFindings}
 * @returns {string} The brief to send
 */
export function mergeBrief(brief, lines) {
  if (!lines.length) return brief;
  const rest = brief.split('\n').filter(l => l && l !== '- No problems found.');
  const passed = rest.filter(l => l.startsWith('- Passed: '));
  const found = rest.filter(l => !l.startsWith('- Passed: '));
  return [...found, ...lines, ...passed].join('\n') + '\n';
}

/**
 * Doctor command — check the setup, then have the agent offer the fixes.
 *
 * It runs the server's read-only scan (the `doctor` tool: config files that do
 * not parse, providers and MCP servers that cannot run, broken extensions,
 * skills, hooks and commands, several installed copies, missing workspaces,
 * prunable worktrees, oversized instruction files, disk use), adds what only
 * this window can see ({@link clientFindings}), and sends the findings as an
 * ordinary user turn on this thread, as /init does. The agent adds the review only judgement can make —
 * of the instruction files — and changes nothing until the user has said
 * which fixes to make, under the conversation's own permissions.
 */
class DoctorCommandType extends CommandType {
  static MANIFEST = {
    id: 'doctor',
    name: 'Check your setup',
    version: '1.0.0',
    description: 'Check configuration, providers, MCP servers and instruction files, then have the agent offer fixes',
    icon: 'icon-checklist',
    rejectWhileBusy: true,
  };

  /**
   * @returns {Promise<import('juggler/command-type').CommandResult>} Command result
   */
  async execute() {
    const thread = this.messageThread;
    if (!thread) return { handled: true, error: true, message: t('No conversation is open.') };
    let scan;
    try {
      scan = /** @type {{agent?: unknown}} */ (await this.ops.callTool('doctor', 'scan', {}));
    } catch (err) {
      return { handled: true, error: true, message: t('Couldn’t check the setup: {error}', { error: extractErrorMessage(err) }) };
    }
    if (typeof scan?.agent !== 'string') {
      return { handled: true, error: true, message: t('Couldn’t check the setup: {error}', { error: t('the server sent no report') }) };
    }
    const brief = mergeBrief(scan.agent, await clientFindings(thread));
    await thread.conversation.sendMessage(doctorPrompt(brief), thread.threadItemId ?? null, thread, { slashCommand: { name: 'doctor' } });
    return { handled: true };
  }
}

export default DoctorCommandType;
