//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * A thread's skills, read from the document: the snapshot its standing Skills
 * item froze, and the skills its `skill` calls have put in context.
 *
 * Context-item instances are transient — the engine builds a fresh one for
 * every tool call — so nothing a `skill` call needs to know about its thread
 * may live on the instance. These readers are where it comes from instead.
 * @module lib/thread-skills
 */

import { isToolActionMessage, TOOL_STATES } from 'juggler/model';
import { toolActionResultField } from './tool-action-result.js';

/**
 * The skill snapshot the thread's standing Skills item froze when the
 * conversation was seeded.
 * @param {any} messageThread - The message thread
 * @returns {import('../../../js/services/skills.js').SkillMeta[]|null} The frozen rows, or null when the thread has no seeded Skills item
 */
export function frozenSkillSnapshot(messageThread) {
  let items;
  try {
    items = messageThread?.contextItems;
  } catch {
    return null;
  }
  if (!Array.isArray(items)) return null;
  for (const ci of items) {
    const skills = /** @type {any} */ (ci)?.data?.skills;
    if (/** @type {any} */ (ci?.constructor)?.MANIFEST?.id === 'skill' && Array.isArray(skills)) {
      return skills;
    }
  }
  return null;
}

/**
 * The names of the skills whose instructions are in this thread's context: one
 * per `skill` call that completed with the body, in the order they were loaded.
 * A failed call or an "already loaded" notice put nothing in context, so
 * neither counts. Calls compaction folded away are no longer in the thread, so
 * they don't count either — the model no longer has those instructions.
 * @param {any} messageThread - The message thread
 * @param {{exceptToolUseId?: string}} [opts] - A call to leave out (the one asking)
 * @returns {string[]} Skill names, unique
 */
export function loadedSkillNames(messageThread, { exceptToolUseId } = {}) {
  /** @type {string[]} */
  const names = [];
  let items;
  try {
    items = messageThread?.items;
  } catch {
    return names;
  }
  if (!Array.isArray(items)) return names;
  for (const m of items) {
    if (!isToolActionMessage(m) || m.get('toolName') !== 'skill') continue;
    if (exceptToolUseId && m.get('toolUseId') === exceptToolUseId) continue;
    if (m.get('state') !== TOOL_STATES.COMPLETED) continue;
    const toolAction = /** @type {import('yjs').Map<unknown>} */ (/** @type {unknown} */ (m));
    if (toolActionResultField(toolAction, 'isError') === true) continue;
    const full = toolActionResultField(toolAction, 'fullResult');
    if (full?.success === false) continue;
    const data = /** @type {any} */ (full?.result);
    if (data && typeof data === 'object' && data.alreadyLoaded === true) continue;
    const input = /** @type {any} */ (m.get('toolInput'));
    const raw = input && typeof input.get === 'function' ? input.get('name') : input?.name;
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}
