//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { htmlSlots, translator } from 'juggler/i18n';
import { previewClose, previewOpen, shellListeningPorts, shellListProcesses } from 'juggler/ops';
import { copyToClipboard, createElement, errorText, injectStylesOnce, openExternalURL, showFormDialog, withNodes } from 'juggler/ui';
import {
  needsBasePath, normalizePage, normalizePreviewConfig, parsePort, previewConfigFromURL, previewMode, previewURL,
} from '../lib/web-preview.js';

const t = translator('@juggler/core');

/**
 * The Web preview pin: a page served by a dev server on the server's machine,
 * on a loopback port, live in the board.
 *
 * A viewer on that machine frames the port itself. One elsewhere frames it
 * through the server's preview route (cmd/juggler/server/preview.go), which
 * forwards only the ports a pin has opened. A viewer that reached the server
 * over juggler.studio's peer-to-peer link has no way to frame it at all, and
 * says so.
 *
 * Config:
 * - `port` — the port.
 * - `path` — the page below the app's root, '/' for the root.
 */

/**
 * What a page framed through the preview route may do: run, submit forms and
 * raise dialogs, but never share the app's origin. It is served from Juggler's
 * own origin, so `allow-same-origin` would hand it the API token and the whole
 * `/api` surface. The route puts the same sandbox in its CSP, and the two
 * intersect, so widening this means widening that too.
 */
const PROXY_SANDBOX = 'allow-scripts allow-forms allow-modals';

/**
 * What a page framed straight from its port may do. It is another origin than
 * this page — another port, if nothing else — so keeping its own origin gives
 * it its cookies and storage and nothing of the app's. It may open windows and
 * download, as in a tab; it may not navigate the app away.
 */
const DIRECT_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads';

/** The longest wait between asking whether the port answers yet, in ms. */
const MAX_POLL_MS = 5000;

/** The first wait, doubled each time the port stays silent, in ms. */
const FIRST_POLL_MS = 500;

/**
 * The widths a page can be shown at, as a phone or a tablet would show it.
 * @type {{id: string, width: number}[]}
 */
const WIDTHS = [
  { id: 'full', width: 0 },
  { id: 'desktop', width: 1280 },
  { id: 'tablet', width: 768 },
  { id: 'phone', width: 390 },
];

injectStylesOnce('web-preview-pin-styles', `
.web-preview {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-primary);
}

.web-preview__bar {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-6);
  padding: var(--space-4) var(--pane-inset);
  border-bottom: 0.0625rem solid var(--border-color);
}

.web-preview__origin {
  flex: none;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
}

.web-preview__path {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
}

.web-preview__hint {
  display: flex;
  flex: none;
  align-items: flex-start;
  gap: var(--space-8);
  padding: var(--space-6) var(--pane-inset);
  border-bottom: 0.0625rem solid var(--border-color);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.web-preview__hint-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.web-preview__stage {
  display: flex;
  flex: 1;
  justify-content: center;
  min-height: 0;
  overflow: auto;
}

.web-preview__frame {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: var(--bg-primary);
}

.web-preview__stage--sized .web-preview__frame {
  flex: none;
  border-inline: 0.0625rem solid var(--border-color);
}

.web-preview__message {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-8);
  max-width: 32rem;
  margin: auto;
  padding: var(--space-16) var(--pane-inset);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  text-align: center;
}

.web-preview__message--error {
  color: var(--accent-red);
}

.web-preview-ask {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
}

.web-preview-ask label {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.web-preview-ask__found {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.web-preview-ask__port {
  font-family: var(--font-mono);
}
`);

/** @typedef {import('../lib/web-preview.js').PreviewConfig} PreviewConfig */

/**
 * What the server says on opening a port (`previewOpen` in `juggler/ops`).
 * @typedef {object} PreviewStatus
 * @property {boolean} listening - Something answered on the port.
 * @property {string} url - The server-relative URL of its root through the server.
 * @property {boolean} keep - The app is served below the preview prefix.
 * @property {string} prefix - `$JUGGLER_PREVIEW_PREFIX`.
 */

/**
 * What the view needs from outside it. Tests hand it stand-ins.
 * @typedef {object} PreviewDeps
 * @property {(port: number, signal?: AbortSignal) => Promise<PreviewStatus>} open - Open the port and ask whether it answers.
 * @property {() => {hostname: string, peerLink: boolean, href: string}} viewer - Where this page was loaded from.
 * @property {(ms: number, signal: AbortSignal) => Promise<void>} sleep - Wait, or stop waiting when aborted.
 * @property {(url: string) => void} openWindow - Open a URL outside the app.
 * @property {(text: string) => Promise<unknown>} copy - Copy text.
 */

/** @type {PreviewDeps} */
const DEFAULT_DEPS = {
  open: (port, signal) => previewOpen(port, signal),
  viewer: () => ({
    hostname: globalThis.location?.hostname || '',
    // The juggler.studio bootstrap publishes its link before it loads the app.
    peerLink: Boolean(/** @type {any} */ (globalThis).__jugglerStudio),
    href: globalThis.location?.href || '',
  }),
  sleep: (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve(undefined);
    }, { once: true });
  }),
  openWindow: (url) => openExternalURL(url),
  copy: (text) => copyToClipboard(text),
};

/**
 * One mounted preview.
 *
 * Its state is one of: `unavailable` (nothing this viewer can frame),
 * `opening` (asking the server), `waiting` (nothing answers on the port yet,
 * asked again with a growing pause, and only while the pin is in sight),
 * `error` (the server refused, with Retry) and `showing`.
 */
export class PreviewView {
  /**
   * @param {HTMLElement} container - The pin's body.
   * @param {import('juggler/pinboard-item-type').PinContext} ctx - The pin's context.
   * @param {Partial<PreviewDeps>} [deps] - Stand-ins for what the view reaches outside it.
   */
  constructor(container, ctx, deps = {}) {
    this.ctx = ctx;
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.config = /** @type {PreviewConfig} */ (normalizePreviewConfig(ctx.pin.config));
    const viewer = this.deps.viewer();
    this.mode = previewMode(viewer);
    /** @type {'unavailable'|'opening'|'waiting'|'error'|'showing'} */
    this.state = 'opening';
    /** @type {PreviewStatus|null} */
    this.status = null;
    this.error = '';
    this.widthId = 'full';
    this.hintDismissed = false;
    this.disposed = false;
    /** @type {AbortController|null} One attempt to reach the port; a new one aborts it. */
    this.attempt = null;
    /** @type {HTMLIFrameElement|null} */
    this.frame = null;

    this.root = createElement('div', 'web-preview');
    this.bar = createElement('form', 'web-preview__bar');
    // i18n-ignore: a host and port, the same in every language.
    this.bar.append(createElement('span', 'web-preview__origin', `localhost:${this.config.port}`));
    this.pathInput = /** @type {HTMLInputElement} */ (createElement('input', 'field-input web-preview__path'));
    this.pathInput.type = 'text';
    this.pathInput.spellcheck = false;
    this.pathInput.value = this.config.path;
    this.pathInput.setAttribute('aria-label', t('Page'));
    this.bar.append(this.pathInput);
    this.bar.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.go(this.pathInput.value);
    });
    this.hint = createElement('div', 'web-preview__hint');
    this.hint.hidden = true;
    this.stage = createElement('div', 'web-preview__stage');
    this.root.append(this.bar, this.hint, this.stage);
    container.replaceChildren(this.root);

    ctx.signal.addEventListener('abort', () => this.dispose(), { once: true });
    if (this.mode === 'unavailable') {
      this.state = 'unavailable';
      this.render();
    } else {
      void this.connect();
    }
  }

  /**
   * Ask the server to open the port, and keep asking while nothing answers,
   * until something does or a newer attempt takes over.
   * @returns {Promise<void>} Resolves when this attempt has finished.
   */
  async connect() {
    this.attempt?.abort();
    const attempt = new AbortController();
    this.attempt = attempt;
    const { signal } = attempt;
    const stop = () => attempt.abort();
    this.ctx.signal.addEventListener('abort', stop, { once: true });
    try {
      this.setState('opening');
      let pause = FIRST_POLL_MS;
      for (;;) {
        /** @type {PreviewStatus} */
        let status;
        try {
          status = await this.deps.open(this.config.port, signal);
        } catch (err) {
          if (signal.aborted) return;
          this.error = errorText(err);
          this.setState('error');
          return;
        }
        if (signal.aborted) return;
        this.status = status;
        if (status.listening) {
          this.setState('showing');
          return;
        }
        this.setState('waiting');
        await this.whenInSight(signal);
        await this.deps.sleep(pause, signal);
        if (signal.aborted) return;
        pause = Math.min(pause * 2, MAX_POLL_MS);
      }
    } finally {
      this.ctx.signal.removeEventListener('abort', stop);
      if (this.attempt === attempt) this.attempt = null;
    }
  }

  /**
   * Resolve once the pin can be seen, so a pin nobody is looking at stops
   * asking after a server nobody has started.
   * @param {AbortSignal} signal - Stops the wait.
   * @returns {Promise<void>} Resolves when visible or aborted.
   */
  whenInSight(signal) {
    const visibility = this.ctx.visibility;
    if (!visibility || visibility.isVisible() || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        off();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const off = visibility.onChange((visible) => {
        if (visible) done();
      });
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * @param {'unavailable'|'opening'|'waiting'|'error'|'showing'} state - The new state.
   */
  setState(state) {
    // Asked again and still waiting, the message is already the right one.
    if (state === this.state && state !== 'showing' && state !== 'error') return;
    this.state = state;
    this.render();
    this.ctx.actionsChanged?.();
  }

  /** @returns {string} The URL of the page, as this viewer frames it, or '' with none. */
  url() {
    if (!this.status || this.mode === 'unavailable') return '';
    return previewURL(this.mode, this.config, this.status);
  }

  /** @returns {string} The page's URL as a whole one, to open or copy, or ''. */
  absoluteURL() {
    const url = this.url();
    if (!url) return '';
    try {
      return new URL(url, this.deps.viewer().href).href;
    } catch {
      return url;
    }
  }

  render() {
    this.renderHint();
    if (this.state === 'showing') {
      this.showFrame();
      return;
    }
    this.clearFrame();
    const box = createElement('div', 'web-preview__message');
    const port = String(this.config.port);
    switch (this.state) {
      case 'unavailable':
        box.textContent = t('This window reached Juggler over a peer-to-peer link, which can’t carry a web page. Open Juggler at its network address, or through a tunnel, to see the page on port {port}.', { port });
        break;
      case 'opening':
        box.textContent = t('Opening port {port}…', { port });
        break;
      case 'waiting':
        box.append(
          createElement('span', '', t('Nothing is listening on port {port} yet. Start the server and the page will appear here.', { port })),
          this.retryButton(),
        );
        break;
      case 'error':
        box.classList.add('web-preview__message--error');
        box.append(
          createElement('span', '', t('Couldn’t open port {port}: {error}', { port, error: this.error })),
          this.retryButton(),
        );
        break;
    }
    this.stage.replaceChildren(box);
  }

  /** @returns {HTMLButtonElement} A button that asks again at once. */
  retryButton() {
    const button = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-sm btn-secondary', t('Retry')));
    button.type = 'button';
    button.addEventListener('click', () => void this.connect());
    return button;
  }

  /** Say how to start the app so its pages load whole, when they may not. */
  renderHint() {
    const show = !this.hintDismissed && this.state === 'showing' && this.status !== null
      && needsBasePath(this.mode, this.status);
    this.hint.hidden = !show;
    if (!show) {
      this.hint.replaceChildren();
      return;
    }
    const base = `$JUGGLER_PREVIEW_PREFIX/${this.config.port}/`;
    const values = {
      base: createElement('code', '', base),
      // i18n-ignore: a command-line flag, typed as it is in every language
      flag: createElement('code', '', `--base "${base}"`),
      // i18n-ignore: Next.js's setting, named as it is in every language
      setting: createElement('code', '', 'basePath'),
    };
    const text = createElement('span', 'web-preview__hint-text');
    text.append(withNodes(t(
      'This app is served from the root of its port, so here its pages may load only in part. Start it with its base path set to {base}: for Vite, {flag}; for Next.js, the {setting} setting.',
      htmlSlots(values),
    ), values));
    const dismiss = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-ghost', t('Dismiss')));
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      this.hintDismissed = true;
      this.renderHint();
    });
    this.hint.replaceChildren(text, dismiss);
  }

  showFrame() {
    const url = this.url();
    if (!url) return;
    this.clearFrame();
    const frame = document.createElement('iframe');
    frame.className = 'web-preview__frame';
    frame.setAttribute('sandbox', this.mode === 'direct' ? DIRECT_SANDBOX : PROXY_SANDBOX);
    frame.setAttribute('referrerpolicy', 'no-referrer');
    // aria-label, not title: a title would hover as a tooltip over the page.
    frame.setAttribute('aria-label', t('Page on port {port}', { port: String(this.config.port) }));
    frame.src = url;
    this.frame = frame;
    this.applyWidth();
    this.stage.replaceChildren(frame);
  }

  clearFrame() {
    // Blanked before it goes, so its page stops — and drops its socket — at once.
    if (this.frame) this.frame.src = 'about:blank';
    this.frame = null;
  }

  applyWidth() {
    const width = WIDTHS.find((w) => w.id === this.widthId)?.width || 0;
    this.stage.classList.toggle('web-preview__stage--sized', width > 0);
    if (this.frame) this.frame.style.width = width ? `${width}px` : '';
  }

  /**
   * Show another page of the app.
   * @param {string} value - The path typed.
   * @returns {Promise<void>} Resolves once it is asked for.
   */
  async go(value) {
    const path = normalizePage(this.config.port, value);
    this.pathInput.value = path;
    if (path === this.config.path) {
      await this.connect();
      return;
    }
    this.config = { ...this.config, path };
    // Written in place: this view already shows the page, and a rebuild would
    // load it twice.
    await this.ctx.updateConfig({ ...this.ctx.pin.config, path }, { inPlace: true });
    await this.connect();
  }

  /** @returns {import('juggler/pinboard-item-type').PinAction[]} The toolbar's actions. */
  actions() {
    const reachable = this.mode !== 'unavailable';
    const showing = this.state === 'showing';
    /** @type {Record<string, string>} */
    const widthLabels = {
      full: t('Full width'),
      desktop: t('Desktop ({width}px)', { width: '1280' }),
      tablet: t('Tablet ({width}px)', { width: '768' }),
      phone: t('Phone ({width}px)', { width: '390' }),
    };
    return [
      {
        id: 'reload',
        label: t('Reload'),
        icon: 'refresh',
        disabled: !reachable,
        run: () => this.connect(),
      },
      {
        id: 'width',
        label: t('Width'),
        menu: WIDTHS.map((w) => ({
          id: `width-${w.id}`,
          label: w.id === this.widthId ? `✓ ${widthLabels[w.id] ?? w.id}` : (widthLabels[w.id] ?? w.id),
          run: () => {
            this.widthId = w.id;
            this.applyWidth();
            this.ctx.actionsChanged?.();
          },
        })),
      },
      {
        id: 'open',
        label: t('Open in browser'),
        disabled: !showing,
        run: () => this.deps.openWindow(this.absoluteURL()),
      },
      {
        id: 'copy',
        label: t('Copy URL'),
        disabled: !showing,
        run: async () => {
          await this.deps.copy(this.absoluteURL());
        },
      },
    ];
  }

  focus() {
    this.pathInput.focus();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.attempt?.abort();
    this.clearFrame();
  }
}

/**
 * The ports this project's background tasks listen on, each with the command
 * that is listening, ascending by port. Empty when none, or when they could not
 * be read: the suggestions are a shortcut, and typing the port still works.
 * @returns {Promise<{port: number, command: string}[]>} The suggestions.
 */
async function listeningSuggestions() {
  try {
    const [portsAnswer, processesAnswer] = await Promise.all([
      shellListeningPorts(),
      shellListProcesses().catch(() => ({ processes: [] })),
    ]);
    const commands = new Map((processesAnswer?.processes || []).map((p) => [p.id, p.label || p.command || '']));
    /** @type {Map<number, string>} */
    const byPort = new Map();
    for (const [taskId, ports] of Object.entries(portsAnswer?.ports || {})) {
      for (const port of ports) {
        if (!byPort.has(port)) byPort.set(port, commands.get(taskId) || '');
      }
    }
    return [...byPort].sort((a, b) => a[0] - b[0]).map(([port, command]) => ({ port, command }));
  } catch {
    return [];
  }
}

export default class WebPreviewPin extends PinboardItemType {
  static MANIFEST = {
    id: 'web-preview',
    name: 'Web preview',
    version: '1.0.0',
    description: 'A page served by a dev server on the machine Juggler runs on, live, from wherever you are viewing Juggler.',
    addLabel: 'Web preview…',
    instances: /** @type {'multiple'} */ ('multiple'),
    // A rebuild would reload the page and lose where it had got to.
    retain: true,
    icon: 'icon-web',
    color: 'var(--accent-blue)',
  };

  /**
   * Ask which port, unless the request already says.
   * @param {{initialConfig?: Record<string, unknown>, signal: AbortSignal}} options - The request.
   * @returns {Promise<Record<string, unknown>|null>} The config, or null when cancelled.
   */
  async configure(options) {
    const given = normalizePreviewConfig(options.initialConfig);
    if (given) return given;
    const form = createElement('form', 'web-preview-ask');
    const label = createElement('label', '', t('Port'));
    const input = /** @type {HTMLInputElement} */ (createElement('input', 'field-input'));
    input.type = 'text';
    input.inputMode = 'numeric';
    input.placeholder = '5173';
    label.append(input);
    const found = createElement('div', 'web-preview-ask__found');
    found.hidden = true;
    form.append(label, found);
    /** @type {Record<string, unknown>|null} */
    let config = null;
    const submit = () => {
      const port = parsePort(input.value);
      if (!port) {
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        return false;
      }
      config = { port, path: '/' };
      return true;
    };
    const dialog = showFormDialog({
      title: t('Preview a port'),
      content: form,
      confirmText: t('Preview'),
      onConfirm: submit,
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (submit()) dialog.close(true);
    });
    options.signal.addEventListener('abort', () => dialog.close(), { once: true });
    input.focus();
    // What is listening already is offered as it is found; the field does not
    // wait for it, and a port typed meanwhile is not disturbed.
    void listeningSuggestions().then((suggestions) => {
      if (!suggestions.length || !found.isConnected) return;
      const buttons = suggestions.map(({ port, command }) => {
        const button = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-secondary web-preview-ask__port'));
        button.type = 'button';
        // i18n-ignore: a port number, the same in every language
        button.textContent = `:${port}`;
        if (command) button.title = command;
        button.addEventListener('click', () => {
          input.value = String(port);
          if (submit()) dialog.close(true);
        });
        return button;
      });
      found.replaceChildren(createElement('span', '', t('Listening:')), ...buttons);
      found.hidden = false;
    });
    const confirmed = await dialog.done;
    return confirmed ? config : null;
  }

  /**
   * A link to a page on the machine — one a dev server printed, say — is shown
   * here rather than in a browser on whichever machine the viewer is on.
   * @param {import('juggler/pinboard-item-type').PinSource} source - The source.
   * @returns {boolean} True for a loopback http link.
   */
  static canPinSource(source) {
    return WebPreviewPin.configFromSource(source) !== null;
  }

  /**
   * @param {import('juggler/pinboard-item-type').PinSource} source - The source.
   * @returns {Record<string, unknown>|null} The config, or null.
   */
  static configFromSource(source) {
    if (source?.kind !== 'url' || typeof source.url !== 'string') return null;
    return previewConfigFromURL(source.url, globalThis.location?.origin || '');
  }

  /**
   * @param {Record<string, unknown>} config - The stored config.
   * @returns {Record<string, unknown>|null} It, or null when it names no port.
   */
  normalizeConfig(config) {
    return normalizePreviewConfig(config);
  }

  /**
   * One pin per port: a page elsewhere in the same app is the same pin.
   * @param {Record<string, unknown>} a - One config.
   * @param {Record<string, unknown>} b - The other.
   * @returns {boolean} Whether they show the same port.
   */
  isSameConfig(a, b) {
    return a.port === b.port;
  }

  /**
   * Asked for again with another page, the pin goes there.
   * @param {Record<string, unknown>} existing - The pin's config.
   * @param {Record<string, unknown>} requested - The config asked for.
   * @returns {Record<string, unknown>|null} The config to store, or null.
   */
  revisit(existing, requested) {
    if (typeof requested.path !== 'string' || typeof existing.port !== 'number') return null;
    const path = normalizePage(existing.port, requested.path);
    return path === existing.path ? null : { ...existing, path };
  }

  /**
   * @param {Record<string, unknown>} config - The pin's config.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's words.
   */
  describe(config) {
    const cfg = normalizePreviewConfig(config);
    if (!cfg) return { title: t('Web preview') };
    const title = `:${cfg.port}`;
    return cfg.path === '/' ? { title } : { title, subtitle: cfg.path };
  }

  /**
   * The server stops forwarding to the port. The app listening on it is left
   * running: it is the task that started it, which the Tasks pin stops, and a
   * preview may be one of several ways in to it.
   * @param {Record<string, unknown>} config - The pin's config.
   * @returns {Promise<void>} Resolves when closed.
   */
  async willRemove(config) {
    const cfg = normalizePreviewConfig(config);
    if (!cfg) return;
    try {
      await previewClose(cfg.port);
    } catch {
      // Gone already, or the server is: nothing is forwarded either way.
    }
  }

  /**
   * @param {HTMLElement} container - The body.
   * @param {import('juggler/pinboard-item-type').PinContext} ctx - The pin's context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, ctx) {
    const view = new PreviewView(container, ctx);
    return {
      teardown: () => view.dispose(),
      focus: () => view.focus(),
      getActions: () => view.actions(),
    };
  }
}
