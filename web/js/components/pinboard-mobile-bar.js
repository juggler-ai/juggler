//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-mobile-bar> — the docked board's list of pins on a phone, where the
 * board takes the whole screen and a rail would be a column too narrow for a
 * finger and too wide to spare. One bar instead: ‹, a chooser naming the pin
 * being read, ›, then `+` and the control that puts the board away. Every
 * target is a finger's width.
 *
 * The chooser lists every pin as the rail does — the tools, a rule, then the
 * files, each with its folder beneath it, so two files of the same name can be
 * told apart — with a close button on each row, and ends with "Add a pin…".
 *
 * CSS decides when it is shown (components/pinboard.css), at the same
 * breakpoint that gives the board the whole width; it is always built, so a
 * window turned or resized across that line finds it already there.
 *
 * Like the rail, it renders and reports: what it is asked to do is an event for
 * the panel to act on.
 * @module components/pinboard-mobile-bar
 */

import JugglerElement from './juggler-element.js';
import { presentPopup } from '../utils/popup-surface.js';
import { applyMenuRoles, attachMenuKeyboard } from '../utils/menu-roles.js';
import { t } from '../../sdk/lib/i18n.js';

/** @typedef {import('./pinboard-tabbar.js').PinboardTab} PinboardTab */

/** Shared popup id for the chooser. */
const POPUP_ID = 'pinboard-mobile-chooser';

/**
 * The folder a file pin's file is in, as the chooser shows it: relative to the
 * project when it is inside it.
 * @param {string} path - The file's absolute path.
 * @param {string} projectPath - The project's.
 * @returns {string} The folder, or '' for the project's own root.
 */
function folderOf(path, projectPath) {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dir = cut > 0 ? path.slice(0, cut) : '';
  const root = projectPath.replace(/[/\\]+$/, '');
  if (root && (dir === root)) return '';
  if (root && (dir.startsWith(`${root}/`) || dir.startsWith(`${root}\\`))) return dir.slice(root.length + 1);
  return dir;
}

/**
 * A button of the bar's: a glyph and the name it goes by.
 * @param {string} className - Its own class.
 * @param {string} iconClass - The glyph.
 * @param {string} label - What it is called.
 * @returns {HTMLButtonElement} The button.
 */
function barButton(className, iconClass, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.title = label;
  button.setAttribute('aria-label', label);
  const glyph = document.createElement('span');
  glyph.className = iconClass;
  glyph.setAttribute('aria-hidden', 'true');
  button.appendChild(glyph);
  return button;
}

class PinboardMobileBar extends JugglerElement {
  constructor() {
    super();
    /** @type {PinboardTab[]} @private Board order. */
    this._tabs = [];
    /** @type {string|null} @private */
    this._activeId = null;
    /** @type {string} @private */
    this._projectPath = '';
    /** @type {HTMLButtonElement|null} @private */
    this._back = null;
    /** @type {HTMLButtonElement|null} @private */
    this._forward = null;
    /** @type {HTMLButtonElement|null} @private */
    this._chooser = null;
    /** @type {HTMLButtonElement|null} @private */
    this._add = null;
    /** @type {(() => void)|null} @private Closes the open chooser. */
    this._closeMenu = null;
  }

  connectedCallback() {
    this._build();
    this.render();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._closeMenu?.();
  }

  /**
   * Show these pins, with this one being read.
   * @param {PinboardTab[]} tabs - One entry per pin, in board order.
   * @param {string|null} activeId - The selected pin's id.
   * @param {string} projectPath - The project, which a file's folder is shown relative to.
   * @returns {void}
   */
  setTabs(tabs, activeId, projectPath) {
    this._tabs = tabs;
    this._activeId = activeId;
    this._projectPath = projectPath;
    this.render();
  }

  /** @returns {HTMLButtonElement|null} The `+`, for the picker to hang from. */
  getAddButton() {
    return this._add;
  }

  /** @private */
  _build() {
    if (this._chooser) return;
    const back = barButton('pinboard-mobile-bar__step', 'icon-chevron-left', t('Previous pin'));
    this.on(back, 'click', () => this._emit('pinboard-step', { delta: -1 }));
    const chooser = document.createElement('button');
    chooser.type = 'button';
    chooser.className = 'pinboard-mobile-bar__chooser';
    chooser.setAttribute('aria-haspopup', 'menu');
    chooser.setAttribute('aria-expanded', 'false');
    chooser.innerHTML = '<span class="pinboard-tab__glyph"><span class="pinboard-tab__icon" aria-hidden="true"></span></span>'
      + '<span class="pinboard-mobile-bar__name text-truncate"></span>'
      + '<span class="pinboard-mobile-bar__caret" aria-hidden="true">▾</span>';
    this.on(chooser, 'click', () => this._openMenu());
    const forward = barButton('pinboard-mobile-bar__step', 'icon-chevron-right', t('Next pin'));
    this.on(forward, 'click', () => this._emit('pinboard-step', { delta: 1 }));
    const spacer = document.createElement('span');
    spacer.className = 'pinboard-mobile-bar__spacer';
    const add = barButton('pinboard-mobile-bar__add', 'icon-plus', t('Add a pin'));
    add.setAttribute('aria-haspopup', 'menu');
    add.setAttribute('aria-expanded', 'false');
    this.on(add, 'click', () => this._emit('pinboard-add', { anchor: add }));
    const hide = barButton('pinboard-mobile-bar__hide', 'icon-close', t('Hide board'));
    this.on(hide, 'click', () => this._emit('pinboard-hide', {}));
    this.append(back, chooser, forward, spacer, add, hide);
    this._back = back;
    this._forward = forward;
    this._chooser = chooser;
    this._add = add;
  }

  /**
   * The pins in the order they are listed: the main section, then the files.
   * @returns {PinboardTab[]} The tabs, as listed.
   * @private
   */
  _listed() {
    return [
      ...this._tabs.filter((tab) => tab.section !== 'files'),
      ...this._tabs.filter((tab) => tab.section === 'files'),
    ];
  }

  /** Draw the bar for the pin being read. */
  render() {
    const chooser = this._chooser;
    if (!chooser || !this._back || !this._forward) return;
    const listed = this._listed();
    const at = listed.findIndex((tab) => tab.id === this._activeId);
    const current = at >= 0 ? listed[at] : null;
    const glyph = /** @type {HTMLElement} */ (chooser.querySelector('.pinboard-tab__icon'));
    const name = /** @type {HTMLElement} */ (chooser.querySelector('.pinboard-mobile-bar__name'));
    glyph.className = `pinboard-tab__icon ${current?.icon || ''}`;
    glyph.hidden = !current;
    name.textContent = current ? current.title : t('No pins');
    chooser.classList.toggle('is-tinted', !!current?.colour);
    if (current?.colour) chooser.style.setProperty('--pin-colour', current.colour);
    else chooser.style.removeProperty('--pin-colour');
    chooser.setAttribute('aria-label', current ? t('Pins: {title}', { title: current.title }) : t('No pins'));
    // The ends are the ends, as the keys that step along the pins have them.
    this._back.disabled = at <= 0;
    this._forward.disabled = at < 0 || at >= listed.length - 1;
  }

  /**
   * Open the chooser: every pin, a close button on each, and "Add a pin…".
   * @private
   */
  _openMenu() {
    const anchor = this._chooser;
    if (!anchor) return;
    this._closeMenu?.();
    const surface = document.createElement('nav');
    surface.className = 'dropdown-menu pinboard-mobile-menu is-open';
    const list = document.createElement('menu');
    /** @type {(() => void)|null} */
    let release = null;
    const close = () => {
      anchor.setAttribute('aria-expanded', 'false');
      release?.();
      release = null;
      this._closeMenu = null;
    };

    const listed = this._listed();
    let inFiles = false;
    for (const tab of listed) {
      if (tab.section === 'files' && !inFiles) {
        inFiles = true;
        if (list.childElementCount) list.appendChild(this._divider());
      }
      list.appendChild(this._row(tab, close));
    }
    if (list.childElementCount) list.appendChild(this._divider());
    const add = document.createElement('li');
    add.className = 'menu-item pinboard-mobile-menu__item';
    add.innerHTML = '<span class="pinboard-tab__glyph"><span class="icon-plus" aria-hidden="true"></span></span>';
    const addName = document.createElement('span');
    addName.className = 'menu-item-name';
    addName.textContent = t('Add a pin…');
    add.appendChild(addName);
    add.addEventListener('click', () => {
      close();
      this._emit('pinboard-add', { anchor: this._add });
    });
    list.appendChild(add);

    applyMenuRoles(list, t('Pinned items'));
    surface.appendChild(list);
    anchor.setAttribute('aria-expanded', 'true');
    release = presentPopup({
      surface,
      anchor,
      id: POPUP_ID,
      onClose: close,
      align: 'left',
      gap: 6,
      insideSelectors: ['.pinboard-mobile-menu'],
    });
    attachMenuKeyboard(list, { close, autoFocus: true });
    this._closeMenu = close;
  }

  /**
   * @returns {HTMLElement} A rule between the tools and the files.
   * @private
   */
  _divider() {
    const divider = document.createElement('li');
    divider.className = 'menu-divider';
    return divider;
  }

  /**
   * One pin's row: its glyph, its name — and a file's folder under it — and a
   * close button.
   * @param {PinboardTab} tab - The pin.
   * @param {() => void} close - Closes the chooser.
   * @returns {HTMLElement} The row.
   * @private
   */
  _row(tab, close) {
    const row = document.createElement('li');
    row.className = 'menu-item pinboard-mobile-menu__item';
    row.dataset.pinId = tab.id;
    row.classList.toggle('is-selected', tab.id === this._activeId);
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

    const text = document.createElement('span');
    text.className = 'pinboard-mobile-menu__text';
    const name = document.createElement('span');
    name.className = 'menu-item-name text-truncate';
    name.textContent = tab.title;
    text.appendChild(name);
    if (tab.section === 'files' && tab.path) {
      const folder = document.createElement('span');
      folder.className = 'pinboard-mobile-menu__folder text-truncate';
      folder.textContent = folderOf(tab.path, this._projectPath) || './';
      text.appendChild(folder);
    }

    // A finger has no hover to reveal it, so the close button is always there.
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'pinboard-mobile-menu__close';
    remove.tabIndex = -1;
    remove.setAttribute('aria-label', t('Close {title}', { title: tab.title }));
    remove.innerHTML = '<span class="icon-close" aria-hidden="true"></span>';
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
      this._emit('pinboard-remove', { pinId: tab.id });
    });

    row.append(glyph, text, remove);
    row.addEventListener('click', () => {
      close();
      this._emit('pinboard-select', { pinId: tab.id });
    });
    return row;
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

customElements.define('pinboard-mobile-bar', PinboardMobileBar);
