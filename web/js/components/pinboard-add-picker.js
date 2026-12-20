//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The pinboard's add picker — a grid of cards, one per type that can be put on
 * the board: the type's glyph in its colour, its name, and a line saying what
 * it is, so a type called "Environment" does not have to be opened to be
 * understood. The same cards are the `+`'s popup and an empty board's whole
 * body. One builder, one code path: two lists of what can be added would be two
 * lists to keep true.
 *
 * Every type is shown, in the `order` it asks for, so the grid is the same grid
 * every time it opens:
 * - one that can be added adds;
 * - a singleton already on the board says so and shows that pin — it is not a
 *   type that cannot be had, it is one already there;
 * - one that genuinely cannot be added right now is dimmed and says why ("No
 *   project" is information; an absence is a puzzle).
 *
 * Under the cards, the keys that do what no button on the board does.
 *
 * The popup is a standard `.dropdown-menu` presented by
 * {@link module:utils/popup-surface|presentPopup}, so it inherits anchored
 * placement, the phone bottom sheet, Escape, outside-click and focus return.
 * @module components/pinboard-add-picker
 */

import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import pinboardStore from '../services/pinboard-store.js';
import keyShortcutManager from '../services/key-shortcut-manager.js';
import { pinTypeLook } from '../services/pin-look.js';
import { presentPopup, POPUP_REVEALED_EVENT, SHEET_QUERY } from '../utils/popup-surface.js';
import { attachMenuKeyboard, focusMenuItem } from '../utils/menu-roles.js';
import { capabilityLabel } from '../utils/capability-label.js';
import { t } from '../../sdk/lib/i18n.js';

/** Shared popup id, so opening any other menu dismisses this one. */
const POPUP_ID = 'pinboard-add-picker';

/** Above this many entries the grid earns a filter box; below it, the eye is faster. */
const FILTER_THRESHOLD = 8;

/**
 * One card's worth of decisions about an item type.
 * @typedef {object} PickerEntry
 * @property {string} id - Item-type id.
 * @property {string} name - What to call it here, in the active locale.
 * @property {string} description - What it is, in a line, in the active locale.
 * @property {string} icon - CSS class of its glyph.
 * @property {string} colour - CSS colour of its type, or '' for none.
 * @property {number} order - The sort key it asked for.
 * @property {string} reason - Why it can't be added (in the active locale), or '' when it can.
 * @property {string} onBoard - The pin already showing this singleton, or ''.
 */

/**
 * What the picker should offer, given what is enabled and what is already pinned.
 *
 * Sorted by the manifest's `order` and then by registration, so a type that
 * wants the top of the grid says so once rather than relying on where its file
 * happens to fall in an alphabetical glob.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} active - Active-context snapshot.
 * @returns {PickerEntry[]} The entries, in the order they are shown.
 */
function collectEntries(active) {
  /** @type {Map<string, string>} */
  const pinnedOfType = new Map();
  for (const pin of pinboardStore.get()) if (!pinnedOfType.has(pin.type)) pinnedOfType.set(pin.type, pin.id);
  /** @type {PickerEntry[]} */
  const entries = [];
  for (const type of pinboardItemRegistry.getEnabledTypes()) {
    const manifest = type.getManifest();
    if (manifest.addable === false) continue;
    const onBoard = type.allowsMultiple ? '' : (pinnedOfType.get(type.id) || '');
    let reason = '';
    // A singleton already on the board is shown, not added, so whether a new
    // one could be added does not come into it.
    if (!onBoard) {
      try {
        // A reason the type gives is its own words, already translated by it.
        const allowed = type.canAdd(active);
        if (allowed !== true) reason = typeof allowed === 'string' ? allowed : t('Unavailable');
      } catch (err) {
        console.error(`[Pinboard] Item type "${type.id}" failed to answer canAdd:`, err);
        reason = t('Unavailable');
      }
    }
    const look = pinTypeLook(type);
    entries.push({
      id: type.id,
      // What the picker calls it, which is not always what the pin is called: a
      // type that opens a chooser rather than adding on the spot says so here.
      // Both, and the description, are the manifest's English, translated in
      // its extension's catalogue.
      name: capabilityLabel(manifest.addLabel || type.name, type.id, pinboardItemRegistry),
      description: manifest.description ? capabilityLabel(manifest.description, type.id, pinboardItemRegistry) : '',
      icon: look.icon,
      colour: look.colour,
      order: Number.isFinite(manifest.order) ? Number(manifest.order) : 0,
      reason,
      onBoard,
    });
  }
  // Stable: Array.prototype.sort is, so equal orders keep registration order.
  return entries.sort((a, b) => a.order - b.order);
}

/**
 * A sentence with keys in it, each key drawn as a key.
 * @param {string} sentence - The translated sentence, with each key's place
 *   marked by U+0000.
 * @param {string[]} keys - The keys, in the order their places appear.
 * @returns {HTMLElement} The line.
 */
function keyLine(sentence, keys) {
  const line = document.createElement('span');
  line.className = 'pinboard-add-picker__hint';
  sentence.split('\u0000').forEach((text, i) => {
    if (text) line.append(text);
    const key = keys[i];
    if (i < keys.length && key) {
      const kbd = document.createElement('kbd');
      kbd.textContent = key;
      line.append(kbd);
    }
  });
  return line;
}

/**
 * The keys that do what no button on the board does, as bound right now.
 * @returns {HTMLElement} The hints row.
 */
function buildHints() {
  const hints = document.createElement('div');
  hints.className = 'pinboard-add-picker__hints';
  const mark = '\u0000';
  const toggle = keyShortcutManager.formatBinding('toggle-pinboard');
  const back = keyShortcutManager.formatBinding('prev-pin');
  const forward = keyShortcutManager.formatBinding('next-pin');
  if (toggle) hints.append(keyLine(t('{keys} shows or hides the board', { keys: mark }), [toggle]));
  if (back && forward) {
    hints.append(keyLine(t('{back} {forward} switch pins', { back: mark, forward: mark }), [back, forward]));
  }
  return hints;
}

/**
 * Build the cards: a `menu` of them, with a filter above when there are many
 * and the hints row below.
 * @param {object} opts - Options.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} opts.active - Active-context snapshot.
 * @param {(typeId: string) => void} opts.onPick - Called with a type to add.
 * @param {(pinId: string) => void} opts.onShow - Called with the pin a singleton's card shows.
 * @param {boolean} [opts.inline] - Drawn in the page rather than in a popup: the
 *   cards are a list of buttons, each its own tab stop, rather than a menu —
 *   a menu takes Tab to mean "close", and there is nothing to close here.
 * @returns {{root: HTMLElement, list: HTMLElement, filter: HTMLInputElement|null}} The
 *   whole, the menu of cards, and the filter box when there is one.
 */
export function buildPickerCards({ active, onPick, onShow, inline = false }) {
  const entries = collectEntries(active);
  const root = document.createElement('div');
  root.className = 'pinboard-add-picker__body';

  const heading = document.createElement('h4');
  heading.className = 'pinboard-add-picker__heading caps-label';
  heading.textContent = t('Add to the board');
  root.appendChild(heading);

  /** @type {HTMLInputElement|null} */
  let filter = null;
  if (entries.length > FILTER_THRESHOLD) {
    filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'pinboard-add-picker__filter field-input field-input-sm';
    filter.placeholder = t('Search…');
    filter.setAttribute('aria-label', t('Search pinboard items'));
    filter.addEventListener('input', () => render(filter?.value || ''));
    root.appendChild(filter);
  }

  // The menu is the cards alone: the filter and the hints beside it are not items.
  const list = document.createElement('menu');
  list.className = 'pinboard-add-picker__cards';
  list.setAttribute('role', inline ? 'list' : 'menu');
  list.setAttribute('aria-label', t('Add to Pinboard'));
  root.appendChild(list);
  root.appendChild(buildHints());

  // ArrowDown leaves the filter for the first card it left standing.
  filter?.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown') return;
    const first = /** @type {HTMLElement|null} */ (list.querySelector('[role="menuitem"]:not([aria-disabled="true"])'));
    if (!first) return;
    e.preventDefault();
    focusMenuItem(list, first);
  });

  /**
   * Draw the cards matching a filter string.
   * @param {string} query - What the user has typed.
   * @returns {void}
   */
  function render(query) {
    const needle = query.trim().toLowerCase();
    const shown = needle
      ? entries.filter((e) => e.name.toLowerCase().includes(needle) || e.description.toLowerCase().includes(needle))
      : entries;

    list.replaceChildren();

    if (!shown.length) {
      const empty = document.createElement('li');
      empty.className = 'menu-item menu-item-unavailable';
      empty.setAttribute('role', inline ? 'listitem' : 'menuitem');
      empty.setAttribute('aria-disabled', 'true');
      empty.textContent = needle ? t('Nothing.') : t('Nothing to add.');
      list.appendChild(empty);
      return;
    }

    for (const entry of shown) list.appendChild(buildCard(entry));
  }

  /**
   * One entry's card.
   * @param {PickerEntry} entry - The item type.
   * @returns {HTMLElement} The card.
   */
  function buildCard(entry) {
    const card = document.createElement('li');
    card.className = `menu-item pinboard-add-picker__item${entry.reason ? ' menu-item-unavailable' : ''}`;
    card.setAttribute('role', inline ? 'button' : 'menuitem');
    card.dataset.typeId = entry.id;
    if (entry.colour) {
      card.classList.add('is-tinted');
      card.style.setProperty('--pin-colour', entry.colour);
    }

    const glyph = document.createElement('span');
    glyph.className = 'pinboard-add-picker__glyph';
    const icon = document.createElement('span');
    icon.className = `pinboard-add-picker__icon ${entry.icon}`;
    icon.setAttribute('aria-hidden', 'true');
    glyph.appendChild(icon);

    const text = document.createElement('span');
    text.className = 'pinboard-add-picker__text';
    const title = document.createElement('span');
    title.className = 'pinboard-add-picker__title';
    const name = document.createElement('span');
    name.className = 'menu-item-name';
    name.textContent = entry.name;
    title.appendChild(name);
    text.appendChild(title);
    // A refusal is what the card says in place of what the type is: it is the
    // one thing about it that matters right now.
    const line = entry.reason || entry.description;
    if (line) {
      const detail = document.createElement('span');
      detail.className = entry.reason ? 'pinboard-add-picker__note' : 'pinboard-add-picker__desc';
      detail.textContent = line;
      text.appendChild(detail);
    }
    // At the card's foot rather than beside the name, which it would crowd.
    if (entry.onBoard) {
      const there = document.createElement('span');
      there.className = 'pinboard-add-picker__on-board';
      there.textContent = t('On the board — Show');
      text.appendChild(there);
    }
    card.append(glyph, text);

    if (entry.reason) {
      card.setAttribute('aria-disabled', 'true');
      return card;
    }
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      if (entry.onBoard) onShow(entry.onBoard);
      else onPick(entry.id);
    });
    if (inline) {
      card.tabIndex = 0;
      card.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        card.click();
      });
    }
    return card;
  }

  render('');
  return { root, list, filter };
}

/** Gap (px) between the `+` and the popup. */
const PICKER_GAP = 6;

/** Clearance (px) the placement keeps from the viewport's edges (dropdown-positioning.js). */
const VIEWPORT_EDGE = 8;

/**
 * Widen the popup a column at a time until all of it fits the taller of the
 * spaces above and below its anchor, or until another column would not fit the
 * screen. Two columns is the floor, the most the cards themselves need is the
 * ceiling. The width is chosen once, on opening, for everything: a filter that
 * leaves fewer cards does not make the popup jump narrower under the cursor.
 *
 * Not on a phone, where the popup is a full-width sheet.
 * @param {HTMLElement} menu - The popup, in the page and laid out.
 * @param {HTMLElement} anchor - The control it hangs from.
 * @returns {void}
 */
function fitColumns(menu, anchor) {
  if (window.matchMedia(SHEET_QUERY).matches) return;
  const cards = menu.querySelectorAll('.pinboard-add-picker__item').length;
  const rect = anchor.getBoundingClientRect();
  const room = Math.max(window.innerHeight - rect.bottom, rect.top) - PICKER_GAP - VIEWPORT_EDGE;
  // The stylesheet's own bound on the width, 2rem short of the screen: a width
  // past it is clamped, and the clamped grid holds a column fewer.
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const widthRoom = window.innerWidth - 2 * rem;
  // Measured unbounded: the stylesheet's caps would make every height look as
  // if it fitted and every width as if it were allowed.
  menu.style.maxHeight = 'none';
  menu.style.maxWidth = 'none';
  /**
   * @param {number} n - Columns.
   * @returns {void}
   */
  const setColumns = (n) => menu.style.setProperty('--pinboard-picker-columns', String(n));
  let columns = 2;
  setColumns(columns);
  while (menu.offsetHeight > room && columns < cards) {
    setColumns(columns + 1);
    if (menu.offsetWidth > widthRoom) {
      setColumns(columns);
      break;
    }
    columns++;
  }
  menu.style.removeProperty('max-height');
  menu.style.removeProperty('max-width');
}

/**
 * Open the add picker.
 * @param {object} opts - Options.
 * @param {HTMLElement} opts.anchor - The control it hangs from.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} opts.active - Active-context snapshot.
 * @param {(typeId: string) => void} opts.onPick - Called with the chosen item-type id.
 * @param {(pinId: string) => void} opts.onShow - Called with the pin a singleton's card shows.
 * @returns {() => void} Close the picker. Idempotent.
 */
export function openAddPicker({ anchor, active, onPick, onShow }) {
  const menu = document.createElement('nav');
  menu.className = 'dropdown-menu pinboard-add-picker is-open';

  /** @type {(() => void)|null} */
  let release = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    anchor.setAttribute('aria-expanded', 'false');
    release?.();
    release = null;
  };

  const { root, list, filter } = buildPickerCards({
    active,
    onPick: (typeId) => { close(); onPick(typeId); },
    onShow: (pinId) => { close(); onShow(pinId); },
  });
  menu.appendChild(root);

  anchor.setAttribute('aria-expanded', 'true');
  // With a filter, it is the filter that takes focus, once the surface is shown
  // (a hidden field cannot): typing is how a long grid is meant to be used.
  if (filter) {
    menu.addEventListener(POPUP_REVEALED_EVENT, () => filter?.focus(), { once: true });
  }
  release = presentPopup({
    surface: menu,
    anchor,
    id: POPUP_ID,
    onClose: close,
    align: 'left',
    gap: PICKER_GAP,
    insideSelectors: ['.pinboard-add-picker'],
  });
  // The surface is in the page now, hidden but laid out, and is placed on the
  // next frame: choose its width before then, so it is placed at that width.
  fitColumns(menu, anchor);
  attachMenuKeyboard(list, { close, autoFocus: !filter });

  return close;
}
