//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import ContextItem from 'juggler/context-item';
import { shellOutputDelta, TASK_OUTPUT_DEFAULT_WAIT_MS, TASK_OUTPUT_MAX_WAIT_MS } from 'juggler/ops';
import { translator, markUntranslated, markForTranslation } from 'juggler/i18n';

const t = translator('@juggler/core');

/**
 * The longest one held read waits. A held read sends nothing until it answers,
 * and Node's fetch (the engine host of `juggler run`) gives up on a response
 * whose headers take more than 300 s, so a longer wait is made of reads this
 * long — the default wait, which every engine host holds.
 */
const WAIT_SLICE_MS = TASK_OUTPUT_DEFAULT_WAIT_MS;

/**
 * TaskOutputContextItem — read the captured output of a background task started
 * by `Monitor` or by `bash` with `run_in_background`.
 * @class
 * @augments ContextItem
 */
class TaskOutputContextItem extends ContextItem {
  static MANIFEST = {
    id: 'task-output',
    name: 'Task output',
    version: '1.0.0',
    description: 'Read output from a background task',
    author: 'Juggler Team',
    requiresApproval: false
  };

  /** @returns {{color: string, icon?: string}} Badge options */
  static getBadgeOptions() {
    return { color: 'execute', icon: 'icon-terminal' };
  }

  /** @returns {string} Short type label */
  static getTypeName() {
    return markForTranslation('Task output');
  }

  /**
   * @returns {Array<{name: string, category: string, description: string, input_schema: import('juggler/strategy-type').JSONObjectSchema}>} Tool definitions
   */
  static getToolDefinitions() {
    return [
      {
        name: 'TaskOutput',
        category: 'read',
        description: markUntranslated(`Read a background task's status and only the NEW output since your last read (tasks started by Monitor or bash run_in_background), plus the exit code once finished; output is never repeated. By default a read of a running task waits for it to finish, up to \`timeout\` (default ${TASK_OUTPUT_DEFAULT_WAIT_MS / 1000}s), so call it again only once that wait has passed — never in a tight loop. Pass block: false to look without waiting.`),
        input_schema: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: markUntranslated('The task id returned when the background task was started.')
            },
            block: {
              type: 'boolean',
              description: markUntranslated('Wait for a running task to finish before answering (default true).')
            },
            timeout: {
              type: 'number',
              description: markUntranslated(`How long to wait, in milliseconds, when block is true (default ${TASK_OUTPUT_DEFAULT_WAIT_MS}, max ${TASK_OUTPUT_MAX_WAIT_MS}).`)
            }
          },
          required: ['task_id']
        }
      }
    ];
  }

  /**
   * @override
   * @param {Record<string, unknown>} toolInput - Raw parameters
   * @returns {Promise<import('juggler/context-item').ValidationResult>} Validation result
   */
  async validate(toolInput) {
    if (!toolInput.task_id || typeof toolInput.task_id !== 'string') {
      return { valid: false, error: 'Missing required parameter: task_id' };
    }
    if (toolInput.block !== undefined && typeof toolInput.block !== 'boolean') {
      return { valid: false, error: 'block must be true or false' };
    }
    const timeout = toolInput.timeout;
    if (timeout !== undefined && (typeof timeout !== 'number' || !(timeout >= 0))) {
      return { valid: false, error: 'timeout must be a number of milliseconds, 0 or more' };
    }
    const waitMs = toolInput.block === false ? 0 : Math.min(timeout ?? TASK_OUTPUT_DEFAULT_WAIT_MS, TASK_OUTPUT_MAX_WAIT_MS);
    return { valid: true, params: { ...toolInput, waitMs } };
  }

  /**
   * @param {Record<string, unknown>} params - Prepared params
   * @returns {Promise<Record<string, unknown>>} Task output result
   */
  async execute(params) {
    // A wait is spent in reads of at most WAIT_SLICE_MS, each advancing the
    // cursor, until the task stops running or the wait is used up; the answer
    // is the last read's, with every read's new output joined.
    let remaining = /** @type {number} */ (params.waitMs ?? 0);
    /** @type {string[]} */
    const output = [];
    let reads = 0;
    /** @type {Record<string, unknown>} */
    let result;
    do {
      const waitMs = Math.min(remaining, WAIT_SLICE_MS);
      remaining -= waitMs;
      result = await this.readOutputDelta({ taskId: /** @type {string} */ (params.task_id), waitMs });
      reads++;
      if (typeof result.output === 'string') output.push(result.output);
    } while (remaining > 0 && result.status === 'running');
    return reads > 1 ? { ...result, output: output.join('') } : result;
  }

  /**
   * One read of the task's new output, waiting up to `waitMs` for it to end.
   * @param {{taskId: string, waitMs: number}} read - The task and how long to wait
   * @returns {Promise<Record<string, unknown>>} The read's result
   */
  async readOutputDelta({ taskId, waitMs }) {
    // The conversation goes with the id: reading a task's output advances a
    // cursor, so a read aimed at the wrong conversation would consume output
    // meant for someone else rather than merely showing it.
    // The signal ends a wait the user stops, on the server too.
    const result = await shellOutputDelta({ taskId, convId: this.conversation.id, waitMs }, this.signal);
    return /** @type {Record<string, unknown>} */ (result);
  }

  /**
   * @param {import('juggler/context-item').Outcome} outcome - Action outcome
   * @returns {import('juggler/context-item').ItemSummary} Formatted result
   */
  getSummary(outcome) {
    if (!outcome.success) {
      return this.failureSummary(outcome.error || 'Failed to read task output');
    }
    const result = /** @type {{task_id?: string, status?: string, output?: string, exitCode?: number, error?: string, outputFile?: string}} */ (outcome.result);

    if (result.status === 'not_found') {
      return this.failureSummary(`Task ${result.task_id || ''} not found (it may have already finished and been reaped).`);
    }

    let summary = `Status: ${result.status || 'unknown'}`;
    if (result.exitCode !== undefined) summary += ` (exit code ${result.exitCode})`;
    summary += '\n\n' + (result.output || '(no new output since last read)');
    if (result.error) summary += `\n\n${result.error}`;

    return this.successSummary(this.truncateForLLM(summary, { savedTo: result.outputFile }));
  }

  /**
   * @override
   * @param {import('../../../js/services/action-executor.js').ActionStatus|null} actionStatus - Action status
   * @param {Record<string, unknown>} toolInput - Original tool input
   * @returns {import('juggler/context-item').ResultStatusMessage|null} Status message config
   */
  getStatusUI(actionStatus, toolInput) {
    const taskId = String(toolInput?.task_id || '');
    return this.buildStatusUI(actionStatus, {
      pending: t('Reading output of {taskId}...', { taskId }),
      success: t('Read output of {taskId}', { taskId }),
      failurePrefix: t('Failed to read task output')
    });
  }

  /**
   * @override
   * @returns {string} Section label
   */
  static getResultSectionLabel() {
    return t('Output');
  }

  /**
   * Render the properties-panel detail view. Without this the panel falls back
   * to dumping the raw `{task_id}` input as JSON; instead show the task id as a
   * labeled property. The captured output renders below in the shared Result
   * section (terminal-formatted via {@link rendersTerminalOutput}).
   * @override
   * @param {HTMLElement} wrapper
   * @param {import('juggler/context-item').ToolActionRenderContext} ctx
   * @returns {void}
   */
  renderToolActionDetails(wrapper, ctx) {
    const { input, helpers } = ctx;
    helpers.addSubsection(wrapper, t('Task'), String(input.task_id || ''), 'properties-panel-code');
  }

  /**
   * @override
   * @returns {boolean} Render terminal output with ANSI colours
   */
  static rendersTerminalOutput() {
    return true;
  }
}

export default TaskOutputContextItem;
