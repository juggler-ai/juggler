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

/**
 * The "MCP servers" and "ACP agents" settings tabs. Both manage the same shape —
 * a scope-keyed map of {command, args, env, enabled} subprocess entries — so they
 * share the generic {@link ConfigTabController} (from config-tab.js) and differ
 * only in a small per-tab spec plus a thin wrapper that owns lifecycle. The MCP
 * wrapper additionally live-refreshes off the `plugin-changed` broadcast while
 * visible; the ACP wrapper auto-enables the ACP provider after a successful save.
 * @module components/settings/subprocess-tabs
 */

import wsService from '../../services/websocket.js';
import providersCache from '../../services/providers-cache.js';
import { setProviderEnabled } from '../../services/settings-api.js';
import {
  mcpListServers,
  mcpGetConfig,
  mcpSetConfig,
  mcpServerControl,
  mcpTrustServer,
  mcpSignIn,
  mcpCompleteSignIn,
  mcpCancelSignIn,
  mcpSignOut,
  mcpGetLog,
  mcpListTools,
  acpListAgents,
  acpGetConfig,
  acpSetConfig,
  acpProbeOptions,
} from '../../services/ops-api.js';
import { ConfigTabController, makeNameValidator } from '../config-tab.js';
import { isMcpExtensionDisabled, MCP_DISABLED_NOTICE } from '../../services/mcp-availability.js';
import { t, markForTranslation, formatList } from '../../../sdk/lib/i18n.js';
import { errorText } from '../../../sdk/lib/error-utils.js';
import { openExternalURL } from '../../../sdk/lib/window-control.js';
import { showAlert, showFormDialog } from '../modal-dialog.js';

/** Polling interval (ms) for refreshing the MCP servers tab while it's open. */
const MCP_POLL_MS = 2000;

/** Polling interval (ms) for refreshing the ACP agents tab while it's open. */
const ACP_POLL_MS = 3000;

/**
 * Format an MCP server's tool count and schema-token cost as a short one-liner,
 * e.g. "3 tools · ~1.2k tokens/request" or "1 tool". The token clause is dropped
 * when the server reports zero schema tokens (e.g. before discovery completes).
 * @param {{toolCount?: number, schemaTokens?: number}} status - A McpServerStatus
 * @returns {string} The formatted "N tools · ~Xk tokens/request" summary.
 */
export function formatMcpTokenCost(status) {
  const n = (status && status.toolCount) || 0;
  const schema = (status && status.schemaTokens) || 0;
  const tokens = schema >= 1000 ? `${(schema / 1000).toFixed(1)}k` : String(schema);
  return schema
    ? t('{count, plural, one {# tool} other {# tools}} · ~{tokens} tokens/request', { count: n, tokens })
    : t('{count, plural, one {# tool} other {# tools}}', { count: n });
}

/**
 * The MCP-only working-state fields the add/edit form carries alongside the
 * generic ones (command/args/url/…). Seeded by {@link mcpSeedFormExtra}.
 * @typedef {object} McpFormState
 * @property {string} [name] - Server name (set by the generic controller)
 * @property {string} [mode] - 'add' | 'edit' (set by the generic controller)
 * @property {string[]|null} toolAllow - Seeded allowlist, or null when none configured
 * @property {string[]} toolDeny - Seeded denylist
 * @property {string} defaultArgsText - Fixed-arguments JSON as edited text
 * @property {boolean} toolsLoaded - Whether the live tool list has been fetched
 * @property {boolean} toolsLoading - Whether a fetch is in flight
 * @property {string[]} toolNames - Discovered raw tool names (once loaded)
 * @property {Record<string, boolean>} toolChecked - Per-tool exposed/hidden state
 * @property {boolean} autoApprove - Whether the server's tool calls are pre-approved
 * @property {{clientId?: string, clientSecret?: string, scopes?: string[]}|null} oauth - The entry's pre-registered sign-in client, carried through unedited
 * @property {'global'|'project'} [scope] - Which mcp.json the entry lives in (set by the generic controller)
 */

/**
 * Whether a tool name is exposed under a {allow, deny} filter, mirroring the
 * Go `ToolFilter.allowsTool` semantics: a non-empty allow list is strict, then
 * deny subtracts. Pure — exported for unit testing.
 * @param {string} name - Raw MCP tool name
 * @param {{allow?: string[]|null, deny?: string[]}} filter - The filter
 * @returns {boolean} True when the tool is exposed
 */
export function mcpToolAllowed(name, filter) {
  const allow = filter && filter.allow;
  const deny = (filter && filter.deny) || [];
  if (Array.isArray(allow) && allow.length && !allow.includes(name)) return false;
  if (deny.includes(name)) return false;
  return true;
}

/**
 * Seed the MCP form's extra working state from a stored server entry. `toolAllow`
 * is null when no allowlist is configured (all tools exposed); `defaultArgsText`
 * is the pretty-printed JSON of the fixed arguments.
 * @param {import('../config-tab.js').SubprocessConfig} cfg - Stored entry (or {} when adding)
 * @returns {McpFormState} Extra working-state fields
 */
export function mcpSeedFormExtra(cfg) {
  const tools = (cfg && cfg.tools) || {};
  const args = (cfg && cfg.defaultArguments) || {};
  return {
    toolAllow: Array.isArray(tools.allow) ? tools.allow.slice() : null,
    toolDeny: Array.isArray(tools.deny) ? tools.deny.slice() : [],
    defaultArgsText: Object.keys(args).length ? JSON.stringify(args, null, 2) : '',
    toolsLoaded: false,
    toolsLoading: false,
    toolNames: [],
    toolChecked: {},
    autoApprove: !!(cfg && cfg.autoApprove),
    oauth: (cfg && /** @type {any} */ (cfg).oauth) || null,
  };
}

/**
 * Build the `{tools, defaultArguments, autoApprove}` keys to persist from the MCP
 * form's working state. When the live tool list was loaded, the checkbox state
 * drives an allowlist (omitted entirely when every tool is checked). When it was
 * never loaded (adding, or server offline), the seeded filter is preserved
 * verbatim so an unreachable server's config is never silently rewritten.
 * `autoApprove` is written for a global entry only: the Go manager ignores it in
 * a project's mcp.json. Throws on malformed fixed-arguments JSON. Pure —
 * exported for unit testing.
 * @param {McpFormState} f - The form working state
 * @returns {{tools?: {allow?: string[], deny?: string[]}, defaultArguments?: object, autoApprove?: true, oauth?: object}} Extra entry keys
 */
export function mcpFormToConfigExtra(f) {
  /** @type {{tools?: {allow?: string[], deny?: string[]}, defaultArguments?: object, autoApprove?: true, oauth?: object}} */
  const out = {};
  if (f.autoApprove && (f.scope || 'global') === 'global') out.autoApprove = true;
  if (f.oauth) out.oauth = f.oauth;

  if (f.toolsLoaded) {
    const checked = (f.toolNames || []).filter((n) => f.toolChecked[n]);
    if (checked.length < (f.toolNames || []).length) {
      out.tools = { allow: checked };
    }
    // Every tool checked ⇒ omit `tools` (expose all).
  } else {
    /** @type {{allow?: string[], deny?: string[]}} */
    const tools = {};
    if (Array.isArray(f.toolAllow)) tools.allow = f.toolAllow;
    if (Array.isArray(f.toolDeny) && f.toolDeny.length) tools.deny = f.toolDeny;
    if (Object.keys(tools).length) out.tools = tools;
  }

  const text = (f.defaultArgsText || '').trim();
  if (text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(t('Fixed arguments must be valid JSON.'));
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(t('Fixed arguments must be a JSON object.'));
    }
    if (Object.keys(parsed).length) out.defaultArguments = parsed;
  }
  return out;
}

/**
 * Render the MCP-only form section: per-tool visibility checkboxes and a
 * fixed-arguments JSON field. Fetches the server's live tool list once (edit of a
 * running server); on add or when offline it shows a hint and leaves the seeded
 * filter untouched. Kept out of the generic controller via the renderFormExtra
 * spec hook. Exported for unit testing.
 * @param {McpFormState} f - Form working state
 * @param {HTMLElement} wrap - Form element to append to
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller (for re-render)
 * @returns {void}
 */
export function renderMcpFormExtra(f, wrap, ctrl) {
  // --- Tools section ---
  const toolsField = document.createElement('div');
  toolsField.className = 'mcp-form-field';
  const toolsLabel = document.createElement('label');
  toolsLabel.className = 'mcp-field-label';
  toolsLabel.textContent = t('Tools');
  toolsField.appendChild(toolsLabel);

  if (f.mode === 'add' || !f.name) {
    toolsField.appendChild(mcpHint(t('Save the server first, then edit it to choose which tools are exposed. New servers expose all tools.')));
  } else if (f.toolsLoaded) {
    const names = f.toolNames || [];
    if (!names.length) {
      toolsField.appendChild(mcpHint(t('No tools discovered yet — the server may be stopped or still connecting. All tools stay exposed until you pick.')));
    } else {
      const enabled = names.filter((n) => f.toolChecked[n]).length;
      const summary = document.createElement('div');
      summary.className = 'mcp-field-hint';
      summary.textContent = t('{enabled} / {total} tools enabled. Unchecked tools are hidden from the model and cannot be called.', { enabled, total: names.length });
      toolsField.appendChild(summary);

      const list = document.createElement('div');
      list.className = 'mcp-tool-filter-list';
      for (const name of names) {
        list.appendChild(mcpToolRow(f, name, ctrl));
      }
      toolsField.appendChild(list);

      // Warn about configured names no longer offered by the server.
      const configured = [...(f.toolAllow || []), ...(f.toolDeny || [])];
      const unknown = configured.filter((n) => !names.includes(n));
      if (unknown.length) {
        toolsField.appendChild(mcpHint(t('Config references tools not offered by this server: {names}. They will be dropped on save.', { names: formatList(unknown) })));
      }
    }
  } else {
    toolsField.appendChild(mcpHint(t('Loading tools…')));
    if (!f.toolsLoading) {
      f.toolsLoading = true;
      mcpListTools({ server: f.name })
        .then((res) => {
          if (ctrl.editing !== f) return; // form closed or switched
          const tools = Array.isArray(res && res.tools) ? res.tools : [];
          f.toolNames = tools.map((tool) => tool.name);
          f.toolChecked = {};
          for (const n of f.toolNames) {
            f.toolChecked[n] = mcpToolAllowed(n, { allow: f.toolAllow, deny: f.toolDeny });
          }
          f.toolsLoaded = true;
          f.toolsLoading = false;
          ctrl.render();
        })
        .catch(() => {
          if (ctrl.editing !== f) return;
          f.toolNames = [];
          f.toolsLoaded = true;
          f.toolsLoading = false;
          ctrl.render();
        });
    }
  }
  wrap.appendChild(toolsField);

  // --- Fixed arguments section ---
  const argsField = document.createElement('div');
  argsField.className = 'mcp-form-field';
  const argsLabel = document.createElement('label');
  argsLabel.className = 'mcp-field-label';
  argsLabel.textContent = t('Fixed arguments');
  argsField.appendChild(argsLabel);
  const ta = document.createElement('textarea');
  ta.className = 'mcp-input field-input field-input-sm mcp-default-args-input';
  ta.rows = 4;
  ta.placeholder = '{\n  "bank_id": "general"\n}'; // i18n-ignore: example JSON
  ta.value = f.defaultArgsText || '';
  ta.addEventListener('input', () => { f.defaultArgsText = ta.value; });
  argsField.appendChild(ta);
  argsField.appendChild(mcpHint(t('A JSON object merged into every call to this server and hidden from the model. The configured value overrides anything the model supplies — use it to fix routing keys.')));
  wrap.appendChild(argsField);

  // --- Pre-approval section ---
  // A project's mcp.json can come with a cloned repository, so the Go manager
  // honours this only from the global file. A project server gets a hint
  // instead of a checkbox that would be saved and never obeyed. While adding,
  // the scope selector (rendered above, in the same form) re-renders the form so
  // this follows it; mcpFormToConfigExtra drops the flag for a project entry
  // at save regardless.
  const scopeSelect = wrap.querySelector('.mcp-scope-input');
  if (scopeSelect && f.mode !== 'edit') {
    scopeSelect.addEventListener('change', () => {
      ctrl._syncFormState();
      ctrl.render();
    });
  }
  const approveField = document.createElement('div');
  approveField.className = 'mcp-form-field';
  const approveLabel = document.createElement('label');
  approveLabel.className = 'mcp-field-label';
  approveLabel.textContent = t('Approval');
  approveField.appendChild(approveLabel);
  if (f.scope === 'project') {
    approveField.appendChild(mcpHint(t('Every call asks first. Only a global server can be pre-approved, so a project’s own mcp.json cannot switch its approval off.')));
  } else {
    const row = document.createElement('label');
    row.className = 'mcp-tool-filter-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'mcp-auto-approve-input';
    cb.checked = !!f.autoApprove;
    cb.addEventListener('change', () => { f.autoApprove = cb.checked; });
    const text = document.createElement('span');
    text.textContent = t('Pre-approve this server’s tools');
    row.appendChild(cb);
    row.appendChild(text);
    approveField.appendChild(row);
    approveField.appendChild(mcpHint(t('Its tools run without asking, in every conversation. Global servers only.')));
  }
  wrap.appendChild(approveField);
}

/**
 * One tool checkbox row for the visibility filter.
 * @param {McpFormState} f - Form working state
 * @param {string} name - Raw tool name
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @returns {HTMLElement} The row element
 */
function mcpToolRow(f, name, ctrl) {
  const row = document.createElement('label');
  row.className = 'mcp-tool-filter-row';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'mcp-tool-filter-cb';
  cb.checked = !!f.toolChecked[name];
  cb.addEventListener('change', () => {
    f.toolChecked[name] = cb.checked;
    ctrl.render(); // refresh the "N / M enabled" summary
  });
  const text = document.createElement('span');
  text.className = 'mcp-tool-filter-name';
  text.textContent = name;
  text.title = name; // the cell ellipsises a long name
  row.appendChild(cb);
  row.appendChild(text);
  return row;
}

/**
 * A small hint line reusing the form's hint styling.
 * @param {string} text - Hint text
 * @returns {HTMLElement} The hint element
 */
function mcpHint(text) {
  const hint = document.createElement('div');
  hint.className = 'mcp-field-hint';
  hint.textContent = text;
  return hint;
}

/**
 * How a status is named on a row's status dot, keyed by the status value the
 * MCP manager and ACP ops report. A value missing here is shown as it came.
 * @type {Record<string, string>}
 */
const STATUS_LABELS = {
  running: markForTranslation('running'),
  starting: markForTranslation('starting'),
  stopped: markForTranslation('stopped'),
  failed: markForTranslation('failed'),
  untrusted: markForTranslation('not trusted'),
  unauthorized: markForTranslation('credentials refused'),
  available: markForTranslation('available'),
  unavailable: markForTranslation('unavailable'),
  disabled: markForTranslation('disabled'),
};

/**
 * A status value as the dot's tooltip shows it.
 * @param {string} status - The reported status
 * @returns {string} Its translated name, or the value itself when unknown
 */
function statusLabel(status) {
  const label = Object.prototype.hasOwnProperty.call(STATUS_LABELS, status) ? STATUS_LABELS[status] : '';
  return label ? t(label) : status;
}

/**
 * Validate a proposed MCP server name. Names become part of the LLM tool id
 * (`mcp__<name>__<tool>`), so "juggler" is reserved for the built-in CLI bridge.
 * @type {(name: string, existingNames?: string[]) => string}
 */
export const validateMcpServerName = makeNameValidator({
  duplicateMsg: markForTranslation('A server named "{name}" already exists in this scope.'),
  reserved: 'juggler',
  reservedMsg: markForTranslation('"juggler" is reserved for the built-in tools.'),
});

/**
 * Validate a proposed ACP agent name. Names become the model id under the ACP
 * provider — not a tool prefix — so no word is reserved (unlike MCP).
 * @type {(name: string, existingNames?: string[]) => string}
 */
export const validateAcpAgentName = makeNameValidator({
  duplicateMsg: markForTranslation('An agent named "{name}" already exists in this scope.'),
});

/**
 * Map an ACP agent's status string to the shared MCP status-dot CSS class
 * (reused for visual consistency): available→running (green), unavailable→
 * failed (red), disabled→stopped (grey).
 * @param {string} status
 * @returns {'running'|'failed'|'stopped'} The dot class suffix.
 */
export function acpDotClass(status) {
  if (status === 'available') return 'running';
  if (status === 'unavailable') return 'failed';
  return 'stopped';
}

/**
 * Seed the ACP form's session-options text from a stored agent entry.
 * @param {import('../config-tab.js').SubprocessConfig} cfg - Stored entry (or {} when adding)
 * @returns {{optionsText: string}} The options as pretty-printed JSON, or '' when there are none
 */
export function acpSeedFormExtra(cfg) {
  const options = (cfg && cfg.options) || {};
  return { optionsText: Object.keys(options).length ? JSON.stringify(options, null, 2) : '' };
}

/**
 * Build the `{options}` key to persist from the ACP form's session-options
 * text. Throws on text that is not a JSON object of text values. Pure, and
 * exported for unit testing.
 * @param {{optionsText?: string}} f - The form working state
 * @returns {{options?: Record<string, string>}} Extra entry keys
 */
export function acpFormToConfigExtra(f) {
  const text = (f.optionsText || '').trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(t('Session options must be valid JSON.'));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('Session options must be a JSON object.'));
  }
  if (Object.values(parsed).some((value) => typeof value !== 'string')) {
    throw new Error(t('Every session option value must be text in quotes.'));
  }
  return Object.keys(parsed).length ? { options: parsed } : {};
}

/**
 * The ACP form's working state, beside the generic fields the controller keeps.
 * @typedef {object} AcpFormState
 * @property {string} [command] - Typed command (set by the generic controller)
 * @property {string[]} [args] - Typed arguments (set by the generic controller)
 * @property {{key: string, value: string}[]} [envPairs] - Typed variables (set by the generic controller)
 * @property {string} [optionsText] - Session options JSON as edited text
 * @property {AbortController|null} [optionsAbort] - The load in flight, null when none
 * @property {{loading?: boolean, error?: string, result?: {options: import('../../services/ops-api.js').AcpConfigOption[], rejected?: {id: string, value: string, message: string}}}} [optionsLoad] - What the last "Load options" showed
 */

/**
 * Ask the agent, as the form describes it now, which session options it
 * offers, and redraw the form with the answer. A newer load or a closed form
 * drops an older answer, and an answer equal to `meanwhile` redraws nothing.
 * @param {AcpFormState} f - Form working state
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @param {AcpFormState['optionsLoad']} [meanwhile] - What to show until the agent answers
 * @returns {void}
 */
function loadAcpOptions(f, ctrl, meanwhile = { loading: true }) {
  ctrl._syncFormState();
  f.optionsAbort?.abort();
  f.optionsAbort = null;
  let options;
  try {
    options = acpFormToConfigExtra(f).options || {};
  } catch (e) {
    f.optionsLoad = { error: e instanceof Error ? e.message : String(e) };
    renderKeepingFocus(ctrl);
    return;
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const p of (f.envPairs || [])) { const k = p.key.trim(); if (k) env[k] = p.value; }
  const probe = ctrl.spec.ops.probeOptions;
  if (!probe) return;
  const abort = new AbortController();
  f.optionsAbort = abort;
  f.optionsLoad = meanwhile;
  renderKeepingFocus(ctrl);
  const current = () => ctrl.editing === f && f.optionsAbort === abort;
  // The answer redraws the form, so what was typed meanwhile is kept first.
  /** @param {AcpFormState['optionsLoad']} load */
  const show = (load) => {
    if (!current()) return;
    const unchanged = JSON.stringify(load) === JSON.stringify(f.optionsLoad);
    f.optionsAbort = null;
    f.optionsLoad = load;
    if (unchanged) {
      // Nothing to redraw but the busy mark, which is not worth a redraw.
      ctrl.root.querySelector('.acp-options-load')?.removeAttribute('aria-busy');
      return;
    }
    ctrl._syncFormState();
    renderKeepingFocus(ctrl);
  };
  probe({ command: f.command || '', args: f.args || [], env, options }, abort.signal).then(
    (res) => {
      show({ result: { options: (res && res.options) || [], rejected: res && res.rejected } });
      if (res?.refreshPicker) providersCache.refresh().catch(() => {});
    },
    (e) => show({ error: e instanceof Error ? errorText(e) : t('Could not load the agent’s options.') }),
  );
}

/**
 * Redraw the form, keeping focus on the "Load options" button or the value
 * chip that had it. A chip the redraw dropped passes focus to the button.
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @returns {void}
 */
function renderKeepingFocus(ctrl) {
  const el = document.activeElement;
  let sel = null;
  if (el instanceof HTMLElement && ctrl.root.contains(el)) {
    if (el.matches('.acp-load-options')) sel = '.acp-load-options';
    else if (el.matches('.acp-option-value')) {
      sel = `.acp-option-value[data-option-id="${CSS.escape(el.dataset.optionId || '')}"][data-option-value="${CSS.escape(el.dataset.optionValue || '')}"]`;
    }
  }
  ctrl.render();
  if (!sel) return;
  const again = ctrl.root.querySelector(sel) || ctrl.root.querySelector('.acp-load-options');
  if (again instanceof HTMLElement) again.focus();
}

/**
 * Set one session option in the form's JSON, keeping the others, and show the
 * choice at once. The agent is asked again behind the list already drawn,
 * since what it offers can depend on the choice.
 * @param {AcpFormState} f - Form working state
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @param {string} id - Option id
 * @param {string} value - Chosen value
 * @returns {void}
 */
function chooseAcpOption(f, ctrl, id, value) {
  let options;
  try {
    options = acpFormToConfigExtra(f).options || {};
  } catch {
    // Left as typed: the load shows why it is invalid.
    loadAcpOptions(f, ctrl);
    return;
  }
  f.optionsText = JSON.stringify({ ...options, [id]: value }, null, 2);
  const shown = f.optionsLoad && f.optionsLoad.result;
  if (!shown) {
    loadAcpOptions(f, ctrl);
    return;
  }
  loadAcpOptions(f, ctrl, {
    result: { options: shown.options.map((opt) => (opt.id === id ? { ...opt, currentValue: value } : opt)) },
  });
}

/**
 * Draw what the last "Load options" found: a row per option with its values,
 * the option the agent refused, or why nothing came back.
 * @param {AcpFormState} f - Form working state
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @returns {HTMLElement|null} The section, or null before any load
 */
function acpOptionsLoadView(f, ctrl) {
  const load = f.optionsLoad;
  if (!load) return null;
  const view = document.createElement('div');
  view.className = 'acp-options-load';
  if (load.loading) {
    view.appendChild(mcpHint(t('Asking the agent…')));
    return view;
  }
  if (load.error || !load.result) {
    const err = document.createElement('div');
    err.className = 'mcp-error-hint acp-options-error';
    err.textContent = load.error || '';
    view.appendChild(err);
    return view;
  }
  const { options, rejected } = load.result;
  if (f.optionsAbort) view.setAttribute('aria-busy', 'true');
  if (rejected) {
    const err = document.createElement('div');
    err.className = 'mcp-error-hint acp-options-rejected';
    err.textContent = t('The agent rejected “{value}” for {id}: {message}', rejected);
    view.appendChild(err);
  } else if (!options.length) {
    view.appendChild(mcpHint(t('This agent offers no session options.')));
  }
  for (const opt of options) {
    const row = document.createElement('div');
    row.className = 'acp-option-row';
    const head = document.createElement('div');
    head.className = 'acp-option-head';
    const id = document.createElement('code');
    id.className = 'acp-option-id';
    id.textContent = opt.id;
    head.appendChild(id);
    if (opt.name && opt.name !== opt.id) {
      const name = document.createElement('span');
      name.className = 'mcp-field-hint acp-option-name';
      name.textContent = opt.name;
      head.appendChild(name);
    }
    row.appendChild(head);
    const values = document.createElement('div');
    values.className = 'acp-option-values';
    values.setAttribute('role', 'group');
    values.setAttribute('aria-label', opt.name || opt.id);
    for (const v of (opt.options || [])) {
      const current = v.value === opt.currentValue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn btn-xs ${current ? 'btn-primary' : 'btn-secondary'} acp-option-value`;
      btn.setAttribute('aria-pressed', String(current));
      btn.textContent = v.value;
      btn.dataset.optionId = opt.id;
      btn.dataset.optionValue = v.value;
      if (v.name && v.name !== v.value) btn.title = v.name;
      btn.addEventListener('click', () => chooseAcpOption(f, ctrl, opt.id, v.value));
      values.appendChild(btn);
    }
    row.appendChild(values);
    view.appendChild(row);
  }
  return view;
}

/**
 * Render the ACP-only form section: the session-options JSON field and the
 * "Load options" button that fills it from what the agent offers.
 * @param {AcpFormState} f - Form working state
 * @param {HTMLElement} wrap - Form element to append to
 * @param {import('../config-tab.js').ConfigTabController} ctrl - Owning controller
 * @returns {void}
 */
function renderAcpFormExtra(f, wrap, ctrl) {
  const field = document.createElement('div');
  field.className = 'mcp-form-field';
  const label = document.createElement('label');
  label.className = 'mcp-field-label';
  label.textContent = t('Session options');
  field.appendChild(label);
  const ta = document.createElement('textarea');
  ta.className = 'mcp-input field-input field-input-sm acp-options-input';
  ta.rows = 4;
  ta.placeholder = '{\n  "model": "gemini-3.8-flash"\n}'; // i18n-ignore: example JSON
  ta.value = f.optionsText || '';
  ta.addEventListener('input', () => { f.optionsText = ta.value; });
  field.appendChild(ta);
  field.appendChild(mcpHint(t('A JSON object of options set on every new session, named by the ids the agent gives them, such as its model. An option the agent rejects fails the turn.')));
  const loadBtn = document.createElement('button');
  loadBtn.type = 'button';
  loadBtn.className = 'btn btn-sm btn-secondary acp-load-options';
  loadBtn.textContent = t('Load options');
  loadBtn.addEventListener('click', () => loadAcpOptions(f, ctrl));
  field.appendChild(loadBtn);
  field.appendChild(mcpHint(t('Starts the agent once to ask what it offers. No prompt is sent.')));
  const loadView = acpOptionsLoadView(f, ctrl);
  if (loadView) field.appendChild(loadView);
  wrap.appendChild(field);
}

/**
 * Best-effort: enable the "acp" provider so a newly-added agent shows up in the
 * picker immediately — the handler queues a provider recompute, whose
 * `providers-update` broadcast reaches every model selector. Failure is
 * non-fatal: the provider can still be toggled on manually in the Provider API
 * Keys tab.
 * @returns {Promise<void>}
 */
async function ensureAcpProviderEnabled() {
  try {
    await setProviderEnabled('acp', true);
  } catch {
    // Non-fatal: the ACP provider can still be enabled manually.
  }
}

/**
 * Spec for the "MCP servers" tab: a stdio MCP server is a managed subprocess,
 * so it reports live status, supports Restart and a stderr Log disclosure, and
 * its name is a tool prefix (reserved-word validated). See {@link ConfigTabController}.
 * @type {import('../config-tab.js').ConfigTabSpec}
 */
const MCP_SPEC = {
  id: 'mcp',
  formHostSelector: '#mcp-form',
  pollMs: MCP_POLL_MS,
  loadError: markForTranslation('Failed to load MCP servers.'),
  ops: {
    list: async () => (await mcpListServers()).servers || [],
    getConfig: () => mcpGetConfig(),
    setConfig: (scope, servers) => mcpSetConfig({ scope, servers }),
    restart: (name) => mcpServerControl({ server: name, action: 'restart' }),
    trust: (name) => mcpTrustServer({ server: name }),
    getLog: async (name) => (await mcpGetLog({ server: name })).log,
  },
  addLabel: markForTranslation('Add server'),
  emptyText: markForTranslation('No MCP servers yet. Add one to give the assistant extra tools — for example a filesystem, GitHub, or database server.'),
  // The rows below report the manager's view: servers run, discover tools, and
  // show green dots whether or not anything publishes those tools to the model.
  // With the extension off, every one of them is telling the truth and the whole
  // page is still wrong, so the page says which.
  notice: async () => (await isMcpExtensionDisabled() ? MCP_DISABLED_NOTICE : ''),
  // Importer seam: an "Import from…" button slots in next to Add later.
  toolbarExtra: (toolbar) => {
    const soon = document.createElement('span');
    soon.className = 'mcp-import-soon';
    soon.textContent = t('Importing from other apps is coming soon.');
    toolbar.appendChild(soon);
  },
  validateName: validateMcpServerName,
  dotClass: (s) => s.status || 'stopped',
  dotTitle: (s) => statusLabel(s.status || 'stopped'),
  identityExtras: (s) => {
    if (!s.serverName) return null;
    const impl = document.createElement('span');
    impl.className = 'mcp-impl';
    impl.textContent = s.serverVersion ? `(${s.serverName} ${s.serverVersion})` : `(${s.serverName})`;
    return impl;
  },
  describe: (s) => formatMcpTokenCost(s),
  rowError: (s) => {
    if (s.signingIn) return t('Waiting for you to finish signing in in the browser.');
    if (s.status === 'untrusted') {
      return (s.transport === 'http' || s.transport === 'sse')
        ? t("Not connected: this server comes from the project's .juggler/mcp.json. Check its address, then trust it to connect.")
        : t("Not started: this command comes from the project's .juggler/mcp.json. Check it, then trust it to run it.");
    }
    return ((s.status === 'failed' || s.status === 'unauthorized') && s.error) ? (String(s.error).split('\n')[0] || '') : '';
  },
  deleteConfirm: (name) => ({
    message: t('Remove the MCP server "{name}"? Its tools will disappear from conversations.', { name }),
    title: t('Remove server'),
  }),
  formAddTitle: markForTranslation('Add MCP server'),
  namePlaceholder: markForTranslation('name'),
  nameHintAdd: markForTranslation('A short id — becomes the tool prefix (mcp__<name>__…). No spaces or “/”.'),
  nameHintEdit: markForTranslation('Renaming means deleting and re-adding the server.'),
  scopeHintEdit: markForTranslation('Moving scope means deleting and re-adding the server.'),
  commandPlaceholder: 'npx', // i18n-ignore: a command name
  commandHint: markForTranslation('The executable to launch (stdio transport).'),
  argFirstPlaceholder: '-y', // i18n-ignore: an example argument
  argRestPlaceholder: '@modelcontextprotocol/server-github', // i18n-ignore: an example package
  envKeyPlaceholder: 'API_TOKEN', // i18n-ignore: an example variable name
  saveFailMsg: markForTranslation('Failed to save the server.'),
  // MCP servers can be local subprocesses (stdio) or remote endpoints (http/sse).
  supportsTransport: true,
  urlPlaceholder: 'https://example.com/mcp', // i18n-ignore: an example address
  urlHint: markForTranslation('The remote MCP endpoint URL (http/sse transport).'),
  headerKeyPlaceholder: 'Authorization', // i18n-ignore: an example header name
  rowActions: mcpRowActions,
  // Per-server tool visibility filter + fixed arguments (MCP only).
  seedFormExtra: mcpSeedFormExtra,
  renderFormExtra: renderMcpFormExtra,
  formToConfigExtra: mcpFormToConfigExtra,
};

/**
 * A row's Sign in / Sign out button, for a remote server that offers a sign-in
 * or has one saved.
 * @param {import('../../services/ops-api.js').McpServerStatus} s - The row's status
 * @param {ConfigTabController} ctrl - The tab, refreshed after an action
 * @returns {HTMLElement[]} The buttons to add
 */
function mcpRowActions(s, ctrl) {
  if (s.transport !== 'http') return [];
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-sm btn-secondary';
  if (s.signedIn && s.status === 'running') {
    btn.textContent = t('Sign out');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await mcpSignOut({ server: s.name });
      } catch (e) {
        await showAlert(errorText(e), t('Sign out'));
      }
      await ctrl.refresh();
    });
    return [btn];
  }
  if (!s.canSignIn && !s.signingIn) return [];
  btn.textContent = t('Sign in');
  btn.addEventListener('click', () => { btn.disabled = true; signInToMcpServer(s.name, ctrl); });
  return [btn];
}

/**
 * Sign in to a remote server: open the address the server answers with, and
 * keep a dialog open until the sign-in lands. The browser returns to a listener
 * on the machine running Juggler; from another device it ends on a page that
 * cannot load, whose address the dialog takes instead.
 * @param {string} name - The server
 * @param {ConfigTabController} ctrl - The tab, refreshed afterwards
 */
async function signInToMcpServer(name, ctrl) {
  let authUrl;
  try {
    ({ authUrl } = await mcpSignIn({ server: name }));
  } catch (e) {
    await showAlert(t('Couldn’t start signing in to "{name}". {error}', { name, error: errorText(e) }), t('Sign in'));
    await ctrl.refresh();
    return;
  }
  if (!authUrl) {
    await ctrl.refresh();
    return;
  }
  openExternalURL(authUrl);

  const content = document.createElement('div');
  const opened = document.createElement('p');
  opened.textContent = t('Finish signing in in the browser. If no browser window opened, open the sign-in page yourself:');
  const link = document.createElement('a');
  link.href = authUrl;
  link.textContent = t('Open the sign-in page');
  link.addEventListener('click', (e) => { e.preventDefault(); openExternalURL(authUrl); });
  opened.append(' ', link);
  const elsewhere = document.createElement('p');
  elsewhere.textContent = t('Signing in on another device than the one running Juggler? The browser will end on a page that can’t be reached. Copy that page’s address and paste it here:');
  const input = document.createElement('input');
  input.type = 'url';
  input.className = 'field-input mcp-signin-paste';
  input.placeholder = 'http://127.0.0.1:…/callback?code=…'; // i18n-ignore: an example address
  const problem = document.createElement('p');
  problem.setAttribute('role', 'alert');
  content.append(opened, elsewhere, input, problem);

  let settled = false;
  const dialog = showFormDialog({
    title: t('Sign in to {name}', { name }),
    content,
    confirmText: t('Finish'),
    onConfirm: async () => {
      if (!input.value.trim()) {
        problem.textContent = t('Paste the address the browser ended on first.');
        return false;
      }
      try {
        await mcpCompleteSignIn({ server: name, url: input.value });
      } catch (e) {
        problem.textContent = errorText(e);
        return false;
      }
      settled = true;
      return true;
    },
  });
  // The loopback redirect finishes it without the dialog: close it once the
  // server is no longer waiting on the browser.
  const watch = setInterval(async () => {
    try {
      const { servers } = await mcpListServers();
      const now = (servers || []).find((x) => x.name === name);
      if (!now || !now.signingIn) {
        settled = true;
        dialog.close(true);
      }
    } catch { /* the next tick asks again */ }
  }, MCP_POLL_MS);
  await dialog.done;
  clearInterval(watch);
  if (!settled) await mcpCancelSignIn({ server: name }).catch(() => {});
  await ctrl.refresh();
}

/**
 * Spec for the "ACP agents" tab: an ACP agent is spawned per-conversation with
 * no persistent process, so status is just PATH-resolvability (no Restart/Log),
 * its name is a model id (no reserved word), and a successful save auto-enables
 * the ACP provider. See {@link ConfigTabController}.
 * @type {import('../config-tab.js').ConfigTabSpec}
 */
const ACP_SPEC = {
  id: 'acp',
  formHostSelector: '#acp-form',
  pollMs: ACP_POLL_MS,
  loadError: markForTranslation('Failed to load ACP agents.'),
  ops: {
    list: async () => (await acpListAgents()).agents || [],
    getConfig: () => acpGetConfig(),
    setConfig: (scope, agents) => acpSetConfig({ scope, agents }),
    probeOptions: acpProbeOptions,
  },
  addLabel: markForTranslation('Add agent'),
  emptyText: markForTranslation('No ACP agents yet. Add one — for example Gemini CLI in ACP mode — and it will appear as a model in the picker.'),
  validateName: validateAcpAgentName,
  dotClass: (s) => acpDotClass(s.status),
  dotTitle: (s) => statusLabel(s.status || 'unavailable'),
  describe: (s) => s.command || t('(no command)'),
  rowError: (s) => (s.status === 'unavailable' && s.error) ? s.error : '',
  deleteConfirm: (name) => ({
    message: t('Remove the ACP agent "{name}"? It will disappear from the model picker.', { name }),
    title: t('Remove agent'),
  }),
  formAddTitle: markForTranslation('Add ACP agent'),
  namePlaceholder: 'gemini', // i18n-ignore: an example agent name
  nameHintAdd: markForTranslation('A short id — becomes the model name in the picker. No spaces or “/”.'),
  nameHintEdit: markForTranslation('Renaming means deleting and re-adding the agent.'),
  scopeHintEdit: markForTranslation('Moving scope means deleting and re-adding the agent.'),
  commandPlaceholder: 'gemini', // i18n-ignore: a command name
  commandHint: markForTranslation('The agent executable to launch (resolved on PATH).'),
  argFirstPlaceholder: '--experimental-acp', // i18n-ignore: an example argument
  argRestPlaceholder: markForTranslation('value'),
  envKeyPlaceholder: 'API_KEY', // i18n-ignore: an example variable name
  saveFailMsg: markForTranslation('Failed to save the agent.'),
  // Per-agent session options (ACP only).
  seedFormExtra: acpSeedFormExtra,
  renderFormExtra: renderAcpFormExtra,
  formToConfigExtra: acpFormToConfigExtra,
  // Provider AutoDetect is computed once at startup (sync.Once), so it won't
  // notice an agent added mid-session; enabling the provider closes that gap.
  // Only for an enabled agent — a disabled one adds nothing to the picker.
  onAfterSave: async ({ enabled }) => { if (enabled) await ensureAcpProviderEnabled(); },
};

/**
 * "MCP servers" tab: managed stdio subprocesses (Restart + Log). Wraps a
 * {@link ConfigTabController} and, while visible, live-refreshes off the
 * `plugin-changed` broadcast — every config write / lifecycle change
 * auto-reconciles Go-side and broadcasts it, which is what flips a server
 * starting→running without the user clicking (the 2 s poll is a backstop).
 */
export class McpTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {ConfigTabController} @private */
    this.controller = new ConfigTabController(host, MCP_SPEC);
    /** @type {boolean} @private - True while this tab is the visible one. */
    this._visible = false;
    /** @type {(() => void)|null} @private - Drops the plugin-changed subscription; null while not taken. */
    this._mcpChangedOff = null;
    this.connect();
  }

  /** Live refresh off the plugin-changed broadcast. Idempotent; taken again after dispose(). */
  connect() {
    if (this._mcpChangedOff) return;
    this._mcpChangedOff = wsService.on('plugin-changed', () => {
      if (this._visible) this.controller.refresh();
    });
  }

  /** Tab became visible: fetch and arm the controller's status poll. */
  show() {
    this._visible = true;
    this.controller.show();
  }

  /** Tab hidden: stop the controller's status poll. */
  hide() {
    this._visible = false;
    this.controller.stopPolling();
  }

  /**
   * Deep-link target: open the edit form for one server, so a tool elsewhere in
   * the UI can lead back to the server that provides it.
   * @param {string} name - MCP server name
   * @returns {Promise<boolean>} True if that server exists and its form opened
   */
  revealEntry(name) {
    return this.controller.revealEntry(name);
  }

  /** Panel closed: stop polling; an open add/edit form is kept. */
  close() {
    this._visible = false;
    this.controller.close();
  }

  /** Element disconnected: drop the plugin-changed subscription and stop polling. */
  dispose() {
    this._mcpChangedOff?.();
    this._mcpChangedOff = null;
    this.controller.stopPolling();
  }
}

/**
 * "ACP agents" tab: per-conversation agents with no persistent process. A thin
 * {@link ConfigTabController} wrapper with no extra broadcast wiring.
 */
export class AcpTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {ConfigTabController} @private */
    this.controller = new ConfigTabController(host, ACP_SPEC);
  }

  /** Tab became visible: fetch and arm the controller's status poll. */
  show() {
    this.controller.show();
  }

  /** Tab hidden: stop the controller's status poll. */
  hide() {
    this.controller.stopPolling();
  }

  /** Panel closed: stop polling; an open add/edit form is kept. */
  close() {
    this.controller.close();
  }

  /** Element disconnected: stop polling. */
  dispose() {
    this.controller.stopPolling();
  }
}
