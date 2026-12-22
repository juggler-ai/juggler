//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <empty-hint-tips> — the tips under the starting hint (see
 * {@link module:components/empty-hint-stack}): each tip in the nudge
 * catalogue ({@link module:services/guidance/nudge-catalogue}) that applies
 * where the hint is, as a small card with its buttons. A tip is about the
 * project in front of the user (it has no AGENTS.md), so it stays put rather
 * than taking turns; most of the time there is none and the element is empty
 * and `hidden`. Which tips apply is the engine's to say, from the `context`
 * the conversation area hands over.
 *
 * Settings › Appearance can switch tips off (the engine's guidanceShown); the
 * element then stays empty and hidden, and fills again on the switch's event.
 * @module components/empty-hint-tips
 */

import JugglerElement from './juggler-element.js';
import { allTips, guidanceShown, GUIDANCE_CHANGED_EVENT } from '../services/guidance/nudge-engine.js';
import { FACTS_CHANGED_EVENT } from '../services/guidance/facts.js';
import { t } from '../../sdk/lib/i18n.js';

/** @typedef {import('../services/guidance/nudge-engine.js').Tip} Tip */
/** @typedef {import('../services/guidance/nudge-catalogue.js').NudgeContext} NudgeContext */

/**
 * Fired (bubbling) from the element each time its tips change, which changes
 * its height: the hint around it fits itself to the room it has, and nothing
 * about that room moved.
 */
export const EMPTY_HINT_TIPS_CHANGED_EVENT = 'empty-hint-tips-changed';

/**
 * @param {Tip[]} tips
 * @returns {string} What identifies a set of tips: their ids, in order.
 */
function tipsKey(tips) {
  return tips.map((tip) => tip.id).join('\n');
}

class EmptyHintTips extends JugglerElement {
  constructor() {
    super();
    /** @type {string|null} @private The ids on show, or null before the first build. */
    this._key = null;
    /** @type {NudgeContext} @private */
    this._context = {};
  }

  connectedCallback() {
    const onChanged = () => this._sync();
    window.addEventListener(GUIDANCE_CHANGED_EVENT, onChanged);
    window.addEventListener(FACTS_CHANGED_EVENT, onChanged);
    this.addCleanup(() => {
      window.removeEventListener(GUIDANCE_CHANGED_EVENT, onChanged);
      window.removeEventListener(FACTS_CHANGED_EVENT, onChanged);
    });
    this._key = null;
    this._sync();
  }

  /** @returns {NudgeContext} What the surface last said about where it is. */
  get context() { return this._context; }

  /**
   * Where the hint is: the conversation decides which `when` tips apply. Set
   * as often as the surface likes; the element rebuilds only when that changes
   * which tips there are.
   * @param {NudgeContext} ctx
   */
  set context(ctx) {
    this._context = ctx || {};
    this._sync();
  }

  /**
   * Show the tips that apply here, or none, to match the Settings › Appearance
   * switch and the context.
   * @private
   */
  _sync() {
    if (!this.isConnected) return;
    const tips = guidanceShown() ? allTips(this._context) : [];
    const key = tipsKey(tips);
    if (key === this._key) return;
    this._key = key;
    this.hidden = tips.length === 0;
    this.replaceChildren(...tips.map((tip) => this._buildTip(tip)));
    this.dispatchEvent(new CustomEvent(EMPTY_HINT_TIPS_CHANGED_EVENT, { bubbles: true }));
  }

  /**
   * One tip's card, its English text translated here. Built with
   * createElement/textContent (CSP-safe).
   * @param {Tip} tip
   * @returns {HTMLElement} The tip element.
   * @private
   */
  _buildTip(tip) {
    const slot = document.createElement('div');
    slot.className = 'empty-hint-tips__tip';
    slot.setAttribute('data-tip-id', tip.id);

    const title = document.createElement('div');
    title.className = 'empty-hint-tips__title';
    title.textContent = t(tip.title);

    const body = document.createElement('div');
    body.className = 'empty-hint-tips__body';
    body.textContent = t(tip.body);

    slot.append(title, body);
    if (tip.actions?.length) {
      const actions = document.createElement('div');
      actions.className = 'empty-hint-tips__actions';
      for (const action of tip.actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm btn-secondary empty-hint-tips__action';
        btn.textContent = t(action.label);
        btn.addEventListener('click', () => { void this._run(action); });
        actions.appendChild(btn);
      }
      slot.appendChild(actions);
    }
    return slot;
  }

  /**
   * Carry out a tip's button: its command, sent exactly as if typed into the
   * conversation the hint is in, so it shows and records itself as one.
   * @param {import('../services/guidance/nudge-catalogue.js').NudgeAction} action
   * @returns {Promise<void>}
   * @private
   */
  async _run(action) {
    const thread = this._context.thread;
    if (!action.command || !thread) return;
    await thread.conversation?.sendMessage?.(`/${action.command}`, thread.threadItemId ?? null, thread);
  }
}

customElements.define('empty-hint-tips', EmptyHintTips);
