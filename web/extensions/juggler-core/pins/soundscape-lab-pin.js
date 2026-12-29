//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { translator, formatList, formatNumber } from 'juggler/i18n';
import { createElement, createMenuSelect, createRotary, injectStylesOnce, copyToClipboard, extractErrorMessage, saveFile } from 'juggler/ui';
import { SOUND_PURPOSES, SOUND_PURPOSE_GROUPS, findSoundPurpose } from 'juggler/soundscape';
import { BUSES, LEVELS, PEAK_LIMITS } from 'juggler/soundscape-kit';
import { soundscapeLab, attachLab, checkLabSoundscape, declaresGesture, labTab, renderScenario, setLabTab, silentPurposes, wavFile } from '../../../js/services/sonic/lab.js';
import { availableSoundscapes, resolveSoundscape } from '../../../js/services/sonic/soundscapes.js';
import { SCENARIOS, findScenario } from '../../../js/services/sonic/scenarios.js';
import { ATTENTION_PREFS_EVENT, getAttentionPrefs, getSoundMode, setSoundscapePrefs } from '../../../js/utils/attention-prefs.js';
import { unlockAudio } from '../../../js/utils/audio-engine.js';
import labDescriptor from './soundscape-lab-pin.meta.js';

const t = translator('@juggler/core');

/** @typedef {import('juggler/soundscape').SoundPurpose} SoundPurpose */
/** @typedef {import('../../../js/services/sonic/soundscapes.js').SoundscapeChoice} SoundscapeChoice */
/** @typedef {import('../../../js/services/sonic/lab.js').Lab} Lab */
/** @typedef {import('../../../js/services/sonic/lab.js').LabDesk} LabDesk */
/** @typedef {import('../../../js/services/sonic/lab.js').LabTraceEntry} LabTraceEntry */
/** @typedef {import('../../../js/services/sonic/lab.js').LabTab} LabTab */
/** @typedef {import('../../../js/services/sonic/scenarios.js').Scenario} Scenario */
/** @typedef {import('../../../js/services/sonic/activity-model.js').ActivityEvent} ActivityEvent */
/** @typedef {import('juggler/soundscape-kit').SoundscapeCheck} SoundscapeCheck */
/** @typedef {import('../../../js/services/sonic/room.js').RoomTap} RoomTap */
/**
 * One line of a situation's log: when, on which desk ('' with only one), the
 * sound by name, and what became of it.
 * @typedef {{ at: number, desk: string, name: string, why: string, held: boolean }} LogLine
 */

/**
 * The least strain `frustrated` is auditioned at: the activity model's
 * `frustrateAt`, below which it never sends one.
 */
const FRUSTRATED_STRAIN = 2.25;
/** Milliseconds between redraws of a playing scenario's bar. */
const BAR_MS = 250;
/** Milliseconds between meter reads: under the lab's meter window, so no peak falls between two. */
const METER_MS = 100;
/** Milliseconds a meter holds its peak. */
const HOLD_MS = 1500;
/** How fast a meter's level falls after a peak, in dB a second. */
const FALL_DB_PER_S = 20;
/** The quietest a meter shows, in dBFS. */
const METER_FLOOR = -60;
/** Below this, in dBFS, a bus is taken to be silent: a gesture or signal has finished sounding. */
const QUIET_DB = -50;
/** Milliseconds of silence, after it was heard, that end a gesture or signal. */
const TAIL_MS = 300;
/** Milliseconds a gesture or signal the room played may go unheard before it counts as silent. */
const UNHEARD_MS = 2500;
/** @type {readonly RoomTap[]} */
const METER_TAPS = Object.freeze(['texture', 'gesture', 'signal', 'bed', 'mix']);
/**
 * Where the kit's LEVELS aim each bus's voices, in dB: the band drawn on its
 * meter. Peaks above it are reverb tails and chords, up to the limit.
 * @type {Partial<Record<RoomTap, readonly [number, number]>>}
 */
const BANDS = Object.freeze({
  texture: /** @type {const} */ ([LEVELS.faint, LEVELS.texture]),
  gesture: /** @type {const} */ ([LEVELS.colour, LEVELS.gesture]),
  signal: /** @type {const} */ ([LEVELS.quiet, LEVELS.call]),
  bed: /** @type {const} */ ([LEVELS.bed, LEVELS.bed]),
});

/**
 * @param {number} db - A level in dBFS.
 * @returns {string} Where it sits along a meter, as a percentage.
 */
function meterPos(db) {
  return `${(meterFraction(db) * 100).toFixed(1)}%`;
}

/**
 * @param {number} db - A level in dBFS.
 * @returns {number} How far along a meter it sits, 0 to 1.
 */
function meterFraction(db) {
  return Math.max(0, Math.min(1, (db - METER_FLOOR) / -METER_FLOOR));
}

injectStylesOnce('soundscape-lab-pin-styles', `
/* The lab is one column of sections under a head card. It sizes by the pin,
   not the window. */
.soundscape-lab {
  container: soundscape-lab / inline-size;
  display: flex;
  flex-direction: column;
  gap: var(--section-gap);
  padding-bottom: var(--space-24);
}

/* ── Head: what plays, how loud, and the way to silence ────────────── */
.soundscape-lab__head {
  display: flex;
  flex-direction: column;
  gap: var(--space-10);
  padding: var(--pane-inset);
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
}

.soundscape-lab__head-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8) var(--space-16);
}

.soundscape-lab__field {
  display: inline-flex;
  align-items: center;
  gap: var(--space-6);
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.soundscape-lab__field[hidden] {
  display: none;
}

.soundscape-lab__field--grow {
  flex: 1 1 12rem;
}

.soundscape-lab__field--grow > .soundscape-lab__picker {
  flex: 1;
  min-width: 0;
  max-width: 20rem;
}

.soundscape-lab__end {
  display: inline-flex;
  align-items: center;
  gap: var(--space-8);
  margin-inline-start: auto;
}

/* Lit while the lab is heard. */
.soundscape-lab__live {
  display: inline-flex;
  align-items: center;
  gap: var(--space-6);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-medium);
  color: var(--accent-green-strong);
}

.soundscape-lab__live.is-idle {
  visibility: hidden;
}

.soundscape-lab__live::before {
  content: "";
  width: 0.5rem;
  height: 0.5rem;
  border-radius: var(--radius-pill);
  background: var(--accent-green);
  animation: soundscape-lab-pulse 1.6s var(--ease-out) infinite;
}

@keyframes soundscape-lab-pulse {
  50% { opacity: 0.35; }
}

/* Explore / Build: the app's segmented control (patterns/segmented.css). */
.soundscape-lab__tabs {
  align-self: flex-start;
}

/* ── Status: reloads, faults ───────────────────────────────────────── */
.soundscape-lab__status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8);
}

.soundscape-lab__pill {
  display: inline-flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-2) var(--space-8);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-pill);
}

.soundscape-lab__pill--ok {
  color: var(--accent-green-strong);
}

.soundscape-lab__pill--warn {
  color: var(--warning);
}

.soundscape-lab__banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8) var(--space-12);
  padding: var(--space-8) var(--space-12);
  font-size: var(--font-size-sm);
  border-radius: var(--radius-md);
}

.soundscape-lab__banner > span {
  flex: 1 1 14rem;
}

.soundscape-lab__fault > summary {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  color: var(--danger);
  cursor: pointer;
}

.soundscape-lab__stack {
  margin: var(--space-4) 0 0;
  padding: var(--space-8);
  overflow: auto;
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  white-space: pre;
  border-radius: var(--radius-md);
  background: var(--bg-code);
}

/* ── Sections ─────────────────────────────────────────────────────────── */
.soundscape-lab__section {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
}

.soundscape-lab__section[hidden],
.soundscape-lab__status[hidden],
.soundscape-lab__banner[hidden] {
  display: none;
}

.soundscape-lab__section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6) var(--space-12);
  min-height: 1.75rem;
}

.soundscape-lab__heading {
  margin: 0;
  color: var(--text-secondary);
}

.soundscape-lab__tools {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6) var(--space-10);
  margin-inline-start: auto;
}

.soundscape-lab__note {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: var(--leading-snug);
  color: var(--text-secondary);
}

.soundscape-lab__about {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8) var(--space-12);
}

.soundscape-lab__about > .soundscape-lab__note:first-child {
  flex: 1 1 100%;
  font-size: var(--font-size-body);
}

/* ── Lists: a panel of rows (purposes, situations, Recently heard) ───── */
.soundscape-lab__list {
  margin: 0;
  padding: 0;
  overflow: hidden;
  list-style: none;
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
}

.soundscape-lab__item {
  display: flex;
  align-items: flex-start;
  gap: var(--space-10);
  padding: var(--space-8) var(--space-12);
  font-size: var(--font-size-sm);
  transition: background var(--transition-fast);
}

.soundscape-lab__item + .soundscape-lab__item {
  border-top: 0.0625rem solid var(--border-subtle);
}

.soundscape-lab__item:hover {
  background: var(--wash-1);
}

.soundscape-lab__item.is-active,
.soundscape-lab__item.is-playing {
  background: var(--item-selected-bg);
}

/* A row that plays: the whole of it, but for its own controls. */
.soundscape-lab__playable {
  cursor: pointer;
}

.soundscape-lab__playable.is-undeclared {
  cursor: default;
  opacity: var(--disabled-opacity);
}

.soundscape-lab__playable > .soundscape-lab__item-text {
  flex: 1 1 auto;
}

.soundscape-lab__item-tools {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-4);
}

.soundscape-lab__list > .soundscape-lab__note {
  padding: var(--space-12);
}

/* ── Levels: a meter per bus, -60 to 0 dBFS ────────────────────────── */
.soundscape-lab__meters {
  display: grid;
  grid-template-columns: max-content minmax(4rem, 1fr) max-content max-content;
  gap: var(--space-6) var(--space-10);
  align-items: center;
  font-size: var(--font-size-xs);
}

.soundscape-lab__meter-row {
  display: grid;
  grid-template-columns: subgrid;
  grid-column: 1 / -1;
  align-items: center;
}

.soundscape-lab__meter-name {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}

.soundscape-lab__meter {
  position: relative;
  height: 0.5rem;
  overflow: hidden;
  border-radius: var(--radius-pill);
  background: var(--wash-2);
}

.soundscape-lab__meter > span {
  position: absolute;
  inset-block: 0;
}

.soundscape-lab__meter-band {
  inset-inline-start: var(--lo);
  width: max(0.125rem, calc(var(--hi) - var(--lo)));
  background: var(--accent-green);
  opacity: 0.35;
}

/* The level: up at once to a louder peak, then down at a steady rate, glided
   between reads; a rise is never glided. Drawn as a scale, not a width: a
   width that glides leaves stale pixels along the bar's bottom edge. */
.soundscape-lab__meter-level {
  inset-inline: 0;
  background: var(--accent-blue);
  transform: scaleX(var(--level, 0));
  transform-origin: left;
}

.soundscape-lab__meter-level:dir(rtl) {
  transform-origin: right;
}

.soundscape-lab__meter.is-falling > .soundscape-lab__meter-level {
  transition: transform var(--meter-step) linear;
}

.soundscape-lab__meter-peak,
.soundscape-lab__meter-limit {
  width: 0.125rem;
}

.soundscape-lab__meter-peak {
  inset-inline-start: var(--peak, 0%);
  background: var(--text-primary);
}

.soundscape-lab__meter-limit {
  inset-inline-start: var(--limit);
  background: var(--accent-red);
}

/* Numbers alone, at a fixed width ("-60.0" and "—" alike): a value coming
   or going never moves the meters. The words are the head row's. */
.soundscape-lab__meter-value {
  min-width: 6ch;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  text-align: end;
}

.soundscape-lab__meter-heads > span {
  color: var(--text-tertiary);
  text-align: end;
}

.soundscape-lab__meter-row.is-over .soundscape-lab__meter-value:last-child {
  font-weight: var(--font-weight-medium);
  color: var(--accent-red-strong);
}

/* ── Check: what the rules found ───────────────────────────────────── */
.soundscape-lab__section > .soundscape-lab__pill {
  align-self: flex-start;
}

.soundscape-lab__check-summary {
  margin: 0;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--accent-red-strong);
}

.soundscape-lab__check-fail {
  align-items: baseline;
  line-height: var(--leading-snug);
  overflow-wrap: anywhere;
}

.soundscape-lab__check-fail::before {
  flex-shrink: 0;
  width: 0.375rem;
  height: 0.375rem;
  content: "";
  border-radius: var(--radius-pill);
  background: var(--accent-red);
  transform: translateY(-0.125rem);
}

.soundscape-lab__play-btn {
  flex-shrink: 0;
}

/* What a play button shows: a play triangle, bars moving while it is heard,
   and a stop square under the pointer then, since a click stops it. */
.soundscape-lab__glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
}

.soundscape-lab__glyph > .icon-play {
  width: 1rem;
  height: 1rem;
}

.soundscape-lab__glyph > .icon-stop {
  display: none;
  width: 0.875rem;
  height: 0.875rem;
}

.soundscape-lab__eq {
  display: none;
  align-items: flex-end;
  gap: var(--space-2);
  height: 0.875rem;
}

.soundscape-lab__eq > span {
  width: 0.1875rem;
  height: 100%;
  border-radius: var(--radius-pill);
  background: currentcolor;
  transform-origin: bottom;
  animation: soundscape-lab-eq 0.9s ease-in-out infinite;
}

.soundscape-lab__eq > span:nth-child(2) {
  animation-delay: -0.6s;
}

.soundscape-lab__eq > span:nth-child(3) {
  animation-delay: -0.3s;
}

@keyframes soundscape-lab-eq {
  0%,
  100% { transform: scaleY(0.3); }
  50% { transform: scaleY(1); }
}

.is-playing .soundscape-lab__glyph > .icon-play {
  display: none;
}

.is-playing .soundscape-lab__eq {
  display: inline-flex;
}

/* Playing but not heard just now (a state between its notes): the bars rest. */
.is-playing:not(.is-heard) .soundscape-lab__eq > span {
  animation: none;
  transform: scaleY(0.3);
}

.is-playing:hover .soundscape-lab__eq {
  display: none;
}

.is-playing:hover .soundscape-lab__glyph > .icon-stop {
  display: inline-block;
}

.is-playing > .soundscape-lab__play-btn {
  color: var(--text-on-accent);
  border-color: var(--accent-blue);
  background: var(--accent-blue);
}

.soundscape-lab__item-text {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  padding-top: var(--space-2);
}

.soundscape-lab__item-name {
  margin: 0;
  font-weight: var(--font-weight-medium);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

.soundscape-lab__character,
.soundscape-lab__label,
.soundscape-lab__meaning {
  margin: 0;
  font-size: var(--font-size-xs);
  line-height: var(--leading-snug);
  color: var(--text-secondary);
}

.soundscape-lab__label {
  font-style: italic;
  color: var(--text-tertiary);
}

.soundscape-lab__silent {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

/* ── A situation's log: each sound it sent, as it is sent ──────────── */
.soundscape-lab__log {
  max-height: 12rem;
  margin: 0;
  padding: var(--space-4) 0;
  overflow-y: auto;
  list-style: none;
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
}

.soundscape-lab__log[hidden] {
  display: none;
}

.soundscape-lab__log-line {
  display: flex;
  gap: var(--space-8);
  align-items: baseline;
  padding: var(--space-2) var(--space-8);
  font-size: var(--font-size-xs);
  line-height: var(--leading-snug);
  color: var(--text-primary);
}

.soundscape-lab__log-line.is-held {
  color: var(--text-tertiary);
}

.soundscape-lab__log-line > .soundscape-lab__time {
  flex-shrink: 0;
}

.soundscape-lab__log-desk {
  flex-shrink: 0;
  color: var(--text-secondary);
}

.soundscape-lab__log-why {
  color: var(--text-tertiary);
}

.soundscape-lab__time {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
}

/* A group of purposes: its caption, a disclosure line set apart from the
   sections' capitals, folds the panel under it. */
.soundscape-lab__group > summary {
  display: flex;
  align-items: center;
  gap: var(--space-8);
  padding-block: var(--space-4);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
  cursor: pointer;
  list-style: none;
}

.soundscape-lab__group > summary::-webkit-details-marker {
  display: none;
}

.soundscape-lab__group > summary::before {
  content: "";
  width: 0.375rem;
  height: 0.375rem;
  margin-inline: var(--space-2) var(--space-4);
  border-right: 0.125rem solid var(--text-tertiary);
  border-bottom: 0.125rem solid var(--text-tertiary);
  transform: rotate(-45deg);
  transition: transform var(--transition-fast);
}

.soundscape-lab__group[open] > summary::before {
  transform: rotate(45deg);
}

.soundscape-lab__group > summary:hover::before {
  border-color: var(--text-primary);
}

.soundscape-lab__count {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
}

.soundscape-lab__group > .soundscape-lab__list {
  margin-top: var(--space-6);
}

.soundscape-lab__groups {
  display: flex;
  flex-direction: column;
  gap: var(--space-12);
}

/* ── Situations: the row of the one playing opens to follow it ─────── */
.soundscape-lab__run {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  margin-top: var(--space-6);
  cursor: default;
}

.soundscape-lab__run[hidden] {
  display: none;
}

.soundscape-lab__run-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6) var(--space-10);
}

.soundscape-lab__run-line[hidden] {
  display: none;
}

.soundscape-lab__progress {
  flex: 1 1 8rem;
  height: 0.375rem;
  accent-color: var(--accent-blue);
}

.soundscape-lab__next {
  flex: 1 1 12rem;
  margin: 0;
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.soundscape-lab__run > .soundscape-lab__note {
  font-size: var(--font-size-xs);
}

/* ── Build: the console, held at the top while the sounds scroll ─────
   The pin's body is what scrolls (the board pads it by --space-12), so the
   console sticks to the body's top edge, over its padding, and the sounds
   pass under it. */
.soundscape-lab__console {
  position: sticky;
  top: calc(-1 * var(--space-12));
  z-index: var(--z-raised);
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  padding: var(--space-8) var(--pane-inset) var(--space-10);
  border: 0.0625rem solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-sm);
}

/* How each sound is played: by whom, in what room, how the agent is doing. */
.soundscape-lab__plays-as-head {
  padding-top: var(--space-8);
  border-top: 0.0625rem solid var(--border-subtle);
}

.soundscape-lab__plays-as {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8) var(--space-16);
}

/* ── Build: the sounds, a list per kind of call ──────────────────────── */
.soundscape-lab__type {
  margin: var(--space-4) 0 0;
  color: var(--text-tertiary);
}

@media (prefers-reduced-motion: reduce) {
  .soundscape-lab__live::before,
  .soundscape-lab__eq > span {
    animation: none;
  }

  .soundscape-lab__item {
    transition: none;
  }
}
`);

/**
 * What a play button shows: the triangle, the bars drawn while it is heard,
 * and the stop square drawn under the pointer then.
 * @returns {HTMLElement} The glyph.
 */
function playGlyph() {
  const glyph = createElement('span', 'soundscape-lab__glyph');
  glyph.setAttribute('aria-hidden', 'true');
  const eq = createElement('span', 'soundscape-lab__eq');
  eq.append(createElement('span'), createElement('span'), createElement('span'));
  glyph.append(createElement('span', 'icon-play'), eq, createElement('span', 'icon-stop'));
  return glyph;
}

/**
 * Seconds as `m:ss.s`.
 * @param {number} seconds
 * @returns {string} The time.
 */
function clock(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

/**
 * A level in dB, to one decimal place.
 * @param {number} db - The level.
 * @returns {string} The text.
 */
function dbText(db) {
  return formatNumber(db, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/**
 * Seconds as `m:ss`.
 * @param {number} seconds
 * @returns {string} The time.
 */
function shortClock(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const m = Math.floor(whole / 60);
  const s = whole - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

/**
 * Where a soundscape's module lives, for the agent: a source path for a
 * built-in one, the extension folder for an installed one.
 * @param {string|undefined} served - The URL its class was loaded from.
 * @returns {string} The path, or '' when unknown.
 */
function moduleSource(served) {
  if (!served) return '';
  const user = /^\/user-extensions\/(?:e\d+\/)?(.*)$/.exec(served);
  if (user) return `~/.juggler/extensions/${user[1]}`;
  // A built-in served from disk carries its reload epoch in its folder's name.
  const builtin = /^\/extensions\/([^/@]+)(?:@e\d+)?\/(.*)$/.exec(served);
  return builtin ? `web/extensions/${builtin[1]}/${builtin[2]}` : served;
}

/**
 * The performer call a purpose makes, as code an agent can find.
 * @param {SoundPurpose} purpose - The purpose.
 * @param {number} strain - For `frustrated`.
 * @returns {string} The call.
 */
function performerCall(purpose, strain) {
  const detail = purpose.kind === 'frustrated' ? { strain } : purpose.detail;
  /**
   * @param {unknown} v
   * @returns {string} `v` as it would be written in code.
   */
  const lit = (v) => (typeof v === 'string' ? `'${v}'` : JSON.stringify(v).replace(/"/g, '').replace(/,/g, ', ').replace(/:/g, ': '));
  if (purpose.type === 'state') {
    return `performer.setState('${purpose.kind}', when, { prev${typeof detail === 'string' ? `, detail: '${detail}'` : ''} })`;
  }
  const method = purpose.type === 'gesture' ? 'gesture' : 'signal';
  return `performer.${method}('${purpose.kind}', when${detail === undefined ? '' : `, ${lit(detail)}`})`;
}

/**
 * An activity event as the trace would name it: the model's own words, like
 * the trace's, so they match what the soundscape is called with.
 * @param {ActivityEvent} ev - The event.
 * @param {boolean} withDesk - Name its desk too.
 * @returns {string} Its text.
 */
function eventText(ev, withDesk) {
  /** @type {string} */
  let what;
  switch (ev.e) {
    case 'phase': what = `phase ${ev.v}`; break;
    case 'flow': what = 'flow'; break;
    case 'tool.start': what = `start:${ev.cat}`; break;
    case 'tool.end': what = ev.cancelled ? 'end (cancelled)' : `end ${ev.ok === false ? '✗' : '✓'}`; break;
    case 'waiting': what = `waiting ${ev.kind}`; break;
    case 'waiting.clear': what = 'answered'; break;
    case 'retry': what = `retry ${ev.backoff ?? 0} s`; break;
    case 'turn': what = ev.result; break;
    default: what = '';
  }
  return withDesk ? `${ev.desk} ${what}` : what;
}

/**
 * The Soundscape Lab, drawn into `root` and kept up to date with the lab.
 * @param {HTMLElement} root - Where to draw it.
 * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin.
 * @returns {import('juggler/pinboard-item-type').PinController} Its controller.
 */
function mountLab(root, pinContext) {
  const lab = soundscapeLab();
  const detach = attachLab();
  const config = pinContext.pin.config ?? {};
  /** @type {(() => void)[]} */
  const offs = [];
  /** Whether the pin has been torn down: work still in flight then draws nothing. */
  let torn = false;
  const asked = typeof config.soundscape === 'string' ? config.soundscape : '';
  const askedMode = config.mode === 'build' || config.mode === 'explore' ? config.mode : null;
  const askedScenario = typeof config.scenario === 'string' ? findScenario(config.scenario) : undefined;
  const view = {
    /** @type {LabTab} */
    tab: askedMode ?? labTab(),
    /** What Build's sounds play as: the lab's first agent, or a sub-thread of it. */
    /** @type {'agent'|'sub'} */
    role: /** @type {'agent'|'sub'} */ ('agent'),
    /** Build plays sounds alone unless told otherwise; Explore in a working room. */
    inContext: false,
    exploreInContext: true,
    /** The levels Build's sounds play at, on whichever desk they play on. */
    busy: lab.desks()[0]?.busyness ?? 0,
    /** The strain Going round in circles is played with. */
    strain: FRUSTRATED_STRAIN,
    showFaults: false,
    /** The soundscape the lab plays, the one the picker shows. */
    a: '',
    /** A scenario named but not yet played: the agent opened the lab on it. */
    /** @type {Scenario|null} */
    ready: askedScenario ?? null,
    /** The situation last played: its row stays open, with its log, and in Build Save as WAV. */
    /** @type {Scenario|null} */
    last: /** @type {Scenario|null} */ (null),
    /** What the situation last played sent, as it sent it. */
    /** @type {{ id: string, lines: LogLine[] }} */
    log: { id: '', lines: /** @type {LogLine[]} */ ([]) },
    /** The id of the situation being rendered to a file, '' for none. */
    rendering: '',
    /** What became of the last render saved, by situation. */
    /** @type {{ id: string, text: string }|null} */
    saved: /** @type {{ id: string, text: string }|null} */ (null),
  };
  /** @type {Map<string, (s: string) => string>} */
  const translators = new Map();

  // The soundscape: the one asked for, else the one already in the lab, else the user's.
  const choices = availableSoundscapes();
  const start = choices.find((c) => c.key === asked) ?? lab.status().soundscape
    ?? resolveSoundscape(getAttentionPrefs().soundscape.key, choices);
  // The same soundscape may come back as a new class: the board remounts this
  // pin on an extension reload, which the lab stamps as a reload.
  if (start && start.key === lab.status().soundscape?.key) lab.refresh(choices);
  else if (start) lab.setSoundscape(choices.find((c) => c.key === start.key) ?? start);
  view.a = lab.status().soundscape?.key ?? '';
  lab.setVolume(getAttentionPrefs().soundscape.volume);

  root.replaceChildren();
  const el = createElement('div', 'soundscape-lab');
  root.append(el);

  if (choices.length === 0) {
    el.append(createElement('p', 'soundscape-lab__note', t('No soundscapes are installed and enabled.')));
    return { teardown: detach };
  }

  /**
   * @param {string} key
   * @returns {SoundscapeChoice|undefined} The soundscape installed under `key`.
   */
  const choiceOf = (key) => availableSoundscapes().find((c) => c.key === key);

  /**
   * Text in an extension's own catalogue.
   * @param {SoundscapeChoice|null|undefined} choice - Whose catalogue.
   * @param {string} source - The English source.
   * @returns {string} The text.
   */
  const ownText = (choice, source) => {
    const ns = choice?.extensionId ?? '@juggler/core';
    let tr = translators.get(ns);
    if (!tr) {
      tr = translator(ns);
      translators.set(ns, tr);
    }
    return tr(source);
  };

  /**
   * Write config the pin is already showing, without remounting it.
   * @param {Record<string, unknown>} patch - What changes; undefined drops a key.
   */
  const recordConfig = (patch) => {
    /** @type {Record<string, unknown>} */
    const next = { ...pinContext.pin.config, ...patch };
    for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
    void pinContext.updateConfig(next, { inPlace: true });
  };

  /**
   * A section's head: its caption, and its tools at the end of the line.
   * @param {string} title - The caption.
   * @param {...HTMLElement} tools - Its controls.
   * @returns {HTMLElement} The head.
   */
  const sectionHead = (title, ...tools) => {
    const head = createElement('div', 'soundscape-lab__section-head');
    head.append(createElement('h3', 'caps-label soundscape-lab__heading', title));
    if (tools.length > 0) {
      const box = createElement('div', 'soundscape-lab__tools');
      box.append(...tools);
      head.append(box);
    }
    return head;
  };

  /**
   * An Alone / Others working pair, as a segmented control.
   * @param {HTMLElement} solo
   * @param {HTMLElement} context
   * @returns {HTMLElement} The control.
   */
  const segmented = (solo, context) => {
    const seg = createElement('div', 'segmented segmented-sm');
    seg.setAttribute('role', 'group');
    seg.append(solo, context);
    return seg;
  };

  /**
   * One of a segmented control's buttons.
   * @param {string} label
   * @param {string} title
   * @returns {HTMLButtonElement} The button.
   */
  const segButton = (label, title) => {
    const btn = /** @type {HTMLButtonElement} */ (createElement('button', 'segmented-btn', label));
    btn.type = 'button';
    btn.title = title;
    return btn;
  };

  // ── Head: soundscape, volume, Repeat, Stop ────────────────────────────
  const head = createElement('div', 'soundscape-lab__head');
  const bar = createElement('div', 'soundscape-lab__head-row');
  const pickWrap = createElement('span', 'soundscape-lab__field soundscape-lab__field--grow', t('Soundscape'));
  const picker = createMenuSelect({
    className: 'soundscape-lab__picker',
    label: t('Soundscape'),
    size: 'sm',
    onChoose: (key) => chooseA(key),
  });
  picker.set(soundscapeChoices(), view.a);
  /** @param {string} key - The soundscape the lab is to play. */
  const chooseA = (key) => {
    const next = choiceOf(key);
    if (!next) return;
    view.a = next.key;
    lab.setSoundscape(next);
    recordConfig({ soundscape: next.key });
    renderPicker();
    renderExplore();
  };
  pickWrap.append(picker.element);

  const volume = createRotary({
    label: t('Volume'),
    value: getAttentionPrefs().soundscape.volume,
    size: 'sm',
    format: (v) => formatNumber(v, { style: 'percent' }),
    onInput: (v) => lab.setVolume(v),
  });

  const repeatBtn = createElement('button', 'btn btn-xs btn-neutral', t('Repeat'));
  repeatBtn.addEventListener('click', () => repeat());
  const live = createElement('span', 'soundscape-lab__live', t('Playing'));
  const stopBtn = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-sm btn-secondary', t('Stop all')));
  stopBtn.addEventListener('click', () => lab.stop());
  const end = createElement('div', 'soundscape-lab__end');
  end.append(live, repeatBtn, stopBtn);
  bar.append(pickWrap, volume.element, end);

  // ── Tabs ───────────────────────────────────────────────────────────────
  const tabs = createElement('div', 'segmented soundscape-lab__tabs');
  tabs.setAttribute('role', 'tablist');
  const exploreTab = createElement('button', 'segmented-btn', t('Explore', undefined, { context: 'Soundscape Lab tab: listening to what each sound means' }));
  const buildTab = createElement('button', 'segmented-btn', t('Build', undefined, { context: 'Soundscape Lab tab: tuning or writing a soundscape' }));
  exploreTab.title = t('What each sound means, and example sequences of everyday work played through the soundscape');
  buildTab.title = t('For tuning or writing a soundscape: every sound with what it must be like, its levels, its rules');
  for (const [btn, tab] of /** @type {const} */ ([[exploreTab, 'explore'], [buildTab, 'build']])) {
    btn.setAttribute('role', 'tab');
    btn.addEventListener('click', () => {
      if (view.tab === tab) return;
      view.tab = tab;
      setLabTab(tab);
      if (pinContext.pin.config?.mode !== undefined) recordConfig({ mode: undefined });
      renderTabs();
    });
  }
  tabs.append(exploreTab, buildTab);
  head.append(bar, tabs);

  const statusLine = createElement('div', 'soundscape-lab__status');
  const faultsBox = createElement('div', 'soundscape-lab__section');

  // ── Explore ────────────────────────────────────────────────────────────
  const exploreBox = createElement('div', 'soundscape-lab__section');
  exploreBox.setAttribute('role', 'tabpanel');
  const about = createElement('div', 'soundscape-lab__about');
  const exploreSolo = segButton(t('Alone'), t('Play each sound alone'));
  const exploreContext = segButton(t('Others working'), t('Play each sound in a working room, as you would hear it'));
  exploreSolo.addEventListener('click', () => { view.exploreInContext = false; renderToggles(); });
  exploreContext.addEventListener('click', () => { view.exploreInContext = true; renderToggles(); });
  const hearSection = createElement('section', 'soundscape-lab__section');
  const groupsBox = createElement('div', 'soundscape-lab__groups');
  hearSection.append(sectionHead(t('What you hear'), segmented(exploreSolo, exploreContext)), groupsBox);
  const exploreSituations = situationsSection(false);
  exploreBox.append(about, hearSection, exploreSituations.el);

  // ── Build: the console — levels, and what the sounds play as ──────────
  const buildBox = createElement('div', 'soundscape-lab__section');
  buildBox.setAttribute('role', 'tabpanel');
  const consoleBox = createElement('div', 'soundscape-lab__console');

  const resetMax = createElement('button', 'btn btn-xs btn-ghost', t('Reset max'));
  resetMax.title = t('Forget the loudest each bus has been, and start measuring again');
  resetMax.addEventListener('click', () => { meterMax.clear(); readMeters(); });
  const levelsHead = sectionHead(t('Levels'), resetMax);
  /** @type {HTMLElement} */ (levelsHead.firstElementChild).title = t('Each bus as it enters the room, every desk summed; the mix after the limiter, before the volume. The red line is the limit Check holds one desk to.');
  const meterGrid = createElement('div', 'soundscape-lab__meters');
  // A level falling glides from one read to the next.
  meterGrid.style.setProperty('--meter-step', `${METER_MS}ms`);
  const meterHeads = createElement('div', 'soundscape-lab__meter-row soundscape-lab__meter-heads');
  const peakHead = createElement('span', '', t('Peak', undefined, { context: 'Soundscape Lab meter column: the loudest sample just now' }));
  const maxHead = createElement('span', '', t('Max', undefined, { context: 'Soundscape Lab meter column: the loudest since playing started' }));
  peakHead.title = t('Peak just now, in dBFS');
  maxHead.title = t('The loudest since the lab started playing or Reset max, in dBFS');
  meterHeads.append(createElement('span'), createElement('span'), peakHead, maxHead);
  meterGrid.append(meterHeads);
  /** @type {Map<RoomTap, { row: HTMLElement, bar: HTMLElement, now: HTMLElement, max: HTMLElement }>} */
  const meterRows = new Map();
  for (const tap of METER_TAPS) {
    const name = createElement('span', 'soundscape-lab__meter-name', tap === 'mix' ? t('Mix', undefined, { context: 'Soundscape Lab meter: the room after its limiter' }) : tap);
    const bar = createElement('div', 'soundscape-lab__meter');
    const band = BANDS[tap];
    if (band) {
      const zone = createElement('span', 'soundscape-lab__meter-band');
      zone.style.setProperty('--lo', meterPos(band[0]));
      zone.style.setProperty('--hi', meterPos(band[1]));
      zone.title = t('Where the kit’s LEVELS put this bus’s voices: {lo} to {hi} dB', { lo: band[0], hi: band[1] });
      bar.append(zone);
    }
    bar.append(createElement('span', 'soundscape-lab__meter-level'), createElement('span', 'soundscape-lab__meter-peak'));
    const limit = tap === 'mix' ? undefined : PEAK_LIMITS[tap];
    if (limit !== undefined) {
      const mark = createElement('span', 'soundscape-lab__meter-limit');
      mark.style.setProperty('--limit', meterPos(limit));
      mark.title = t('The most one desk may peak on this bus: {limit} dBFS', { limit });
      bar.append(mark);
    }
    const now = createElement('span', 'soundscape-lab__meter-value');
    const max = createElement('span', 'soundscape-lab__meter-value');
    now.title = t('Peak just now, in dBFS');
    max.title = t('The loudest since the lab started playing or Reset max, in dBFS');
    const row = createElement('div', 'soundscape-lab__meter-row');
    row.append(name, bar, now, max);
    meterGrid.append(row);
    meterRows.set(tap, { row, bar, now, max });
  }
  /** @type {Map<RoomTap, number>} The loudest each bus has been, in dBFS. */
  const meterMax = new Map();
  /** @type {Map<RoomTap, { db: number, at: number }>} The peak each bar holds for a moment. */
  const meterHeld = new Map();
  /** @type {Map<RoomTap, { db: number, at: number }>} Where each bar's level stands, and when it was read. */
  const meterLevel = new Map();
  /** @type {ReturnType<typeof setInterval>|null} */
  let meterTimer = null;

  // How each sound is played: by the agent or a sub-thread beside it, alone
  // or among agents working. What changes only some sounds sits on those
  // sounds: Workload on the states, Trouble on Going round in circles.
  const playsAsHead = sectionHead(t('How each sound is played'));
  playsAsHead.classList.add('soundscape-lab__plays-as-head');
  const playsAs = createElement('div', 'soundscape-lab__plays-as');
  const agentBtn = segButton(t('Main agent'), t('Play each sound as a conversation’s own agent'));
  const subBtn = segButton(t('Sub-thread'), t('Play each sound as a sub-thread of that agent, placed beside it as the room places sub-threads'));
  agentBtn.addEventListener('click', () => chooseRole('agent'));
  subBtn.addEventListener('click', () => chooseRole('sub'));
  const roleWrap = createElement('span', 'soundscape-lab__field', t('Played by'));
  roleWrap.append(segmented(agentBtn, subBtn));
  const soloBtn = segButton(t('Alone'), t('Play the sound on a quiet agent in an empty room'));
  const contextBtn = segButton(t('Others working'), t('Play the sound in a working room: two other agents busy, this one writing'));
  soloBtn.addEventListener('click', () => { view.inContext = false; renderToggles(); renderPlaysAs(); });
  contextBtn.addEventListener('click', () => { view.inContext = true; renderToggles(); renderPlaysAs(); });
  const roomWrap = createElement('span', 'soundscape-lab__field', t('Room', undefined, { context: 'Soundscape Lab: whether other agents are working while a sound plays' }));
  roomWrap.append(segmented(soloBtn, contextBtn));
  playsAs.append(roleWrap, roomWrap);
  consoleBox.append(levelsHead, meterGrid, playsAsHead, playsAs);

  /** @returns {HTMLElement} A Workload dial: how busy the desk the states play on is. */
  const workloadDial = () => createRotary({
    label: t('Workload'),
    value: view.busy,
    min: 0,
    max: 1,
    step: 0.05,
    size: 'sm',
    format: (v) => (v < 0.25 ? t('Light', undefined, { context: 'Soundscape Lab: an agent’s workload' })
      : v < 0.65 ? t('Steady', undefined, { context: 'Soundscape Lab: an agent’s workload' })
        : t('Heavy', undefined, { context: 'Soundscape Lab: an agent’s workload' })),
    title: t('How much work the agent has on: a heavier workload makes its working sounds fuller. A state playing takes it up from its next note.'),
    onInput: (v) => { view.busy = v; applyLevels(); },
  }).element;

  /** @returns {HTMLElement} A Trouble dial: the strain Going round in circles is played with. */
  const troubleDial = () => createRotary({
    label: t('Trouble'),
    value: frustratedStrain(),
    min: FRUSTRATED_STRAIN,
    max: 6,
    step: 0.25,
    size: 'sm',
    format: (v) => (v < 3 ? t('Mild', undefined, { context: 'Soundscape Lab: how badly an agent is stuck' })
      : v < 4.5 ? t('Bad', undefined, { context: 'Soundscape Lab: how badly an agent is stuck' })
        : t('Severe', undefined, { context: 'Soundscape Lab: how badly an agent is stuck' })),
    title: t('How long the same thing has kept failing: some soundscapes play this more urgently the worse it gets'),
    onInput: (v) => { view.strain = v; },
  }).element;

  // ── Build: sounds ──────────────────────────────────────────────────────
  const soundsSection = createElement('section', 'soundscape-lab__section');
  const soundsBody = createElement('div', 'soundscape-lab__section');
  soundsSection.append(sectionHead(t('Sounds')), soundsBody);

  const buildSituations = situationsSection(true);

  // ── Build: check ───────────────────────────────────────────────────────
  const checkSection = createElement('section', 'soundscape-lab__section');
  const checkBtn = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-neutral', t('Check', undefined, { context: 'Soundscape Lab: run the rules every soundscape keeps' })));
  checkBtn.title = t('Render this soundscape offline against every rule the app holds soundscapes to, and list each one it breaks');
  checkBtn.addEventListener('click', () => { void runCheck(); });
  const copyCheck = createElement('button', 'btn btn-xs btn-neutral', t('Copy for agent'));
  copyCheck.addEventListener('click', () => { void copy(checkReference(), copyCheck); });
  const checkBody = createElement('div', 'soundscape-lab__section');
  checkSection.append(sectionHead(t('Rules', undefined, { context: 'Soundscape Lab: the rules every soundscape keeps' }), checkBtn, copyCheck), checkBody);
  /**
   * The last Check: the class it checked, how far it got, and what it found.
   * @type {{ cls: unknown, running: boolean, done: number, total: number, result: SoundscapeCheck|null, error: string }|null}
   */
  let check = null;

  buildBox.append(consoleBox, soundsSection, buildSituations.el, checkSection);

  el.append(head, statusLine, faultsBox, exploreBox, buildBox);

  // ── Pieces ─────────────────────────────────────────────────────────────

  /**
   * The installed soundscapes, as a picker's choices: under the extension that
   * ships each, when more than one extension does.
   * @returns {import('juggler/ui').MenuChoice[]} The choices.
   */
  function soundscapeChoices() {
    const grouped = new Set(choices.map((c) => c.extensionId ?? '')).size > 1;
    return choices.map((c) => ({ value: c.key, label: c.name, title: c.key, ...(grouped && c.extensionId ? { group: c.extensionId } : {}) }));
  }

  /**
   * A row that plays what it names: a sound, a situation. The whole row plays
   * it, but for its own controls; its button shows whether it is heard, and a
   * click while it is heard stops it.
   * @param {object} spec
   * @param {string} spec.name - What it is called.
   * @param {string} spec.ariaLabel - Its button's label.
   * @param {HTMLElement[]} spec.lines - What is said under the name.
   * @param {() => void} spec.onClick - Play it, or stop it while it is heard.
   * @param {HTMLElement[]} [spec.tools] - Its own controls, at the end.
   * @param {boolean} [spec.disabled] - Whether it can't be played.
   * @returns {{ item: HTMLElement, button: HTMLButtonElement, text: HTMLElement }} The row, its button, and the column under its name.
   */
  function playRow({ name, ariaLabel, lines, onClick, tools = [], disabled = false }) {
    const item = createElement('li', `soundscape-lab__item soundscape-lab__playable${disabled ? ' is-undeclared' : ''}`);
    const button = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-neutral btn-icon soundscape-lab__play-btn'));
    button.type = 'button';
    button.append(playGlyph());
    button.setAttribute('aria-label', ariaLabel);
    button.setAttribute('aria-pressed', 'false');
    button.disabled = disabled;
    button.addEventListener('click', onClick);
    item.addEventListener('click', (e) => {
      // A situation's panel, open under its name, is its own controls too.
      if (button.disabled || /** @type {HTMLElement} */ (e.target).closest('button, a, input, .soundscape-lab__run, .soundscape-lab__item-tools')) return;
      // Text being selected is not a click on the row.
      if (String(window.getSelection() ?? '') !== '') return;
      onClick();
    });
    const text = createElement('div', 'soundscape-lab__item-text');
    text.append(createElement('p', 'soundscape-lab__item-name', name), ...lines);
    item.append(button, text);
    if (tools.length > 0) {
      const box = createElement('div', 'soundscape-lab__item-tools');
      box.append(...tools);
      item.append(box);
    }
    return { item, button, text };
  }

  /**
   * Set an element's text, unless it says that already.
   * @param {HTMLElement} el
   * @param {string} text
   */
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  /**
   * What a situation's row opens to while it plays, waits to be played, or was
   * the last played: how far it has got, Stop, the log of each sound it sent,
   * and in Build the next event, Skip, what to listen for and Save as WAV. Built once; a redraw only
   * changes its text, values and what is hidden, so its buttons stay under the
   * pointer while it plays.
   * @param {Scenario} sc - The situation.
   * @param {boolean} build - The Build tab's.
   * @returns {{ el: HTMLElement, update: (open: boolean, now: import('../../../js/services/sonic/lab.js').ScenarioStatus|null) => void }} The panel and its redraw.
   */
  function runPanel(sc, build) {
    const el = createElement('div', 'soundscape-lab__run');
    el.hidden = true;
    const playLine = createElement('div', 'soundscape-lab__run-line');
    const time = createElement('span', 'soundscape-lab__time');
    const progress = /** @type {HTMLProgressElement} */ (createElement('progress', 'soundscape-lab__progress'));
    progress.max = sc.length;
    progress.value = 0;
    progress.setAttribute('aria-label', t('How far the example sequence has played'));
    const stop = createElement('button', 'btn btn-xs btn-secondary', t('Stop'));
    stop.addEventListener('click', () => lab.stopScenario());
    playLine.append(time, progress, stop);
    const readyLine = createElement('div', 'soundscape-lab__run-line');
    const play = createElement('button', 'btn btn-xs btn-primary', t('Play'));
    play.addEventListener('click', () => playScenario(sc));
    readyLine.append(play);
    const log = createElement('ul', 'soundscape-lab__log');
    log.setAttribute('role', 'log');
    log.setAttribute('aria-label', t('Sounds the example sequence sent'));
    log.hidden = true;
    /** @type {LogLine[]|null} The lines the log shows. */
    let drawn = null;
    /** Show what the situation sent that the log doesn't yet, keeping to its end if it was there. */
    const syncLog = () => {
      const lines = view.log.id === sc.id ? view.log.lines : null;
      if (lines !== drawn) {
        log.replaceChildren();
        drawn = lines;
      }
      log.hidden = !lines || lines.length === 0;
      if (!lines || log.childElementCount >= lines.length) return;
      const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 8;
      for (const line of lines.slice(log.childElementCount)) log.append(logLine(line));
      if (atEnd) log.scrollTop = log.scrollHeight;
    };
    el.append(playLine, log, readyLine);
    if (!build) {
      return {
        el,
        update(open, now) {
          el.hidden = !open;
          if (!open) return;
          syncLog();
          const playing = now?.scenario.id === sc.id;
          playLine.hidden = !playing;
          readyLine.hidden = playing || view.ready?.id !== sc.id;
          if (now && playing) {
            setText(time, `${shortClock(now.elapsed)} / ${shortClock(sc.length)}`);
            progress.value = now.elapsed;
          }
        },
      };
    }
    const nextLine = createElement('div', 'soundscape-lab__run-line');
    const next = createElement('p', 'soundscape-lab__next');
    const skip = createElement('button', 'btn btn-xs btn-neutral', t('Skip to next event'));
    skip.title = t('Jump the quiet stretch: what a soundscape does between events plays in real time');
    skip.addEventListener('click', () => lab.skipScenario());
    nextLine.append(next, skip);
    const listen = createElement('p', 'soundscape-lab__note', t('Listen for: {note}', { note: t(sc.listenFor) }));
    const saveLine = createElement('div', 'soundscape-lab__run-line');
    const save = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-neutral'));
    save.title = t('Render this example sequence offline on the soundscape in the lab, as it plays here, and save it as a WAV file');
    save.addEventListener('click', () => { void saveScenario(sc); });
    const saved = createElement('span', 'soundscape-lab__note');
    saveLine.append(save, saved);
    el.append(nextLine, listen, saveLine);
    return {
      el,
      update(open, now) {
        el.hidden = !open;
        if (!open) return;
        syncLog();
        const playing = now?.scenario.id === sc.id;
        playLine.hidden = !playing;
        nextLine.hidden = !playing;
        readyLine.hidden = playing || view.ready?.id !== sc.id;
        if (now && playing) {
          setText(time, `${shortClock(now.elapsed)} / ${shortClock(sc.length)}`);
          progress.value = now.elapsed;
          const multi = sc.desks.length > 1;
          setText(next, now.next
            ? t('Next: {event} at {time}', { event: eventText(now.next, multi), time: shortClock(now.next.t) })
            : t('Next: the end at {time}', { time: shortClock(sc.length) }));
        }
        setText(save, view.rendering === sc.id ? t('Rendering…') : t('Save as WAV'));
        save.disabled = view.rendering !== '';
        const note = view.saved?.id === sc.id ? view.saved.text : '';
        setText(saved, note);
        saved.hidden = note === '';
      },
    };
  }

  /**
   * The situations: a row for each, and the row of the one playing (or waiting
   * to be played, or the last played) open to follow it.
   * @param {boolean} build - The Build tab's: rows of names alone, and Skip, the next event, what to listen for and Save as WAV when open.
   * @returns {{ el: HTMLElement, render: () => void, rowOf: (id: string) => HTMLElement|null }} The section, its redraw, and a situation's row.
   */
  function situationsSection(build) {
    const section = createElement('section', 'soundscape-lab__section');
    section.append(sectionHead(t('Example sequences')));
    const list = createElement('ul', 'soundscape-lab__list');
    /** @type {Map<string, { item: HTMLElement, button: HTMLElement, panel: ReturnType<typeof runPanel> }>} */
    const rows = new Map();
    for (const sc of SCENARIOS) {
      // A click on the situation playing stops it.
      const toggle = () => {
        if (lab.scenario()?.scenario.id === sc.id) lab.stopScenario();
        else playScenario(sc);
      };
      const row = playRow({
        name: t(sc.name),
        ariaLabel: t('Play {sequence}', { sequence: t(sc.name) }),
        // Build keeps the list short: what to listen for is said when it opens.
        lines: build ? [] : [createElement('p', 'soundscape-lab__meaning', t(sc.listenFor))],
        onClick: toggle,
      });
      const panel = runPanel(sc, build);
      row.text.append(panel.el);
      rows.set(sc.id, { item: row.item, button: row.button, panel });
      list.append(row.item);
    }
    section.append(list);

    const render = () => {
      const now = lab.scenario();
      const shown = now?.scenario ?? view.ready ?? view.last;
      for (const [id, { item, button, panel }] of rows) {
        const playing = id === now?.scenario.id;
        item.classList.toggle('is-active', id === shown?.id);
        item.classList.toggle('is-playing', playing);
        button.setAttribute('aria-pressed', String(playing));
        panel.update(id === shown?.id, now);
      }
    };
    return { el: section, render, rowOf: (id) => rows.get(id)?.item ?? null };
  }

  // ── Drawing ────────────────────────────────────────────────────────────

  /**
   * The desk the sounds play on: the lab's first agent, or (as a sub-thread)
   * its first sub-thread, added when first wanted.
   * @param {'agent'|'sub'} role - Which.
   * @param {boolean} [create] - Add the sub-thread if there is none.
   * @returns {LabDesk|null} The desk.
   */
  function deskFor(role, create = false) {
    const desks = lab.desks();
    const agent = desks.find((d) => d.depth === 0);
    if (!agent || role === 'agent') return agent ?? null;
    const sub = desks.find((d) => d.parentId === agent.id);
    if (sub || !create) return sub ?? null;
    const id = lab.addDesk({ parentId: agent.id });
    return lab.desks().find((d) => d.id === id) ?? null;
  }

  /**
   * Play Build's sounds as the agent or its sub-thread.
   * @param {'agent'|'sub'} role
   */
  function chooseRole(role) {
    if (view.role === role) return;
    view.role = role;
    deskFor(role, true);
    applyLevels();
    renderPlaysAs();
  }

  /**
   * Give the desk Build's sounds play on the workload the dial sets. Its strain
   * stays 0: Trouble is carried by Going round in circles alone, as the model
   * sends it, and a desk restored strained would sound as if it had already
   * gone round in circles (Quiet stays silent then).
   */
  function applyLevels() {
    const desk = deskFor(view.role);
    if (desk && (desk.busyness !== view.busy || desk.strain !== 0)) lab.levels(desk.id, view.busy, 0);
  }

  /** @returns {number} The strain `frustrated` carries: the dial's, but never below what the model sends it at. */
  function frustratedStrain() {
    return Math.max(view.strain, FRUSTRATED_STRAIN);
  }

  /** Mark who Build's sounds are played by. */
  function renderPlaysAs() {
    markPair(agentBtn, subBtn, view.role === 'sub');
  }

  /**
   * Mark which of an Alone / Others working pair is in force.
   * @param {HTMLElement} solo
   * @param {HTMLElement} context
   * @param {boolean} inContext
   */
  function markPair(solo, context, inContext) {
    solo.setAttribute('aria-pressed', String(!inContext));
    context.setAttribute('aria-pressed', String(inContext));
  }

  /** Mark both tabs' Alone / Others working. */
  function renderToggles() {
    markPair(soloBtn, contextBtn, view.inContext);
    markPair(exploreSolo, exploreContext, view.exploreInContext);
  }

  /** Show the chosen tab. */
  function renderTabs() {
    const build = view.tab === 'build';
    exploreTab.setAttribute('aria-selected', String(!build));
    buildTab.setAttribute('aria-selected', String(build));
    exploreBox.hidden = build;
    buildBox.hidden = !build;
    syncMeters();
  }

  /** Keep the soundscape menu on the soundscape the lab plays. */
  function renderPicker() {
    if (picker.value() !== view.a) picker.setValue(view.a);
  }

  /**
   * The soundscape's own words for a purpose's sound, translated in its extension's catalogue.
   * @param {SoundscapeChoice|null|undefined} choice
   * @param {SoundPurpose} purpose
   * @returns {{ source: string, text: string }|null} The label, as written and as shown.
   */
  function labelOf(choice, purpose) {
    const source = choice?.SoundscapeClass.MANIFEST?.sounds?.[purpose.id];
    if (!source) return null;
    return { source, text: ownText(choice, source) };
  }

  /**
   * A sound's row on the page, and what it plays: lit while that is playing.
   * @typedef {{ id: string, item: HTMLElement, button: HTMLElement }} Playable
   */
  /** @type {Playable[]} Build's sounds. */
  let buildPlayables = [];
  /** @type {Playable[]} Explore's sounds. */
  let explorePlayables = [];

  /** The purposes the soundscape plays as silence, once measured, and the class they were measured on. */
  /** @type {{ cls: unknown, ids: Set<string> }|null} */
  let silence = null;

  /**
   * @param {SoundscapeChoice|null|undefined} choice
   * @param {SoundPurpose} purpose
   * @returns {boolean} Whether `choice` is known to play `purpose` as silence.
   */
  function isSilent(choice, purpose) {
    return silence !== null && silence.cls === choice?.SoundscapeClass && silence.ids.has(purpose.id);
  }

  /** Measure which purposes the soundscape in the lab plays as silence, and redraw the sounds when known. */
  function measureSilence() {
    const cls = lab.status().soundscape?.SoundscapeClass;
    if (!cls || silence?.cls === cls) return;
    void silentPurposes(cls).then((ids) => {
      if (torn || lab.status().soundscape?.SoundscapeClass !== cls) return;
      silence = { cls, ids };
      renderSounds();
      renderExplore();
    });
  }

  /** Draw a row for every purpose, grouped by the call that plays it. */
  function renderSounds() {
    const choice = choiceOf(view.a) ?? lab.status().soundscape;
    const declared = choice?.SoundscapeClass.MANIFEST?.gestures;
    buildPlayables = [];
    const types = /** @type {const} */ ([
      ['state', t('States: what an agent is busy with, heard until it moves on')],
      ['gesture', t('Gestures: a tool starting or ending')],
      ['signal', t('Signals: the moments to notice')],
    ]);
    soundsBody.replaceChildren(...types.map(([type, heading]) => {
      const box = createElement('div', 'soundscape-lab__section');
      const head = createElement('div', 'soundscape-lab__section-head');
      head.append(createElement('h4', 'caps-label soundscape-lab__type', heading));
      // Workload changes the states alone, so it sits over them.
      if (type === 'state') {
        const tools = createElement('div', 'soundscape-lab__tools');
        tools.append(workloadDial());
        head.append(tools);
      }
      box.append(head);
      const list = createElement('ul', 'soundscape-lab__list');
      for (const purpose of SOUND_PURPOSES.filter((p) => p.type === type)) {
        const undeclared = type === 'gesture' && !declaresGesture(declared, purpose.kind);
        list.append(soundRow(choice, purpose, undeclared, isSilent(choice, purpose)));
      }
      box.append(list);
      return box;
    }));
    markPlaying();
  }

  /**
   * One of Build's sounds: what it must be like, the soundscape's label, and Copy.
   * A sound the soundscape never plays, or plays as silence, can't be played.
   * @param {SoundscapeChoice|null|undefined} choice
   * @param {SoundPurpose} purpose
   * @param {boolean} undeclared - Whether the soundscape never plays it.
   * @param {boolean} silent - Whether it plays as silence.
   * @returns {HTMLElement} Its row.
   */
  function soundRow(choice, purpose, undeclared, silent) {
    /** @type {HTMLElement[]} */
    const tools = [];
    // Trouble changes this sound alone, so it sits on its row.
    if (purpose.kind === 'frustrated') tools.unshift(troubleDial());
    const copyBtn = createElement('button', 'btn btn-xs btn-ghost', t('Copy'));
    copyBtn.title = t('Copy for agent: what this sound is, where its code is, and how it was played');
    copyBtn.addEventListener('click', () => { void copy(soundReference(purpose), copyBtn); });
    tools.push(copyBtn);
    /** @type {HTMLElement[]} */
    const lines = [];
    const label = labelOf(choice, purpose);
    if (label) lines.push(createElement('p', 'soundscape-lab__label', label.text));
    lines.push(createElement('p', 'soundscape-lab__character', t(purpose.character)));
    if (silent) lines.push(silentNote(choice));
    const row = playRow({
      name: t(purpose.name),
      ariaLabel: t('Play {sound}', { sound: t(purpose.name) }),
      lines,
      tools,
      disabled: undeclared || silent,
      onClick: () => audition(purpose, view.inContext, true),
    });
    row.item.title = undeclared
      ? t('{soundscape} doesn’t list this gesture in MANIFEST.gestures, so the room never offers it.', { soundscape: choice?.name ?? '' })
      : `${purpose.type} ${purpose.kind}${typeof purpose.detail === 'string' ? ` · ${purpose.detail}` : ''}`;
    buildPlayables.push({ id: purpose.id, item: row.item, button: row.button });
    return row.item;
  }

  /**
   * The line a silent sound's row says it with.
   * @param {SoundscapeChoice|null|undefined} choice - The soundscape.
   * @returns {HTMLElement} The line.
   */
  function silentNote(choice) {
    return createElement('p', 'soundscape-lab__silent', t('Makes no sound in {soundscape}', { soundscape: choice?.name ?? '' }));
  }

  /**
   * The sound a click started, while it plays. A state plays until the lab
   * stops or its desk moves on; a gesture or signal until its bus falls
   * silent. `offered` is when the room took it up, null until the trace says
   * so. `tap` is the bus that carries it alone — the mix, when it plays alone;
   * null for a state among others working, whose texture shares its bus — and
   * `audible` whether that bus is heard just now: a state between its notes
   * plays, but is not heard.
   * @type {{ id: string, desk: string, type: string, kind: string, tap: RoomTap|null, offered: number|null, heard: number|null, audible: boolean }|null}
   */
  let sounding = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let soundingTimer = null;
  /**
   * The last sound a click played in this lab, and how, for Repeat.
   * @type {{ purpose: SoundPurpose, inContext: boolean, build: boolean }|null}
   */
  let lastPlayed = null;

  /**
   * Note the sound about to be played as the one playing.
   * @param {SoundPurpose} purpose
   * @param {boolean} inContext - Whether a working room plays around it.
   * @param {string} desk - Its desk.
   */
  function startSounding(purpose, inContext, desk) {
    // Alone, the mix is the sound; in a working room, only its own bus is.
    /** @type {RoomTap|null} */
    const tap = !inContext ? 'mix' : purpose.type === 'signal' ? 'signal' : purpose.type === 'gesture' ? 'gesture' : null;
    sounding = { id: purpose.id, desk, type: purpose.type, kind: purpose.kind, tap, offered: null, heard: null, audible: false };
    if (!soundingTimer) soundingTimer = setInterval(listen, METER_MS);
    markPlaying();
  }

  /**
   * Nothing a click started is heard any more.
   * @param {boolean} [thenStop] - Stop the lab once it falls quiet, unless something else plays by then.
   */
  function endSounding(thenStop = true) {
    sounding = null;
    if (soundingTimer) clearInterval(soundingTimer);
    soundingTimer = null;
    markPlaying();
    if (thenStop) stopWhenQuiet();
  }

  /** @type {ReturnType<typeof setInterval>|null} */
  let quietTimer = null;

  /**
   * Stop the lab once nothing it was asked to play is left: no sound, no
   * situation, and its gestures and signals fallen silent. The working room
   * around a sound, and the bed fading after it, go with the lab's fade.
   */
  function stopWhenQuiet() {
    if (quietTimer) return;
    let heard = performance.now();
    quietTimer = setInterval(() => {
      if (sounding || lab.scenario() || !lab.status().playing) {
        if (quietTimer) clearInterval(quietTimer);
        quietTimer = null;
        return;
      }
      const now = performance.now();
      const m = lab.meters();
      if (m && (m.gesture.peak > QUIET_DB || m.signal.peak > QUIET_DB)) heard = now;
      if (now - heard <= TAIL_MS) return;
      if (quietTimer) clearInterval(quietTimer);
      quietTimer = null;
      lab.stop();
    }, METER_MS);
  }

  /**
   * Follow the sound playing on the meters: whether it is heard just now, and
   * for a gesture or signal, until it has sounded and fallen silent.
   */
  function listen() {
    const s = sounding;
    if (!s) {
      endSounding();
      return;
    }
    if (s.offered === null || performance.now() < s.offered) return;
    const now = performance.now();
    // A state among others working shares its bus, so it is taken to be heard.
    const audible = s.tap === null || (lab.meters()?.[s.tap].peak ?? -Infinity) > QUIET_DB;
    if (audible) s.heard = now;
    // Held through a tail, so the light does not flicker between notes.
    const shown = s.heard !== null && now - s.heard <= TAIL_MS;
    if (shown !== s.audible) {
      s.audible = shown;
      markPlaying();
    }
    if (s.type === 'state') return;
    if (s.heard !== null ? now - s.heard > TAIL_MS : now - s.offered > UNHEARD_MS) endSounding();
  }

  /**
   * Learn from the trace when the room took up the sound heard, or held it back.
   * @param {LabTraceEntry} e
   */
  function followTrace(e) {
    const s = sounding;
    if (!s || s.offered !== null || e.from === 'soundscape' || e.cls !== s.type || e.kind !== s.kind || e.desk !== s.desk) return;
    if (e.played === false) {
      endSounding();
      return;
    }
    const delayed = /^delayed ([\d.]+) s$/.exec(e.why ?? '');
    s.offered = performance.now() + (delayed ? Number(delayed[1]) * 1000 : 0);
  }

  /**
   * Add what a playing situation sent to its log: each state, gesture and
   * signal on its desks, by the sound's name, with what the room did with it.
   * @param {LabTraceEntry} e
   */
  function logTrace(e) {
    const now = lab.scenario();
    if (!now || view.log.id !== now.scenario.id || e.from === 'soundscape') return;
    if (e.cls !== 'state' && e.cls !== 'gesture' && e.cls !== 'signal') return;
    const desks = now.scenario.desks;
    const i = desks.findIndex((d) => d.id === e.desk);
    if (i < 0) return;
    const purpose = findSoundPurpose(e.cls, e.kind ?? '', e.detail);
    const choice = lab.status().soundscape;
    const held = e.played === false;
    view.log.lines.push({
      at: now.elapsed,
      desk: desks.length > 1 ? deskLabel(desks, i) : '',
      name: purpose ? t(purpose.name) : `${e.cls} ${e.kind ?? ''}`,
      why: held ? heldWhy(e.why ?? '')
        : purpose && isSilent(choice, purpose) ? t('makes no sound in {soundscape}', { soundscape: choice?.name ?? '' })
          : delayedWhy(e.why ?? ''),
      held,
    });
  }

  /**
   * A situation's desk, as its log names it.
   * @param {Scenario['desks']} desks - The situation's desks.
   * @param {number} i - Which.
   * @returns {string} Its name.
   */
  function deskLabel(desks, i) {
    const desk = desks[i];
    const depth = desk?.depth ?? 0;
    if (depth > 0) return t('{depth, select, 1 {Sub-thread} other {Its sub-thread}}', { depth: String(depth) });
    const n = desks.slice(0, i + 1).filter((d) => (d.depth ?? 0) === 0).length;
    return t('Agent {n}', { n });
  }

  /**
   * @param {string} why - The room's reason for holding a gesture back.
   * @returns {string} It in words.
   */
  function heldWhy(why) {
    switch (why) {
      case 'room busy': return t('held back: another sound had just played');
      case 'coalesced': return t('held back: folded into the one just before');
      case 'crowd': return t('held back: the room is crowded');
      case 'not declared': return t('not played: the soundscape doesn’t list it');
      default: return why;
    }
  }

  /**
   * @param {string} why - The room's note on a sound it played.
   * @returns {string} A delay in words, or '' for none.
   */
  function delayedWhy(why) {
    const delayed = /^delayed ([\d.]+) s$/.exec(why);
    return delayed ? t('waits {seconds} s for the sound before it to finish', { seconds: formatNumber(Number(delayed[1])) }) : '';
  }

  /**
   * One line of a situation's log, drawn.
   * @param {LogLine} line
   * @returns {HTMLElement} Its row.
   */
  function logLine(line) {
    const li = createElement('li', `soundscape-lab__log-line${line.held ? ' is-held' : ''}`);
    li.append(createElement('span', 'soundscape-lab__time', shortClock(line.at)));
    if (line.desk) li.append(createElement('span', 'soundscape-lab__log-desk', line.desk));
    li.append(createElement('span', '', line.name));
    if (line.why) li.append(createElement('span', 'soundscape-lab__log-why', line.why));
    return li;
  }

  /** Light what is heard, and end a state the lab has moved on from. */
  function followLab() {
    const s = sounding;
    if (s && (!lab.status().playing || lab.status().disabled)) endSounding();
    else if (s?.type === 'state' && s.offered !== null && lab.desks().find((d) => d.id === s.desk)?.state !== s.kind) endSounding();
    else markPlaying();
  }

  /** Light the row of the sound playing, moving while it is heard; name the sound Repeat plays. */
  function markPlaying() {
    for (const p of [...buildPlayables, ...explorePlayables]) {
      const on = sounding !== null && sounding.id === p.id;
      p.item.classList.toggle('is-playing', on);
      p.item.classList.toggle('is-heard', on && Boolean(sounding?.audible));
      p.button.setAttribute('aria-pressed', String(on));
    }
    /** @type {HTMLButtonElement} */ (repeatBtn).disabled = !lastPlayed;
    const name = lastPlayed ? t(lastPlayed.purpose.name) : '';
    setText(repeatBtn, name ? t('Repeat: {sound}', { sound: name }) : t('Repeat'));
    repeatBtn.title = name ? t('Play {sound} again, as it was played (R)', { sound: name }) : t('Play the last sound again (R)');
  }

  /** Explore's soundscape line, its purposes grouped by what they ask of you, and its situations. */
  function renderExplore() {
    const choice = choiceOf(view.a) ?? lab.status().soundscape;
    about.replaceChildren();
    const description = choice?.SoundscapeClass.MANIFEST?.description;
    if (description) about.append(createElement('p', 'soundscape-lab__note', ownText(choice, description)));
    const yours = resolveSoundscape(getAttentionPrefs().soundscape.key, availableSoundscapes());
    if (choice && yours?.key !== choice.key) {
      const use = createElement('button', 'btn btn-xs btn-primary', t('Use this soundscape'));
      use.title = t('Make {soundscape} the soundscape you hear', { soundscape: choice.name });
      use.addEventListener('click', () => setSoundscapePrefs({ key: choice.key }));
      about.append(use);
    } else if (choice) {
      about.append(createElement('span', 'soundscape-lab__pill soundscape-lab__pill--ok', t('This is the soundscape you hear.')));
    }

    const declared = choice?.SoundscapeClass.MANIFEST?.gestures;
    const open = new Set([...groupsBox.querySelectorAll('details[open]')].map((d) => /** @type {HTMLElement} */ (d).dataset.group));
    const firstDraw = groupsBox.childElementCount === 0;
    explorePlayables = [];
    groupsBox.replaceChildren(...SOUND_PURPOSE_GROUPS.map((group) => {
      const details = /** @type {HTMLDetailsElement} */ (createElement('details', 'soundscape-lab__group'));
      details.dataset.group = group.id;
      // Working is what you learn by living with it; the rest you need to know.
      details.open = firstDraw ? group.id !== 'working' : open.has(group.id);
      const list = createElement('ul', 'soundscape-lab__list');
      for (const purpose of SOUND_PURPOSES) {
        if (purpose.group !== group.id) continue;
        // A gesture this soundscape never plays is nothing a listener hears.
        if (purpose.type === 'gesture' && !declaresGesture(declared, purpose.kind)) continue;
        list.append(purposeRow(choice, purpose));
      }
      const summary = createElement('summary', '', t(group.name));
      summary.append(createElement('span', 'soundscape-lab__count', formatNumber(list.childElementCount)));
      details.append(summary, list);
      return details;
    }));
    markPlaying();
  }

  /**
   * One of Explore's purposes: play, its name, the soundscape's label, what it
   * means. One the soundscape plays as silence keeps its row, since what the
   * silence means is worth knowing, but can't be played.
   * @param {SoundscapeChoice|null|undefined} choice
   * @param {SoundPurpose} purpose
   * @returns {HTMLElement} Its row.
   */
  function purposeRow(choice, purpose) {
    /** @type {HTMLElement[]} */
    const lines = [];
    const label = labelOf(choice, purpose);
    if (label) lines.push(createElement('p', 'soundscape-lab__label', label.text));
    lines.push(createElement('p', 'soundscape-lab__meaning', t(purpose.meaning)));
    const silent = isSilent(choice, purpose);
    if (silent) lines.push(silentNote(choice));
    const row = playRow({
      name: t(purpose.name),
      ariaLabel: t('Play {sound}', { sound: t(purpose.name) }),
      lines,
      disabled: silent,
      onClick: () => audition(purpose, view.exploreInContext, false),
    });
    explorePlayables.push({ id: purpose.id, item: row.item, button: row.button });
    return row.item;
  }

  /** The reload stamp, the faults and the mute banner. */
  function renderStatus() {
    const status = lab.status();
    statusLine.replaceChildren();
    if (status.reloadedAt !== null) {
      const time = new Date(status.reloadedAt).toLocaleTimeString();
      statusLine.append(createElement('span', 'soundscape-lab__pill soundscape-lab__pill--ok', t('Reloaded {time} ✓', { time })));
    }
    // Which take is heard: each recording the soundscape names, or its stand-in.
    for (const r of status.recordings) {
      statusLine.append(r.loaded
        ? createElement('span', 'soundscape-lab__pill soundscape-lab__pill--ok', t('{slot}: recording', { slot: r.slot }))
        : createElement('span', 'soundscape-lab__pill soundscape-lab__pill--warn', t('{slot}: synthesised stand-in', { slot: r.slot })));
    }
    if (status.faults.length > 0) {
      const show = createElement('button', 'btn btn-xs btn-danger-quiet',
        t('{count, plural, one {# fault} other {# faults}}', { count: status.faults.length }));
      show.setAttribute('aria-expanded', String(view.showFaults));
      show.addEventListener('click', () => { view.showFaults = !view.showFaults; renderStatus(); });
      statusLine.append(show);
    }
    statusLine.hidden = statusLine.childElementCount === 0;

    faultsBox.replaceChildren();
    if (status.disabled) {
      const row = createElement('div', 'soundscape-lab__banner tint-red');
      row.append(createElement('span', '', t('The room switched this soundscape off after repeated faults.')));
      const restart = createElement('button', 'btn btn-xs btn-neutral', t('Restart'));
      restart.addEventListener('click', () => { unlockAudio(); lab.restart(); });
      row.append(restart);
      faultsBox.append(row);
    }
    if (view.showFaults) {
      for (const f of status.faults) {
        const item = createElement('details', 'soundscape-lab__fault');
        const summary = createElement('summary', '', `${clock(f.at)}  ${f.call ? `${f.call}: ` : ''}${f.message}`);
        item.append(summary, createElement('pre', 'soundscape-lab__stack', f.stack ?? f.message));
        faultsBox.append(item);
      }
    }
    faultsBox.hidden = faultsBox.childElementCount === 0;

    if ((view.tab === 'build' && status.playing) !== Boolean(meterTimer)) syncMeters();

    // The light keeps its place while nothing plays, so playing and stopping
    // never move the head. What it says changes only with the sound mode.
    live.classList.toggle('is-idle', !status.playing);
    stopBtn.disabled = !status.playing;
    const muted = getSoundMode() === 'soundscape' && status.muting;
    setText(live, muted ? t('Playing, your soundscape muted') : t('Playing'));
    live.title = getSoundMode() !== 'soundscape' ? ''
      : muted
        ? t('Your soundscape is muted while the lab plays, in every window.')
        : t('Your soundscape is playing alongside the lab.');
  }

  /** @type {ReturnType<typeof setInterval>|null} */
  let barTimer = null;

  /** Redraw both situations bars, and keep redrawing while a scenario plays. */
  function renderSituations() {
    exploreSituations.render();
    buildSituations.render();
    const playing = lab.scenario() !== null;
    if (playing && !barTimer) {
      barTimer = setInterval(() => {
        exploreSituations.render();
        buildSituations.render();
        if (!lab.scenario() && barTimer) {
          clearInterval(barTimer);
          barTimer = null;
        }
      }, BAR_MS);
    } else if (!playing && barTimer) {
      clearInterval(barTimer);
      barTimer = null;
    }
  }

  // ── Acting ─────────────────────────────────────────────────────────────

  /**
   * Play a purpose's sound on the soundscape the picker shows: in Build as
   * the console says (the agent or its sub-thread, at the dials' levels), in
   * Explore on the agent.
   * @param {SoundPurpose} purpose
   * @param {boolean} inContext - In a working room rather than alone.
   * @param {boolean} build - Played from Build.
   * @param {boolean} [again] - A Repeat: played again even while it plays.
   */
  function audition(purpose, inContext, build, again = false) {
    // A click on the sound playing stops it, and the room it was playing in.
    if (!again && sounding?.id === purpose.id) {
      lab.stop();
      endSounding();
      return;
    }
    lastPlayed = { purpose, inContext, build };
    const desk = deskFor(build ? view.role : 'agent', true);
    if (!desk) return;
    // Alone is an empty room: desks left by Others working or a sub-thread
    // would still be placed, and pan this one off to the side.
    if (!inContext) {
      const keep = new Set([desk.id, desk.parentId]);
      for (const d of lab.desks()) if (!keep.has(d.id)) lab.removeDesk(d.id);
    }
    unlockAudio();
    const choice = choiceOf(view.a);
    if (choice) lab.setSoundscape(choice);
    if (build) applyLevels();
    // Noted before it plays: a room already up traces it at once.
    startSounding(purpose, inContext, desk.id);
    lab.audition(purpose, { desk: desk.id, inContext, strain: frustratedStrain() });
  }

  /**
   * Play a situation.
   * @param {Scenario} scenario
   */
  function playScenario(scenario) {
    unlockAudio();
    view.ready = null;
    view.last = scenario;
    view.log = { id: scenario.id, lines: [] };
    if (sounding) endSounding(false);
    const choice = choiceOf(view.a);
    if (choice) lab.setSoundscape(choice);
    lab.playScenario(scenario);
    renderSituations();
  }

  /**
   * Render a situation offline on the soundscape in the lab and save it as a WAV file.
   * @param {Scenario} scenario - The situation.
   */
  async function saveScenario(scenario) {
    const choice = lab.status().soundscape;
    if (!choice || view.rendering) return;
    view.rendering = scenario.id;
    view.saved = null;
    renderSituations();
    try {
      const { buffer, faults } = await renderScenario(choice.SoundscapeClass, scenario);
      const where = await saveFile(`${choice.key.split('/').pop()}-${scenario.id}.wav`, wavFile(buffer), 'audio/wav');
      if (where !== null) {
        view.saved = {
          id: scenario.id,
          text: faults.length > 0
            ? t('Saved {file}. The soundscape threw {count, plural, one {# fault} other {# faults}} while it rendered.', { file: where, count: faults.length })
            : t('Saved {file}', { file: where }),
        };
      }
    } catch (err) {
      view.saved = { id: scenario.id, text: t('Could not save the render: {error}', { error: extractErrorMessage(err) }) };
    }
    view.rendering = '';
    renderSituations();
  }

  /** Play the last sound clicked in this lab again, as it was played: after an edit, the edit is heard. */
  function repeat() {
    if (lastPlayed) audition(lastPlayed.purpose, lastPlayed.inContext, lastPlayed.build, true);
  }

  /**
   * Copy text, saying so on the button for a moment.
   * @param {string} text
   * @param {HTMLElement} button
   */
  async function copy(text, button) {
    const was = button.textContent;
    try {
      await copyToClipboard(text);
      button.textContent = t('Copied');
    } catch {
      button.textContent = t('Copy failed');
    }
    setTimeout(() => { button.textContent = was; }, 1500);
  }

  /**
   * The soundscape lines every reference starts with. English: the model reads it.
   * @returns {string[]} The lines.
   */
  function soundscapeLines() {
    const choice = lab.status().soundscape;
    if (!choice) return [];
    const source = moduleSource(choice.modulePath);
    return [`Soundscape: ${choice.name} (${choice.key})`, ...(source ? [`Module: ${source}`] : [])];
  }

  /**
   * A self-contained reference to one sound, for pasting into a conversation. English: the model reads it.
   * @param {SoundPurpose} purpose
   * @returns {string} The reference.
   */
  function soundReference(purpose) {
    const choice = lab.status().soundscape;
    const desks = lab.desks();
    const desk = deskFor(view.role);
    const label = labelOf(choice, purpose);
    const others = desks.filter((d) => d.id !== desk?.id && d.state !== 'idle').length;
    const lines = [
      ...soundscapeLines(),
      `Sound: ${performerCall(purpose, frustratedStrain())}`,
      `Purpose: ${purpose.id} (${purpose.name}). ${purpose.character}`,
      ...(label ? [`Its own label (MANIFEST.sounds): "${label.source}"`] : []),
      ...(desk ? [`Desk: seed ${desk.id}, ${desk.depth > 0 ? `a sub-thread (depth ${desk.depth})` : 'an agent of its own'}, busyness ${view.busy}`] : []),
      view.inContext
        ? `Room: others working, ${others} other ${others === 1 ? 'desk' : 'desks'} busy`
        : 'Room: alone, a quiet desk in an empty room',
    ];
    const heard = [...lab.trace()].reverse().find((e) => e.desk === desk?.id && e.kind === purpose.kind && e.from !== 'soundscape');
    if (heard) {
      if (heard.played === false) lines.push(`Trace: held back at ${clock(heard.at)} (${heard.why})`);
      else lines.push(`Trace: played at ${clock(heard.at)}${heard.why && !heard.why.startsWith('from ') ? `, ${heard.why}` : ''}`);
    }
    return lines.join('\n');
  }

  /** Run Check on the soundscape the lab plays, drawing its progress. */
  async function runCheck() {
    const choice = lab.status().soundscape;
    if (!choice || check?.running) return;
    const mine = { cls: /** @type {unknown} */ (choice.SoundscapeClass), running: true, done: 0, total: 0, result: /** @type {SoundscapeCheck|null} */ (null), error: '' };
    check = mine;
    renderCheck();
    try {
      mine.result = await checkLabSoundscape(choice.SoundscapeClass, {
        onProgress: (done, total) => {
          mine.done = done;
          mine.total = total;
          if (check === mine) renderCheck();
        },
      });
    } catch (err) {
      mine.error = extractErrorMessage(err);
    }
    mine.running = false;
    if (check === mine) renderCheck();
  }

  /** Draw the last Check, or what Check does; a result for a class the lab no longer plays is dropped. */
  function renderCheck() {
    const current = lab.status().soundscape?.SoundscapeClass;
    if (check && !check.running && check.cls !== current) check = null;
    checkBtn.disabled = Boolean(check?.running) || !current;
    copyCheck.hidden = !check?.result;
    checkBody.replaceChildren();
    if (!check) {
      checkBody.append(createElement('p', 'soundscape-lab__note',
        t('Check renders the soundscape offline and measures it against the rules every soundscape keeps: never silent while an agent works, quiet while it waits, a call that stops, every sound within its level. It takes a few seconds.')));
      return;
    }
    if (check.running) {
      checkBody.append(createElement('p', 'soundscape-lab__note', check.total > 0
        ? t('Checking… {done} of {total} rules', { done: check.done, total: check.total })
        : t('Checking…')));
      return;
    }
    if (check.error || !check.result) {
      checkBody.append(createElement('div', 'soundscape-lab__banner tint-red', t('Check could not run: {error}', { error: check.error })));
      return;
    }
    const r = check.result;
    const total = r.passed + r.failed;
    checkBody.append(r.failed === 0
      ? createElement('span', 'soundscape-lab__pill soundscape-lab__pill--ok', t('Keeps all {count} rules ✓', { count: total }))
      : createElement('p', 'soundscape-lab__check-summary', t('Breaks {failed} of {total, plural, one {# rule} other {# rules}}', { failed: r.failed, total })));
    if (r.failures.length > 0) {
      const list = createElement('ul', 'soundscape-lab__list');
      for (const f of r.failures) list.append(createElement('li', 'soundscape-lab__item soundscape-lab__check-fail', f));
      checkBody.append(list);
    }
    const peaks = BUSES.map((b) => t('{bus} {db} (limit {limit})', { bus: b, db: dbText(r.peaks[b]), limit: PEAK_LIMITS[b] }));
    checkBody.append(createElement('p', 'soundscape-lab__note', t('Loudest on each bus, in dBFS: {peaks}', { peaks: formatList(peaks) })));
  }

  /** Read every bus and draw it: the level, the held peak, the loudest yet. */
  function readMeters() {
    const levels = lab.meters();
    const now = Date.now();
    for (const [tap, { row, bar, now: nowText, max: maxText }] of meterRows) {
      const level = levels?.[tap];
      // The level rises at once to a louder peak and otherwise falls at a
      // steady rate, so it always reaches the peaks the tick marks.
      const was = meterLevel.get(tap);
      let shown = -Infinity;
      if (level) {
        const fallen = was ? Math.max(was.db, METER_FLOOR) - (FALL_DB_PER_S * (now - was.at)) / 1000 : -Infinity;
        shown = Math.max(level.peak, fallen);
        meterLevel.set(tap, { db: shown, at: now });
        const held = meterHeld.get(tap);
        if (!held || level.peak >= held.db || now - held.at > HOLD_MS) meterHeld.set(tap, { db: level.peak, at: now });
        meterMax.set(tap, Math.max(meterMax.get(tap) ?? -Infinity, level.peak));
      } else {
        meterLevel.delete(tap);
      }
      // A hold run out leaves the tick on the falling level, never under it.
      const peak = level ? Math.max(meterHeld.get(tap)?.db ?? -Infinity, shown) : -Infinity;
      const loudest = meterMax.get(tap) ?? -Infinity;
      bar.classList.toggle('is-falling', was !== undefined && shown < was.db);
      bar.style.setProperty('--level', meterFraction(shown).toFixed(4));
      // A silent bus has no peak to mark: the tick goes off the bar's start.
      bar.style.setProperty('--peak', peak > METER_FLOOR ? meterPos(peak) : '-0.5rem');
      setText(nowText, peak > METER_FLOOR ? dbText(peak) : '—');
      setText(maxText, loudest > METER_FLOOR ? dbText(loudest) : '—');
      const limit = tap === 'mix' ? undefined : PEAK_LIMITS[tap];
      row.classList.toggle('is-over', limit !== undefined && loudest > limit);
    }
  }

  /** Read the meters while they are in view and the lab plays; draw them empty otherwise. */
  function syncMeters() {
    const playing = lab.status().playing;
    const run = view.tab === 'build' && playing;
    if (run && !meterTimer) meterTimer = setInterval(readMeters, METER_MS);
    if (!run && meterTimer) {
      clearInterval(meterTimer);
      meterTimer = null;
      meterHeld.clear();
      meterLevel.clear();
    }
    if (!playing) meterMax.clear();
    readMeters();
  }

  /** @returns {string} The last Check, for pasting into a conversation. */
  function checkReference() {
    const r = check?.result;
    if (!r) return '';
    return [
      ...soundscapeLines(),
      `Check: ${r.failed === 0 ? 'keeps' : `breaks ${r.failed} of`} ${r.passed + r.failed} rules (checkSoundscape in juggler/soundscape-kit)`,
      ...r.failures.map((f) => `- ${f}`),
      `Bus peaks, dBFS (limit): ${BUSES.map((b) => `${b} ${r.peaks[b].toFixed(1)} (${PEAK_LIMITS[b]})`).join(', ')}`,
    ].join('\n');
  }

  // ── Wiring ─────────────────────────────────────────────────────────────

  let drawnClass = lab.status().soundscape?.SoundscapeClass;
  let hadScenario = lab.scenario() !== null;
  offs.push(lab.onChange(() => {
    // A situation over, with nothing else asked for, ends the playing.
    const hasScenario = lab.scenario() !== null;
    if (hadScenario && !hasScenario && !sounding) stopWhenQuiet();
    hadScenario = hasScenario;
    renderPlaysAs();
    renderStatus();
    const now = lab.status().soundscape;
    // Moved from outside (Settings, a reload): the picker follows it.
    if (now && now.key !== view.a) {
      view.a = now.key;
      renderPicker();
      renderExplore();
    }
    if (now?.SoundscapeClass !== drawnClass) {
      drawnClass = now?.SoundscapeClass;
      renderSounds();
      renderExplore();
      renderCheck();
      measureSilence();
    }
    renderSituations();
    followLab();
  }));
  offs.push(lab.onTrace((e) => {
    followTrace(e);
    logTrace(e);
  }));
  // What nobody is looking at is not heard: the board put away, another tab
  // in front, the window in the background.
  offs.push(pinContext.visibility.onChange((visible) => { if (!visible) lab.stop(); }));
  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key !== 'r' && e.key !== 'R') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = /** @type {HTMLElement|null} */ (e.target);
    if (target && (target.closest('input, select, textarea') || target.isContentEditable)) return;
    e.preventDefault();
    repeat();
  };
  root.addEventListener('keydown', onKey);
  offs.push(() => root.removeEventListener('keydown', onKey));
  const onPrefs = () => {
    renderStatus();
    renderExplore();
  };
  window.addEventListener(ATTENTION_PREFS_EVENT, onPrefs);
  offs.push(() => window.removeEventListener(ATTENTION_PREFS_EVENT, onPrefs));
  offs.push(() => { if (barTimer) clearInterval(barTimer); });
  offs.push(() => { if (meterTimer) clearInterval(meterTimer); });
  offs.push(() => { if (soundingTimer) clearInterval(soundingTimer); });
  offs.push(() => { if (quietTimer) clearInterval(quietTimer); });

  renderStatus();
  renderPicker();
  renderTabs();
  renderToggles();
  renderPlaysAs();
  renderSounds();
  renderExplore();
  renderSituations();
  renderCheck();
  measureSilence();
  // Opened on a situation.
  // Centred, so Build's console, held at the top, never covers it.
  const focus = askedScenario ? (view.tab === 'build' ? buildSituations : exploreSituations).rowOf(askedScenario.id) : null;
  if (focus) setTimeout(() => focus.scrollIntoView({ block: 'center' }), 0);
  // Taken up: the same request again should move the lab again.
  if (config.scenario !== undefined) recordConfig({ scenario: undefined });

  return {
    teardown() {
      torn = true;
      for (const off of offs.splice(0)) off();
      detach();
    },
    describe: () => ({ title: t('Soundscape Lab'), subtitle: lab.status().soundscape?.name ?? '' }),
  };
}

/**
 * SoundscapeLabPin — hear every sound a soundscape makes. Explore, the face
 * most people see, plays each sound with what it means, and example sequences
 * of everyday work played through the soundscape. Build is for tuning or writing one: each sound
 * with what it must be like, played by an agent or a sub-thread, alone or
 * among agents working, its level meters held in view, its rules, and a
 * reference to copy for the agent who is changing it. A sound the soundscape
 * plays as silence says so and can't be played; an example sequence logs each sound
 * it sends, by name.
 * The engine is the app's (`services/sonic/lab.js`); this is its face. While
 * it plays, the live soundscape is muted in every window. It stops once what it
 * was asked to play has finished, or when the pin goes out of sight.
 * @class
 * @augments PinboardItemType
 */
class SoundscapeLabPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'soundscape-lab',
    name: 'Soundscape Lab',
    version: '1.0.0',
    description: 'Hear every sound a soundscape makes, and what each one means',
    instances: 'single',
    order: 80,
    icon: 'icon-soundscape',
    // Kept mounted behind other tabs, so a sound playing keeps playing.
    retain: true,
  };

  /**
   * @param {Record<string, unknown>} config
   * @returns {Record<string, unknown>} The soundscape, example sequence, tab and section it names, as the agent's requests are read.
   */
  normalizeConfig(config) {
    return labDescriptor.normalize?.(config ?? {}) ?? {};
  }

  /** @returns {boolean} Always: there is one lab. */
  isSameConfig() {
    return true;
  }

  /**
   * Asked for again (the bell, Settings): moves to what the request names.
   * @param {Record<string, unknown>} existing
   * @param {Record<string, unknown>} requested
   * @returns {Record<string, unknown>|null} The config to store, or null.
   */
  revisit(existing, requested) {
    return labDescriptor.revisit?.(existing, requested) ?? null;
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    return mountLab(container, pinContext);
  }
}

export default SoundscapeLabPin;
