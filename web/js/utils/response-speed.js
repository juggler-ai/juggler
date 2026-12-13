//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * How fast a model answered, read from the transaction blob of one round-trip.
 *
 * A blob carries two kinds of evidence. An inference engine may report its own
 * speeds (llama.cpp, Ollama, FastFlowLM: `decodeTps`, `prefillTps`), and those
 * are exact. Every completed reply also carries the worker's timing of it:
 * `attemptMs` from sending the request to the end of the reply, and
 * `firstOutputMs` from sending it to the first text or thinking delta.
 *
 * Without an engine figure, the speed is output tokens over the whole call. It
 * includes the wait for the first token, so it reads low against a slow
 * prompt — time to first token is shown beside it for that — but it is never
 * absurd. Timing from the first token instead was, twice over: a provider may
 * deliver a finished reply in one burst at the end (Claude Code's CLI did, for
 * 18,600 tok/s), and reasoning a provider does not stream is generated before
 * the first token yet counted as output.
 *
 * Time to the first token is never read as prompt speed either: it also holds
 * the network round-trip and any queueing at the provider, which for a hosted
 * model is most of it. Only an engine's own figure is shown as one.
 *
 * Shared by the Usage card and View Transaction so the two never disagree.
 * @module utils/response-speed
 */

import { formatNumber } from '../../sdk/lib/i18n.js';

/** Fewest output tokens a measured speed is taken over: below it, the call is all wait. */
const MIN_MEASURED_TOKENS = 16;

/**
 * @typedef {object} ResponseSpeed
 * @property {number} decodeTps - Output tokens per second.
 * @property {number|null} prefillTps - Prompt tokens per second, only as an engine reported it.
 * @property {number|null} firstTokenMs - From sending the request to the first output, when timed.
 * @property {'engine'|'measured'} source - Whether decodeTps is the engine's own figure or Juggler's measurement.
 */

/**
 * The fields of a transaction blob this module reads.
 * @typedef {object} SpeedBlob
 * @property {number} [outputTokens] - Output tokens the provider reported.
 * @property {number} [decodeTps] - The engine's own generation speed.
 * @property {number} [prefillTps] - The engine's own prompt-processing speed.
 * @property {number} [attemptMs] - From sending the request to the end of the reply.
 * @property {number} [firstOutputMs] - From sending the request to the first text or thinking delta.
 */

/**
 * @param {unknown} v
 * @returns {v is number} Whether v is a finite number above zero.
 */
function isPositive(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * The speed of one round-trip, or null when its blob does not support one.
 * @param {(SpeedBlob & Record<string, unknown>)|null|undefined} blob - A transaction blob.
 * @returns {ResponseSpeed|null} The speed, or null.
 */
export function responseSpeed(blob) {
  if (!blob) return null;
  const firstTokenMs = typeof blob.firstOutputMs === 'number' && blob.firstOutputMs >= 0 ? blob.firstOutputMs : null;
  const prefillTps = isPositive(blob.prefillTps) ? blob.prefillTps : null;

  if (isPositive(blob.decodeTps)) {
    return { decodeTps: blob.decodeTps, prefillTps, firstTokenMs, source: 'engine' };
  }

  const tokens = blob.outputTokens ?? 0;
  if (!isPositive(blob.attemptMs) || tokens < MIN_MEASURED_TOKENS) return null;
  return { decodeTps: tokens / (blob.attemptMs / 1000), prefillTps, firstTokenMs, source: 'measured' };
}

/**
 * A tokens-per-second figure for display: one decimal below 100, whole above,
 * where the decimal stops meaning anything.
 * @param {number} tps
 * @returns {string} The figure, in the active locale.
 */
export function formatTps(tps) {
  const digits = tps < 100 ? 1 : 0;
  return formatNumber(tps, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * A time to first token for display, in seconds: two decimals below one
 * second, where a local model's answer usually lands, one above.
 * @param {number} ms
 * @returns {string} The seconds, in the active locale.
 */
export function formatFirstTokenSeconds(ms) {
  const digits = ms < 1000 ? 2 : 1;
  return formatNumber(ms / 1000, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
}
