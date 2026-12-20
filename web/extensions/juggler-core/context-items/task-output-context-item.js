//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import ContextItem from 'juggler/context-item';
import { shellOutputDelta } from 'juggler/ops';
import { translator, markUntranslated, markForTranslation } from 'juggler/i18n';

const t = translator('@juggler/core');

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
        description: markUntranslated('Read a background task\'s status and only the NEW output since your last read (tasks started by Monitor or bash run_in_background), plus the exit code once finished — polling is cheap and never repeats output. To learn of completion without polling, prefer an `until … done` guard in the background command, or Monitor.'),
        input_schema: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: markUntranslated('The task id returned when the background task was started.')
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
    return { valid: true, params: toolInput };
  }

  /**
   * @param {Record<string, unknown>} params - Prepared params
   * @returns {Promise<Record<string, unknown>>} Task output result
   */
  async execute(params) {
    // The conversation goes with the id: reading a task's output advances a
    // cursor, so a read aimed at the wrong conversation would consume output
    // meant for someone else rather than merely showing it.
    const result = await shellOutputDelta({
      taskId: /** @type {string} */ (params.task_id),
      convId: this.conversation.id,
    });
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
