//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   https://juggler.studio
//
//   This program is free software: you can redistribute it and/or modify it under the terms of
//   the GNU Affero General Public License as published by the Free Software Foundation, either
//   version 3 of the License, or (at your option) any later version. This program is distributed
//   in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
//   warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE file or
//   <https://www.gnu.org/licenses/agpl-3.0.html> for full terms.

import JugglerElement from './juggler-element.js';
import { markPopupOpen } from '../utils/popup-manager.js';
import { fadeOutScrims } from '../utils/modal-scrim.js';
import { trapFocus } from '../utils/dialog-a11y.js';
import * as settingsApi from '../services/settings-api.js';
import { getGlobalSettings, onGlobalSettings, offGlobalSettings } from '../services/prefs.js';
import { registerSettingsOpener } from '../services/settings-launcher.js';
import { settingsAreMachines, machineSettingsInfo } from '../services/settings-endpoint.js';
import { showAlert } from './modal-dialog.js';
import providersCache from '../services/providers-cache.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import { t, markUntranslated, markForTranslation, htmlSlots, withHtml } from '../../sdk/lib/i18n.js';

/**
 * Longest the first load will wait for the server's provider list to settle
 * before rendering whatever the REST snapshot held. The server's first refresh
 * normally lands within a second or so of the port opening, so this ceiling is
 * only reached when the settled push never arrives at all (e.g. a dead
 * WebSocket), where rendering the empty snapshot is the old behaviour anyway.
 */
const PROVIDERS_READY_TIMEOUT_MS = 5000;

/**
 * The tabs the sessions page's Settings has, in strip order: the parts of
 * Settings that are this computer's and need no session — the UI language, the
 * theme, the proxy (the page itself shows LAN access and tunnels), where new
 * projects keep their state, updates, and the keyboard shortcuts with what
 * Escape does. Everything else — providers, models, extensions, commands,
 * skills, MCP and ACP, logs — is a session's, and found in a project's
 * Settings.
 */
const MACHINE_TABS = ['language', 'appearance', 'connectivity', 'project-files', 'updates', 'shortcuts'];

/**
 * Every tab of a session's Settings, in strip order: the id `openSettings`
 * takes and the strip's label. The strip is drawn from this, so anything that
 * names a tab — the help guide's links among them — can check the name here.
 * @type {ReadonlyArray<{id: string, label: string}>}
 */
export const SETTINGS_TABS = Object.freeze([
  { id: 'language', label: markForTranslation('Language') },
  { id: 'providers', label: markForTranslation('Providers') },
  { id: 'models', label: markForTranslation('Models') },
  { id: 'conversations', label: markForTranslation('Conversations') },
  { id: 'sub-agents', label: markForTranslation('Sub-agents') },
  { id: 'connectivity', label: markForTranslation('Connectivity') },
  { id: 'web-search', label: markForTranslation('Web search') },
  { id: 'extensions', label: markForTranslation('Extensions') },
  { id: 'commands', label: markForTranslation('Slash commands') },
  { id: 'skills', label: markForTranslation('Skills') },
  { id: 'mcp', label: markForTranslation('MCP servers') },
  { id: 'acp', label: markForTranslation('ACP agents') },
  { id: 'appearance', label: markForTranslation('Appearance') },
  { id: 'notifications', label: markForTranslation('Notifications') },
  { id: 'shortcuts', label: markForTranslation('Keyboard shortcuts') },
  { id: 'project-files', label: markForTranslation('Project files') },
  { id: 'logs', label: markForTranslation('Logs') },
  { id: 'updates', label: markForTranslation('Updates') },
]);

/**
 * One tab's button in the strip. Language comes first and is marked by its
 * icon: whoever needs it may not read the language the rest are in.
 * @param {{id: string, label: string}} tab
 * @returns {string} Its markup.
 */
function stripButton({ id, label }) {
  const text = escapeHtml(t(label));
  if (id === 'language') {
    return `<button class="settings-tab settings-tab-language" data-tab="language"><span class="icon-language" aria-hidden="true"></span><span>${text}</span></button>`;
  }
  return `<button class="settings-tab${id === 'providers' ? ' is-active' : ''}" data-tab="${id}">${text}</button>`;
}

/**
 * The shared payload the shell's loadConfig() fans out to every tab.
 * @typedef {object} LoadedSettings
 * @property {object} config - The /api/config result.
 * @property {any[]} providers - The sorted /api/providers list.
 * @property {import('../services/settings-api.js').DefaultModelChoice} defaultModel - The /api/default-model result.
 * @property {import('../services/settings-api.js').ModelChoice|null} [cheapModel] - The /api/cheap-model result.
 * @property {import('../services/settings-api.js').ModelChoice|null} [decisionModel] - The /api/decision-model result.
 * @property {import('../services/settings-api.js').ModelChoice|null} [enrichModel] - The /api/enrich-model result.
 * @property {object} connectivity - The /api/connectivity result.
 */

/**
 * The interface each settings tab implements. Every method but dispose() is
 * optional; the shell dispatches through the tab registry generically, so a tab
 * only implements what it needs. dispose() is required so that a tab holding
 * nothing outside its own section has to say so, rather than leave it unasked.
 * DOM queries are scoped to the tab's own `#tab-<name>` section.
 * @typedef {object} SettingsTabController
 * @property {() => void} [render] - Build static DOM / wire persistent listeners (called once, from the shell's render()).
 * @property {(data: LoadedSettings, renderFields: boolean) => void} [onConfigLoaded] - Receive the shared loadConfig() payload.
 * @property {() => void} [show] - Tab became visible: fetch own data / arm pollers.
 * @property {() => void} [hide] - Tab hidden: stop pollers.
 * @property {() => void} [close] - Panel closed: stop pollers, drop transient state (a draft the user is writing stays).
 * @property {() => void} [connect] - Element connected: take global/ws listeners. Idempotent, since a
 *   tab may take them at construction or render.
 * @property {() => void} dispose - Element disconnected: release everything held outside the
 *   tab's own section — global/ws listeners, pollers, popups drawn into <body>. The next
 *   connect() takes the listeners again.
 * @property {(settings: any) => void} [onSettingsChanged] - The global settings document changed (here or in another window): adopt the sections this tab owns.
 */

/**
 * SettingsPanel - Configuration panel
 *
 * A thin shell around a registry of per-tab controllers (one module each under
 * `settings/`). The shell owns the tab chrome, tab switching, first-load gating,
 * and the shared config fetch; each tab owns its own DOM, state, and pollers.
 *
 * The shell is drawn once, on first connect, because what the tabs draw into it
 * is drawn once too: the data-driven fields come from the first config load and
 * nothing redraws them. A panel moved or put back keeps its DOM and takes its
 * listeners — its own, and each tab's through `connect()` — again.
 *
 * On the machine server's sessions page, which has no session
 * (services/settings-endpoint.js), the panel is the computer's Settings: the
 * tabs in MACHINE_TABS alone, saved through the machine server, with none of
 * the shared config load a session's tabs are drawn from.
 */
class SettingsPanel extends JugglerElement {
  constructor() {
    super();
    /** @type {boolean} @private - The sessions page's Settings (MACHINE_TABS), not a session's. */
    this._machine = settingsAreMachines();
    /** @type {string} @private */
    this.currentTab = this._machine ? 'appearance' : 'providers';
    /** @type {(() => void)|null} @private */
    this._releasePopupOpen = null;
    /** @type {boolean} @private */
    this._hasLoadedOnce = false;
    /** @type {boolean} @private - Whether the shell has been drawn (see the class doc). */
    this._rendered = false;
    /** @type {HTMLElement|null} @private - The horizontally-scrollable tab strip; watched to drive its edge-fade affordance. */
    this._tabScrollEl = null;
    /**
     * Adoption of the global settings document, from the prefs store. A machine
     * runs one server per open project and they all share settings.json, so a
     * change made in another window — or by another project's server — has to
     * reach the controls here. Every tab is constructed and live whether or not it
     * is the visible one, so the document goes to all of them; each decides what
     * to write and what to leave under the user's hands.
     *
     * ProvidersTab implements nothing here on purpose: the settings it cares
     * about (hidden models, per-model limits) reach it pre-folded into the
     * provider catalogue, and its model rows keep their state in a closure, so the
     * only way to refresh them is to rebuild the fields — which would close every
     * open model list, clear its filter, and empty an API-key field mid-typing.
     * That change arrives through providers-update instead.
     * @type {(settings: any) => void} @private
     */
    this._onSettingsChanged = (settings) => {
      this._dispatchSettings(settings || {});
    };

    // The tab registry: one controller per tab (Extensions gets none — its
    // section just hosts <plugin-catalog>). switchTab / loadConfig / close /
    // connect and disconnect dispatch through this generically. Which tabs
    // there are is the entry point's (settings-panel.js for a session's page,
    // machine-settings-panel.js for the sessions page; see provideSettingsTabs).
    const factory = tabFactories[this._machine ? 'machine' : 'session'];
    if (!factory) throw new Error(`no settings tabs provided for a ${this._machine ? 'machine' : 'session'} page`);
    const built = factory(this);
    /** @type {import('./settings/connectivity-tab.js').ConnectivityTab} @private */
    this._connectivityTab = built.connectivityTab;
    /** @type {import('./settings/providers-tab.js').ProvidersTab|null} @private */
    this._providersTab = built.providersTab ?? null;
    /** @type {import('./settings/models-tab.js').ModelsTab|null} @private */
    this._modelsTab = built.modelsTab ?? null;
    /** @type {Record<string, SettingsTabController>} @private */
    this._tabs = built.tabs;
  }

  connectedCallback() {
    if (!this._rendered) {
      this._rendered = true;
      this.render();
      this.setupListeners();
    }
    this._followTabStrip();

    // Each tab removes its own global/ws listeners and stops its pollers on the
    // way out, and takes the listeners again on the way back in.
    const tabs = Object.values(this._tabs);
    for (const tab of tabs) {
      if (tab.connect) tab.connect();
    }
    this.addCleanup(() => {
      for (const tab of tabs) tab.dispose();
    });
    this.addCleanup(() => {
      this._releasePopupOpen?.();
      this._releasePopupOpen = null;
    });

    // The settings document comes from the prefs store, which reads it once for
    // the page and keeps it current: the panel neither fetches it nor watches the
    // socket for it. A tab cannot tell — and has no reason to care — whether a
    // document arrived because this window asked or because another window changed
    // it, so both arrive by the same call.
    onGlobalSettings(this._onSettingsChanged);
    this.addCleanup(() => offGlobalSettings(this._onSettingsChanged));
    void getGlobalSettings().then(this._onSettingsChanged);
  }

  /**
   * Hand one settings document to every tab that reads one.
   * @param {any} settings - The whole document.
   * @private
   */
  _dispatchSettings(settings) {
    for (const tab of Object.values(this._tabs)) {
      if (tab.onSettingsChanged) tab.onSettingsChanged(settings);
    }
  }

  /**
   * Render the settings panel
   * @private
   */
  render() {
    const isMac = !!navigator.platform && /mac|iphone|ipad/i.test(navigator.platform);
    const credentials = { path: '<code id="credentials-path">~/.juggler/credentials.json</code>' };
    // Parsed into an inert template and pruned there before it goes in: a
    // custom element in a session's tab (the Extensions tab's <plugin-catalog>)
    // that is connected even for a moment starts that session's reads.
    const tabStripHtml = SETTINGS_TABS.map(stripButton).join('');
    const shell = document.createElement('template');
    shell.innerHTML = `
            <modal-backdrop class="settings-backdrop" id="settings-backdrop"></modal-backdrop>
            <modal-panel class="settings-container" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('Settings'))}">
                <button class="btn btn-icon btn-icon-lg btn-ghost settings-close" id="settings-close" title="${escapeHtml(t('Close'))}" aria-label="${escapeHtml(t('Close'))}"><span class="icon-close"></span></button>
                <nav class="settings-tabs">
                    <div class="settings-tabs-scroll">
                        ${tabStripHtml}
                    </div>
                </nav>

                <div class="settings-loading" id="settings-loading">
                    <juggler-spinner style="--spinner-size: 2.5rem"></juggler-spinner>
                    <div class="settings-loading-text">${escapeHtml(t('Loading settings...'))}</div>
                </div>

                <main class="settings-content">
                    <section class="settings-tab-content is-active" id="tab-providers">
                        <p class="settings-description">
                            ${withHtml(t('Provider keys are stored in {path}.', htmlSlots(credentials)), credentials)}
                        </p>

                        <div class="settings-form" id="provider-form">
                            <div id="provider-fields-container"></div>
                        </div>
                    </section>

                    <section class="settings-tab-content" id="tab-models">
                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Default model'))}</div>
                        <div class="settings-form" id="default-model-form">
                            <div class="settings-card">
                                <div id="default-model-field-container"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Cheap model'))}</div>
                        <p class="settings-description">
                            ${escapeHtml(t('A small, fast model for background jobs, such as naming conversations and suggesting prompts (switched on the Conversations tab). Extensions can use it too. Never used for your conversations.'))}
                        </p>
                        <div class="settings-form" id="cheap-model-form">
                            <div class="settings-card">
                                <div id="cheap-model-field-container"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Decision model'))}</div>
                        <p class="settings-description">
                            ${escapeHtml(t('A model that answers yes/no and multiple-choice questions with probabilities instead of writing text. Auto-approve uses it to judge tool calls. Add one in Providers; without one, the cheap model does the job.'))}
                        </p>
                        <div class="settings-form" id="decision-model-form">
                            <div class="settings-card">
                                <div id="decision-model-field-container"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Enrich model'))}</div>
                        <p class="settings-description">
                            ${escapeHtml(t('The model the composer\'s Enrich button uses to rewrite your prompt before you send it. Automatic uses your default model.'))}
                        </p>
                        <div class="settings-form" id="enrich-model-form">
                            <div class="settings-card">
                                <div id="enrich-model-field-container"></div>
                            </div>
                        </div>
                    </section>

                    <section class="settings-tab-content" id="tab-conversations">
                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('New conversation defaults'))}</div>
                        <p class="settings-description">${escapeHtml(t('These apply to this project only.'))}</p>
                        <div class="settings-form" id="new-conversation-defaults-form">
                            <div class="settings-card">
                                <div id="new-conversation-defaults-fields"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Naming and suggestions'))}</div>
                        <p class="settings-description">${escapeHtml(t('These run on the cheap model, set on the Models tab.'))}</p>
                        <div class="settings-form" id="naming-suggestions-form">
                            <div class="settings-card">
                                <div id="auto-name-form"></div>
                                <div id="reply-suggestions-field-container"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Context'))}</div>
                        <div class="settings-form" id="context-settings-form"></div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Conversation tabs'))}</div>
                        <div class="settings-form" id="tab-behaviour-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-sub-agents">
                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Models for delegated work'))}</div>
                        <p class="settings-description">
                            ${escapeHtml(t('When the agent starts a thread or opens a conversation, it can ask for one of these instead of its own model.'))}
                        </p>
                        <div class="settings-form" id="agent-models-form">
                            <div class="settings-card">
                                <div id="agent-model-choice-container"></div>
                                <div id="standard-model-field-container"></div>
                                <div id="advanced-model-field-container"></div>
                            </div>
                        </div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Conversations the agent opens'))}</div>
                        <div class="settings-form" id="agent-conversations-form"></div>

                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Sub-agent limits'))}</div>
                        <div class="settings-form" id="subagent-limits-form"></div>
                    </section>

                     <section class="settings-tab-content" id="tab-extensions">
                          <plugin-catalog></plugin-catalog>
                     </section>

                      <section class="settings-tab-content settings-tab-fill" id="tab-commands">
                          <div class="command-page" id="commands-tab-root"></div>
                      </section>

                      <section class="settings-tab-content skills-tab-section" id="tab-skills">
                          <p class="settings-description">
                              ${escapeHtml(t('Discover and install Agent Skills from external registries, or manage the ones you have. Installing downloads and writes files — it never runs anything; a skill\'s scripts run later only under normal approval.'))}
                          </p>
                          <div class="skills-tab" id="skills-tab-root"></div>
                      </section>

                    <section class="settings-tab-content" id="tab-mcp">
                        <p class="settings-description">
                            ${escapeHtml(t('Connect external tools via the Model Context Protocol. Servers run as local subprocesses; their tools appear to the assistant with approval.'))}
                        </p>
                        <div class="settings-form" id="mcp-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-acp">
                        <p class="settings-description">
                            ${escapeHtml(t('Drive external agents that speak the Agent Client Protocol (e.g. Gemini CLI, Zed agents). Each runs as a local subprocess and appears as a model in the picker under the ACP provider. The agent runs its own tool loop.'))}
                        </p>
                        <div class="settings-form" id="acp-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-connectivity">
                        <div class="settings-form settings-connectivity-form" id="connectivity-form">
                        </div>
                        <div class="settings-section-heading caps-label-lg">${escapeHtml(t('Proxy Settings'))}</div>
                        <div class="settings-form" id="proxy-form"></div>
                        <div class="settings-form settings-form-headed" id="stream-idle-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-web-search">
                        <p class="settings-description">
                            ${escapeHtml(t('The services the agent searches the web with. It tries the ones switched on, top first, and moves to the next when one is not set up or is refusing this connection. Keys are set on each service\'s page in Extensions.'))}
                        </p>
                        <div class="settings-form" id="web-search-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-language">
                        <div class="settings-form" id="language-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-appearance">
                        <div class="settings-form" id="appearance-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-notifications">
                        <div class="settings-form" id="notifications-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-shortcuts">
                        <p class="settings-description">
                            ${escapeHtml(t('Keyboard shortcuts for common actions. Modifier keys are shown for {platform, select, mac {macOS} other {this platform}}.', { platform: isMac ? 'mac' : 'other' }))}
                        </p>
                        <div class="settings-form" id="shortcuts-form"></div>
                    </section>

                    <section class="settings-tab-content" id="tab-project-files">
                        <p class="settings-description">
                            ${escapeHtml(t('Where Juggler keeps each project’s own files. A change applies the next time a project is opened.'))}
                        </p>
                        <div class="settings-form" id="project-files-form"></div>
                    </section>

                    <section class="settings-tab-content settings-tab-fill" id="tab-logs">
                        <p class="settings-description">
                            ${escapeHtml(t('Logs for the current session. Pick a file to view it live — it updates as the app writes to it. To report a bug, reveal the file and zip its folder.'))}
                        </p>
                        <div class="settings-form settings-logs-form" id="logs-form">
                            <div class="logs-empty" id="logs-empty">${escapeHtml(t('No log files yet.'))}</div>
                            <div class="logs-controls" id="logs-controls" hidden>
                                <label class="logs-picker-label" for="logs-picker">${escapeHtml(t('Log file'))}</label>
                                <select class="logs-picker field-input field-input-sm" id="logs-picker"></select>
                            </div>
                            <div class="logs-filepath" id="logs-filepath"></div>
                            <pre class="logs-viewer surface-well" id="logs-viewer" tabindex="0" hidden></pre>
                        </div>
                    </section>

                    <section class="settings-tab-content" id="tab-updates">
                        <p class="settings-description">
                            ${escapeHtml(t('Control whether Juggler checks for and downloads new versions, and check for one now. A check sends this build\'s version, OS and architecture, and the package manager that installed it, if any.'))}
                        </p>
                        <div class="settings-form" id="updates-form"></div>
                    </section>
                </main>
            </modal-panel>
        `;
    if (this._machine) this._pruneToMachineTabs(shell.content);
    this.replaceChildren(shell.content);
    // Let each tab build its static DOM / wire its persistent listeners. The
    // eager tabs (Appearance, Notifications, Shortcuts, Info cards) render here
    // with no server fetch (per-window prefs / the shortcut manager); the Logs
    // tab wires its persistent picker listener. Data-driven tabs render later
    // from loadConfig() / show().
    for (const tab of Object.values(this._tabs)) {
      if (tab.render) tab.render();
    }
  }

  /**
   * Take the sessions page's Settings down to MACHINE_TABS: every other tab's
   * button and section go, the first tab shown is `currentTab`, and a line
   * above the tabs says whose settings these are — this computer's, which
   * matters most when the page shows another computer's server framed.
   * @param {DocumentFragment} shell - The shell as parsed, not yet in the panel.
   * @private
   */
  _pruneToMachineTabs(shell) {
    for (const el of shell.querySelectorAll('.settings-tab, .settings-tab-content')) {
      const node = /** @type {HTMLElement} */ (el);
      const tab = node.dataset.tab || node.id.replace(/^tab-/, '');
      if (!MACHINE_TABS.includes(tab)) {
        node.remove();
        continue;
      }
      node.classList.toggle('is-active', tab === this.currentTab);
    }
    const { framed } = machineSettingsInfo();
    const note = document.createElement('p');
    note.className = 'settings-description';
    note.id = 'settings-scope-note';
    note.textContent = framed
      ? t('These are this computer’s settings, not {host}’s. Providers, models and the rest are in a project’s Settings.', { host: framed })
      : t('These are this computer’s settings. Providers, models and the rest are in a project’s Settings.');
    shell.querySelector('.settings-content')?.prepend(note);
  }

  /**
   * Wire the shell's own controls. They are children drawn once with it, so the
   * listeners go with them and are bound once.
   * @private
   */
  setupListeners() {
    // Close button
    const closeButton = this.querySelector('#settings-close');
    if (closeButton) {
      closeButton.addEventListener('click', () => this.close());
    }

    // Close on backdrop click
    const backdrop = this.querySelector('#settings-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', () => this.close());
    }

    // Tab switching
    const tabButtons = this.querySelectorAll('.settings-tab');
    tabButtons.forEach(button => {
      button.addEventListener('click', () => {
        const tab = /** @type {HTMLElement} */ (button).dataset.tab;
        this.switchTab(tab);
      });
    });

    this._tabScrollEl = /** @type {HTMLElement|null} */ (this.querySelector('.settings-tabs-scroll'));
  }

  /**
   * Drive the tab strip's edge-fade affordance from its actual scroll state,
   * so a left/right fade appears only when there really are tabs hidden past
   * that edge (see .settings-tabs-scroll in components/settings.css). The
   * ResizeObserver recomputes when the panel is first shown (0→real width) or
   * the viewport changes; the scroll listener handles swiping and
   * scrollIntoView jumps. Taken on every connect, released on disconnect.
   * @private
   */
  _followTabStrip() {
    const tabScroll = this._tabScrollEl;
    if (!tabScroll) return;
    this.on(tabScroll, 'scroll', () => this._updateTabOverflow(), { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      const resizeObserver = new ResizeObserver(() => this._updateTabOverflow());
      resizeObserver.observe(tabScroll);
      this.addCleanup(() => resizeObserver.disconnect());
    }
    this._updateTabOverflow();
  }

  /**
   * Toggle the tab strip's start/end edge fades to match what's scrolled out of
   * view, so hidden tabs past an edge are always signalled. Driven by the
   * strip's own scroll/resize events, never from a render path.
   * @private
   */
  _updateTabOverflow() {
    const el = this._tabScrollEl;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    el.classList.toggle('overflow-start', el.scrollLeft > 1);
    el.classList.toggle('overflow-end', el.scrollLeft < maxScroll - 1);
  }

  /**
   * Switch to a different tab. Toggles the button/section active classes, then
   * hands off pollers by hiding the previous tab and showing the new one — each
   * tab arms/disarms its own poll in show()/hide().
   * @param {string|undefined} tabName - The tab to switch to
   * @private
   */
  switchTab(tabName) {
    if (!tabName) return;

    // Back-compat: the Extensions tab was historically the "context-items" tab
    // (it hosts <plugin-catalog>), and the Models tab's rows were on a tab
    // called "default-model" and then "defaults". Accept the old ids so any
    // saved/deep-linked caller still lands on the right tab.
    if (tabName === 'context-items') tabName = 'extensions';
    if (tabName === 'default-model' || tabName === 'defaults') tabName = 'models';

    const prevTab = this.currentTab;
    this.currentTab = tabName;

    // Update tab buttons
    const tabButtons = this.querySelectorAll('.settings-tab');
    tabButtons.forEach(button => {
      const htmlButton = /** @type {HTMLElement} */ (button);
      if (htmlButton.dataset.tab === tabName) {
        button.classList.add('is-active');
        // Bring an off-screen tab into the horizontally-scrollable strip (the
        // strip swipes on narrow screens). Guarded for jsdom, where
        // scrollIntoView is absent.
        htmlButton.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
      } else {
        button.classList.remove('is-active');
      }
    });

    // Update tab content
    const tabContents = this.querySelectorAll('.settings-tab-content');
    tabContents.forEach(content => {
      if (content.id === `tab-${tabName}`) {
        content.classList.add('is-active');
      } else {
        content.classList.remove('is-active');
      }
    });

    // Per-tab background pollers move with visibility: stop the tab we're leaving,
    // then show the one being revealed. Each tab's show()/hide() owns its own
    // poll, so nothing polls while its tab is hidden. Connectivity self-gates its
    // show() on having been loaded (the shared config fetch); the Logs/MCP/ACP
    // tabs fetch their own data, so they work even when opened directly.
    if (prevTab && this._tabs[prevTab]) this._tabs[prevTab].hide?.();
    this._tabs[tabName]?.show?.();
  }

  /**
   * Open the settings panel
   * @param {string} [tab] - Optional tab to switch to on open
   * @param {import('../services/settings-launcher.js').OpenSettingsOptions} [options] - Optional target to reveal inside the tab
   */
  async open(tab, options = {}) {
    const isFirstLoad = !this._hasLoadedOnce;
    const wasOpen = this.classList.contains('is-open');

    // Show panel - only show loading state on first load
    this.classList.add('is-open');
    if (isFirstLoad) {
      this.classList.remove('loaded');
    }

    // Escape and the browser/mobile Back button dismiss via popup-manager, and
    // the open panel holds Tab; one release ends both.
    if (!this._releasePopupOpen) {
      const releasePopup = markPopupOpen(() => this.close());
      const releaseTrap = trapFocus(this);
      this._releasePopupOpen = () => { releasePopup(); releaseTrap(); };
    }

    // Switch to specified tab if provided (before loading so tab is ready).
    // Reopened on the tab it was left on, that tab is shown again: close()
    // stopped its poll. Already open, it is polling, and a second show()
    // would arm a second poll.
    if (tab) {
      this.switchTab(tab);
    } else if (!wasOpen) {
      this._tabs[this.currentTab]?.show?.();
    }

    if (options.capability) {
      this._revealCapability(options.capability);
    }

    if (options.newCommand) {
      this._revealNewCommand(options.newCommand.name);
    }

    if (options.mcpServer) {
      this._revealMcpServer(options.mcpServer);
    }

    if (options.conversationLog) {
      this._revealConversationLog(options.conversationLog);
    }

    if (options.model) {
      this._revealModel(options.model);
    }

    if (options.pairingPassword) {
      /** @type {any} */ (this._tabs.connectivity)?.revealPairingPassword?.();
    }

    // Load config (only fetches from API on first load). The first-load latch is
    // set only when the load actually succeeded: a failed load leaves the panel
    // with nothing rendered, so latching it would make that emptiness permanent
    // for the life of the window. Reveal the content pane either way, so a
    // failure leaves a dismissable panel rather than an endless spinner.
    if (isFirstLoad) {
      const loaded = await this.loadConfig();
      this._hasLoadedOnce = loaded;
      this.classList.add('loaded');
    }
  }

  /**
   * Deep-link into the Extensions tab's catalog: select one capability's entry.
   * The catalog fetches its own data, so the target is handed over and applied
   * by the component once it is ready — this open() must not wait on it.
   * @param {{itemType: string, id: string}} capability - Capability type + registry id
   * @private
   */
  _revealCapability(capability) {
    const catalog = /** @type {any} */ (this.querySelector('plugin-catalog'));
    Promise.resolve(catalog?.revealCapability?.(capability.itemType, capability.id))
      .catch((error) => console.error('Failed to reveal capability in the extensions catalog:', error));
  }

  /**
   * Deep-link into the Slash commands tab: open a new command's draft. The tab
   * reads its own lists, so it is handed the name and applies it once they land.
   * @param {string} [name] - Name to pre-fill
   * @private
   */
  _revealNewCommand(name) {
    Promise.resolve(/** @type {any} */ (this._tabs.commands)?.revealNewCommand?.(name))
      .catch((error) => console.error('Failed to open a new command in settings:', error));
  }

  /**
   * Deep-link into the MCP tab: open one server's edit form. The tab fetches its
   * own config, so like the catalog it is handed the target and applies it when
   * that fetch lands — open() must not wait on it.
   * @param {string} name - MCP server name
   * @private
   */
  _revealMcpServer(name) {
    Promise.resolve(/** @type {any} */ (this._tabs.mcp)?.revealEntry?.(name))
      .catch((error) => console.error('Failed to reveal the MCP server in settings:', error));
  }

  /**
   * Deep-link into the Logs tab: select one conversation's log. Like the two
   * above, the tab fetches its own list, so it is handed the id and applies it
   * once that lands. A conversation with no log file yet simply leaves the tab
   * on its default selection.
   * @param {string} conversationId - Conversation whose log to show
   * @private
   */
  _revealConversationLog(conversationId) {
    Promise.resolve(/** @type {any} */ (this._tabs.logs)?.revealEntry?.(conversationId))
      .catch((error) => console.error('Failed to reveal the conversation log in settings:', error));
  }

  /**
   * Deep-link into the Providers tab: open one model's row and focus its Context
   * window field — where a window Juggler had to assume gets corrected. The tab
   * draws its fields once the panel's config load lands, so like the others it
   * is handed the target and applies it when that happens.
   * @param {{provider: string, id: string}} model - Provider name and model id
   * @private
   */
  _revealModel(model) {
    Promise.resolve(/** @type {any} */ (this._tabs.providers)?.revealModel?.(model.provider, model.id))
      .catch((error) => console.error('Failed to reveal the model in provider settings:', error));
  }

  /**
   * Close the settings panel
   */
  close() {
    fadeOutScrims(this);
    this.classList.remove('is-open');
    if (this._releasePopupOpen) {
      this._releasePopupOpen();
      this._releasePopupOpen = null;
    }

    // Stop each tab's poll and drop its open log/error, so a reopen starts fresh.
    for (const tab of Object.values(this._tabs)) {
      if (tab.close) tab.close();
    }

    // Clear any unsaved secret input fields (API keys) and update buttons.
    // .settings-value-input marks NON-secret persisted values (gateway base URL,
    // custom headers, Ollama host, Claude Code path, stream idle timeout): those
    // must stay visible across a panel close/reopen, since open() only re-fetches
    // and re-renders on first load — blanking them here would leave them empty
    // forever and make a saved value look lost. The command editor's fields and
    // the MCP/ACP add/edit form's (.mcp-input) are drafts their tabs keep across
    // a close, so they stay too.
    const inputs = this.querySelectorAll('input[type="text"]:not(.settings-value-input, .command-editor-input, .mcp-input)');
    inputs.forEach(input => {
      /** @type {HTMLInputElement} */ (input).value = '';
    });
    this._providersTab?.updateAllButtons();
  }

  /**
   * Resolve the provider list to render from the /api/providers payload.
   *
   * That endpoint serves a cache the server fills asynchronously *after* it
   * starts listening, so for the first moments of a launch it answers 200 with
   * an empty list and `ready: false`. An empty list is otherwise
   * indistinguishable from a genuine "no providers configured", and rendering it
   * leaves the panel blank for as long as it stays open — so an unsettled empty
   * snapshot waits for the settled providers-update instead (providersCache
   * mirrors that push and resolves immediately once it has arrived).
   *
   * A non-empty list is a real answer whatever the flag says, which also keeps
   * servers and test fixtures that never send `ready` on the fast path.
   * @param {any} payload - The decoded /api/providers response.
   * @returns {Promise<any[]>} The provider list to render.
   * @private
   */
  async _settledProviders(payload) {
    const list = payload?.providers || [];
    if (payload?.ready === true || list.length > 0) return list;

    /** @type {ReturnType<typeof setTimeout>|null} */
    let timer = null;
    try {
      const settled = await Promise.race([
        providersCache.waitForReady(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), PROVIDERS_READY_TIMEOUT_MS);
        }),
      ]);
      return settled || list;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Load current configuration from backend and fan it out to every tab.
   * @param {boolean} [renderFields=true] - Whether to render form fields (false when just updating status)
   * @returns {Promise<boolean>} True if the load succeeded; false if it failed and should be retried.
   * @private
   */
  async loadConfig(renderFields = true) {
    // The sessions page's tabs read only the settings document, which reaches
    // them through onSettingsChanged.
    if (this._machine || !this._modelsTab) return true;
    try {
      // Load config, providers, the default model, and connectivity state.
      // Config and providers are required — a failure aborts the whole load;
      // the other three fall back to the tab's current value, so a blip leaves
      // the already-rendered picker alone rather than blanking it.
      const held = this._modelsTab.currentModelChoices();
      const [config, providersData, defaultModel, cheapModel, decisionModel, enrichModel, connectivity] = await Promise.all([
        // Both prefixes reach only the console: the catch below shows its own message.
        settingsApi.getConfig({ errorPrefix: markUntranslated("Couldn't load config") }),
        settingsApi.getProviders({ errorPrefix: markUntranslated('Failed to load providers') }),
        settingsApi.getDefaultModel({ fallback: held.defaultModel }),
        settingsApi.getCheapModel({ fallback: held.cheapModel }),
        settingsApi.getDecisionModel({ fallback: held.decisionModel }),
        settingsApi.getEnrichModel({ fallback: held.enrichModel }),
        settingsApi.getConnectivity({ fallback: this._connectivityTab.currentConnectivity() }),
      ]);

      // Show the platform-correct credentials location (XDG on Linux,
      // ~/.juggler on macOS/Windows) rather than the hardcoded literal.
      const credsPathEl = this.querySelector('#credentials-path');
      if (credsPathEl && config.configDir) {
        // i18n-ignore: a file path
        credsPathEl.textContent = `${config.configDir}/credentials.json`;
      }

      // Copied before sorting: an unsettled snapshot resolves to providersCache's
      // own array, which is shared with every other reader of the push.
      const providers = [...await this._settledProviders(providersData)].sort(
        (/** @type {any} */ a, /** @type {any} */ b) => a.displayName.localeCompare(b.displayName)
      );

      /** @type {LoadedSettings} */
      const data = { config, providers, defaultModel, cheapModel, decisionModel, enrichModel, connectivity };
      for (const tab of Object.values(this._tabs)) {
        if (tab.onConfigLoaded) tab.onConfigLoaded(data, renderFields);
      }
      return true;
    } catch (error) {
      console.error('Failed to load config:', error);
      await showAlert(t('Couldn\'t load configuration'), t('Error'));
      return false;
    }
  }

}

/**
 * A page's settings tabs, as its entry point builds them for a panel: every
 * tab's controller by id, and the three the shell itself reaches into.
 * @typedef {object} SettingsTabs
 * @property {Record<string, SettingsTabController>} tabs - Every tab, by id.
 * @property {import('./settings/connectivity-tab.js').ConnectivityTab} connectivityTab - The Connectivity tab.
 * @property {import('./settings/providers-tab.js').ProvidersTab} [providersTab] - The Providers tab, on a session's page.
 * @property {import('./settings/models-tab.js').ModelsTab} [modelsTab] - The Models tab, on a session's page.
 */

/**
 * The tabs each kind of page's panel is built with, as its entry point
 * provides them.
 * @type {{session?: (panel: HTMLElement) => SettingsTabs, machine?: (panel: HTMLElement) => SettingsTabs}}
 */
const tabFactories = {};

/**
 * Present the settings panel, creating it on first use.
 * @param {string} [tab] - Tab id to open on
 * @param {import('../services/settings-launcher.js').OpenSettingsOptions} [options] - What to reveal
 * @returns {void}
 */
function presentSettings(tab, options) {
  let panel = document.querySelector('settings-panel');
  if (!panel) {
    panel = document.createElement('settings-panel');
    document.body.appendChild(panel);
  }
  // @ts-ignore - open method exists on SettingsPanel custom element
  panel.open(tab, options);
}

/**
 * Provide the tabs a kind of page's panel is built with, and make the panel
 * ready to open. An entry point calls this as it loads: settings-panel.js with
 * every tab, for a session's page; machine-settings-panel.js with the tabs
 * that need no session, for the sessions page — whose module graph, unlike the
 * session tabs', needs no import map. The shell imports no tab, so a page
 * loads only the tabs its entry point names.
 * @param {'session'|'machine'} scope - Which kind of page.
 * @param {(panel: HTMLElement) => SettingsTabs} factory - Builds the tabs for one panel.
 * @returns {void}
 */
export function provideSettingsTabs(scope, factory) {
  tabFactories[scope] = factory;
  if (customElements.get('settings-panel')) return;
  customElements.define('settings-panel', SettingsPanel);
  // Everything in-app opens settings through services/settings-launcher.js; the
  // window alias remains for extensions.
  registerSettingsOpener(presentSettings);
  // @ts-ignore - Adding custom property to window
  window.openSettings = presentSettings;
}
