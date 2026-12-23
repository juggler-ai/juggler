//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import BaseMessage from './base-message.js';
import './action-confirmation.js';
import { renderResultStatusMessage } from '../../sdk/lib/html.js';
import { wrapWithIcon, TYPE_ICONS } from '../utils/icon-message-renderer.js';
import { itemField, TOOL_STATES } from '../../sdk/lib/message.js';
import { t, markForTranslation } from '../../sdk/lib/i18n.js';

/** The row's lozenge. */
const TYPE_NAME = markForTranslation('Permission');

/**
 * How an agent's kind of answer is drawn: its allows as the approve buttons,
 * an allow-always as the don't-ask-again one, its rejects as the deny ones.
 * @type {Record<string, string>}
 */
const STYLE_BY_KIND = {
  allow_once: 'primary',
  allow_always: 'primary-always',
  reject_once: 'secondary',
  reject_always: 'danger',
};

/**
 * @typedef {object} ProviderAsk
 * @property {string} title - What the agent asks to do, in its own words
 * @property {string} [kind] - The agent's kind of action
 * @property {string} [agent] - Who asks
 * @property {Array<{id: string, label: string, kind?: string}>} options - Its answers
 */

/**
 * A question a provider put to the user in the middle of a turn: an agent
 * running its own loop (an ACP agent such as Antigravity) asking permission to
 * act. The turn is waiting on it — the agent cannot go on until it is answered
 * — so while it is pending the row offers answers, and once answered it says
 * what was chosen.
 *
 * What the agent asks to do is first ruled on by Juggler's own approval rules
 * (cmd/juggler/worker/provider_ask.go). A question those rules would ask
 * about carries the buttons Juggler's own call would offer (`ask-buttons`),
 * and the row offers those: a "don't ask again" saves a Juggler rule, and the
 * worker answers the agent with its own allow or refusal. A question the rules
 * cannot rule on offers the agent's own options, and the one chosen is the
 * agent's answer.
 *
 * Driven by attributes (`ask-data`, `ask-buttons`, `ask-state`, `ask-answer`),
 * which updateFromItem keeps in step with the item.
 */
class ProviderAskMessage extends BaseMessage {
  static get observedAttributes() {
    return ['ask-data', 'ask-buttons', 'ask-state', 'ask-answer'];
  }

  /** @returns {Array<import('./action-confirmation.js').ApprovalOption>} Juggler's own buttons, or none */
  get jugglerButtons() {
    try {
      const buttons = JSON.parse(this.getAttribute('ask-buttons') || '[]');
      return Array.isArray(buttons) ? buttons : [];
    } catch {
      return [];
    }
  }

  /** @returns {ProviderAsk} The question */
  get ask() {
    try {
      const ask = JSON.parse(this.getAttribute('ask-data') || '{}');
      return { title: '', options: [], ...ask };
    } catch {
      return { title: '', options: [] };
    }
  }

  /**
   * Keep the row in step with its item as it is answered or settled.
   * @param {any} item - The live item
   */
  updateFromItem(item) {
    const state = String(itemField(item, 'state') || '');
    const answer = String(itemField(item, 'approvalResponse') || '');
    if (this.getAttribute('ask-state') !== state) this.setAttribute('ask-state', state);
    if (this.getAttribute('ask-answer') !== answer) this.setAttribute('ask-answer', answer);
  }

  /**
   * The one-line summary: who asks for what, and how it ended.
   * @param {ProviderAsk} ask - The question
   * @param {string} state - The item's state
   * @returns {string} The line
   */
  summary(ask, state) {
    // The agent's own words, untranslated; ACP requires a title, so the kind
    // stands in only for an agent that sends none.
    const title = ask.title || ask.kind || '?';
    const agent = ask.agent || '';
    if (state === TOOL_STATES.PENDING) {
      return agent ? t('{agent} asks permission: {title}', { agent, title }) : t('The agent asks permission: {title}', { title });
    }
    if (state === TOOL_STATES.COMPLETED) {
      const answer = this.getAttribute('ask-answer') || '';
      // Juggler's labels are English sources, drawn in the viewer's language;
      // the agent's are its own words.
      const button = this.jugglerButtons.find((b) => b.value === answer);
      const choice = button ? t(button.label) : (ask.options.find((o) => o.id === answer)?.label || answer);
      return t('{title}: you chose {choice}', { title, choice });
    }
    return t('{title}: not allowed', { title });
  }

  /** @override */
  render() {
    const ask = this.ask;
    const state = this.getAttribute('ask-state') || '';
    const article = document.createElement('article');
    article.className = 'provider-ask-row';
    const body = renderResultStatusMessage({ typeName: t(TYPE_NAME), summary: this.summary(ask, state) });
    article.appendChild(wrapWithIcon(body, { color: 'amber', iconSvg: TYPE_ICONS.action }));

    const jugglerButtons = this.jugglerButtons;
    if (state === TOOL_STATES.PENDING && (jugglerButtons.length > 0 || ask.options.length > 0)) {
      const container = document.createElement('div');
      container.className = 'provider-ask-approval message-row-body';
      const buttons = /** @type {any} */ (document.createElement('action-confirmation'));
      buttons.className = 'action-confirmation';
      /** @type {Array<import('./action-confirmation.js').ApprovalOption>} */
      const options = jugglerButtons.length > 0 ? jugglerButtons : ask.options.map((o) => ({
        label: o.label || o.id,
        value: o.id,
        style: STYLE_BY_KIND[o.kind || ''] || 'secondary',
      }));
      buttons.setOptions({ options }, (/** @type {string} */ value) => {
        const chosen = options.find((o) => o.value === value);
        const id = this.itemId;
        if (id) this._getMessageThread()?.answerProviderAsk(id, chosen ? value : null, jugglerButtons.length > 0 ? chosen : undefined);
      });
      container.appendChild(buttons);
      article.appendChild(container);
    }
    this.replaceChildren(article);
  }
}

customElements.define('provider-ask-message', ProviderAskMessage);
