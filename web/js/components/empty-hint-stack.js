//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a conversation with no history says before its first message: the
 * composer gestures a first-time user has no way to guess and the keys that
 * move between conversations, any tip about the project
 * ({@link module:components/empty-hint-tips}), then one large way into the
 * help guide for everything past those, and a line naming the Transcript
 * detail control, which decides how much of the work a reply shows.
 *
 * It floats over the empty background (`conversation-empty-hint`, positioned
 * from {@link module:components/conversation-area}).
 *
 * It is read every time a conversation is opened before its first message, so it
 * stays plain instruction rather than voice; the composer's own placeholder
 * carries that.
 * @module components/empty-hint-stack
 */

import keyShortcutManager from '../services/key-shortcut-manager.js';
import { enterKeyLabels } from '../services/enter-key.js';
import pinboardView from '../services/pinboard-view.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import { openSettings } from '../services/settings-launcher.js';
import { spotlight } from '../services/spotlight.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import { t, htmlSlots, withHtml } from '../../sdk/lib/i18n.js';
import './empty-hint-tips.js';

/** The header's question-mark glyph, so the button reads as the same Help. */
const HELP_GLYPH = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true">'
  + '<path d="M478-240q21 0 35.5-14.5T528-290q0-21-14.5-35.5T478-340q-21 0-35.5 14.5T428-290q0 21 14.5 35.5T478-240Zm-36-154h74q0-33 7.5-52t42.5-52q26-26 41-49.5t15-56.5q0-56-41-86t-97-30q-57 0-92.5 30T342-618l66 26q5-18 22.5-39t53.5-21q32 0 48 17.5t16 38.5q0 20-12 37.5T506-526q-44 39-54 59t-10 73Zm38 314q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q134 0 227-93t93-227q0-134-93-227t-227-93q-134 0-227 93t-93 227q0 134 93 227t227 93Zm0-320Z"/></svg>';

/**
 * Open the help guide's pin, on `topic` or where the reader left it — as the
 * header's Help button does. With the guide's extension disabled there is no
 * such pin, and the keyboard shortcuts in Settings are the help there is.
 * @param {string} [topic] - A Help topic id.
 * @returns {void}
 */
function openHelp(topic) {
  if (!pinboardItemRegistry.getType('help')) {
    openSettings('shortcuts');
    return;
  }
  void pinboardView.add('help', topic ? { topic } : {}, { asUse: false });
}

/**
 * The key a conversation-stepping command answers to, as the hint names it: the
 * last of its bindings, which by default is the cross-platform Page key rather
 * than the macOS-only chord it is advertised by elsewhere — the hint teaches
 * the one key that works everywhere. A user override is the command's only
 * binding, so a rebinding shows here as it is.
 * @param {string} id - `prev-tab` or `next-tab`.
 * @returns {string} The key's label, or '' when the command has no key here.
 */
function pageKey(id) {
  const bindings = keyShortcutManager.getBindings(id);
  const binding = bindings[bindings.length - 1];
  return binding ? keyShortcutManager.formatKeyBinding(binding) : '';
}

/**
 * The hint's content as one block.
 *
 * The key glyphs come from the shortcut formatter, so they read ↵ / ⇧↵ on macOS
 * and Enter / Shift+Enter elsewhere, and which chords they are is the user's
 * Enter setting (services/enter-key.js): ⌘↵ / ↵ when Enter starts a new line.
 * Neither row is true on a touch composer,
 * where Enter inserts a newline and sending is a button — those rows and the
 * drag-and-drop line are hidden by the same `(pointer: coarse) and
 * (any-hover: none)` media query the composer keys its behaviour off. So are the
 * conversation-switching rows, which a touch screen has no keys for; Ctrl+Tab's
 * row is left out altogether in a browser tab, which keeps that key for itself.
 *
 * Everything sits in one `.empty-hint-stack` so the overlay's fit test can
 * measure the content as a single block. Its buttons are handled by
 * {@link handleEmptyHintClick}.
 * @returns {string} The stack's markup.
 */
export function emptyHintStackMarkup() {
  const { send, newline } = enterKeyLabels();
  const prevTab = pageKey('prev-tab');
  const nextTab = pageKey('next-tab');
  const recentTab = keyShortcutManager.formatBinding('recent-tab');
  const switchRow = prevTab && nextTab ? `
        <div class="empty-hint-row empty-hint-pointer">
          <span class="empty-hint-key-pair"><span class="empty-hint-key">${escapeHtml(prevTab)}</span><span class="empty-hint-key">${escapeHtml(nextTab)}</span></span><span class="empty-hint-label">${escapeHtml(t('Switch conversation'))}</span>
        </div>` : '';
  const recentRow = recentTab ? `
        <div class="empty-hint-row empty-hint-pointer">
          <span class="empty-hint-key">${escapeHtml(recentTab)}</span><span class="empty-hint-label">${escapeHtml(t('Previous conversation'))}</span>
        </div>` : '';
  return `
    <div class="empty-hint-stack">
      <p class="empty-hint-lead empty-hint-lead--title">${escapeHtml(t('Type your message below'))}</p>
      <div class="empty-hint-keys">
        <div class="empty-hint-row empty-hint-pointer">
          <span class="empty-hint-key" data-enter-key="send">${escapeHtml(send)}</span><span class="empty-hint-label">${escapeHtml(t('Send'))}</span>
        </div>
        <div class="empty-hint-row empty-hint-pointer">
          <span class="empty-hint-key" data-enter-key="newline">${escapeHtml(newline)}</span><span class="empty-hint-label">${escapeHtml(t('New line'))}</span>
        </div>
        <div class="empty-hint-row">
          <span class="empty-hint-key">@</span><span class="empty-hint-label">${escapeHtml(t('Reference a file'))}</span>
        </div>
        <div class="empty-hint-row">
          <span class="empty-hint-key">/</span><span class="empty-hint-label">${escapeHtml(t('Run a command'))}</span>
        </div>${switchRow}${recentRow}
      </div>
      <p class="empty-hint-lead empty-hint-pointer">${escapeHtml(t('Drag-and-drop a file or image to attach it'))}</p>
      <empty-hint-tips class="empty-hint-tips" hidden></empty-hint-tips>
      <button type="button" class="btn btn-neutral empty-hint-help" data-empty-hint-action="help">${HELP_GLYPH}<span>${escapeHtml(t('Open the Help guide'))}</span></button>
      ${detailLine()}
    </div>
  `;
}

/**
 * The foot line: how much of the agent's work a reply shows is the user's
 * choice, made with the header's Transcript detail control. Its name is a link
 * that rings the control, or opens the guide's page on it when the control is
 * folded away (a phone's header).
 * @returns {string} The line's markup.
 */
function detailLine() {
  const markup = {
    control: `<button type="button" class="empty-hint-detail__link" data-empty-hint-action="transcript-detail">${escapeHtml(t('Transcript detail'))}</button>`,
  };
  const text = withHtml(t('Choose how much of the agent’s work you see with {control}.', htmlSlots(markup)), markup);
  return `<p class="empty-hint-detail">${text}</p>`;
}

/**
 * Carry out a click on one of the hint's own controls. The conversation area
 * routes every click inside its hint here.
 * @param {Event} event - The click.
 * @returns {boolean} Whether it was one of them.
 */
export function handleEmptyHintClick(event) {
  const target = /** @type {Element|null} */ (event.target instanceof Element ? event.target : null);
  const control = /** @type {HTMLElement|null} */ (target?.closest('[data-empty-hint-action]') ?? null);
  switch (control?.dataset.emptyHintAction) {
    case 'help':
      openHelp();
      return true;
    case 'transcript-detail':
      if (!spotlight('transcript-detail')) openHelp('transcript');
      return true;
    default:
      return false;
  }
}

/**
 * Re-label the Send and New line keys of every hint stack under `root` with the
 * chords the user's Enter setting gives them now — for a stack already on show
 * when the setting changes.
 * @param {ParentNode} root - Where to look.
 * @returns {void}
 */
export function syncEnterKeyHints(root) {
  const labels = enterKeyLabels();
  for (const el of root.querySelectorAll('.empty-hint-key[data-enter-key]')) {
    const which = /** @type {HTMLElement} */ (el).dataset.enterKey === 'send' ? 'send' : 'newline';
    el.textContent = labels[which];
  }
}
