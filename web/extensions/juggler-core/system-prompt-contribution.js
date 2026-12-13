//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Juggler Core's system-prompt contribution.
 *
 * Scope: ONLY per-tool usage guidance, each section gated on the plugin that
 * provides the tool (`has(id)`), so the prompt never advertises a tool the user
 * has disabled. This is factual "how to drive these specific tools" text — not
 * persona, tone, or general working style. Tool-independent, opinion-free
 * guidance (identity, working loop, code quality, code references) lives in the
 * editable system-prompt presets instead, where the user can see and change it.
 *
 * The default export is a PURE function of the enabled-plugin set, so its output
 * is cache-stable across turns and strategy changes — it belongs in the cached
 * system-prompt anchor, not the per-turn message stream. Keep additions terse:
 * this text is a permanent resident of every turn's context, billed at the
 * cache-read rate.
 * @module juggler-core/system-prompt-contribution
 */

import { statePath } from './lib/project-state.js';

/**
 * Build Juggler Core's contribution to the system prompt.
 * @param {object} args
 * @param {string[]} args.enabledPluginIds - Capability ids currently enabled
 *   (catalog minus the disabled set). Sections gate on membership.
 * @param {string} [args.projectPath] - The project root, as the session reports it
 * @param {string} [args.stateDir] - The project's state folder, as the session
 *   reports it; the memory file is named there when it is outside the project
 *   (`lib/project-state.js`), and as `.juggler/MEMORY.md` otherwise
 * @returns {string} Guidance text (possibly empty), sections separated by blank lines
 */
export default function systemPromptContribution({ enabledPluginIds, projectPath, stateDir }) {
  const ids = Array.isArray(enabledPluginIds) ? enabledPluginIds : [];
  const has = (/** @type {string} */ id) => ids.includes(id);

  // Tool Usage — one parent section; each subsection gates on its plugin so
  // the prompt never advertises a tool the user has disabled. Everything here
  // is per-tool guidance; general working style lives in the prompt presets.
  /** @type {string[]} */
  const toolUsage = [];

  // Prefer specialized tools over shelling out to bash.
  /** @type {string[]} */
  const preferLines = [];
  if (has('read-file')) preferLines.push('- **read** for reading files (not cat/head/tail)');
  if (has('write-file')) preferLines.push('- **write** for creating files (not echo/cat)');
  if (has('replace-text')) preferLines.push('- **edit** for editing files (not sed/awk)');
  if (has('search')) preferLines.push('- **grep** for searching file contents (not grep/rg in bash)');
  if (has('glob')) preferLines.push('- **glob** for finding files by name (not find/ls)');
  if (preferLines.length > 0) {
    const lead = has('execute')
      ? '### Prefer specialized tools over bash\nUse the dedicated tool instead of shelling out for the same job:'
      : '### Specialized tools';
    toolUsage.push(lead + '\n' + preferLines.join('\n'));
  }

  // Batching — only meaningful when more than one tool can run; describes how to
  // issue tool calls, so it is per-tool guidance rather than general style.
  /** @type {string[]} */
  const batchLines = [
    '- Call independent tools in parallel.'
  ];
  if (has('batch')) {
    batchLines.push('- Use batch_read / batch_grep for independent reads or searches when you need their contents.');
  }
  toolUsage.push('### Tool Batching\n' + batchLines.join('\n'));

  // Context economy — every tool whose point is doing work without putting it
  // in the transcript, explained once and side by side, because the choice
  // between them (a script vs. a sub-agent) is what the model gets wrong when
  // each is described alone. Each line gates on its own plugin.
  /** @type {string[]} */
  const economyLines = [];
  if (has('explore-code')) {
    economyLines.push(
      '- **`query_code`** — use it instead of several read/grep/glob calls when you need only selected or ' +
      'computed results; only what the script returns comes back.'
    );
  }
  if (has('run-code')) {
    // A strategy that withholds writes withholds it, so the line says "where
    // it is offered" rather than promising a tool a stricter thread lacks. The
    // rest is in run_code's own description, which every request carries too.
    economyLines.push(
      '- **A program of tool calls → `run_code`.** Where it is offered, use it for work that loops, branches ' +
      'or aggregates over many tool calls.'
    );
  }
  if (has('explore-agent')) {
    economyLines.push(
      '- **Codebase investigation → `Explore`.** For questions requiring reading and judgement, not just computation.'
    );
  }
  if (has('research-agent')) {
    economyLines.push(
      '- **Web investigation → `Research`.** For questions requiring several sources.'
    );
  }
  if (has('web-fetch')) {
    economyLines.push(
      '- **One fact from one large page → `WebFetch` with a `prompt`.** Omit `prompt` to read the page yourself.'
    );
  }
  if (has('thread')) {
    economyLines.push(
      '- **A self-contained sub-task → `create_thread`.** Give each thread one task and all necessary context; ' +
      'its result returns here. The user can open a thread and work in it too. Never ask it to spawn threads.'
    );
  }
  if (economyLines.length > 0) {
    let economy = '### Keeping intermediate work out of context\n' +
      'Choose by what the work needs; only results enter this conversation:\n' + economyLines.join('\n');
    if (has('explore-code') && (has('explore-agent') || has('research-agent') || has('thread'))) {
      economy += '\nPrefer `query_code` over a sub-agent when a script can answer it.';
    }
    toolUsage.push(economy);
  }

  if (has('new-conversation')) {
    toolUsage.push(
      '### Separate work — use new_conversation\n' +
      'Use `new_conversation` for an independent line of work in its own tab, or when asked for a new ' +
      'conversation, new tab, or new chat. It never reports back; supply a self-contained message.' +
      (has('thread') ? ' Wanting to interact with the work is no reason to choose new_conversation ' +
        'over create_thread: users can work inside threads too.' : '')
    );
  }

  // The model of work the agent starts. Words only — the tiers are the user's
  // settings, resolved when the call is made — so the text is the same for
  // every user and every provider, and the prompt cache never sees it move.
  if (has('thread') || has('new-conversation')) {
    toolUsage.push(
      '### Choosing a model for work you start\n' +
      'Pass `cheap` for mechanical or bulk work and `standard` when full capability is unnecessary; unless ' +
      'the user has set it, `standard` never costs more than your model. ' +
      (has('thread') ? 'For a thread needing your full capability, omit `model` to inherit yours. ' : '') +
      (has('new-conversation') ? 'A new conversation\'s omitted model follows the user\'s settings. ' : '') +
      'Request `advanced` only when it plainly matters; ' +
      'respect a model-choice refusal and use its suggested alternative. Pass a model id only when the user named it.'
    );
  }

  // fresh_context, and the meter the worker says before each model call that
  // is offered it (worker/meter.go). Descriptive only: when to hand off is the
  // model's call, made from the meter.
  if (has('fresh-context')) {
    toolUsage.push(
      '### Your context\n' +
      'The `meter:` line before each model call shows context size against the window. `fresh_context` ' +
      'continues this conversation from your note, with the same workspace, background tasks and todo list. ' +
      'Everything before it folds away except standing context and, in a sub-thread, the message that started ' +
      'the current run. Earlier user messages fold too: preserve their relevant requirements in the note. ' +
      'Earlier thread/session handles cannot be continued afterwards. Call it alone, with no other tool calls ' +
      'in the response.'
    );
  }

  // Planning vs tracking — steer the model between the two checklist tools:
  // `todo` for its own live progress tracking, `plan` for an approval-gated
  // proposal. Gated so it only mentions the tools actually enabled.
  if (has('plan') || has('todo')) {
    /** @type {string[]} */
    const planTrack = ['### Planning vs tracking'];
    if (has('todo')) {
      planTrack.push(
        'Use `todo` to track multi-step work' + (has('plan') ? ' unless an approved plan already tracks it' : '') +
        '. Replace the full list each call; at most one item in_progress, none when finished.'
      );
    }
    if (has('plan')) {
      planTrack.push(
        'Use `plan` only when asked or when an approach warrants user approval, then track its execution there. ' +
        'Steps must name the files, changes and verification — not just a bare checklist.'
      );
    }
    toolUsage.push(planTrack.join('\n'));
  }

  /** @type {string[]} */
  const sections = [];

  if (toolUsage.length > 0) {
    sections.push('## Tool Usage\n\n' + toolUsage.join('\n\n'));
  }

  // Memory — durable, cross-session project facts. Gated on the memory plugin.
  // The tool only gets used if the prompt tells the model when to reach for it;
  // without this, project memory stays empty.
  if (has('memory')) {
    sections.push(
      '## Memory\n' +
      'Use `memory` for durable project facts, not task progress: `remember` one concise fact per call, ' +
      '`forget` stale ones; to revise a fact, `forget` it then `remember` the new one. ' +
      `The injected \`${statePath(projectPath, stateDir, 'MEMORY.md')}\` block is frozen for this conversation; ` +
      'changes reach future conversations. Never re-read the file.'
    );
  }

  // define_command — offer to save a repeatable workflow as a user-defined slash
  // command. Gated on the plugin so the prompt never advertises it when disabled.
  if (has('define-command')) {
    sections.push(
      '## Custom slash commands\n' +
      'When asked to save a prompt or workflow as a reusable command, offer `define_command`.'
    );
  }

  return sections.join('\n\n');
}
