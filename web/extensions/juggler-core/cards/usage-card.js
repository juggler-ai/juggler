//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The Usage info card — a quiet, live summary of quota windows for the provider
 * the user is working with. It renders cache data immediately, keeps
 * the countdowns ticking whether or not the window is focused, and fetches fresh
 * data silently — on every tick while focused, on a slow beat and at the end of
 * each turn while not — preserving the existing meter nodes whenever their
 * generated HTML has not changed.
 *
 * Under the meters it shows how fast the visible conversation's model last
 * answered (response-speed.js), read from that conversation's recent
 * transaction blobs when a turn ends or the visible conversation changes. For a
 * local model, which has no quota to show, that row is the card.
 *
 * One info-card plugin of the `@juggler/core` extension; the host rail owns the
 * outer card chrome (eyebrow + × close), so this only fills the content region.
 * @module extensions/juggler-core/cards/usage-card
 */

import InfoCardType from 'juggler/info-card-type';
import { translator } from 'juggler/i18n';
import defaultModelCache from '../../../js/services/default-model-cache.js';
import providersCache from '../../../js/services/providers-cache.js';
import usageStatsCache from '../../../js/services/usage-stats-cache.js';
import { escapeHtml, injectStylesOnce } from 'juggler/ui';
import { formatPlan, renderUsageFigureRow, renderUsageRow } from '../../../js/utils/usage-renderer.js';
import { formatFirstTokenSeconds, formatTps, responseSpeed } from '../../../js/utils/response-speed.js';
import { findRoundTripTxnIds } from '../../../js/utils/transaction-anchor.js';

const t = translator('@juggler/core');

// Active provider and optional plan above the shared usage meter rows; the
// stale note sits under meters kept from an earlier fetch after a later one
// failed.
injectStylesOnce('usage-card-styles', `
.usage-card__sub {
  font-size: var(--font-size-xs);
  line-height: var(--leading-tight);
  color: var(--text-secondary);
}

.usage-card__stale {
  padding-top: var(--space-6);
  font-size: var(--font-size-xs);
  line-height: var(--leading-tight);
  color: var(--text-tertiary);
}
`);

// Re-render/retry tick. Live network fetches are governed by the usage cache's
// own per-provider debounce (aligned to the upstream ~5-minute refresh), so this
// timer only needs to be frequent enough to pick up a fresh snapshot shortly
// after that window clears and to land each "resets in …" minute rollover close
// to the minute it happens — every tick before then is a cheap debounced no-op
// that renders identical HTML and so writes no DOM.
const REFRESH_MS = 10_000;

// Minimum gap between live fetches while the window is unfocused. Focused, the
// card asks on every tick and the usage cache's debounce decides what actually
// leaves the machine. Unfocused, it asks far less often — but it does keep
// asking: a run left working in the background is exactly when the numbers move,
// and a card frozen at the moment you looked away reads as broken rather than as
// restraint. The busy gap applies while any conversation is mid-turn; a turn
// ending asks immediately, so this only governs how a long run is sampled.
const BACKGROUND_BUSY_MS = 2 * 60 * 1000;
const BACKGROUND_IDLE_MS = 10 * 60 * 1000;

// How many of the visible conversation's latest round-trips are read looking
// for one with a speed. A reply of tool calls alone, or one too short to time,
// has none, and an agentic run is full of them; a speed further back than this
// describes a run long past.
const SPEED_LOOKBACK = 5;

/**
 * The last reply's speed, and the model that gave it.
 * @typedef {{speed: import('../../../js/utils/response-speed.js').ResponseSpeed|null, model: string}} SpeedReading
 */

/**
 * The speed row, drawn by the host's usage renderer as a measured figure, so
 * it reads like the meters' percentages above it.
 * @param {SpeedReading} reading - A reading with a speed.
 * @returns {string} HTML for one usage row, or '' with no speed.
 */
function renderSpeedRow(reading) {
  const speed = reading.speed;
  if (!speed) return '';
  const tps = formatTps(speed.decodeTps);
  const lines = [
    reading.model
      ? (speed.source === 'engine'
        ? t('Last reply from {model}, as its inference engine measured it', { model: reading.model })
        : t('Last reply from {model}, timed over the whole call, wait included', { model: reading.model }))
      : (speed.source === 'engine'
        ? t('Last reply, as its inference engine measured it')
        : t('Last reply, timed over the whole call, wait included')),
  ];
  if (speed.prefillTps !== null) {
    lines.push(t('Prompt processing: {tps} tok/s', { tps: formatTps(speed.prefillTps) }));
  }
  return renderUsageFigureRow({
    name: t('Speed'),
    figure: t('{tps} tok/s', { tps }),
    note: speed.firstTokenMs !== null
      ? t('First token in {seconds} s', { seconds: formatFirstTokenSeconds(speed.firstTokenMs) })
      : '',
    title: lines.join('\n'),
  });
}

/**
 * The provider whose quota the card should be reporting.
 *
 * The card sits in the sidebar chrome rather than in a conversation panel, so it
 * is on screen in states no conversation is: selecting a workspace shows its
 * panel and leaves nothing visible to name a provider. Quota is an account-level
 * number, not a property of what happens to be on screen, so the card keeps
 * answering — with the conversation behind the panel, then with the provider a
 * new conversation would be seeded with. '' only when the account has none.
 * @param {import('../../../js/model/session.js').default|undefined} session
 * @returns {string} Provider name, or ''.
 */
function activeProvider(session) {
  const visible = session?.getVisibleConversation?.()?.modelConfig?.provider;
  if (visible) return visible;
  const behind = session?.conversations?.get?.(session?.loadedConversationId ?? '')?.modelConfig?.provider;
  if (behind) return behind;
  return defaultModelCache.get()?.provider || '';
}

/**
 * The provider's display name from the latest server-pushed provider list.
 * @param {string} providerName
 * @returns {string} Human-friendly provider label.
 */
function providerLabel(providerName) {
  return providersCache.get().find((provider) => provider.name === providerName)?.displayName || providerName;
}

/**
 * Keep the card's error state useful without pouring an upstream command line
 * into the sidebar. The full error remains available as a tooltip.
 * @param {string} error
 * @returns {string} Short user-facing error.
 */
function usageErrorLabel(error) {
  if (/sign-in not yet confirmed|not logged in/i.test(error)) return t('Not logged in');
  return t('Couldn’t get usage');
}

/**
 * The Usage info card.
 */
export default class UsageCard extends InfoCardType {
  /** @type {import('juggler/info-card-type').InfoCardManifest} */
  static MANIFEST = {
    id: 'usage',
    name: 'Usage',
    version: '1.0.0',
    description: 'Show your active model provider’s quota usage in the sidebar.',
    eyebrow: 'Usage',
    priority: 20,
  };

  /** @returns {boolean} Always renderable (it reports its own empty state). */
  hasContent() {
    return true;
  }

  /**
   * Paint cached usage immediately, keep it repainting on a timer, and silently
   * fetch fresh data — every tick while the window is active, on a slow beat and
   * at the end of each turn while it is not.
   * @param {HTMLElement} contentEl
   * @param {import('../../../js/model/session.js').default} [session]
   * @returns {() => void} Teardown that stops polling and listeners.
   */
  mount(contentEl, session = undefined) {
    let disposed = false;
    /** @type {string|null} */
    let lastHTML = null;
    let lastProvider = '';
    let lastFetchAt = 0;
    let wasBusy = false;
    /** @type {SpeedReading|null} */
    let speedReading = null;
    let lastConversationId = '';
    // Each speed read takes a number, and only the latest may land: a read for
    // a conversation the user has since moved off must not overwrite the one
    // they moved to.
    let speedSeq = 0;
    // A blob's speed never changes once written, so each round-trip is read once.
    /** @type {Map<string, SpeedReading>} */
    const speedByTxn = new Map();

    const focused = () => typeof document === 'undefined' || document.hasFocus();
    // Session-wide on purpose: quota is an account-level number, so a turn
    // running in a tab the user isn't looking at burns it just the same.
    const busy = () => !!session?.getServices?.()?.llmState?.isActive;
    const render = () => {
      if (disposed) return;
      const providerName = activeProvider(session);
      const usage = usageStatsCache.get(providerName);
      const error = usageStatsCache.getError(providerName);
      const stats = usage?.stats || [];
      const hasStats = stats.length > 0;
      const subtitle = providerName
        ? `<div class="usage-card__sub">${escapeHtml(providerLabel(providerName))}${usage?.plan ? ` · ${escapeHtml(formatPlan(usage.plan))}` : ''}</div>`
        : '';
      // Meters kept from an earlier fetch are not current once a later one has
      // failed, so they carry a note saying so, with the error as its tooltip.
      const staleNote = hasStats && error
        ? `<div class="usage-card__stale" title="${escapeHtml(error)}">${escapeHtml(t('Couldn’t refresh — showing earlier figures'))}</div>`
        : '';
      const speedRow = speedReading ? renderSpeedRow(speedReading) : '';
      // A provider with no quota (a local engine) still has a speed, and then
      // the speed is all there is to say.
      const body = hasStats
        ? stats.map(renderUsageRow).join('') + staleNote
        : error
          ? `<p class="info-card__body" title="${escapeHtml(error)}">${escapeHtml(usageErrorLabel(error))}</p>`
          : speedRow ? '' : `<p class="info-card__body">${escapeHtml(t('No usage data'))}</p>`;
      const html = `${subtitle}${body}${speedRow}`;
      if (html !== lastHTML) {
        contentEl.innerHTML = html;
        lastHTML = html;
      }
    };

    const refresh = async () => {
      if (disposed) return;
      // The paint is unconditional and the network call is not: a quota window
      // drains whether or not anyone is watching, so the countdown keeps moving
      // in an unfocused window, and the numbers behind it are still refreshed —
      // just on a much slower beat, slower again when nothing is running.
      // Only one provider is ever shown, so fetch just that one — never poll
      // providers the user isn't looking at.
      let providerName = activeProvider(session);
      if (!providerName) {
        // Nothing on screen or behind it names a provider — a session opened
        // straight onto a workspace panel, or one with no conversations at all.
        // Both are answered by the default, which the server resolves.
        await defaultModelCache.refresh();
        providerName = activeProvider(session);
      }
      if (providerName) {
        const now = Date.now();
        const gap = focused() ? 0 : (busy() ? BACKGROUND_BUSY_MS : BACKGROUND_IDLE_MS);
        if (now - lastFetchAt >= gap) {
          lastFetchAt = now;
          await usageStatsCache.refresh(providerName);
        }
      }
      render();
    };
    // Find the newest of the visible conversation's recent round-trips that has
    // a speed. A blob not yet on disk is no answer and is not remembered, so
    // the next read asks again.
    const loadSpeed = async () => {
      const seq = ++speedSeq;
      const conversation = session?.getVisibleConversation?.();
      const convId = conversation?.id || '';
      /** @type {SpeedReading|null} */
      let found = null;
      if (convId) {
        const { default: workerManager } = await import('../../../js/services/worker-manager.js');
        for (const txnId of findRoundTripTxnIds(conversation?.rootMessageThread?.items, SPEED_LOOKBACK)) {
          let reading = speedByTxn.get(txnId);
          if (!reading) {
            const blob = /** @type {any} */ (await workerManager.getTransaction(convId, txnId).catch(() => null));
            if (disposed || seq !== speedSeq) return;
            if (!blob || typeof blob !== 'object') continue;
            reading = {
              speed: responseSpeed(blob),
              model: String(blob.modelConfig?.model || conversation?.modelConfig?.model || ''),
            };
            speedByTxn.set(txnId, reading);
          }
          if (reading.speed) {
            found = reading;
            break;
          }
        }
      }
      if (disposed || seq !== speedSeq) return;
      speedReading = found;
      render();
    };

    const onFocus = () => { refresh(); };
    const onSessionEvent = () => {
      const conversationId = session?.getVisibleConversation?.()?.id || '';
      if (conversationId !== lastConversationId) {
        lastConversationId = conversationId;
        loadSpeed();
      }
      const providerName = activeProvider(session);
      if (providerName !== lastProvider) {
        lastProvider = providerName;
        // A different provider means different numbers, so this one fetch is not
        // held behind the unfocused beat — otherwise the card sits on "No usage
        // data" for the rest of the gap.
        lastFetchAt = 0;
        render();
        refresh();
      }
    };
    const onStatusChange = (/** @type {string} */ conversationId) => {
      // The visible conversation's status moving may mean it finished a
      // round-trip, even while another keeps the session busy. Readings are
      // kept per round-trip, so this reads only blobs it has not seen.
      if (conversationId && conversationId === session?.getVisibleConversation?.()?.id) loadSpeed();
      const nowBusy = busy();
      if (nowBusy === wasBusy) return;
      wasBusy = nowBusy;
      // The end of a turn is the one moment the numbers are known to have moved,
      // so ask then rather than waiting out the rest of the beat.
      if (!nowBusy) {
        lastFetchAt = 0;
        refresh();
      }
    };

    lastProvider = activeProvider(session);
    lastConversationId = session?.getVisibleConversation?.()?.id || '';
    wasBusy = busy();
    render();
    refresh();
    loadSpeed();
    const timer = setInterval(refresh, REFRESH_MS);
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
    // A hidden window's timers are throttled, so catch the countdown up the
    // moment it comes back rather than waiting out the next tick.
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onFocus);
    const unsubscribe = session?.subscribe?.(onSessionEvent);
    const unsubscribeStatus = session?.onLLMStatusChange?.(onStatusChange);

    return () => {
      disposed = true;
      clearInterval(timer);
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onFocus);
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof unsubscribeStatus === 'function') unsubscribeStatus();
    };
  }
}
