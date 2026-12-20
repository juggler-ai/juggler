//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { formatNumber, serverText, translator } from 'juggler/i18n';
import { createElement, errorText, injectStylesOnce, openMenuAt } from 'juggler/ui';
import { debounce } from 'juggler/utils/debounce';
import { createVirtualList, remHeight } from 'juggler/utils/virtual-list';
import { pinEmpty } from '../lib/pin-empty.js';
import {
  CONVERSATION_SCOPES, FILE_SCOPES, MODES, addConversationPage, conversationHitCount, conversationRows, draftMentions,
  draftQuestion, filePattern, fileRows, highlighter, includePattern, joinPath, normalizeSearchConfig, revisitSearch,
  searchKey, searchTreeId, searchTrees,
} from '../lib/search-model.js';

const t = translator('@juggler/core');

injectStylesOnce('search-pin-styles', `
.search-pin {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap-tight);
  height: 100%;
  min-height: 0;
}

/* The head stands in for the host's item toolbar (MANIFEST.toolbar): the
   mode, the tree, the query and the pin's own actions on one line, what a
   search is narrowed to on the next. Every control on a line is the same
   height, so the lines read as rows rather than a heap; on a narrow board a
   line wraps, the query taking the line it lands on. */
.search-pin__head {
  --search-pin-control: 1.875rem;

  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: var(--space-8);
}

.search-pin__line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6);
}

.search-pin__tabs {
  box-sizing: border-box;
  display: flex;
  flex-shrink: 0;
  height: var(--search-pin-control);
  gap: var(--space-2);
  padding: var(--space-2);
  background: var(--bg-tertiary);
  border-radius: var(--radius-lg);
}

.search-pin__tab,
.search-pin__chip,
.search-pin__toggle {
  font: inherit;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  background: none;
  border: 0;
  border-radius: var(--radius-md);
  padding: 0 var(--space-8);
  cursor: pointer;
}

.search-pin__actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-2);
  margin-inline-start: auto;
}

.search-pin__action {
  --btn-icon-size: var(--search-pin-control);
}

.search-pin__tab:hover,
.search-pin__chip:hover,
.search-pin__toggle:hover {
  color: var(--text-primary);
}

.search-pin__tab[aria-selected="true"] {
  color: var(--text-primary);
  background: var(--bg-secondary);
  font-weight: var(--font-weight-semibold);
  box-shadow: var(--shadow-sm);
}

.search-pin__chip {
  box-sizing: border-box;
  height: var(--search-pin-control);
  border: 1px solid var(--border-divider);
  max-width: 16rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.search-pin__chip[aria-pressed="true"] {
  color: var(--text-primary);
  background: var(--wash-2);
  border-color: var(--border-primary);
}

.search-pin__chip:disabled {
  opacity: var(--disabled-opacity);
  cursor: default;
}

/* Match case and regex sit inside the query's box, after its text, as every
   editor's find field has them: they qualify the query, not the panel. */
.search-pin__toggle {
  height: 1.375rem;
  min-width: 1.625rem;
  padding: 0 var(--space-4);
  font-family: var(--font-mono);
}

.search-pin__toggle[aria-pressed="true"] {
  color: var(--text-primary);
  background: var(--wash-3);
}

.search-pin__query {
  box-sizing: border-box;
  display: flex;
  flex: 1 1 14rem;
  align-items: center;
  gap: var(--space-2);
  min-width: 10rem;
  height: var(--search-pin-control);
  padding: 0 var(--space-2) 0 var(--space-10);
}

.search-pin__query-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  padding: 0;
  font: inherit;
  font-size: var(--font-size-base);
  color: inherit;
  background: none;
  border: 0;
}

.search-pin__include,
.search-pin__root {
  height: var(--search-pin-control);
  padding-block: 0;
}

.search-pin__include {
  flex: 1 1 10rem;
  min-width: 8rem;
}

.search-pin__root {
  flex: 0 1 12rem;
  min-width: 6rem;
}

.search-pin__status {
  display: flex;
  align-items: center;
  gap: var(--space-6);
  min-height: 1.25rem;
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.search-pin__spinner {
  --spinner-size: 1.25em;
}

/* While a search has found nothing yet it stands where the results will be,
   centred: the large spinner over what is being read. Once rows are showing,
   a search still reading says so in the status line instead. */
.search-pin__waiting {
  flex-direction: column;
  gap: var(--space-8);
  font-size: var(--font-size-sm);
}

.search-pin__spinner--lg {
  --spinner-size: 2rem;
}

.search-pin__status[data-error] {
  color: var(--danger);
}

.search-pin__status-text {
  flex: 1 1 auto;
  min-width: 0;
}

.search-pin__more {
  flex-shrink: 0;
}

.search-pin__results {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.search-pin__header,
.search-pin__row {
  display: flex;
  align-items: center;
  gap: var(--space-8);
  width: 100%;
  padding: 0 var(--space-6);
  font: inherit;
  font-size: var(--font-size-sm);
  text-align: start;
  color: var(--text-primary);
  background: none;
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.search-pin__header {
  font-weight: var(--font-weight-semibold);
  border-top: 1px solid var(--border-divider);
}

.search-pin__header:hover,
.search-pin__row:hover,
.search-pin__header:focus-visible,
.search-pin__row:focus-visible {
  background: var(--wash-2);
}

.search-pin__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.search-pin__count,
.search-pin__lineno,
.search-pin__kind {
  flex-shrink: 0;
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-normal);
}

.search-pin__lineno {
  min-width: 2.5rem;
  font-family: var(--font-mono);
  text-align: end;
}

.search-pin__kind {
  min-width: 4.5rem;
}

.search-pin__code {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
}

.search-pin__mark {
  color: inherit;
  background: color-mix(in srgb, var(--accent-yellow) 35%, transparent);
  border-radius: var(--radius-sm);
}
`);

/**
 * SearchPin — find text in the project's files, or in its conversations.
 *
 * One query box, two modes. **Files** searches a tree — the project or one of
 * its workspaces — with the agent's own grep, so what the user finds is what
 * the agent would: the same regular expressions, the same .gitignore. A scope
 * narrows it to the files changed since the last commit, on the branch, or by
 * one conversation's edits. **Conversations** searches what was said in the
 * project's conversations, and what their tools were asked, newest first, a
 * page at a time (the server's conversations tool).
 *
 * Nothing is indexed: every search reads what is there now. A search runs as
 * the query settles and when Return is pressed, and a newer one aborts the
 * one it replaces.
 *
 * Which tree a search is of is decided when it is begun — by ⌘⇧F, or when the
 * pin is first shown — from the conversation in front of the user, and written
 * into the config; after that it is the pin's, and switching conversations
 * changes nothing. The results are kept in the view state, so moving to
 * another tab and back shows them without searching again.
 *
 * Read-only, like every pin, except where the user hands results on: a match
 * opens its file at the line, a hit opens its conversation at the item, and
 * the matches can be drafted into a message for the user to send.
 *
 * It draws no host toolbar: its head line already says what is searched, and
 * carries Search again and the ⋯ of what to do with the matches.
 * @class
 * @augments PinboardItemType
 */
class SearchPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'search',
    name: 'Search',
    version: '1.0.0',
    description: "Find text in the project's files or its conversations",
    instances: 'single',
    order: 15,
    icon: 'icon-search',
    toolbar: false,
  };

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} True when a project is open.
   */
  canAdd(active) {
    return active?.project?.path ? true : t('No project');
  }

  /**
   * @param {Record<string, unknown>} config - The stored or supplied config.
   * @returns {Record<string, unknown>} The normalized config.
   */
  normalizeConfig(config) {
    return normalizeSearchConfig(config);
  }

  /**
   * One search pin per board.
   * @returns {boolean} Always true.
   */
  isSameConfig() {
    return true;
  }

  /**
   * A search begun again (⌘⇧F) takes its tree, its conversation and any
   * selected text from where it was begun, and keeps everything else.
   * @param {Record<string, unknown>} existing - The pin's config.
   * @param {Record<string, unknown>} requested - The request.
   * @returns {Record<string, unknown>|null} The config to store, or null when nothing changed.
   */
  revisit(existing, requested) {
    return revisitSearch(existing, requested);
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;
    const { services } = context;
    /** @type {Record<string, any>} */
    let config = { ...context.pin.config };

    // What the pin was first shown against, written down so it stays put.
    /** @type {Record<string, any>} */
    const seeded = {};
    if (typeof config.root !== 'string') seeded.root = services.workspaces?.followed?.() || '';
    // A search begun in a group is of the project, the folder the group is at.
    const begunIn = typeof seeded.root === 'string' ? seeded.root : config.root;
    const treeId = searchTreeId(begunIn, context.active?.project?.path || '', services.workspaces?.list?.() || []);
    if (treeId !== config.root) seeded.root = treeId;
    if (config.conv === undefined && context.active?.conversation?.id) {
      seeded.conv = context.active.conversation.id;
      seeded.convTitle = context.active.conversation.title || '';
    }
    if (Object.keys(seeded).length) {
      config = normalizeSearchConfig({ ...config, ...seeded });
      void context.updateConfig({ ...config }, { inPlace: true });
    }

    const persist = () => { void context.updateConfig({ ...config }, { inPlace: true }); };

    // ── The head: mode, query, options, scope, tree ─────────────────────────
    const root = createElement('div', 'search-pin');
    const head = createElement('div', 'search-pin__head');
    const modeLine = createElement('div', 'search-pin__line');
    const tabs = createElement('div', 'search-pin__tabs');
    tabs.setAttribute('role', 'tablist');
    /**
     * @param {'files'|'conversations'} mode - The mode it switches to.
     * @returns {HTMLButtonElement} Its tab.
     */
    const modeTab = (mode) => {
      const tab = /** @type {HTMLButtonElement} */ (createElement('button', 'search-pin__tab'));
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.dataset.mode = mode;
      tab.addEventListener('click', () => {
        if (config.mode === mode) return;
        config = { ...config, mode };
        persist();
        drawHead();
        startSearch();
      });
      tabs.append(tab);
      return tab;
    };
    const modeTabs = { files: modeTab('files'), conversations: modeTab('conversations') };
    const rootSelect = /** @type {HTMLSelectElement} */ (createElement('select', 'field-input field-input-sm search-pin__root'));
    rootSelect.addEventListener('change', () => {
      config = { ...config, root: rootSelect.value };
      persist();
      startSearch();
    });
    const queryField = createElement('div', 'field-input search-pin__query');
    const queryBox = /** @type {HTMLInputElement} */ (createElement('input', 'search-pin__query-input'));
    queryBox.type = 'search';
    queryBox.spellcheck = false;
    queryBox.value = config.query || '';
    const settle = debounce(() => startSearch(), 300);
    queryBox.addEventListener('input', () => settle());
    queryBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      settle.cancel();
      startSearch(true);
    });
    /**
     * @param {string} label - What it shows.
     * @param {'caseSensitive'|'regex'} key - The config flag it flips.
     * @returns {HTMLButtonElement} The toggle.
     */
    const flagToggle = (label, key) => {
      const button = /** @type {HTMLButtonElement} */ (createElement('button', 'search-pin__toggle', label));
      button.type = 'button';
      button.addEventListener('click', () => {
        config = { ...config, [key]: !config[key] };
        persist();
        drawHead();
        startSearch();
      });
      return button;
    };
    const caseToggle = flagToggle('Aa', 'caseSensitive');
    const regexToggle = flagToggle('.*', 'regex');
    queryField.append(queryBox, caseToggle, regexToggle);

    /**
     * @param {string} icon - Its glyph's class.
     * @param {() => void} onClick - What it does.
     * @returns {HTMLButtonElement} An icon button for the head's actions.
     */
    const iconButton = (icon, onClick) => {
      const button = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-ghost btn-icon btn-icon-lg search-pin__action'));
      button.type = 'button';
      const glyph = createElement('span', icon);
      glyph.setAttribute('aria-hidden', 'true');
      button.append(glyph);
      button.addEventListener('click', onClick);
      return button;
    };
    const againButton = iconButton('icon-refresh', () => startSearch(true));
    const moreButton = iconButton('icon-more-horiz', () => openMore());
    moreButton.setAttribute('aria-haspopup', 'menu');
    const actions = createElement('div', 'search-pin__actions');
    actions.append(againButton, moreButton);
    modeLine.append(tabs, rootSelect, queryField, actions);

    const scopeLine = createElement('div', 'search-pin__line');
    const includeBox = /** @type {HTMLInputElement} */ (createElement('input', 'field-input field-input-sm search-pin__include'));
    includeBox.type = 'text';
    includeBox.spellcheck = false;
    includeBox.value = config.include || '';
    const settleInclude = debounce(() => startSearch(), 300);
    includeBox.addEventListener('input', () => settleInclude());
    includeBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      settleInclude.cancel();
      startSearch(true);
    });

    const status = createElement('div', 'search-pin__status');
    status.setAttribute('role', 'status');
    const statusText = createElement('span', 'search-pin__status-text');
    // The app's spinner, while a search is out; what it stands beside says so
    // in words, so it is hidden from assistive technology.
    const busySpinner = document.createElement('juggler-spinner');
    busySpinner.className = 'search-pin__spinner';
    busySpinner.setAttribute('role', 'none');
    busySpinner.setAttribute('aria-hidden', 'true');
    const olderButton = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-secondary search-pin__more'));
    olderButton.type = 'button';
    olderButton.hidden = true;
    olderButton.addEventListener('click', () => { void continueConversations(); });
    status.append(statusText, olderButton);

    head.append(modeLine, scopeLine, status);

    const results = createElement('div', 'search-pin__results');
    results.tabIndex = -1;
    // Said where the results will be, while there is nothing to search for.
    const empty = pinEmpty('');
    const waiting = pinEmpty('');
    waiting.classList.add('search-pin__waiting');
    waiting.setAttribute('role', 'status');
    waiting.hidden = true;
    const waitingSpinner = document.createElement('juggler-spinner');
    waitingSpinner.className = 'search-pin__spinner--lg';
    waitingSpinner.setAttribute('role', 'none');
    waitingSpinner.setAttribute('aria-hidden', 'true');
    const waitingText = createElement('span');
    waiting.append(waitingSpinner, waitingText);
    root.append(head, empty, waiting, results);
    container.replaceChildren(root);

    /** @type {import('../lib/search-model.js').ResultRow[]} */
    let rows = [];
    const list = /** @type {import('juggler/utils/virtual-list').VirtualList<import('../lib/search-model.js').ResultRow>} */ (createVirtualList({
      scroller: results,
      spacerClass: 'search-pin__spacer',
      rowHeight: remHeight(1.5),
      headerHeight: remHeight(1.875),
      isHeader: (row) => row.header,
      keyOf: (row) => row.key,
      build: (row) => buildRow(row),
      retain: (el) => el.contains(document.activeElement),
    }));
    results.append(list.spacer);

    // ── What a search is of ─────────────────────────────────────────────────

    /** @returns {import('../lib/search-model.js').SearchTree[]} The trees there are to search. */
    const trees = () => {
      const project = context.active?.project;
      return searchTrees({ label: project?.displayName || t('Project'), root: project?.path || '' },
        services.workspaces?.list?.() || []);
    };
    /** @returns {string} The absolute root of the tree searched. */
    const treeRoot = () => trees().find((tree) => tree.id === (config.root || ''))?.root || context.active?.project?.path || '';

    // ── Drawing ─────────────────────────────────────────────────────────────

    const drawHead = () => {
      modeTabs.files.textContent = t('Files');
      modeTabs.conversations.textContent = t('Conversations');
      for (const mode of MODES) modeTabs[mode].setAttribute('aria-selected', String(config.mode === mode));
      const files = config.mode === 'files';
      queryBox.placeholder = files ? t('Search files') : t('Search conversations');
      queryBox.setAttribute('aria-label', queryBox.placeholder);
      caseToggle.title = t('Match case');
      caseToggle.setAttribute('aria-label', caseToggle.title);
      caseToggle.setAttribute('aria-pressed', String(config.caseSensitive === true));
      regexToggle.title = t('Regular expression');
      regexToggle.setAttribute('aria-label', regexToggle.title);
      regexToggle.setAttribute('aria-pressed', String(config.regex === true));
      againButton.title = t('Search again');
      againButton.setAttribute('aria-label', againButton.title);
      moreButton.title = t('More');
      moreButton.setAttribute('aria-label', moreButton.title);
      drawTrees();
      drawScope();
    };

    // The options last drawn in the tree picker, so a table that changed
    // nothing it offers leaves the picker as it is — open, or being read.
    let treesShape = '';

    /**
     * The tree picker: the trees there are to search, and the one searched
     * even when it has gone, said so, so that another can be chosen. Drawn
     * when the workspace table changes, which the rest of the head does not
     * hear: it changes as conversations are made and renamed, while the user
     * may be typing in the head.
     */
    const drawTrees = () => {
      const files = config.mode === 'files';
      const available = trees().map((tree) => ({ id: tree.id, label: tree.label }));
      if (!available.some((tree) => tree.id === (config.root || ''))) {
        available.push({ id: config.root || '', label: t('A closed workspace') });
      }
      rootSelect.hidden = !files || available.length < 2;
      rootSelect.setAttribute('aria-label', t('Tree to search'));
      rootSelect.title = t('Tree to search');
      const shape = JSON.stringify(available);
      if (shape !== treesShape) {
        treesShape = shape;
        rootSelect.replaceChildren(...available.map((tree) => {
          const option = /** @type {HTMLOptionElement} */ (createElement('option', '', tree.label));
          option.value = tree.id;
          return option;
        }));
      }
      rootSelect.value = config.root || '';
    };

    /**
     * @param {Record<string, unknown>} change - What a chip sets in the config.
     */
    const choose = (change) => {
      config = { ...config, ...change };
      persist();
      drawHead();
      startSearch();
    };

    // The chips last built, and what they were: a chip chosen is drawn
    // pressed in place, not built again, so the key or click that chose it
    // still has it.
    let scopeShape = '';
    /** @type {Map<string, HTMLButtonElement>} */
    const scopeChips = new Map();

    /** What a search is narrowed to: the scope chips, and in files the files to include. */
    const drawScope = () => {
      const files = config.mode === 'files';
      const title = config.convTitle || t('Untitled conversation');
      /** @type {{id: string, label: string, pressed: boolean, disabled: boolean, click: () => void}[]} */
      const wanted = files
        ? FILE_SCOPES.map((scope) => ({
          id: scope,
          label: {
            all: t('All files'),
            uncommitted: t('Uncommitted'),
            branch: t('Changed on branch'),
            edits: t('Edited in “{title}”', { title }),
          }[scope] || scope,
          pressed: config.scope === scope,
          disabled: scope === 'edits' && !config.conv,
          click: () => choose({ scope }),
        }))
        : [
          ...CONVERSATION_SCOPES.map((scope) => ({
            id: scope,
            label: { all: t('All conversations'), this: t('In “{title}”', { title }) }[scope] || scope,
            pressed: config.convScope === scope,
            disabled: scope === 'this' && !config.conv,
            click: () => choose({ convScope: scope }),
          })),
          {
            id: 'toolOutput',
            label: t('Tool output'),
            pressed: config.toolOutput === true,
            disabled: false,
            click: () => choose({ toolOutput: !config.toolOutput }),
          },
        ];
      const shape = JSON.stringify([files, wanted.map((chip) => [chip.id, chip.label])]);
      if (shape !== scopeShape) {
        scopeShape = shape;
        scopeChips.clear();
        for (const chip of wanted) {
          const button = /** @type {HTMLButtonElement} */ (createElement('button', 'search-pin__chip', chip.label));
          button.type = 'button';
          button.title = chip.label;
          button.addEventListener('click', chip.click);
          scopeChips.set(chip.id, button);
        }
        scopeLine.replaceChildren(...scopeChips.values(), ...(files ? [includeBox] : []));
      }
      for (const chip of wanted) {
        const button = scopeChips.get(chip.id);
        if (!button) continue;
        button.disabled = chip.disabled;
        button.setAttribute('aria-pressed', String(chip.pressed));
      }
      includeBox.placeholder = t('Files to include, e.g. *.go');
      includeBox.setAttribute('aria-label', t('Files to include'));
    };

    /**
     * @param {import('../lib/search-model.js').ResultRow} row - The row.
     * @returns {HTMLElement} Its element.
     */
    const buildRow = (row) => {
      const el = /** @type {HTMLButtonElement} */ (createElement('button', row.header ? 'search-pin__header' : 'search-pin__row'));
      el.type = 'button';
      const label = row.label || '';
      if (row.kind === 'file') {
        el.append(createElement('span', 'search-pin__label', label), createElement('span', 'search-pin__count',
          t('{count, plural, one {# match} other {# matches}}', { count: row.count || 0 })));
        el.title = label;
      } else if (row.kind === 'match') {
        const code = createElement('span', 'search-pin__label search-pin__code');
        appendHighlighted(code, row.text || '', currentHighlight);
        el.append(createElement('span', 'search-pin__lineno', String(row.line)), code);
        el.title = `${row.path}:${row.line}`;
      } else if (row.kind === 'conversation') {
        el.append(createElement('span', 'search-pin__label', label || t('Untitled conversation')),
          createElement('span', 'search-pin__count', t('{count, plural, one {# hit} other {# hits}}', { count: row.count || 0 })));
        el.title = label || t('Untitled conversation');
      } else {
        const before = row.before || '';
        const after = row.after || '';
        const match = row.match || '';
        const text = createElement('span', 'search-pin__label');
        text.append(before, Object.assign(createElement('mark', 'search-pin__mark'), { textContent: match }), after);
        el.append(createElement('span', 'search-pin__kind', hitKindLabel(row.hitKind || '', row.tool)), text);
        el.title = row.thread
          ? t('In the sub-thread “{goal}”: {text}', { goal: row.thread, text: `${before}${match}${after}` })
          : `${before}${match}${after}`;
      }
      el.addEventListener('click', () => { void open(row); });
      return el;
    };

    /**
     * @param {string} kind - The hit's kind, as the server names it.
     * @param {string} [tool] - The tool, for a tool call's hit.
     * @returns {string} What the hit's row calls it.
     */
    const hitKindLabel = (kind, tool) => {
      switch (kind) {
        case 'user': return t('You');
        case 'assistant': return t('Agent');
        case 'thinking': return t('Thinking');
        case 'summary': return t('Summary');
        case 'thread': return t('Sub-thread');
        case 'tool': return tool || t('Tool');
        case 'result': return t('{tool} output', { tool: tool || t('Tool') });
        default: return kind;
      }
    };

    /** @type {(text: string) => {start: number, end: number}[]} */
    let currentHighlight = () => [];

    /**
     * @param {HTMLElement} el - Where the text goes.
     * @param {string} text - The text.
     * @param {(text: string) => {start: number, end: number}[]} ranges - Where it matches.
     */
    const appendHighlighted = (el, text, ranges) => {
      let at = 0;
      for (const { start, end } of ranges(text)) {
        if (start > at) el.append(text.slice(at, start));
        el.append(Object.assign(createElement('mark', 'search-pin__mark'), { textContent: text.slice(start, end) }));
        at = end;
      }
      if (at < text.length) el.append(text.slice(at));
    };

    /**
     * @param {string} text - What the status line says.
     * @param {{error?: boolean, more?: string, busy?: boolean}} [options] - Whether it is an error; the label of a
     *   button to search further; whether a search is still out, which draws the spinner.
     */
    const say = (text, options = {}) => {
      const busy = options.busy === true;
      // Nothing found yet: said in the middle of where the results will be.
      const centred = busy && rows.length === 0;
      waiting.hidden = !centred;
      waitingText.textContent = centred ? text : '';
      results.hidden = centred || !(config.query || '').trim();
      statusText.textContent = centred ? '' : text;
      status.toggleAttribute('data-error', options.error === true);
      // Left in place while it stays busy, so a page landing does not restart it.
      if (!busy || centred) busySpinner.remove();
      else if (!busySpinner.isConnected) status.prepend(busySpinner);
      olderButton.hidden = !options.more;
      olderButton.textContent = options.more || '';
    };

    /**
     * @param {import('../lib/search-model.js').ResultRow[]} next - The rows to show.
     * @param {boolean} [fresh] - Whether rows drawn already may stand for something else under the same key, so
     *   every row is built again: true unless these are more of the rows shown, as a page of conversations is.
     */
    const showRows = (next, fresh = true) => {
      rows = next;
      // Rows are kept by key, and a new search's rows reuse the last one's
      // keys (a file and line) while marking a different query: drawn anew.
      // More of the same search's rows keep those drawn, and so the focus.
      if (fresh) list.clear();
      list.setItems(rows);
      list.render();
      const idle = !(config.query || '').trim();
      empty.hidden = !idle;
      results.hidden = idle;
      empty.textContent = config.mode === 'files'
        ? t('Matches in the project’s files appear here.')
        : t('Matches in what was said in this project’s conversations appear here.');
    };

    // ── Searching ───────────────────────────────────────────────────────────

    /**
     * What has been found, for the search `key` names: kept in the view state
     * so a pin shown again after a tab switch need not search again.
     * @type {{key: string, files?: any, conversations?: {list: any[], next: string, scanned: number, total: number}}|null}
     */
    let found = null;
    /** @type {AbortController|null} */
    let running = null;

    /** Stop the search in flight, if any. */
    const stop = () => {
      running?.abort();
      running = null;
    };

    /**
     * Search for what the head says, unless that is what is already shown.
     * @param {boolean} [again] - Search even when the results shown are for this search.
     */
    const startSearch = (again = false) => {
      const query = queryBox.value;
      const include = includeBox.value.trim();
      if (query !== (config.query || '') || include !== (config.include || '')) {
        config = { ...config, query, include };
        persist();
      }
      const key = searchKey(config);
      if (!again && found?.key === key) return;
      stop();
      if (!query.trim()) {
        found = null;
        currentHighlight = () => [];
        showRows([]);
        say('');
        return;
      }
      // Teardown stops it, through stop().
      const controller = new AbortController();
      running = controller;
      currentHighlight = highlighter(config);
      found = { key };
      results.scrollTop = 0;
      showRows([]);
      say(t('Searching…'), { busy: true });
      const work = config.mode === 'files' ? searchFiles(controller.signal) : searchConversations(controller.signal);
      work.catch((/** @type {any} */ err) => {
        if (controller.signal.aborted) return;
        // A failure is not this search's answer: the same search asked for
        // again — the pin shown again, a chip chosen and unchosen — is made
        // again rather than answered with it.
        if (found?.key === key) found = null;
        say(errorText(err), { error: true });
      }).finally(() => {
        if (running === controller) running = null;
      });
    };

    /**
     * The files a scope narrows a search to, relative to the tree, or null for
     * every file; and, when git could not list every change, what it said.
     * Throws when there is nothing to compare: no git, or no repository.
     * @param {AbortSignal} abort - The search's lifetime.
     * @returns {Promise<{paths: string[]|null, missing?: string}>} The files.
     */
    const scopedPaths = async (abort) => {
      const workspace = config.root || '';
      if (config.scope === 'edits') {
        const answer = /** @type {any} */ (await services.ops.client('conversations', 'edited', { conv: config.conv },
          { workspace, signal: abort }));
        return { paths: Array.isArray(answer?.files) ? answer.files : [] };
      }
      if (config.scope === 'uncommitted' || config.scope === 'branch') {
        // Asked of the git tool directly rather than through the git client,
        // which reads '' as the tree in view; here it is the project.
        const review = /** @type {any} */ (await services.ops.client('git', 'review', {
          scope: config.scope === 'branch' ? '@branch' : '@uncommitted', conv: '',
        }, { workspace, signal: abort }));
        if (review?.gitMissing) throw new Error(serverText(review.gitMissing));
        if (!(review?.repos || []).length) throw new Error(t('No git repository.'));
        /** @type {string[]} */
        const paths = [];
        for (const repo of review.repos) {
          for (const file of repo.files || []) {
            if (file.worktree === 'D' || (file.index === 'D' && file.worktree === '.')) continue;
            paths.push(joinPath(repo.path || '', file.path));
          }
        }
        // A review cut short — too many changes, a repository git could not
        // read — still lists what it reached, which is searched; the search
        // says what it could not reach rather than passing for the whole.
        if (review.complete !== false) return { paths };
        const messages = review.warningMessages || [];
        const missing = (review.warnings || []).map((/** @type {string} */ warning, /** @type {number} */ i) => serverText(messages[i], warning)).join(' ');
        return { paths, missing };
      }
      return { paths: null };
    };

    /** @param {AbortSignal} abort - The search's lifetime. */
    const searchFiles = async (abort) => {
      const key = searchKey(config);
      const include = includePattern(config.include || '');
      if (include === null) {
        throw new Error(t('Files to include can list files to search or files to leave out (!), but not both.'));
      }
      const { paths, missing } = await scopedPaths(abort);
      if (abort.aborted) return;
      const answer = /** @type {any} */ (await services.ops.client('grep', 'grep', {
        pattern: filePattern(config),
        ignoreCase: config.caseSensitive !== true,
        maxResults: 1000,
        ...(include ? { include } : {}),
        ...(paths ? { paths } : {}),
      }, { workspace: config.root || '', signal: abort }));
      if (abort.aborted || found?.key !== key) return;
      found.files = {
        matches: Array.isArray(answer?.matches) ? answer.matches : [],
        truncated: answer?.truncated === true,
        ...(missing ? { missing } : {}),
      };
      drawFiles();
    };

    const drawFiles = () => {
      const { matches, truncated, missing } = found?.files || { matches: [], truncated: false };
      const next = fileRows(matches);
      showRows(next);
      const fileCount = next.filter((row) => row.header).length;
      let said;
      if (!matches.length) {
        said = t('No matches.');
      } else if (truncated) {
        said = t('First {count} matches, in {files, plural, one {# file} other {# files}}. Narrow the search to see the rest.',
          { count: formatNumber(matches.length), files: fileCount });
      } else {
        said = t('{count, plural, one {# match} other {# matches}} in {files, plural, one {# file} other {# files}}.',
          { count: matches.length, files: fileCount });
      }
      say(missing ? `${said} ${t('Some changed files were not searched: {reason}', { reason: missing })}` : said);
    };

    /** Hits one search reads before it pauses and offers to go on. */
    const CONVERSATION_HIT_BUDGET = 500;

    /**
     * Read pages of a conversation search until the conversations run out or
     * enough has been found, drawing as each page lands.
     * @param {AbortSignal} abort - The search's lifetime.
     * @param {boolean} [resume] - Carry on from where the last page stopped.
     */
    const searchConversations = async (abort, resume = false) => {
      const key = searchKey(config);
      if (!found || found.key !== key) return;
      if (!resume || !found.conversations) found.conversations = { list: [], next: '', scanned: 0, total: 0 };
      const state = found.conversations;
      const budget = conversationHitCount(state.list) + CONVERSATION_HIT_BUDGET;
      do {
        const page = /** @type {any} */ (await services.ops.client('conversations', 'search', {
          query: config.query,
          regex: config.regex === true,
          caseSensitive: config.caseSensitive === true,
          toolOutput: config.toolOutput === true,
          conv: config.convScope === 'this' ? config.conv : '',
          cursor: state.next,
        }, { signal: abort }));
        if (abort.aborted || found?.key !== key) return;
        addConversationPage(state.list, Array.isArray(page?.conversations) ? page.conversations : []);
        state.next = typeof page?.next === 'string' ? page.next : '';
        state.scanned = page?.scanned || 0;
        state.total = page?.total || 0;
        drawConversations(true, false);
      } while (state.next && conversationHitCount(state.list) < budget);
      drawConversations(false, false);
    };

    const continueConversations = async () => {
      if (!found?.conversations?.next || running) return;
      const controller = new AbortController();
      running = controller;
      try {
        await searchConversations(controller.signal, true);
      } catch (/** @type {any} */ err) {
        if (!controller.signal.aborted) say(errorText(err), { error: true });
      } finally {
        if (running === controller) running = null;
      }
    };

    /**
     * @param {boolean} reading - Whether more pages are on their way.
     * @param {boolean} [fresh] - Whether these rows are a search's first drawing, rather than another page of
     *   the one drawn (whose rows are keyed by what they show, see conversationRows).
     */
    const drawConversations = (reading, fresh = true) => {
      const state = found?.conversations;
      if (!state) return;
      showRows(conversationRows(state.list), fresh);
      const hits = conversationHitCount(state.list);
      const progress = { scanned: formatNumber(state.scanned), total: state.total };
      if (reading) {
        say(t('Searching… {scanned} of {total, plural, one {# conversation} other {# conversations}} read.', progress), { busy: true });
      } else if (state.next) {
        say(t('{count, plural, one {# hit} other {# hits}} in the newest {scanned} of {total, plural, one {# conversation} other {# conversations}}.',
          { count: hits, ...progress }), { more: t('Search older') });
      } else if (!hits) {
        say(t('No matches.'));
      } else {
        say(t('{count, plural, one {# hit} other {# hits}} in {conversations, plural, one {# conversation} other {# conversations}}.',
          { count: hits, conversations: state.list.length }));
      }
    };

    // ── Opening a result ────────────────────────────────────────────────────

    /** @param {import('../lib/search-model.js').ResultRow} row - The row clicked. */
    const open = async (row) => {
      try {
        if (row.kind === 'file' || row.kind === 'match') {
          const path = joinPath(treeRoot(), row.path || '');
          await services.app.openPin('file', row.kind === 'match' ? { path, line: row.line } : { path });
        } else if (row.conv) {
          const shown = await services.workspaces.showConversation(row.conv);
          if (shown && row.kind === 'hit' && row.item) services.contextItems.reveal(null, row.item);
        }
      } catch (/** @type {any} */ err) {
        say(errorText(err), { error: true });
      }
    };

    /**
     * Hand the matches to the user as a draft: as `@`-mentions in the box of
     * the thread being read, or as a question in a new conversation's.
     * @param {'mention'|'question'} how - Which.
     */
    const draft = async (how) => {
      const listed = found?.files?.matches || [];
      if (!listed.length) return;
      // The box is the visible conversation's, whose tree the search need not
      // be of: a path relative to another tree would name a different file
      // there, so then each is named in full.
      const workspaces = services.workspaces?.list?.() || [];
      const inView = searchTreeId(services.workspaces?.followed?.() || '', context.active?.project?.path || '', workspaces);
      const root = treeRoot();
      const matches = inView === (config.root || '')
        ? listed
        : listed.map((/** @type {any} */ m) => ({ ...m, file: joinPath(root, m.file) }));
      const text = how === 'mention' ? draftMentions(matches) : draftQuestion(
        t('Searching for “{query}” found these matches:', { query: config.query || '' }),
        matches,
        (count) => t('{count, plural, one {…and # more match.} other {…and # more matches.}}', { count }),
      );
      const result = await services.app.draft(text, how === 'question' ? { newConversation: true } : {});
      if (result.drafted) return;
      say(result.reason === 'busy' ? t('The conversation is busy; try again when its turn ends.')
        : result.reason === 'not-empty' ? t('The message box already has something in it.')
          : t('There is no message box to put it in.'), { error: true });
    };

    /** The head's ⋯: what can be done with the matches found. */
    const openMore = () => {
      const hasMatches = config.mode === 'files' && (found?.files?.matches?.length || 0) > 0;
      const box = moreButton.getBoundingClientRect();
      openMenuAt([
        { label: t('Mention matched files in the message box'), disabled: !hasMatches, onClick: () => void draft('mention') },
        { label: t('Draft a new conversation about these matches'), disabled: !hasMatches, onClick: () => void draft('question') },
      ], box.left, box.bottom, moreButton);
    };

    // ── Starting ────────────────────────────────────────────────────────────

    const stopWorkspaces = services.workspaces?.onChange?.(() => drawTrees()) ?? (() => {});

    drawHead();
    const kept = /** @type {any} */ (context.viewState);
    if (kept?.found && kept.found.key === searchKey(config)) {
      found = kept.found;
      currentHighlight = highlighter(config);
      if (config.mode === 'files') drawFiles();
      else drawConversations(false);
      if (typeof kept.scrollTop === 'number') {
        results.scrollTop = kept.scrollTop;
        list.render();
      }
    } else {
      startSearch();
    }

    return {
      update: (next) => {
        context = next;
        drawHead();
      },
      teardown: () => {
        settle.cancel();
        settleInclude.cancel();
        stop();
        stopWorkspaces();
        list.destroy();
      },
      focus: () => {
        queryBox.focus();
        queryBox.select();
      },
      saveViewState: () => (found && !running ? { found, scrollTop: results.scrollTop } : undefined),
    };
  }
}

export default SearchPin;
