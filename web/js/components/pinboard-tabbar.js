//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-tabbar> — the board's list of pins: one tab per pin, each its type's
 * glyph, its name, a count dot when the type supplies one, and a close button.
 *
 * Two sections. Pins of a type that is a tool or a view come first; pins of a
 * `section: 'files'` type — documents, as many as the user cares to open — come
 * after a divider, in a group of their own that scrolls on its own when there
 * are more than fit. Within each, the board's stored order.
 *
 * The same list serves two places, set by `orientation`:
 * - `vertical` — the docked board's rail (components/pinboard-rail.js). The
 *   rail is icons alone until it is opened, so it says whether the names are
 *   showing ({@link PinboardTabbar#setLabelsShown}) and the tabs carry a tooltip
 *   only while they are not.
 * - `horizontal` — the tabs in a board window's title bar. One row, never
 *   wrapped. Every tab shows its name while they all fit; when they don't, the
 *   tools other than the selected one shrink to their glyphs (a document always
 *   keeps its name, which is the whole of how two of them are told apart), and
 *   if that is still too wide the end-most tabs fold behind a "⋯ N" button —
 *   never the selected one (utils/fold-tabs.js).
 *
 * It renders and reports, and decides nothing: selecting, removing and reordering
 * are emitted as events for {@link module:components/pinboard-panel} to route
 * through the host service. The board is shared state, and a list of tabs is not
 * the place that edits it.
 *
 * Each visual tab is a wrapper holding a `role="tab"` button and a separate close
 * button beside it — never one interactive control inside another. The wrapper is
 * `role="presentation"` so the tablist still sees only tabs.
 * @module components/pinboard-tabbar
 */

import JugglerElement from './juggler-element.js';
import {
  startReorderDrag, holdGestureLive, TOUCH_HOLD_MS, TOUCH_HOLD_TOLERANCE_PX,
} from '../utils/reorder-drag.js';
import { registerContextMenuSuppressor } from '../services/context-menu-service.js';
import { foldTabs } from '../utils/fold-tabs.js';
import { sectionMoveIndex } from '../services/pin-look.js';
import { presentPopup } from '../utils/popup-surface.js';
import { applyMenuRoles, attachMenuKeyboard } from '../utils/menu-roles.js';
import { t } from '../../sdk/lib/i18n.js';

/**
 * One tab's worth of what the board says about a pin.
 * @typedef {object} PinboardTab
 * @property {string} id - The pin's id.
 * @property {string} title - What the tab says.
 * @property {string} [badge] - A compact count or status, drawn as a dot on the glyph.
 * @property {boolean} [unsaved] - The pin holds work that is not saved.
 * @property {boolean} [running] - Something the pin owns is running: a held task
 *   whose `pinId` is this pin's.
 * @property {string} icon - CSS class of the glyph.
 * @property {string} colour - CSS colour of the pin's type, or '' for none.
 * @property {string} section - 'files' for the lower group, '' for the rest.
 * @property {string} [path] - The file the pin shows, for its tooltip.
 */

/** The id the active tab labels — the one body the panel mounts into. */
export const PINBOARD_BODY_ID = 'pinboard-body';

/** Shared popup id for the folded tabs' menu. */
const FOLD_POPUP_ID = 'pinboard-folded-tabs';

/**
 * Dispatched on the list (not bubbling) each time it has drawn its tabs, for
 * the rail around it to fit its width to the names.
 */
export const TABS_DRAWN_EVENT = 'pinboard-tabs-drawn';

/** How many characters before a file's extension stay with it when its name is cut short. */
const KEPT_BEFORE_EXTENSION = 4;

/** The longest ending counted as an extension (`.cmajorpatch` is twelve). */
const MAX_EXTENSION = 12;

/**
 * Where to cut a file's name so that, cut short, it keeps its end: the
 * extension and a few characters before it, which are what tell
 * `report-draft.md` from `report-final.md` and a mock-up's `.html` from its
 * notes' `.md`. The ellipsis then goes in the middle, at the end of the head.
 * A name too short for that to leave much of a head is not cut.
 * @param {string} name - The file's name; a folder's ends in `/`.
 * @returns {[string, string]} The head, which shrinks, and the tail, which never
 *   does; the tail is empty for a name not worth cutting.
 */
export function splitName(name) {
  const chars = Array.from(name);
  const folder = name.endsWith('/');
  const stem = folder ? chars.slice(0, -1) : chars;
  const dot = stem.lastIndexOf('.');
  const extension = dot > 0 && stem.length - dot <= MAX_EXTENSION ? stem.length - dot : 0;
  const keep = extension + KEPT_BEFORE_EXTENSION + (folder ? 1 : 0);
  if (chars.length <= keep + KEPT_BEFORE_EXTENSION) return [name, ''];
  return [chars.slice(0, -keep).join(''), chars.slice(-keep).join('')];
}

/**
 * Write a tab's name into its label: as plain text, or for a file as the two
 * parts {@link splitName} cuts it into, so an ellipsis lands in the middle and
 * the end stays. Left alone when it already says this, so a redraw of an
 * unchanged board touches no text.
 * @param {HTMLElement} label - The tab's label.
 * @param {string} name - What it should say.
 * @param {boolean} file - Whether it names a file.
 * @returns {void}
 */
function fillName(label, name, file) {
  const [head, tail] = file ? splitName(name) : [name, ''];
  const key = `${tail ? 'split' : 'plain'}:${name}`;
  if (label.dataset.name === key) return;
  label.dataset.name = key;
  label.classList.toggle('is-split', !!tail);
  if (!tail) {
    label.textContent = name;
    return;
  }
  const headEl = document.createElement('span');
  headEl.className = 'pinboard-tab__name-head text-truncate';
  headEl.textContent = head;
  const tailEl = document.createElement('span');
  tailEl.className = 'pinboard-tab__name-tail';
  tailEl.textContent = tail;
  label.replaceChildren(headEl, tailEl);
}

class PinboardTabbar extends JugglerElement {
  constructor() {
    super();
    /** @type {PinboardTab[]} @private Board order. */
    this._tabs = [];
    /** @type {string|null} @private */
    this._activeId = null;
    /** @type {HTMLElement|null} @private The tablist. */
    this._list = null;
    /** @type {HTMLElement|null} @private The main section's group. */
    this._main = null;
    /** @type {HTMLElement|null} @private The files section's group. */
    this._files = null;
    /** @type {HTMLElement|null} @private The rule between them. */
    this._divider = null;
    /** @type {HTMLButtonElement|null} @private "⋯ N", for the folded tabs of a row. */
    this._overflow = null;
    /** @type {boolean} @private Whether the names are on screen (a vertical list). */
    this._labelsShown = true;
    /** @type {boolean} @private Whether a reorder drag is arranging the list. */
    this._dragging = false;
    /** @type {boolean} @private Whether a board change arrived while it was. */
    this._renderDeferred = false;
    /** @type {ResizeObserver|null} @private Refolds a row when its room changes. */
    this._resize = null;
    /** @type {string[]} @private The tabs folded out of the row, in display order. */
    this._folded = [];
    /** @type {boolean} @private Whether a row's unselected tools are glyphs alone. */
    this._compact = false;
    /** @type {number} @private How long a finger holds a tab still to lift it (TOUCH_HOLD_MS; a test takes it to 0). */
    this._touchHoldMs = TOUCH_HOLD_MS;
  }

  /** @returns {'vertical'|'horizontal'} How the list is laid out. */
  get orientation() {
    return this.getAttribute('orientation') === 'horizontal' ? 'horizontal' : 'vertical';
  }

  connectedCallback() {
    this._build();
    const list = /** @type {HTMLElement} */ (this._list);
    this.on(list, 'keydown', (e) => this._onKeyDown(/** @type {KeyboardEvent} */ (e)));
    const overflow = this._overflow;
    if (overflow) {
      this.on(overflow, 'click', () => this._openFolded());
      // A row's room changes with the window, with the controls beside it and
      // with the names in it, and every one of those can push a tab off the end.
      // The row is only as wide as its tabs, so the room growing around it is
      // something only its parent sees.
      if (typeof ResizeObserver === 'function') {
        const resize = new ResizeObserver(() => this._fold());
        resize.observe(this);
        if (this.parentElement) resize.observe(this.parentElement);
        this._resize = resize;
        this.addCleanup(() => {
          resize.disconnect();
          if (this._resize === resize) this._resize = null;
        });
      }
    }
    this.render();
  }

  /**
   * Show these tabs, with this one selected.
   * @param {PinboardTab[]} tabs - One entry per pin, in board order.
   * @param {string|null} activeId - The selected pin's id.
   * @returns {void}
   */
  setTabs(tabs, activeId) {
    this._tabs = tabs;
    this._activeId = activeId;
    this.render();
  }

  /**
   * Say whether the names are on screen, so a tab carries a tooltip naming it
   * only while it is a bare glyph. A name already showing needs no second copy
   * under the pointer.
   * @param {boolean} shown - Whether the labels are visible.
   * @returns {void}
   */
  setLabelsShown(shown) {
    if (this._labelsShown === shown) return;
    this._labelsShown = shown;
    this.render();
  }

  /**
   * The tabs in the order they are listed: the main section, then the files.
   * @returns {PinboardTab[]} The tabs, as drawn.
   */
  displayed() {
    return [
      ...this._tabs.filter((tab) => tab.section !== 'files'),
      ...this._tabs.filter((tab) => tab.section === 'files'),
    ];
  }

  /**
   * Build the fixed chrome once: the tablist and its two groups.
   * @private
   */
  _build() {
    if (this._list) return;
    const vertical = this.orientation === 'vertical';

    const list = document.createElement('div');
    list.className = 'pinboard-tabbar__list';
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', t('Pinned items'));
    list.setAttribute('aria-orientation', this.orientation);

    const main = document.createElement('div');
    main.className = 'pinboard-tabbar__group';
    main.setAttribute('role', 'presentation');

    const divider = document.createElement('div');
    divider.className = 'pinboard-tabbar__divider';
    divider.setAttribute('role', 'presentation');
    divider.hidden = true;

    const files = document.createElement('div');
    files.className = 'pinboard-tabbar__group pinboard-tabbar__group--files';
    files.setAttribute('role', 'presentation');

    list.append(main, divider, files);
    this.append(list);
    this._list = list;
    this._main = main;
    this._files = files;
    this._divider = divider;

    if (!vertical) {
      const overflow = document.createElement('button');
      overflow.type = 'button';
      overflow.className = 'pinboard-tabbar__overflow';
      overflow.setAttribute('aria-haspopup', 'menu');
      overflow.setAttribute('aria-expanded', 'false');
      overflow.hidden = true;
      list.appendChild(overflow);
      this._overflow = overflow;
    }
  }

  /**
   * Reconcile the tab elements with the current board. Tabs are reused by pin id
   * so a board change made elsewhere doesn't restart animations or swallow a
   * click that landed between press and release.
   */
  render() {
    const main = this._main;
    const files = this._files;
    if (!main || !files || !this._divider) return;
    // A drag has the list arranged as the drop would leave it. Reconciling
    // against board order mid-gesture would snatch the tabs back from under the
    // pointer, so a change arriving now is drawn when the drag lets go.
    if (this._dragging) {
      this._renderDeferred = true;
      return;
    }

    /** @type {Map<string, HTMLElement>} */
    const existing = new Map();
    for (const group of [main, files]) {
      for (const el of Array.from(group.children)) {
        const id = /** @type {HTMLElement} */ (el).dataset.pinId;
        if (id) existing.set(id, /** @type {HTMLElement} */ (el));
      }
    }

    for (const [group, inFiles] of /** @type {Array<[HTMLElement, boolean]>} */ ([[main, false], [files, true]])) {
      let expected = group.firstChild;
      for (const tab of this._tabs) {
        if ((tab.section === 'files') !== inFiles) continue;
        const wrapper = existing.get(tab.id) || this._buildTab(tab.id);
        existing.delete(tab.id);
        this._fillTab(wrapper, tab);
        if (wrapper !== expected) group.insertBefore(wrapper, expected);
        expected = wrapper.nextSibling;
      }
    }
    for (const stale of existing.values()) stale.remove();

    this._divider.hidden = !main.childElementCount || !files.childElementCount;
    files.hidden = !files.childElementCount;
    this._fold();
    this.dispatchEvent(new CustomEvent(TABS_DRAWN_EVENT));
  }

  /**
   * Fit a row's tabs to its room. Every tab keeps its name while they all fit;
   * when they don't, the tools other than the selected one shrink to their
   * glyphs, and if that is still too wide the end-most tabs fold behind "⋯ N".
   * Only a row folds; a rail scrolls its files instead.
   * @returns {boolean} Whether every tab is in the row with its name.
   * @private
   */
  _fold() {
    const overflow = this._overflow;
    const list = this._list;
    if (!overflow || !list) return true;
    if (this._dragging) return !this._compact && !this._folded.length;
    const shown = this.displayed();
    const wrappers = shown.map((tab) => /** @type {HTMLElement|null} */ (list.querySelector(`.pinboard-tab[data-pin-id="${CSS.escape(tab.id)}"]`)));
    for (const wrapper of wrappers) if (wrapper) wrapper.hidden = false;
    overflow.hidden = false;
    overflow.textContent = `⋯ ${shown.length}`;
    const overflowWidth = overflow.getBoundingClientRect().width;
    overflow.hidden = true;
    const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
    const row = {
      selected: shown.findIndex((tab) => tab.id === this._activeId),
      // Half a pixel of slack: widths are fractional, and a row that fits to
      // the last subpixel should not fold over the rounding.
      available: this._room() + 0.5,
      overflowWidth,
      gap,
    };
    const measure = () => wrappers.map((wrapper) => wrapper?.getBoundingClientRect().width || 0);
    this._setCompact(false, shown, wrappers);
    let folded = foldTabs({ ...row, widths: measure() });
    if (folded.length) {
      this._setCompact(true, shown, wrappers);
      folded = foldTabs({ ...row, widths: measure() });
    }
    this._folded = folded.map((index) => /** @type {PinboardTab} */ (shown[index]).id);
    folded.forEach((index) => {
      const wrapper = wrappers[index];
      if (wrapper) wrapper.hidden = true;
    });
    // The divider says where the files begin; with every file folded away there
    // is nothing on the far side of it to begin.
    if (this._divider && this._files) {
      const visibleFiles = Array.from(this._files.children).some((el) => !(/** @type {HTMLElement} */ (el).hidden));
      this._divider.hidden = !this._main?.childElementCount || !visibleFiles;
    }
    overflow.hidden = !folded.length;
    overflow.textContent = `⋯ ${folded.length}`;
    const label = t('{count, plural, one {# more pin} other {# more pins}}', { count: folded.length });
    overflow.title = label;
    overflow.setAttribute('aria-label', label);
    return !this._compact && !folded.length;
  }

  /**
   * Fit a row to its room now, for whoever has just changed the room around it
   * and needs the answer before deciding anything else.
   * @returns {boolean} Whether every tab is in the row with its name.
   */
  fit() {
    return this._fold();
  }

  /**
   * Say whether a row's tools other than the selected one show their glyphs
   * alone, and redraw the tabs to match.
   * @param {boolean} compact - Whether they do.
   * @param {PinboardTab[]} shown - The tabs, as drawn.
   * @param {Array<HTMLElement|null>} wrappers - Their elements, in the same order.
   * @private
   */
  _setCompact(compact, shown, wrappers) {
    this._compact = compact;
    shown.forEach((tab, i) => {
      const wrapper = wrappers[i];
      if (wrapper) this._fillTab(wrapper, tab);
    });
  }

  /**
   * The room a row has for its tabs. A row is as wide as its tabs, so its own
   * width says only how much they already take; the room is what its parent
   * leaves once the controls beside it have theirs. Measured that way it does
   * not depend on how the tabs are drawn, so a row that has folded or shrunk
   * opens out again once its tabs fit.
   * @returns {number} The width the tabs may use.
   * @private
   */
  _room() {
    const list = /** @type {HTMLElement} */ (this._list);
    const own = list.getBoundingClientRect().width;
    const parent = this.parentElement;
    if (!parent) return own;
    const style = getComputedStyle(parent);
    if (!style.display.includes('flex') || !style.flexDirection.startsWith('row')) return own;
    const items = Array.from(parent.children).filter((el) => {
      const each = getComputedStyle(el);
      return each.display !== 'none' && each.position !== 'absolute' && each.position !== 'fixed';
    });
    const others = items
      .filter((el) => el !== this)
      .reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
    const content = parent.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    const gaps = Math.max(0, items.length - 1) * (parseFloat(style.columnGap) || 0);
    // Whatever the row itself puts around its list (padding, a border).
    const chrome = this.getBoundingClientRect().width - own;
    return Math.max(0, content - others - gaps - chrome);
  }

  /**
   * List the folded tabs in a menu under "⋯ N", and show the one picked.
   * @private
   */
  _openFolded() {
    const anchor = this._overflow;
    if (!anchor || !this._folded.length) return;
    const byId = new Map(this._tabs.map((tab) => [tab.id, tab]));
    const menu = document.createElement('nav');
    menu.className = 'dropdown-menu pinboard-folded-menu is-open';
    const list = document.createElement('menu');
    /** @type {(() => void)|null} */
    let release = null;
    const close = () => {
      anchor.setAttribute('aria-expanded', 'false');
      release?.();
      release = null;
    };
    for (const id of this._folded) {
      const tab = byId.get(id);
      if (!tab) continue;
      const row = document.createElement('li');
      row.className = 'menu-item pinboard-folded-menu__item';
      row.dataset.pinId = id;
      if (tab.colour) {
        row.classList.add('is-tinted');
        row.style.setProperty('--pin-colour', tab.colour);
      }
      const glyph = document.createElement('span');
      glyph.className = 'pinboard-tab__glyph';
      const icon = document.createElement('span');
      icon.className = `pinboard-tab__icon ${tab.icon}`;
      icon.setAttribute('aria-hidden', 'true');
      glyph.appendChild(icon);
      const name = document.createElement('span');
      name.className = 'menu-item-name';
      name.textContent = tab.title;
      row.append(glyph, name);
      row.addEventListener('click', () => {
        close();
        this._emit('pinboard-select', { pinId: id });
      });
      list.appendChild(row);
    }
    applyMenuRoles(list, t('More pins'));
    menu.appendChild(list);
    anchor.setAttribute('aria-expanded', 'true');
    release = presentPopup({
      surface: menu,
      anchor,
      id: FOLD_POPUP_ID,
      onClose: close,
      align: 'left',
      gap: 6,
      insideSelectors: ['.pinboard-folded-menu'],
    });
    attachMenuKeyboard(list, { close, autoFocus: true });
  }

  /**
   * Build one tab: the selectable button, and the close control beside it.
   * @param {string} pinId - The pin this tab stands for.
   * @returns {HTMLElement} The wrapper element.
   * @private
   */
  _buildTab(pinId) {
    const vertical = this.orientation === 'vertical';
    const wrapper = document.createElement('div');
    wrapper.className = 'pinboard-tab';
    wrapper.setAttribute('role', 'presentation');
    wrapper.dataset.pinId = pinId;
    wrapper.addEventListener('pointerdown', (e) => this._beginDrag(e, wrapper));
    // Selection is the whole tab's, not the button's: the margin around the
    // close button looks like the tab to whoever clicked, and landing there and
    // getting nothing is the tab refusing a click aimed squarely at it. The
    // close button is the one part that means something else, and it stops its
    // own click below.
    wrapper.addEventListener('click', () => this._emit('pinboard-select', { pinId }));

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pinboard-tab__button';
    button.id = `pinboard-tab-${pinId}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', PINBOARD_BODY_ID);
    // Reordering has to be reachable without a pointer, and the list is the
    // only place that says so.
    button.setAttribute('aria-keyshortcuts', vertical ? 'Alt+ArrowUp Alt+ArrowDown' : 'Alt+ArrowLeft Alt+ArrowRight');
    button.innerHTML = '<span class="pinboard-tab__glyph"><span class="pinboard-tab__icon" aria-hidden="true"></span><span class="pinboard-tab__badge" hidden></span><span class="pinboard-tab__running" hidden></span></span><span class="pinboard-tab__label text-truncate"></span>';

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pinboard-tab__close';
    // A cross, not a bin: closing takes the pin off the board, and the `+` puts
    // one back — nothing of the pin's own is thrown away.
    close.title = t('Close · re-add from +');
    close.innerHTML = '<span class="icon-close" aria-hidden="true"></span>';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      this._emit('pinboard-remove', { pinId });
    });

    wrapper.append(button, close);
    return wrapper;
  }

  /**
   * Write a tab's current glyph, label, badge and selected state.
   * @param {HTMLElement} wrapper - The tab wrapper.
   * @param {PinboardTab} tab - What it should say.
   * @private
   */
  _fillTab(wrapper, tab) {
    const active = tab.id === this._activeId;
    const vertical = this.orientation === 'vertical';
    const button = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__button'));
    const icon = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__icon'));
    const label = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__label'));
    const badge = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__badge'));
    const running = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__running'));
    const close = /** @type {HTMLElement} */ (wrapper.querySelector('.pinboard-tab__close'));

    // The wrapper carries the look as well as the button its aria-selected:
    // the drag ghost is a copy of the wrapper that must look like the tab it
    // carries while answering to no `[aria-selected]` query (see prepareGhost).
    wrapper.classList.toggle('is-selected', active);
    // A row short of room shrinks its tools to their glyphs, all but the one
    // being read; a document keeps its name, which is all that tells two of
    // them apart.
    const iconOnly = !vertical && this._compact && !active && tab.section !== 'files';
    wrapper.classList.toggle('is-icon-only', iconOnly);
    wrapper.classList.toggle('is-file', tab.section === 'files');
    wrapper.classList.toggle('is-tinted', !!tab.colour);
    if (tab.colour) wrapper.style.setProperty('--pin-colour', tab.colour);
    else wrapper.style.removeProperty('--pin-colour');
    button.setAttribute('aria-selected', String(active));
    // Roving tabindex: one stop for the whole list, and the arrow keys move
    // within it.
    button.tabIndex = active ? 0 : -1;
    icon.className = `pinboard-tab__icon ${tab.icon}`;
    fillName(label, tab.title, tab.section === 'files');
    // A name the tab has no room for offers itself under the pointer. Not a
    // file's: its tooltip is its whole path, which says the name and more.
    label.toggleAttribute('data-tooltip-overflow', !tab.path);
    badge.textContent = tab.badge || '';
    badge.hidden = !tab.badge;
    running.hidden = !tab.running;
    wrapper.classList.toggle('is-running', !!tab.running);
    // A tooltip only where the tab is not already saying it: a file is given
    // its whole path, which no tab has room for whatever its width, and a bare
    // glyph is named.
    const nameHidden = vertical ? !this._labelsShown : iconOnly;
    // Emptied rather than removed. The tooltip manager holds a hovered
    // element's title while the pointer rests on it and puts it back on leave
    // unless the element has been given another; an empty one counts, so a
    // tooltip withdrawn under the pointer — the rail opening because it rests
    // there — stays withdrawn.
    button.title = tab.path || (nameHidden ? tab.title : '');
    // An icon-only tab still has a name for anything that cannot see the glyph.
    const named = tab.badge ? `${tab.title} (${tab.badge})` : tab.title;
    const spoken = tab.running ? t('{name}, running', { name: named }) : named;
    button.setAttribute('aria-label', tab.unsaved ? t('{name}, unsaved changes', { name: spoken }) : spoken);
    close.setAttribute('aria-label', t('Close {title}', { title: tab.title }));
    // Unsaved work is marked where the close button is, as editors mark a
    // modified file: a dot, the cross under the pointer.
    wrapper.classList.toggle('is-unsaved', tab.unsaved === true);
  }

  /**
   * ARIA tabs keyboard behaviour, activating as it goes: the arrows along the
   * list move focus and show the tab they land on, Enter/Space says so again
   * for anyone who expected to have to. Alt+arrow moves the tab itself, within
   * its section.
   *
   * Showing the tab straight away is what the same arrows do everywhere else on
   * the board, and a list whose arrows only pointed at tabs would be the one
   * place they mean something weaker.
   * @param {KeyboardEvent} e - The keydown.
   * @private
   */
  _onKeyDown(e) {
    const button = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest?.('.pinboard-tab__button'));
    if (!button) return;
    const pinId = /** @type {string} */ (/** @type {HTMLElement} */ (button.parentElement).dataset.pinId);
    const shown = this.displayed();
    const index = shown.findIndex((tab) => tab.id === pinId);
    if (index < 0) return;
    const [back, forward] = this.orientation === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];

    /** @param {number} to - Display index to focus and show. */
    const goTo = (to) => {
      const at = Math.max(0, Math.min(shown.length - 1, to));
      const tab = shown[at];
      if (!tab) return;
      // Focus first: selecting redraws the list, and the tab being moved to
      // should be the one holding its tab stop by the time it does.
      /** @type {HTMLElement|null} */ (this.querySelector(`.pinboard-tab[data-pin-id="${CSS.escape(tab.id)}"] .pinboard-tab__button`))?.focus();
      this._emit('pinboard-select', { pinId: tab.id });
    };

    switch (e.key) {
      case back:
      case forward: {
        const delta = e.key === back ? -1 : 1;
        if (e.altKey) this._moveWithinSection(pinId, delta);
        else goTo(index + delta);
        break;
      }
      case 'Home':
        goTo(0);
        break;
      case 'End':
        goTo(shown.length - 1);
        break;
      case 'Enter':
      case ' ':
        this._emit('pinboard-select', { pinId });
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /**
   * Move a tab one place along its own section, and no further: a tool is never
   * pushed in among the files, nor a file among the tools.
   * @param {string} pinId - The tab.
   * @param {number} delta - -1 or 1.
   * @private
   */
  _moveWithinSection(pinId, delta) {
    const tab = this._tabs.find((each) => each.id === pinId);
    if (!tab) return;
    const peers = this._tabs.filter((each) => each.section === tab.section);
    const at = peers.indexOf(tab);
    const to = at + delta;
    // Counted without the tab itself, so one place down is the slot after the
    // next tab — which is `to` once the tab has been taken out from in front.
    if (to < 0 || to > peers.length - 1) return;
    this._emit('pinboard-move', { pinId, index: sectionMoveIndex(this._tabs, pinId, to) });
  }

  /**
   * Drag a tab to reorder it within its section, on the list's own gesture.
   *
   * A mouse grabs anywhere on the tab. A finger or a pen holds it still first,
   * as on the conversation strip, and only then does it lift (the `hold` of
   * utils/reorder-drag.js): a finger that moves at once is scrolling or
   * swiping the board away, and a tap that drifted five pixels must not
   * reorder it.
   *
   * The tabs rearrange into the order the drop would produce rather than showing
   * a marker predicting it. The move is emitted once, on release, and the click
   * that follows still selects the tab — having moved a pin, looking at it is
   * what you wanted.
   * @param {Event} e - The pointerdown.
   * @param {HTMLElement} wrapper - The tab being pressed.
   * @private
   */
  _beginDrag(e, wrapper) {
    const start = /** @type {PointerEvent} */ (e);
    if (start.button !== 0) return;
    // A macOS ctrl-click is a secondary click and arrives as button 0. It opens
    // a menu, which swallows the release, so it must not be taken for a grab.
    if (start.ctrlKey) return;
    const target = /** @type {HTMLElement|null} */ (start.target);
    // The close button takes the pin off the board; grabbing the tab out from
    // under that press would take the click with it.
    if (target?.closest?.('.pinboard-tab__close')) return;
    const pinId = /** @type {string} */ (wrapper.dataset.pinId);
    const group = /** @type {HTMLElement|null} */ (wrapper.parentElement);
    if (!group || group.childElementCount < 2) return;
    if (this._tabs.findIndex((tab) => tab.id === pinId) < 0) return;

    startReorderDrag(start, {
      // The wrapper moves, and the wrapper answers to the click — so it also
      // takes the pointer, by default. A click goes to the common ancestor of
      // the press and the release, and capture is what the release retargets
      // to: capturing anywhere else would put the click above the listener,
      // wherever the press had landed.
      item: wrapper,
      // One section at a time: a tab is dragged among its own, and the other
      // section is not somewhere it can be dropped.
      items: () => /** @type {HTMLElement[]} */ (Array.from(group.children).filter((el) => !(/** @type {HTMLElement} */ (el).hidden))),
      strip: group,
      // The clone is parked on the list itself rather than in the group, so it
      // is not one of the tabs being measured and rearranged around it.
      ghostHost: this,
      axis: this.orientation === 'vertical' ? 'y' : 'x',
      classes: { ghost: 'drag-ghost', source: 'drag-source', dragging: 'is-dragging' },
      prepareGhost: (clone) => {
        // A copy of a tab is not a tab: it must not answer to a pin id, own a
        // duplicate of its button's id, or look selected to anything asking.
        clone.removeAttribute('data-pin-id');
        for (const el of Array.from(clone.querySelectorAll('[id], [aria-selected]'))) {
          el.removeAttribute('id');
          el.removeAttribute('aria-selected');
        }
      },
      // A long-press let go where it was is still a press on the tab, and the
      // browser sends no click after one.
      hold: {
        ms: this._touchHoldMs,
        tolerancePx: TOUCH_HOLD_TOLERANCE_PX,
        onHeldRelease: () => this._emit('pinboard-select', { pinId }),
      },
      onDragStart: () => { this._dragging = true; },
      onDragEnd: () => {
        this._dragging = false;
        // Draw whatever arrived while the list was busy — including, after a
        // move, the board order this drag just asked for.
        if (this._renderDeferred) {
          this._renderDeferred = false;
          this.render();
        }
      },
      onCommit: ({ toIndex }) => this._emit('pinboard-move', { pinId, index: sectionMoveIndex(this._tabs, pinId, toIndex) }),
    });
  }

  /**
   * @param {string} type - Event name.
   * @param {Record<string, any>} detail - What happened.
   * @private
   */
  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true }));
  }
}

// A long-press is also Android's context-menu gesture, and it would open one
// over a tab the finger is lifting. A board window has no conversation strip
// to have registered this, so the list registers it for itself.
registerContextMenuSuppressor(holdGestureLive);

customElements.define('pinboard-tabbar', PinboardTabbar);
