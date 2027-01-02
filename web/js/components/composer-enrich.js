//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * composer-enrich — the composer's Enrich button, for composer.js.
 *
 * Enrich rewrites the draft in the box with the Enrich model
 * (services/prompt-enrich.js) and puts the rewrite in its place. One button
 * does all of it, following {@link enrichReducer}:
 *   • idle     — "Enrich". A click starts a rewrite; dimmed and inert while
 *                the box holds no text.
 *   • working  — the box is read-only and shimmers, Send is held, and the
 *                button shows a spinner. A click or Escape cancels.
 *   • enriched — the rewrite is in the box, as one undoable edit. The button
 *                offers "Original", which puts the draft back.
 *   • original — the draft is back. The button offers "Enriched".
 * Any other text in the box ends the offer and returns to idle, except the
 * other version, which an undo or redo brings back: that switches to it.
 *
 * A rewrite that fails, or that the guard rejects, leaves the draft as it was
 * and says why in a short note above the controls.
 *
 * A rewrite belongs to its thread's draft, not to the box that started it.
 * Switching conversation parks the tab and throws its boxes away, and a box
 * in a column is rebound to another thread, so a rewrite in flight is kept in
 * {@link jobs} and carries on when its box goes ({@link detachEnrich}). A box
 * bound to the thread again while it runs takes it up, working look and all
 * ({@link attachEnrich}). One that lands with no box writes the thread's saved
 * draft, if that is still the text it rewrote, and leaves what the box should
 * offer in {@link landed} for the next box bound to the thread.
 *
 * Each function takes the Composer element as its first argument and keeps
 * its state on it, mirroring composer-schedule.js.
 * @module components/composer-enrich
 */

import { t } from '../../sdk/lib/i18n.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { enrichPrompt, enrichReducer, ENRICH_IDLE } from '../services/prompt-enrich.js';
import keyShortcutManager from '../services/key-shortcut-manager.js';
import { AUTO_FIX_HIGH_SVG, UNDO_SVG } from '../utils/icons.js';

/** How long the box keeps its tint after a rewrite lands. */
const ENRICHED_FLASH_MS = 2000;

/** How long a note stays up: an informational one, and a failure. */
const NOTE_MS = 4000;
const ERROR_NOTE_MS = 7000;

/**
 * A rewrite in flight.
 * @typedef {object} EnrichJob
 * @property {string|null} key - The logical thread (`conversationId::threadItemId`) whose draft it rewrites; null for a box bound to none.
 * @property {any} thread - That thread, for writing its draft when no box shows it.
 * @property {string} text - The draft being rewritten.
 * @property {AbortController} controller - Cancels it.
 * @property {any} box - The Composer showing it, or null while none does.
 */

/**
 * What a rewrite that landed with no box leaves for the next box bound to its
 * thread: the two versions to offer, or the outcome of one that changed
 * nothing, for its note.
 * @typedef {{original: string, enriched: string}|{outcome: import('../services/prompt-enrich.js').EnrichOutcome}} EnrichLanded
 */

/**
 * Rewrites in flight, by logical thread.
 * @type {Map<string, EnrichJob>}
 */
const jobs = new Map();

/**
 * Rewrites that landed with no box, by logical thread.
 * @type {Map<string, EnrichLanded>}
 */
const landed = new Map();

/** @type {typeof enrichPrompt} */
let runEnrich = enrichPrompt;

/**
 * Replace the rewrite call, for tests; null puts the real one back.
 * @param {typeof enrichPrompt|null} fn - The stand-in.
 */
export function __setEnrichRunnerForTests(fn) {
  runEnrich = fn || enrichPrompt;
  jobs.clear();
  landed.clear();
}

/**
 * @typedef {object} EnrichUI
 * @property {import('../services/prompt-enrich.js').EnrichState} state - What the button offers.
 * @property {EnrichJob|null} job - The rewrite this box shows in flight.
 * @property {number|null} flashTimer - Ends the tint after a rewrite lands.
 * @property {number|null} noteTimer - Takes the note down.
 */

/**
 * The box's Enrich state, created on first use.
 * @param {any} composer - Composer instance
 * @returns {EnrichUI} Its state.
 */
function ui(composer) {
  if (!composer._enrich) {
    composer._enrich = { state: ENRICH_IDLE, job: null, flashTimer: null, noteTimer: null };
  }
  return composer._enrich;
}

/**
 * Whether a rewrite is in flight. Send holds while it is.
 * @param {any} composer - Composer instance
 * @returns {boolean} True while working.
 */
export function isEnriching(composer) {
  return ui(composer).state.mode === 'working';
}

/**
 * The shortcut, as text for a tooltip, or '' when the user has none.
 * @returns {string} The formatted keys.
 */
function shortcutText() {
  return keyShortcutManager.formatBinding('enrich-prompt') || '';
}

/**
 * Draw the button from the state and the box's text.
 * @param {any} composer - Composer instance
 */
function updateEnrichButton(composer) {
  const button = /** @type {HTMLButtonElement|null} */ (composer.querySelector('.composer-enrich-btn'));
  if (!button) return;
  const { mode } = ui(composer).state;
  const empty = mode === 'idle' && !composer.getText().trim();
  button.classList.toggle('is-empty', empty);
  button.setAttribute('aria-disabled', empty ? 'true' : 'false');
  button.classList.toggle('is-working', mode === 'working');

  const keys = shortcutText();
  /** @type {string} */
  let label;
  /** @type {string} */
  let title;
  /** @type {string} */
  let icon = AUTO_FIX_HIGH_SVG;
  switch (mode) {
    case 'working':
      label = t('Enrich');
      title = t('Stop enriching (Esc)');
      icon = '<juggler-spinner style="--spinner-size: 0.875rem"></juggler-spinner>';
      break;
    case 'enriched':
      label = t('Original');
      title = t('Put your original prompt back');
      icon = UNDO_SVG;
      break;
    case 'original':
      label = t('Enriched');
      title = t('Put the enriched prompt back');
      break;
    default:
      label = t('Enrich');
      title = keys
        ? t('Rewrite the prompt with more detail and context ({shortcut})', { shortcut: keys })
        : t('Rewrite the prompt with more detail and context');
  }
  const iconEl = button.querySelector('.composer-enrich-icon');
  const labelEl = button.querySelector('.composer-enrich-label');
  if (iconEl && iconEl.getAttribute('data-mode') !== mode) {
    iconEl.innerHTML = icon;
    iconEl.setAttribute('data-mode', mode);
  }
  if (labelEl) labelEl.textContent = label;
  button.title = title;
  button.setAttribute('aria-label', title);
}

/**
 * Apply an event to the state and redraw.
 * @param {any} composer - Composer instance
 * @param {import('../services/prompt-enrich.js').EnrichEvent} event
 */
function dispatch(composer, event) {
  const s = ui(composer);
  s.state = enrichReducer(s.state, event);
  updateEnrichButton(composer);
}

/**
 * Show a short note above the controls, replacing any already up.
 * @param {any} composer - Composer instance
 * @param {string} text - The note.
 * @param {{error?: boolean}} [opts]
 */
function showNote(composer, text, { error = false } = {}) {
  const note = /** @type {HTMLElement|null} */ (composer.querySelector('.composer-enrich-note'));
  if (!note) return;
  const s = ui(composer);
  if (s.noteTimer !== null) clearTimeout(s.noteTimer);
  note.textContent = text;
  note.classList.toggle('is-error', error);
  note.hidden = false;
  s.noteTimer = window.setTimeout(() => clearEnrichNote(composer), error ? ERROR_NOTE_MS : NOTE_MS);
}

/**
 * Take the note down.
 * @param {any} composer - Composer instance
 */
export function clearEnrichNote(composer) {
  const s = ui(composer);
  if (s.noteTimer !== null) {
    clearTimeout(s.noteTimer);
    s.noteTimer = null;
  }
  const note = /** @type {HTMLElement|null} */ (composer.querySelector('.composer-enrich-note'));
  if (note && !note.hidden) {
    note.hidden = true;
    note.textContent = '';
  }
}

/**
 * What to tell the user about a rewrite that was not used.
 * @param {import('../services/prompt-enrich.js').EnrichOutcome} outcome
 * @returns {string} The note.
 */
function failureNote(outcome) {
  switch (outcome.reason) {
    case 'failed':
      if (outcome.status === 429) return t('The Enrich model is busy. Try again in a moment.');
      if (outcome.status === 504) return t('The Enrich model took too long to answer.');
      return outcome.detail
        ? t('Enrich failed: {error}', { error: outcome.detail })
        : t('Enrich failed.');
    case 'empty':
      return t('The Enrich model returned nothing, so your prompt is unchanged.');
    case 'length':
      return t('The rewrite was far longer than your prompt, so it wasn’t used.');
    case 'truncated':
      return t('The rewrite ran out of room before it finished, so it wasn’t used.');
    default:
      return t('The rewrite dropped part of your prompt, so it wasn’t used.');
  }
}

/**
 * Put the box into, or out of, its working look.
 * @param {any} composer - Composer instance
 * @param {boolean} on
 */
function setWorking(composer, on) {
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer.querySelector('textarea'));
  if (textarea) textarea.readOnly = on;
  composer.classList.toggle('is-enriching', on);
  composer.querySelector('#send-button')?.classList.toggle('is-held', on);
}

/**
 * Tint the box for a moment, so a rewrite that lands is seen to land.
 * @param {any} composer - Composer instance
 */
function flashEnriched(composer) {
  const s = ui(composer);
  if (s.flashTimer !== null) clearTimeout(s.flashTimer);
  composer.classList.add('is-enriched');
  s.flashTimer = window.setTimeout(() => {
    s.flashTimer = null;
    composer.classList.remove('is-enriched');
  }, ENRICHED_FLASH_MS);
}

/**
 * Rewrite the draft in the box.
 * @param {any} composer - Composer instance
 * @returns {Promise<void>}
 */
async function startEnrich(composer) {
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer.querySelector('textarea'));
  if (!textarea) return;
  const text = textarea.value;
  if (!text.trim()) return;

  const s = ui(composer);
  clearEnrichNote(composer);
  dispatch(composer, { type: 'start', text });
  // The logical thread, not the object: a doc rebuild rebinds the same thread
  // as a fresh object, and a tab switch builds a fresh box for it.
  /** @type {string|null} */
  const key = composer._restoredThreadKey ?? null;
  /** @type {EnrichJob} */
  const job = { key, thread: composer._messageThread, text, controller: new AbortController(), box: composer };
  s.job = job;
  if (key !== null) {
    jobs.set(key, job);
    landed.delete(key);
  }
  setWorking(composer, true);

  const thread = composer._messageThread;
  const attachments = [
    ...composer._resolvedAttachments().map((/** @type {{filename: string}} */ a) => a.filename),
    ...composer._pendingTextFiles.map((/** @type {{filename: string}} */ f) => f.filename),
  ].filter(Boolean);

  /** @type {import('../services/prompt-enrich.js').EnrichOutcome} */
  let outcome;
  try {
    outcome = await runEnrich({
      text,
      thread,
      workspaceId: thread?.conversation?.workingWorkspaceId ?? '',
      pasteBlobs: composer._pasteBlobs,
      attachments,
      signal: job.controller.signal,
    });
  } catch (err) {
    // A cancel has already put the box back (cancelEnrich).
    if (job.controller.signal.aborted) return;
    outcome = { ok: false, reason: 'failed', detail: extractErrorMessage(err) };
  }
  if (job.controller.signal.aborted) return;
  if (key !== null && jobs.get(key) === job) jobs.delete(key);
  if (job.box) landInBox(job.box, job, outcome);
  else landInDraft(job, outcome);
}

/**
 * A finished rewrite, in the box showing it.
 * @param {any} composer - Composer instance
 * @param {EnrichJob} job - The rewrite.
 * @param {import('../services/prompt-enrich.js').EnrichOutcome} outcome - How it went.
 */
function landInBox(composer, job, outcome) {
  const s = ui(composer);
  s.job = null;
  job.box = null;
  setWorking(composer, false);

  // The box's text was replaced while the rewrite ran: the rewrite is of a
  // draft that is no longer there.
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer.querySelector('textarea'));
  if (!textarea || textarea.value !== job.text) {
    dispatch(composer, { type: 'cancel' });
    return;
  }

  if (!outcome.ok) {
    dispatch(composer, { type: 'fail' });
    showNote(composer, failureNote(outcome), { error: true });
    return;
  }
  if (outcome.unchanged || outcome.text === job.text) {
    dispatch(composer, { type: 'done', text: job.text });
    showNote(composer, t('Nothing to improve: the prompt is already clear.'));
    return;
  }
  // The edit lands while the state is still working, so the input it fires is
  // not taken for the user's.
  composer.setDraft(outcome.text || '');
  dispatch(composer, { type: 'done', text: textarea.value });
  flashEnriched(composer);
}

/**
 * A finished rewrite whose thread no box shows: into the thread's saved draft,
 * when that is still the text it rewrote, with what to offer left for the next
 * box bound to the thread.
 * @param {EnrichJob} job - The rewrite.
 * @param {import('../services/prompt-enrich.js').EnrichOutcome} outcome - How it went.
 */
function landInDraft(job, outcome) {
  if (job.key === null) return;
  try {
    const draft = job.thread?.draft;
    if (!draft || draft.text !== job.text) return;
    if (!outcome.ok || outcome.unchanged || outcome.text === job.text) {
      landed.set(job.key, { outcome });
      return;
    }
    const enriched = outcome.text || '';
    job.thread.draft = { ...draft, text: enriched };
    landed.set(job.key, { original: job.text, enriched });
  } catch (err) {
    // The thread went (a deleted sub-thread): there is no draft to write.
    console.warn('[Enrich] Could not write a rewrite into its thread:', extractErrorMessage(err));
  }
}

/**
 * Stop a rewrite in flight, leaving the draft as it was.
 * @param {any} composer - Composer instance
 * @returns {boolean} True when there was one to stop.
 */
export function cancelEnrich(composer) {
  const s = ui(composer);
  if (s.state.mode !== 'working') return false;
  const job = s.job;
  if (job) {
    job.controller.abort();
    job.box = null;
    if (job.key !== null && jobs.get(job.key) === job) jobs.delete(job.key);
  }
  s.job = null;
  setWorking(composer, false);
  dispatch(composer, { type: 'cancel' });
  return true;
}

/**
 * Let go of the thread: for a box leaving its thread or the page. A rewrite in
 * flight carries on without it, and the offer to switch versions, the note
 * and the tint go. A box bound to no thread has nowhere to leave its rewrite,
 * so that one is stopped.
 * @param {any} composer - Composer instance
 */
export function detachEnrich(composer) {
  const s = ui(composer);
  const job = s.job;
  if (job && job.key === null) {
    cancelEnrich(composer);
  } else if (job) {
    // What it rewrites must be the saved draft for a landing with no box to
    // find it there.
    try {
      composer.flushDraft();
    } catch { /* the thread was torn down; the landing will find no draft */ }
    job.box = null;
    s.job = null;
    setWorking(composer, false);
  }
  if (s.flashTimer !== null) clearTimeout(s.flashTimer);
  s.flashTimer = null;
  composer.classList.remove('is-enriched');
  clearEnrichNote(composer);
  s.state = ENRICH_IDLE;
  updateEnrichButton(composer);
}

/**
 * Take up the thread's rewrite, for a box just bound to it with its draft in
 * place: one still running shows as working, and one that landed while no
 * box showed it offers the original, or says why it was not used.
 * @param {any} composer - Composer instance
 */
export function attachEnrich(composer) {
  const key = composer._restoredThreadKey;
  const s = ui(composer);
  if (!key || s.job) return;
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer.querySelector('textarea'));
  if (!textarea) return;

  const job = jobs.get(key);
  if (job) {
    if (job.box || textarea.value !== job.text) return;
    job.box = composer;
    s.job = job;
    s.state = { mode: 'working', original: job.text, enriched: '' };
    setWorking(composer, true);
    updateEnrichButton(composer);
    return;
  }

  const done = landed.get(key);
  if (!done) return;
  landed.delete(key);
  if ('outcome' in done) {
    if (done.outcome.ok) showNote(composer, t('Nothing to improve: the prompt is already clear.'));
    else showNote(composer, failureNote(done.outcome), { error: true });
    return;
  }
  if (textarea.value !== done.enriched) return;
  s.state = { mode: 'enriched', original: done.original, enriched: done.enriched };
  updateEnrichButton(composer);
  flashEnriched(composer);
}

/**
 * The button's click, and the shortcut: whatever the state offers.
 * @param {any} composer - Composer instance
 */
export function activateEnrich(composer) {
  const s = ui(composer);
  switch (s.state.mode) {
    case 'idle':
      void startEnrich(composer);
      return;
    case 'working':
      cancelEnrich(composer);
      return;
    case 'enriched': {
      const { original } = s.state;
      dispatch(composer, { type: 'toggle' });
      composer.setDraft(original);
      return;
    }
    case 'original': {
      const { enriched } = s.state;
      dispatch(composer, { type: 'toggle' });
      composer.setDraft(enriched);
    }
  }
}

/**
 * Hold the offer to the box's text and redraw the button. For every change of
 * text, typed or not: a send empties the box, and the history keys fill it,
 * through setText, which fires no input event — and either leaves a version
 * neither of the offer's.
 * @param {any} composer - Composer instance
 */
export function syncEnrichToText(composer) {
  const s = ui(composer);
  if (s.state.mode === 'enriched' || s.state.mode === 'original') {
    s.state = enrichReducer(s.state, { type: 'edit', text: composer.getText() });
  }
  updateEnrichButton(composer);
}

/**
 * The user edited the box: an edit to the version on show ends the offer, and
 * takes down a note left from the last rewrite.
 * @param {any} composer - Composer instance
 */
export function onEnrichInput(composer) {
  syncEnrichToText(composer);
  if (ui(composer).noteTimer !== null && ui(composer).state.mode === 'idle') clearEnrichNote(composer);
}
