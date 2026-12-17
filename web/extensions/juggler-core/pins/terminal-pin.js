//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { formatNumber, translator } from 'juggler/i18n';
import { createElement, copyToClipboard, errorText, injectStylesOnce, isMac, openExternalURL } from 'juggler/ui';
import { loadXterm, themeFrom, fontFrom, utf8Length } from '../lib/terminal-xterm.js';
import { isTerminalId, newTerminalId } from '../lib/terminal-ids.js';

const t = translator('@juggler/core');

/**
 * The Terminal pin: a shell, running on the server in a pseudo-terminal, drawn
 * here by xterm.js. The pin's config names its terminal by id; the terminal
 * belongs to the server and outlives every view of it — switching tabs, a
 * reload, the board in another window — and after a restart the server brings
 * it back with its history and a new shell where the old one was.
 *
 * Config:
 * - `termId` — the terminal.
 * - `profile` — which shell to start ('' for the default), when it starts.
 * - `cwd` — where to start, when it starts; '' for the workspace's root.
 * - `workspace` — the workspace whose root that is; '' for the project.
 * - `name` — a name the agent gave it; `label` — its shell, once known.
 * - `typeIn` — a command the agent asked to have typed at the prompt, once:
 *   handed to the server, which types it when the shell is ready and never
 *   twice for one nonce; then dropped from the config, its nonce kept as
 *   `typedNonce` for the next request to chain from.
 */

injectStylesOnce('terminal-pin-styles', `
.terminal-pin {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-primary);
}

.terminal-pin__screen {
  flex: 1;
  min-height: 0;
  padding: var(--space-4) 0 0 var(--space-8);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
}

.terminal-pin__banner {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-8);
  padding: var(--space-6) var(--pane-inset);
  border-top: 0.0625rem solid var(--border-color);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.terminal-pin__banner-text {
  flex: 1;
  min-width: 0;
}

.terminal-pin__banner--error {
  color: var(--accent-red);
}
`);

/** How many lines a terminal keeps for scrolling back. */
const SCROLLBACK_LINES = 10000;

/** The smallest and largest text a terminal is drawn at, in pixels. */
const MIN_FONT_PX = 6;
const MAX_FONT_PX = 48;

/**
 * Which way a key steps the terminal's text size: Cmd (macOS) or Ctrl with
 * +, − or 0, as every terminal and browser has them; by the key's position as
 * well as what it types, so a layout that puts them elsewhere still works.
 * @param {KeyboardEvent} e - The key.
 * @returns {1|-1|0|null} Larger, smaller, the app's own size, or not one of them.
 */
function fontStepOf(e) {
  const modifier = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!modifier || e.altKey) return null;
  if (e.key === '=' || e.key === '+' || e.code === 'Equal' || e.code === 'NumpadAdd') return 1;
  if (e.key === '-' || e.key === '_' || e.code === 'Minus' || e.code === 'NumpadSubtract') return -1;
  if (e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0') return 0;
  return null;
}

/**
 * @typedef {object} TerminalConfig
 * @property {string} termId - The terminal
 * @property {string} [profile] - Its shell, when it starts
 * @property {string} [cwd] - Where it starts
 * @property {string} [workspace] - The workspace it starts in
 * @property {string} [name] - The agent's name for it
 * @property {string} [label] - Its shell's name, once known
 * @property {{text: string, nonce: string}} [typeIn] - A command to type in once
 * @property {string} [typedNonce] - The last such command's nonce
 * @property {boolean} [agentRequested] - The agent pinned it
 */

/**
 * @typedef {object} ShellProfile
 * @property {string} id - What a config names it by
 * @property {string} label - What it is called
 * @property {boolean} [default] - It is the default
 */

/** @type {Promise<ShellProfile[]>|null} The shells there are, asked once a window. */
let profilesOnce = null;

/**
 * The shells this machine has, for the "New … terminal" actions.
 * @param {import('juggler/pinboard-item-type').PinServices} services - Host services.
 * @returns {Promise<ShellProfile[]>} The shells.
 */
function shellProfiles(services) {
  if (!profilesOnce) {
    profilesOnce = /** @type {Promise<{profiles?: ShellProfile[]}>} */ (services.ops.client('terminal', 'profiles', {}))
      .then((answer) => (Array.isArray(answer?.profiles) ? answer.profiles : []));
    profilesOnce.catch(() => { profilesOnce = null; });
  }
  return profilesOnce;
}

/**
 * One mounted Terminal pin.
 */
class TerminalView {
  /**
   * @param {HTMLElement} container - The pin's body.
   * @param {import('juggler/pinboard-item-type').PinContext} ctx - Its context.
   */
  constructor(container, ctx) {
    this.ctx = ctx;
    this.config = /** @type {TerminalConfig} */ (/** @type {unknown} */ (ctx.pin.config));
    this.root = createElement('div', 'terminal-pin');
    this.screen = createElement('div', 'terminal-pin__screen');
    this.banner = createElement('div', 'terminal-pin__banner hidden');
    this.bannerText = createElement('span', 'terminal-pin__banner-text');
    this.bannerButton = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-sm'));
    this.bannerButton.type = 'button';
    this.bannerButton.addEventListener('click', () => { void this.restart(); });
    this.banner.append(this.bannerText, this.bannerButton);
    this.root.append(this.screen, this.banner);
    container.append(this.root);

    /** @type {any} */
    this.term = null;
    /** @type {any} */
    this.fit = null;
    /** @type {import('juggler/services').TerminalStream|null} */
    this.stream = null;
    /** @type {number|null} The exit code of a shell that has ended, while it is shown. */
    this.exited = null;
    /** Where the shell is, as the server last said. */
    this.cwd = '';
    /** @type {{cols: number, rows: number}|null} */
    this.sentSize = null;
    /** @type {ShellProfile[]} */
    this.profiles = [];
    this.disposed = false;
    /** @type {(() => void)[]} */
    this.cleanups = [];

    void this.start().catch((err) => this.showError(err));
    void shellProfiles(ctx.services).then((profiles) => {
      if (this.disposed) return;
      this.profiles = profiles;
      ctx.actionsChanged?.();
    }, () => {});
  }

  /** The workspace whose root a new shell starts in. */
  get workspace() {
    return typeof this.config.workspace === 'string'
      ? this.config.workspace
      : this.ctx.services.workspaces.followed();
  }

  /** Load xterm.js, start the terminal, and watch it. */
  async start() {
    const { Terminal, FitAddon, Unicode11Addon, WebLinksAddon } = await loadXterm();
    if (this.disposed) return;
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      scrollback: SCROLLBACK_LINES,
      minimumContrastRatio: 4.5,
      macOptionIsMeta: false,
      rightClickSelectsWord: isMac(),
      theme: themeFrom(this.root),
      ...this.font(),
    });
    this.term = term;
    this.fit = new FitAddon();
    term.loadAddon(this.fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.loadAddon(new WebLinksAddon((/** @type {MouseEvent} */ _event, /** @type {string} */ uri) => openExternalURL(uri)));
    term.attachCustomKeyEventHandler((/** @type {KeyboardEvent} */ e) => this.onKey(e));
    term.open(this.screen);
    term.onData((/** @type {string} */ data) => this.onInput(data));
    term.onBinary((/** @type {string} */ data) => this.onInput(data));
    term.textarea?.addEventListener('focus', () => this.fitNow(true));

    const resize = new ResizeObserver(() => this.fitNow(false));
    resize.observe(this.screen);
    this.cleanups.push(() => resize.disconnect());
    // The theme is the app's, and changes under the pin.
    const themeWatch = new MutationObserver(() => {
      if (this.term) this.term.options.theme = themeFrom(this.root);
    });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.cleanups.push(() => themeWatch.disconnect());
    // The text size is the app's, which zoom changes, plus this machine's offset.
    this.cleanups.push(this.ctx.services.terminals.onFontChange(() => this.applyFont()));
    // While the terminal has the keys, the menu's Zoom In and Zoom Out size its
    // text rather than the window's, as the keys themselves do (onKey). The
    // desktop app's menu owns those keys and sends these instead.
    const onMenuZoom = (/** @type {Event} */ e) => {
      if (!this.hasFocus()) return;
      e.stopImmediatePropagation();
      this.stepFont(e.type === 'juggler:zoom-in' ? 1 : -1);
    };
    window.addEventListener('juggler:zoom-in', onMenuZoom, true);
    window.addEventListener('juggler:zoom-out', onMenuZoom, true);
    this.cleanups.push(() => {
      window.removeEventListener('juggler:zoom-in', onMenuZoom, true);
      window.removeEventListener('juggler:zoom-out', onMenuZoom, true);
    });

    this.fitNow(false);
    await this.ensure(false);
    this.watch();
  }

  /**
   * Watch the terminal.
   * @returns {import('juggler/services').TerminalStream} The stream.
   */
  attach() {
    return this.ctx.services.terminals.attach(this.config.termId, {
      output: (frame) => this.onOutput(frame),
      exit: (frame) => this.onExit(frame),
      status: (frame) => this.moved(frame.cwd),
    });
  }

  /**
   * The shell is somewhere else now: the toolbar says where.
   * @param {string|undefined} cwd - Where.
   */
  moved(cwd) {
    if (!cwd || cwd === this.cwd) return;
    this.cwd = cwd;
    this.ctx.descriptionChanged?.();
    this.ctx.actionsChanged?.();
  }

  /**
   * What the toolbar says as the terminal runs: that its shell has ended, or
   * where it is.
   * @returns {{subtitle: string}} The words.
   */
  describe() {
    if (this.exited !== null && this.exited >= 0) return { subtitle: t('Exited with code {code}', { code: this.exited }) };
    return { subtitle: this.cwd };
  }

  /**
   * Have the server start the terminal, if it is not running, and type in any
   * command the agent left for it.
   * @param {boolean} restart - Start a new shell in a terminal whose shell has ended.
   */
  async ensure(restart) {
    const cfg = this.config;
    const answer = /** @type {{label?: string}} */ (await this.ctx.services.ops.client('terminal', 'ensure', {
      termId: cfg.termId,
      profile: cfg.profile || '',
      cwd: cfg.cwd || '',
      cols: this.term?.cols || 80,
      rows: this.term?.rows || 24,
      restart,
      ...(cfg.typeIn ? { typeIn: cfg.typeIn } : {}),
    }, { workspace: this.workspace }));
    if (this.disposed) return;
    const label = typeof answer?.label === 'string' ? answer.label : '';
    if (cfg.typeIn || (label && label !== cfg.label)) {
      // Written down where it stands, so the next mount neither types the
      // command again nor has to ask what the shell is called.
      const { typeIn, ...rest } = cfg;
      /** @type {TerminalConfig} */
      const next = { ...rest, ...(label ? { label } : {}), ...(typeIn ? { typedNonce: typeIn.nonce } : {}) };
      this.config = next;
      await this.ctx.updateConfig(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (next)), { inPlace: true });
    }
  }

  /**
   * Size the terminal to its box, and tell the server when that changed — or,
   * `assert`, whatever it is: the window being looked at decides the size.
   * @param {boolean} assert - Send the size even if it did not change.
   */
  fitNow(assert) {
    if (!this.term || !this.fit || this.disposed) return;
    if (!this.screen.isConnected || this.screen.clientWidth === 0 || this.screen.clientHeight === 0) return;
    try {
      this.fit.fit();
    } catch {
      return;
    }
    const { cols, rows } = this.term;
    if (!assert && this.sentSize?.cols === cols && this.sentSize?.rows === rows) return;
    this.sentSize = { cols, rows };
    this.stream?.resize(cols, rows);
  }

  /**
   * @param {import('juggler/services').TerminalOutput} frame - What the terminal printed.
   */
  onOutput(frame) {
    const term = this.term;
    if (!term) return;
    let owed = utf8Length(frame.data || '');
    if (frame.reset) {
      term.reset();
      this.hideBanner();
      this.moved(frame.cwd);
      if (frame.history) {
        owed += utf8Length(frame.history);
        term.write(frame.history);
        term.write(`\r\n\x1b[2m── ${t('Restored from the last session')} ──\x1b[0m\r\n`);
      }
    } else if (this.exited !== null && frame.data) {
      // A new shell, started from another window.
      this.hideBanner();
    }
    term.write(frame.data || '', () => this.stream?.drawn(owed));
    if (frame.reset && typeof frame.exitCode === 'number') this.showExited(frame.exitCode);
    if (frame.reset) this.fitNow(true);
  }

  /**
   * @param {import('juggler/services').TerminalExit} frame - Its shell ended, or it is not there.
   */
  onExit(frame) {
    if (frame.missing) {
      // The server has no such terminal — it was closed elsewhere and this
      // pin is still here. Start it again; until then nothing is watched, so
      // a Try again after a failure starts and watches it (restart).
      this.stream?.close();
      this.stream = null;
      void this.ensure(false).then(() => this.watch()).catch((err) => this.showError(err));
      return;
    }
    this.showExited(frame.exitCode);
  }

  /**
   * @param {string} data - What was typed.
   */
  onInput(data) {
    if (this.exited !== null) {
      if (data === '\r') void this.restart();
      return;
    }
    this.stream?.input(data);
  }

  /**
   * The font to draw at: the pin's monospace font at the app's size for it,
   * which follows the window's zoom, plus this machine's offset.
   * @returns {{fontFamily: string, fontSize: number}} The font.
   */
  font() {
    const base = fontFrom(this.screen);
    const size = base.fontSize + this.ctx.services.terminals.fontOffset();
    return { fontFamily: base.fontFamily, fontSize: Math.max(MIN_FONT_PX, Math.min(MAX_FONT_PX, size)) };
  }

  /** Draw at the font now asked for, refitting the grid to the box when it changed. */
  applyFont() {
    const term = this.term;
    if (!term || this.disposed) return;
    const { fontFamily, fontSize } = this.font();
    if (term.options.fontSize === fontSize && term.options.fontFamily === fontFamily) return;
    term.options.fontFamily = fontFamily;
    term.options.fontSize = fontSize;
    this.fitNow(true);
    // The size controls say the size.
    this.ctx.actionsChanged?.();
  }

  /**
   * Make every terminal's text a pixel larger or smaller, or the app's own size.
   * @param {1|-1|0} step - Larger, smaller, or back to the app's size.
   */
  stepFont(step) {
    const terminals = this.ctx.services.terminals;
    terminals.setFontOffset(step === 0 ? 0 : terminals.fontOffset() + step);
    // The change is announced to every terminal; this one needs no wait for it.
    this.applyFont();
    this.ctx.actionsChanged?.();
  }

  /** @returns {boolean} Whether the terminal has the keys. */
  hasFocus() {
    return !!document.activeElement && this.screen.contains(document.activeElement);
  }

  /**
   * The keys the terminal does not send on: its text size, and copying and
   * pasting with the platform's terminal keys where Ctrl is the shell's.
   * @param {KeyboardEvent} e - The key.
   * @returns {boolean} False to keep it from the shell.
   */
  onKey(e) {
    const step = fontStepOf(e);
    if (step !== null) {
      // Kept from the shell and from the window's own zoom, in every phase.
      e.preventDefault();
      e.stopPropagation();
      if (e.type === 'keydown') this.stepFont(step);
      return false;
    }
    if (e.type !== 'keydown' || isMac()) return true;
    const key = e.key.toLowerCase();
    // Ctrl+Shift+C / Ctrl+Shift+V, as every Linux terminal, and Ctrl+C with
    // a selection copies it, as Windows Terminal does.
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      if (key === 'c' && (e.shiftKey || this.term?.hasSelection())) {
        const text = this.term?.getSelection() || '';
        if (text) void copyToClipboard(text);
        if (!e.shiftKey) this.term?.clearSelection();
        e.preventDefault();
        return false;
      }
      if (key === 'v') {
        // Let the browser paste: the textarea's paste event reaches the
        // terminal, which brackets it if the shell asked.
        return false;
      }
    }
    return true;
  }

  /**
   * Watch the terminal, unless this view already does, at the size it is
   * shown at.
   */
  watch() {
    if (this.disposed || this.stream) return;
    this.stream = this.attach();
    this.fitNow(true);
  }

  /**
   * Start a new shell in a terminal whose shell has ended — or, after a
   * failure, whatever did not happen: the whole start when the terminal never
   * got going here, and watching it when nothing does.
   */
  async restart() {
    try {
      if (!this.term) {
        await this.start();
      } else {
        await this.ensure(true);
        this.watch();
      }
      if (this.disposed) return;
      this.hideBanner();
      this.term?.focus();
    } catch (err) {
      this.showError(err);
    }
  }

  /**
   * @param {number} code - The shell's exit code.
   */
  showExited(code) {
    this.exited = code;
    this.banner.classList.remove('hidden', 'terminal-pin__banner--error');
    this.bannerText.textContent = t('The shell exited with code {code}. Press Enter to start a new one.', { code });
    this.bannerButton.textContent = t('Restart');
    this.bannerButton.classList.remove('hidden');
    this.ctx.actionsChanged?.();
    this.ctx.descriptionChanged?.();
  }

  /**
   * @param {unknown} err - What went wrong.
   */
  showError(err) {
    if (this.disposed) return;
    this.banner.classList.remove('hidden');
    this.banner.classList.add('terminal-pin__banner--error');
    this.bannerText.textContent = errorText(err);
    this.bannerButton.textContent = t('Try again');
    this.bannerButton.classList.remove('hidden');
    this.exited = this.exited ?? -1;
  }

  hideBanner() {
    this.exited = null;
    this.banner.classList.add('hidden');
    this.ctx.actionsChanged?.();
    this.ctx.descriptionChanged?.();
  }

  focus() {
    this.term?.focus();
  }

  /**
   * The toolbar's actions. Shown: smaller text, 100% and larger text, the
   * outer two saying the size it is at; Restart once the shell has ended; and
   * New, a menu of one terminal per shell. Behind the `⋯`: the rest.
   * @returns {import('juggler/pinboard-item-type').PinAction[]} The actions.
   */
  actions() {
    const mac = isMac();
    const size = this.font().fontSize;
    /** @type {import('juggler/pinboard-item-type').PinAction[]} */
    const list = [
      {
        id: 'smaller',
        label: t('Smaller text'),
        title: t('Smaller text, now {size} px', { size }),
        icon: 'text-smaller',
        shortcut: mac ? '⌘−' : 'Ctrl+−',
        disabled: size <= MIN_FONT_PX,
        run: () => this.stepFont(-1),
      },
      {
        id: 'reset-size',
        // What it goes back to, rather than a name for it: the size zoom and
        // the app give the terminal, before this machine's offset.
        label: formatNumber(1, { style: 'percent' }),
        title: t('Back to the app\u2019s text size'),
        primary: true,
        shortcut: mac ? '⌘0' : 'Ctrl+0',
        disabled: this.ctx.services.terminals.fontOffset() === 0,
        run: () => this.stepFont(0),
      },
      {
        id: 'larger',
        label: t('Larger text'),
        title: t('Larger text, now {size} px', { size }),
        icon: 'text-larger',
        shortcut: mac ? '⌘+' : 'Ctrl+=',
        disabled: size >= MAX_FONT_PX,
        run: () => this.stepFont(1),
      },
    ];
    if (this.exited !== null) {
      list.push({ id: 'restart-ended', label: t('Restart'), title: t('Start a new shell here'), primary: true, run: () => this.restart() });
    }
    list.push({
      id: 'new',
      label: t('New'),
      title: t('New terminal'),
      primary: true,
      menu: this.profiles.map((profile) => ({
        id: `new:${profile.id}`,
        label: t('New {shell} terminal', { shell: profile.label }),
        run: () => this.openNew(profile.id),
      })),
    });
    list.push(
      { id: 'clear', label: t('Clear'), title: t('Clear the screen and what scrolled back'), run: () => this.term?.clear() },
      {
        id: 'copy-all',
        label: t('Copy all'),
        title: t('Copy everything the terminal shows and kept'),
        run: () => {
          const term = this.term;
          if (!term) return;
          term.selectAll();
          const text = term.getSelection();
          term.clearSelection();
          return copyToClipboard(text).then(() => {});
        },
      },
      { id: 'rename', label: t('Rename…'), run: () => this.rename() },
      {
        id: 'copy-cwd',
        label: t('Copy working directory'),
        disabled: !this.cwd,
        run: () => copyToClipboard(this.cwd).then(() => {}),
      },
      { id: 'restart', label: t('Restart shell'), title: t('End this shell and everything it started, and start a new one'), run: () => this.killAndRestart() },
    );
    return list;
  }

  /**
   * Open a new terminal of a shell, in the same workspace.
   * @param {string} profile - The shell; '' for the default.
   */
  async openNew(profile) {
    await this.ctx.services.app.openPin('terminal', { termId: newTerminalId(), profile, workspace: this.workspace });
  }

  /** Ask for a name for the terminal, which its tab then shows. */
  async rename() {
    const prompt = /** @type {any} */ (window).showPrompt;
    const answer = await prompt?.(t('Name this terminal'), this.config.name || '', t('Rename terminal'));
    if (typeof answer !== 'string' || this.disposed) return;
    const name = answer.trim();
    const { name: _old, ...rest } = this.config;
    /** @type {TerminalConfig} */
    const next = name ? { ...rest, name } : rest;
    this.config = next;
    await this.ctx.updateConfig(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (next)), { inPlace: true });
  }

  /**
   * The command the shell is running, as the server last looked, or '' when
   * it is at its prompt.
   * @returns {Promise<string>} The command line.
   */
  async runningCommand() {
    const answer = /** @type {{terminals?: {termId: string, busy?: boolean, command?: string}[]}} */ (
      await this.ctx.services.ops.client('terminal', 'list', {}));
    const info = (answer?.terminals || []).find((candidate) => candidate.termId === this.config.termId);
    return info?.busy ? (info.command || t('a command')) : '';
  }

  /**
   * End the shell outright and start a fresh one, history and all gone —
   * asking first when the shell is running a command, which would go with it.
   */
  async killAndRestart() {
    const command = await this.runningCommand();
    if (this.disposed) return;
    if (command) {
      const confirm = /** @type {any} */ (window).showConfirm;
      const restart = await confirm?.(
        t('{command} is still running in this terminal. Restarting the shell will stop it.', { command }),
        t('Restart the shell?'),
        { confirmText: t('Restart'), danger: true },
      );
      if (restart !== true || this.disposed) return;
    }
    // Stop watching first: the kill tells every viewer the terminal has gone,
    // and this one starts the next itself.
    this.stream?.close();
    this.stream = null;
    await this.ctx.services.ops.client('terminal', 'kill', { termId: this.config.termId });
    await this.ensure(false);
    this.watch();
    this.term?.focus();
  }

  dispose() {
    this.disposed = true;
    this.stream?.close();
    this.stream = null;
    for (const cleanup of this.cleanups) cleanup();
    this.term?.dispose();
    this.term = null;
  }
}

export default class TerminalPin extends PinboardItemType {
  static MANIFEST = {
    id: 'terminal',
    name: 'Terminal',
    version: '1.0.0',
    description: 'A shell you can type into, running in the project. It keeps running while you look elsewhere, and comes back with its history after a restart.',
    instances: /** @type {'multiple'} */ ('multiple'),
    // A rebuild would detach and reattach on every tab switch, and redraw the
    // whole screen each time.
    retain: true,
    icon: 'icon-terminal',
    color: 'var(--accent-green)',
  };

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} Whether one can be added.
   */
  canAdd(active) {
    return active.project.path ? true : t('No project');
  }

  /**
   * A new terminal of the default shell; the toolbar offers the others.
   * @param {{initialConfig?: Record<string, unknown>}} options - The request.
   * @returns {Promise<Record<string, unknown>>} Its config.
   */
  async configure(options) {
    const initial = options.initialConfig ?? {};
    return { ...initial, termId: isTerminalId(initial.termId) ? initial.termId : newTerminalId() };
  }

  /**
   * @param {Record<string, unknown>} config - The stored config.
   * @returns {Record<string, unknown>|null} It, or null when it names no terminal.
   */
  normalizeConfig(config) {
    return isTerminalId(config?.termId) ? config : null;
  }

  /**
   * Two terminals are the same terminal only when they are.
   * @param {Record<string, unknown>} a - One config.
   * @param {Record<string, unknown>} b - The other.
   * @returns {boolean} Whether they name one terminal.
   */
  isSameConfig(a, b) {
    return a.termId === b.termId;
  }

  /**
   * @param {Record<string, unknown>} config - The pin's config.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's words.
   */
  describe(config) {
    const cfg = /** @type {TerminalConfig} */ (/** @type {unknown} */ (config));
    const title = cfg.name || cfg.label || t('Terminal');
    return cfg.name && cfg.label ? { title, subtitle: cfg.label } : { title };
  }

  /**
   * @param {HTMLElement} container - The body.
   * @param {import('juggler/pinboard-item-type').PinContext} ctx - The pin's context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, ctx) {
    const view = new TerminalView(container, ctx);
    return {
      teardown: () => view.dispose(),
      focus: () => view.focus(),
      show: () => view.fitNow(true),
      getActions: () => view.actions(),
      describe: () => view.describe(),
    };
  }
}
