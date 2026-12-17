//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import JugglerElement from './juggler-element.js';
import { formatTokens as fmtTokens } from '../utils/format.js';
import { t, htmlSlots, withHtml, formatNumber } from '../../sdk/lib/i18n.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import { segmentsHTML } from './context-breakdown-popover.js';

/** Uncached delta above this earns the `cache-warn` treatment (tokens). */
const UNCACHED_WARN_TOKENS = 5000;

/** Fullness above which the pill carries a plain-language note (percent). */
const NEARLY_FULL_PCT = 95;

/**
 * Footer token-status pill. Numbers come from transaction blobs; input usage
 * may be provider-reported or an explicitly marked fallback estimate. There is
 * no client-side estimator. State is a pure function of (total, cached, budget,
 * processing, approximate, cost).
 *
 * UX rules:
 *   1. Count text is always neutral grey. The number is data, not a status.
 *   2. The bar + denominator render only when budget is known. Half-states
 *      (empty track, "?", etc.) just confuse — show the count, omit the meter.
 *   3. Bar fill colour escalates: <60% grey, 60-80% amber, >80% red.
 *      No "green at low usage" — quiet is correct for a 5%-full meter.
 *   4. Cache-warn is localised to the `+Nk new` segment, not the total.
 *   5. While `processing` is true, the cached portion is suppressed — the
 *      anchor is from the previous turn and can transiently disagree with
 *      the in-flight Yjs state.
 *   6. A null (or absent) `cached` means the provider reported no cache usage
 *      for the turn: unknown, not zero. Unknown draws nothing — no cached
 *      parenthetical, no `+Nk new`, no cache-warn, no cached bar segment —
 *      and says so in the tooltip. A reported 0 is a real miss and warns.
 *   7. The conversation's cost, when a provider has reported one, is a line
 *      of the tooltip, not of the pill: it is a running total for the whole
 *      conversation, not a reading of this turn's context.
 *   8. With a breakdown (setBreakdown), the bar is drawn by source — each MCP
 *      server, Juggler's setup, the instruction files, the provider's own,
 *      the conversation — and the cache split moves to the popover. Without
 *      one (mid-turn, or a round-trip whose input was not kept), the bar is
 *      the cache split. Either way a press asks for the breakdown popover,
 *      which opens on whatever the footer has and links to the transaction. Capacity escalation (rule 3)
 *      outlines the track instead of recolouring it, so the sources stay legible.
 *   9. Before a thread's first request there is nothing measured to show, so
 *      the meter states the start cost instead (`estimate`): what the first
 *      request will carry before anything is written, by source. It is drawn
 *      quieter than a measured reading, says so in its tooltip, and a press
 *      opens its breakdown — there is no transaction behind it. After a fold
 *      (`folded`) the same holds until the next request: every measurement
 *      before it counted the history the fold took, so the meter states an
 *      estimate of what the thread holds now.
 * @typedef {object} TokenUsage
 * @property {number} total - Total input tokens for the most recent turn
 * @property {number|null} [cached] - Cached portion of `total`; null or absent when the provider reported no cache usage
 * @property {number} [budget] - Context window (0/undefined = unknown)
 * @property {boolean} [processing] - True while a turn is streaming
 * @property {boolean} [approximate] - Input total is a local fallback estimate
 * @property {boolean} [estimate] - The reading is the start cost, before any request (rule 9)
 * @property {boolean} [folded] - With `estimate`: the thread was folded since its last measured request, and the estimate is of what it holds now (rule 9)
 * @property {{usd: number, complete: boolean}|null} [cost] - The conversation's provider-billed cost; null or absent when none was reported
 */
class TokenDisplay extends JugglerElement {
  constructor() {
    super();
    /** @type {number}  @private */ this.total = 0;
    /** @type {number|null} @private */ this.cached = null;
    /** @type {number}  @private */ this.budget = 0;
    /** @type {boolean} @private */ this.processing = false;
    /** @type {boolean} @private */ this.approximate = false;
    /** @type {boolean} @private */ this.estimate = false;
    /** @type {boolean} @private */ this.folded = false;
    /** @type {boolean} @private */ this._hasData = false;
    /** @type {{usd: number, complete: boolean}|null} @private */ this.cost = null;
    /** @type {import('../services/context-breakdown.js').ContextBreakdown|null} @private */ this.breakdown = null;
  }

  connectedCallback() {
    this.on(this, 'click', () => this._activate());
    this.on(this, 'keydown', (e) => {
      const key = /** @type {KeyboardEvent} */ (e).key;
      if (key !== 'Enter' && key !== ' ') return;
      e.preventDefault();
      this._activate();
    });
    this.render();
  }

  /**
   * Ask for the breakdown behind these numbers. The pill is where people look
   * when they wonder what is filling the context, so it is also where they
   * should be able to go and find out — mid-turn as much as after; the footer
   * owns the answer, because only it knows which thread this is and what it
   * has measured.
   * @private
   */
  _activate() {
    if (!this._hasData) return;
    this.dispatchEvent(new CustomEvent('token-display:show-breakdown', {
      bubbles: true,
      composed: true
    }));
  }

  /**
   * Set the full usage payload and re-render if anything changed.
   * @param {TokenUsage} usage
   */
  setUsage(usage) {
    const total = Math.max(0, Number(usage.total) || 0);
    // Null or absent is the provider declining to report cache usage: it is
    // carried through as null so nothing downstream reads it as a miss. A
    // reported number — including 0 — stays a number.
    const cached = usage.cached === null || usage.cached === undefined
      ? null
      : Math.max(0, Math.min(total, Number(usage.cached) || 0));
    const budget = Math.max(0, Number(usage.budget) || 0);
    const processing = !!usage.processing;
    const approximate = !!usage.approximate;
    const estimate = !!usage.estimate;
    const folded = estimate && !!usage.folded;
    const hasData = total > 0;
    const cost = usage.cost ? { usd: Math.max(0, Number(usage.cost.usd) || 0), complete: !!usage.cost.complete } : null;
    if (this.total === total && this.cached === cached &&
              this.budget === budget && this.processing === processing &&
              this.approximate === approximate && this.estimate === estimate && this.folded === folded &&
              this._hasData === hasData &&
              this.cost?.usd === cost?.usd && this.cost?.complete === cost?.complete) return;
    this.cost = cost;
    this.total = total;
    this.cached = cached;
    this.budget = budget;
    this.processing = processing;
    this.approximate = approximate;
    this.estimate = estimate;
    this.folded = folded;
    this._hasData = hasData;
    this.render();
  }

  /** Clear all state and hide the element. */
  clear() {
    this.breakdown = null;
    this.setUsage({ total: 0, cached: null, budget: 0, processing: false });
  }

  /**
   * Draw the bar by source, and open the breakdown on a press (rule 8); null
   * goes back to the cache split.
   * @param {import('../services/context-breakdown.js').ContextBreakdown|null} breakdown - The reading's breakdown.
   */
  setBreakdown(breakdown) {
    if (this.breakdown === breakdown) return;
    this.breakdown = breakdown;
    this.render();
  }

  /**
   * Whether the bar is drawn by source: a breakdown of a settled reading
   * against a known window (rules 2, 5 and 8).
   * @returns {boolean} True when it is.
   * @private
   */
  _drawsBreakdown() {
    return !!this.breakdown && this.breakdown.parts.length > 0 && !this.processing && this.budget > 0;
  }

  render() {
    if (!this._hasData) {
      this.innerHTML = '';
      this.classList.remove('token-medium', 'token-high', 'cache-warn', 'token-estimate');
      this.removeAttribute('title');
      this.removeAttribute('role');
      this.removeAttribute('tabindex');
      this.removeAttribute('aria-label');
      return;
    }

    // Only a pill with numbers behind it is a control: with no data there is no
    // round-trip to open, and a focusable element that does nothing is worse
    // than one that isn't there.
    this.setAttribute('role', 'button');
    this.setAttribute('tabindex', '0');
    this.setAttribute('aria-label', t('Show where the tokens go'));
    this.classList.toggle('token-estimate', this.estimate);

    // The cached count the render works from: null wherever there is nothing
    // trustworthy to say about the cache, whether because the provider did not
    // report it or because a turn is in flight (rule 5). Every cache-derived
    // figure below is guarded on it, so unknown states the total and stops.
    const cached = this.processing ? null : this.cached;

    const hasBudget = this.budget > 0;
    // What the bar draws, and what is true, are not the same number once the
    // window is passed. The track has a width and cannot exceed it; the words
    // below have no such limit, and clamping them too is what made a
    // conversation at twice its window report a perfect fit.
    const truePct = hasBudget ? (this.total / this.budget) * 100 : 0;
    const totalPct = Math.min(100, truePct);
    const cachedPct = (!hasBudget || cached === null) ? 0
      : Math.min(totalPct, (cached / this.budget) * 100);
    const usedPct = Math.max(0, totalPct - cachedPct);

    this.classList.remove('token-medium', 'token-high');
    if (hasBudget) {
      if (totalPct > 80) this.classList.add('token-high');
      else if (totalPct > 60) this.classList.add('token-medium');
    }

    const uncached = cached === null ? 0 : Math.max(0, this.total - cached);
    const warn = uncached > UNCACHED_WARN_TOKENS;
    this.classList.toggle('cache-warn', warn);

    // Every figure is joined to the word that qualifies it with a non-breaking
    // space, and the denominator to its slash: a narrow column wraps this text,
    // and a count marooned from its unit ("/" alone at the end of a line, or
    // "cached" starting the next) is a worse read than a longer line.
    let leftHTML = `${this.approximate ? '~' : ''}${fmtTokens(this.total)}`;
    if (cached !== null && cached > 0) {
      const cachedCount = fmtTokens(cached);
      let cachedHTML;
      if (warn) {
        const markup = {
          uncached: `<span class="token-new">${escapeHtml(t('+{count}\u00A0new', { count: fmtTokens(uncached) }))}</span>`
        };
        cachedHTML = withHtml(t('({count}\u00A0cached · {uncached})', htmlSlots(markup, { count: cachedCount })), markup);
      } else {
        cachedHTML = escapeHtml(t('({count}\u00A0cached)', { count: cachedCount }));
      }
      leftHTML += ` <span class="token-cached">${cachedHTML}</span>`;
    }

    const fillHTML = this._drawsBreakdown()
      ? segmentsHTML(/** @type {import('../services/context-breakdown.js').ContextBreakdown} */ (this.breakdown).parts, this.budget)
      : `<div class="token-fill-cached" style="width: ${cachedPct}%;"></div><div class="token-fill" style="width: ${usedPct}%;"></div>`;
    const meterHTML = hasBudget
      ? `<div class="token-bar">${fillHTML}</div><span class="token-text token-denominator">/\u00A0${fmtTokens(this.budget)}</span>`
      : '';

    // Rule 1 keeps the visible count neutral, so a nearly-full window says so
    // in the tooltip rather than in the pill itself. The tooltip is also where
    // an unreported cache figure is accounted for: the pill states the total
    // and leaves the cache out, and the tooltip says why it is missing.
    //
    // Past the window it states the overrun and stops there. The window is an
    // operating point rather than a wall — with automatic compaction off the
    // conversation is meant to run beyond it — so the size of the overrun is
    // the news, and a warning repeated on every hover of a state the user chose
    // is not.
    let status = '';
    if (this.estimate) {
      status = this.folded
        ? t('An estimate since compacting, until the next request measures it.')
        : t('An estimate of your first request, before anything is sent.');
    } else if (hasBudget && truePct > 100) {
      status = t('{count} over the window.', { count: fmtTokens(this.total - this.budget) });
    } else if (hasBudget && totalPct >= NEARLY_FULL_PCT) {
      status = t('{percent}% full. Something’s got to give.', { percent: formatNumber(Math.round(totalPct)) });
    } else if (!this.processing && this.cached === null) {
      status = t('Cache use not reported for this turn.');
    }
    const title = [status, this._costLine()].filter(Boolean).join('\n');
    if (title) this.title = title;
    else this.removeAttribute('title');

    this.innerHTML = `<span class="token-text">${leftHTML}</span>${meterHTML}`;
  }

  /**
   * The tooltip's cost line (rule 7), or '' when no cost was reported. Cents
   * once there are whole dollars; below that, enough places that a cheap
   * model's conversation does not read as free.
   * @returns {string} The line
   * @private
   */
  _costLine() {
    if (!this.cost) return '';
    const usd = this.cost.usd;
    const amount = formatNumber(usd, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: usd >= 1 ? 2 : 4,
    });
    return this.cost.complete
      ? t('{amount} spent in this conversation.', { amount })
      : t('At least {amount} spent in this conversation (some calls reported no cost).', { amount });
  }
}

customElements.define('token-display', TokenDisplay);
