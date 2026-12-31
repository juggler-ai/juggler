//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import ContextItem from 'juggler/context-item';
import { translator, markUntranslated, markForTranslation } from 'juggler/i18n';
import { createUserMessage } from 'juggler/model';
import { decodeHtmlEntities } from 'juggler/utils/html';
import { toolActionResultData } from '../lib/tool-action-result.js';
import { loadedSkillNames } from '../lib/thread-skills.js';
import {
  agentConversationsCopySettings,
  agentConversationsInheritModel,
  agentConversationsInheritStrategy
} from '../../../js/services/agent-conversation-settings.js';
import { resolveAgentModel } from 'juggler/ops';
import { modelChoiceProperty } from '../lib/model-choice.js';

const t = translator('@juggler/core');

/**
 * NewConversationContextItem — the `new_conversation` tool.
 *
 * Creates a brand-new, independent top-level conversation seeded with an
 * initial message the model supplies, and switches every viewer to it. Unlike
 * `create_thread`, this is NOT a sub-task that reports back: the new
 * conversation is a peer of the current one (its own tab), runs on its own, and
 * returns nothing to the caller beyond a confirmation that it was created.
 *
 * ## Execution
 *
 * `execute()` runs in the engine, which owns conversation creation and turn
 * driving. It calls `session.createConversation(..., { focus: true })` — a POST
 * that makes the server create the folder, seed the default model, and broadcast
 * `created` (every viewer builds a tab) followed by `focus` (viewers switch to
 * it). The engine can't move viewer focus locally because
 * `visibleConversationId` is per-client state, so the `focus` broadcast is the
 * only way a headless creator brings viewers along.
 *
 * The focus request is attributed with `focusFrom` — this conversation's id — so
 * it never yanks the user out of unrelated work: a viewer follows only when it
 * is showing the conversation that asked and its composer is empty (see
 * `Session.shouldFollowRequest`). Anyone else just gains a new tab.
 *
 * What it takes from the thread that called the tool is three per-project
 * choices in Settings → Sub-agents (`services/agent-conversation-settings.js`):
 *  - its system prompt and conversation-scoped permissions
 *    (`Conversation.copySettingsTo`), and the skills loaded in it, loaded again
 *    by visible `skill` calls — unless the user turns that off;
 *  - its model, unless the user chooses the default model instead;
 *  - its strategy only if the user opts in. Otherwise the conversation starts
 *    on the project's default strategy, as the + button's do, so a YOLO
 *    conversation does not hand its approval-free mode to work that runs on
 *    its own and never reports back.
 * The model is the one setting the call may choose: a `model` parameter names
 * a tier of the user's settings, or a model the user named, resolved
 * server-side under the user's rule for how far agents may choose
 * (`resolveAgentModel`). Nothing else can be chosen, so the model can open a
 * conversation with no permissions beyond its own and those the user gives
 * every new conversation.
 *
 * The initial message is then seeded into the new conversation:
 *  - `autostart` (default): `sendMessage` posts the message AND starts the turn,
 *    so the new conversation begins working on its own immediately.
 *  - `autostart: false`: the message is inserted as a parked user item (no turn
 *    starts, exactly like a handoff's first message) — it waits for the user to
 *    press Send.
 * @class
 * @augments ContextItem
 */
class NewConversationContextItem extends ContextItem {
  static MANIFEST = {
    id: 'new-conversation',
    name: 'New conversation',
    version: '1.0.0',
    description: 'Create a new independent conversation seeded with an initial message',
    author: 'Juggler',
    requiresApproval: false
  };

  /**
   * Resolves the model the tool asks for. A property rather than a call to the
   * import so a test can stand in for the server's answer.
   * @type {typeof resolveAgentModel}
   */
  static resolveAgentModel = resolveAgentModel;

  /** @returns {{color: string, icon?: string}} Badge options */
  static getBadgeOptions() {
    return { color: 'thread', icon: 'icon-document' };
  }

  /**
   * The row is the only pointer this conversation keeps to a peer conversation
   * that was opened from it — and that peer reports nothing back. Folding it
   * into a collapsed run of tool uses would bury the one link to work happening
   * elsewhere.
   * @returns {boolean} False — new_conversation rows never fold into a tool group.
   */
  static isGroupable() {
    return false;
  }

  /** @returns {string} Short type label shown on the item badge and panel header */
  static getTypeName() {
    return markForTranslation('Created conversation');
  }

  /**
   * Get the `new_conversation` tool definition.
   * @returns {Array<{name: string, category: string, description: string, input_schema: import('juggler/strategy-type').JSONObjectSchema}>} Tool definitions
   */
  static getToolDefinitions() {
    return [
      {
        name: 'new_conversation',
        category: 'write',
        description: markUntranslated('Open a new, independent conversation ("new tab" / "new chat") seeded with an initial message. Unlike create_thread it is a peer, not a sub-task: it works on its own in its own tab and never reports back — you receive only a creation confirmation. It cannot see this conversation, so the message must carry every fact it needs. The user can work inside a create_thread thread too, so wanting to interact with the work is no reason to choose new_conversation over it. The user is taken to the new tab unless they have started typing or moved on; either way it opens and waits.'),
        input_schema: {
          type: 'object',
          properties: {
            message: {
              type: 'string',
              description: markUntranslated('The new conversation\'s first user message. Must be self-contained — it cannot see this conversation.')
            },
            name: {
              type: 'string',
              description: markUntranslated('Optional title. When omitted, it is left untitled for the user to name.')
            },
            autostart: {
              type: 'boolean',
              description: markUntranslated('Start work on the message immediately (default true). When false, the message is left ready to send so the user can review or edit it first.')
            },
            model: modelChoiceProperty(markUntranslated('it starts on the model the user\'s settings give a conversation you open'))
          },
          required: ['message']
        }
      }
    ];
  }

  /**
   * Validate parameters.
   * @override
   * @param {Record<string, unknown>} toolInput - Raw parameters from the LLM
   * @returns {Promise<import('juggler/context-item').ValidationResult>} Validation result
   */
  async validate(toolInput) {
    const message = toolInput?.message;
    if (typeof message !== 'string' || !message.trim()) {
      return { valid: false, error: 'Missing required parameter: message' };
    }
    return { valid: true, params: toolInput };
  }

  /**
   * Create the conversation, seed the initial message, and (via the create's
   * `focus` broadcast) switch every viewer to it.
   * @param {Record<string, unknown>} params - Validated params
   * @returns {Promise<Record<string, unknown>>} Result descriptor
   */
  async execute(params) {
    const message = String(params.message || '');
    // The name is displayed as text (tab titles use textContent), so decode any
    // entities a model escaped it with rather than showing "&lt;" to the user.
    // SanitizeName then makes it filesystem-safe server-side.
    const name = params.name ? decodeHtmlEntities(String(params.name)) : '';
    // Default true: omitted or any non-false value starts the turn.
    const autostart = params.autostart !== false;

    const session = this.session || this.conversation?.session;
    if (!session) {
      throw new Error('No session available to create a conversation');
    }

    // The thread the tool was called from: the one whose settings a copy takes.
    const sourceThread = this.messageThread || this.conversation?.rootMessageThread || null;
    const canCopy = !!(sourceThread && this.conversation);
    const copySettings = canCopy && agentConversationsCopySettings(session);
    const inheritModel = canCopy && agentConversationsInheritModel(session);
    const inheritStrategy = canCopy && agentConversationsInheritStrategy(session);

    // A model the call asks for is resolved before anything is created, so a
    // refusal leaves no empty tab behind, and against the caller's own model,
    // which an unset tier resolves to (or steps down from).
    const spec = typeof params.model === 'string' ? params.model.trim() : '';
    /** @type {{provider: string, model: string, thinking?: string, serviceTier?: string}|undefined} */
    let chosenModel;
    // What the call is told it got: the model, or the fallback that stood in
    // for the tier it asked for.
    let choice = '';
    if (spec) {
      const answer = await NewConversationContextItem.resolveAgentModel(spec, sourceThread?.modelConfig ?? null);
      if (answer.refusal || !answer.model) {
        throw new Error(answer.refusal || `No model resolved for "${spec}"`);
      }
      chosenModel = answer.model;
      choice = `${spec}: ${answer.fallback || `${chosenModel.provider}/${chosenModel.model}`}`;
    }

    // focus:true → the server broadcasts a "focus" op after "created" asking
    // viewers to switch to the new tab (the engine can't move viewer focus
    // itself). focusFrom attributes the request to the conversation the tool ran
    // in, so only a viewer actually watching it — and not mid-message — follows.
    const newId = await session.createConversation(name, {
      origin: 'new-conversation-tool',
      focus: true,
      focusFrom: this.conversation?.id || '',
      // The new conversation is spawned to carry on work that is about the
      // files in this one's workspace, so it is born working there too.
      workspaceId: this.conversation?.workspaceId || '',
      // Seeded for the strategy it starts on, so the opener's goes in here
      // rather than after (Conversation.copySettingsTo). Empty: the project's
      // default strategy, as the + button's get.
      strategyId: (inheritStrategy && sourceThread?.getEffectiveStrategyId()) || ''
    });

    const conv = session.getConversation(newId);
    if (!conv) {
      throw new Error('New conversation was created but is not available to seed');
    }
    const mt = conv.rootMessageThread;
    if (!mt) {
      throw new Error('New conversation has no root thread to seed');
    }

    // Model, system prompt and permissions, before the first message, so its
    // turn runs under them.
    /** @type {string[]} */
    let skills = [];
    if (sourceThread && this.conversation) {
      if (copySettings) {
        this.conversation.copySettingsTo(conv, sourceThread, { model: inheritModel });
        // The skills whose instructions are in the opening thread's context, loaded
        // again in the new one by the same visible `skill` calls a `$name` makes.
        skills = loadedSkillNames(sourceThread);
      } else if (inheritModel && sourceThread.modelConfig) {
        // Written whole, as the copy writes it, so a thinking level comes too.
        mt.modelConfig = { ...sourceThread.modelConfig };
      }
    }
    // After the copy, which would otherwise put the caller's model back. Written
    // whole, as the copy writes it, so the dials the choice carries come too.
    if (chosenModel) mt.modelConfig = { ...chosenModel };

    if (autostart) {
      // sendMessage posts the user message AND starts the turn in the new
      // conversation's worker. The skill calls land right after the message and
      // run before the reply, as for a typed `$name`.
      await conv.sendMessage(message, null, mt, skills.length ? { skills } : undefined);
    } else {
      // Parked: inserting a user item never starts a turn (only sendMessage /
      // needsStrategyRun do), so the new conversation waits for the user.
      mt.transact(() => {
        mt.insertItem(mt.items.length, createUserMessage(message));
      });
      // A send with skills and no text loads them and starts no turn, so the
      // message still waits for Continue — with the same layout a typed `$name`
      // gives: the message, then its skill calls. The start skills its
      // workspace gave it ride the same send (Conversation.sendMessage), and
      // need it even when this one names none: Continue never sends.
      if (skills.length || conv.startSkills.length) await conv.sendMessage('', null, mt, { skills });
    }

    return {
      conversationId: newId,
      name: session.getConversationName?.(newId) || name || newId,
      autostart,
      // What the call asked for and what it got, for the summary the model
      // reads; absent when it asked for nothing.
      ...(choice ? { model: choice } : {}),
      success: true
    };
  }

  /**
   * Format the outcome for the LLM.
   * @param {import('juggler/context-item').Outcome} outcome - Action outcome
   * @returns {import('juggler/context-item').ItemSummary} Formatted result
   */
  getSummary(outcome) {
    if (!outcome.success) {
      return this.failureSummary(outcome.error || 'Failed to create conversation');
    }

    const result = /** @type {{name?: string, autostart?: boolean, model?: string}} */ (outcome.result) || {};
    const label = result.name ? `"${result.name}"` : 'a new conversation';
    const runsOn = result.model ? ` It runs on ${result.model}.` : '';
    return this.successSummary((result.autostart
      ? `Created ${label} and started it working on your message. It runs independently in its own tab and does not report back here.`
      : `Created ${label} with your message ready to send (not started). It opens in its own tab for the user to review.`) + runsOn);
  }

  /**
   * The label shown after the badge: the new conversation's name. Prefers the
   * server-resolved name from the execute result, then the requested name, and
   * falls back to "Untitled conversation" when the conversation was created
   * without a name (the result's `name` then defaults to the raw id).
   * @param {{name?: string, conversationId?: string}} result - execute() result
   * @returns {string} Human-readable conversation name
   * @private
   */
  static _nameLabel(result) {
    const name = result && typeof result.name === 'string' ? result.name.trim() : '';
    if (name && name !== result.conversationId) {
      return name;
    }
    return t('Untitled conversation');
  }

  /**
   * Status UI for the `new_conversation` tool-action row: the standard type
   * badge ("Created conversation") followed by the new conversation's name.
   * @override
   * @param {import('../../../js/services/action-executor.js').ActionStatus|null} [actionStatus] - Execution status
   * @returns {import('juggler/context-item').ResultStatusMessage|null} Status message config
   */
  getStatusUI(actionStatus) {
    const typeName = this.getTypeLabel();
    if (!actionStatus || actionStatus.pending) {
      const summary = actionStatus ? t('Creating…') : t('New conversation');
      return { typeName, summary, status: actionStatus ? /** @type {const} */ ('running') : undefined };
    }
    if (actionStatus.success) {
      const result = /** @type {{name?: string, conversationId?: string}} */ (actionStatus.result || {});
      return { typeName, summary: NewConversationContextItem._nameLabel(result), status: /** @type {const} */ ('success') };
    }
    const { summary, status } = this.resolveTerminalStatus(actionStatus, t('Failed to create conversation'));
    return { typeName, summary, status };
  }

  /**
   * Properties panel for a `new_conversation` action. Instead of dumping the raw
   * tool-call JSON, show standard labeled property rows: the conversation Name,
   * the Prompt it was seeded with, and whether Autostart was on. Owns its whole
   * display, so the generic Result section is suppressed.
   * @override
   * @param {HTMLElement} wrapper - Section wrapper to append details into
   * @param {import('juggler/context-item').ToolActionRenderContext} ctx - Render context
   * @returns {{skipResultSection: boolean}} Suppress the generic result dump
   */
  renderToolActionDetails(wrapper, ctx) {
    const { input, helpers, toolAction } = ctx;
    const data = toolActionResultData(toolAction);

    // Prefer the server-resolved name; fall back to the requested one.
    const resolvedName = typeof data.name === 'string' ? data.name.trim() : '';
    const requestedName = typeof input.name === 'string' ? input.name.trim() : '';
    const name = (resolvedName && resolvedName !== data.conversationId ? resolvedName : '') || requestedName;
    helpers.addSubsection(wrapper, t('Name'), name || t('Untitled conversation'), 'properties-panel-code');

    const message = input.message !== null && input.message !== undefined ? String(input.message) : '';
    helpers.addSubsection(wrapper, t('Prompt'), message, 'properties-panel-code');

    // autostart defaults to true when omitted (see the tool schema).
    const autostart = input.autostart !== false;
    const autostartText = autostart
      ? t('On — the new conversation started working on the prompt immediately.')
      : t('Off — the prompt is parked in the new conversation, waiting for the user to press Send.');
    helpers.addSubsection(wrapper, t('Autostart'), autostartText, 'properties-panel-text');

    return { skipResultSection: true };
  }
}

export default NewConversationContextItem;
