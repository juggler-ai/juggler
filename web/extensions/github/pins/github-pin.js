//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { translator, markUntranslated, serverText, formatRelativeTime } from 'juggler/i18n';
import { attachMenuKeyboard, createElement, injectStylesOnce, openExternalURL, extractErrorMessage, presentPopup, renderMarkdown, decorateCodeBlocks } from 'juggler/ui';
import { debounce } from 'juggler/utils/debounce';
import { handoffMessage, verbsFor, conversationName, VERB_INFO } from '../lib/handoff.js';
import { cleanRepoPath, repoName } from '../lib/repo-path.js';

const t = translator('@juggler/github');

/** @typedef {import('../lib/handoff.js').GitHubRepo} GitHubRepo */
/** @typedef {import('../lib/handoff.js').GitHubEntry} GitHubEntry */
/** @typedef {import('../lib/handoff.js').GitHubKind} GitHubKind */
/** @typedef {import('../lib/handoff.js').GitHubVerb} GitHubVerb */
/** @typedef {import('../lib/handoff.js').GitHubJob} GitHubJob */

/**
 * One of a pull request's checks, or one of a run's jobs, as the github tool
 * reports it.
 * @typedef {object} GitHubCheck
 * @property {string} name - The job, or a commit status's context
 * @property {string} [workflow] - The workflow the job belongs to
 * @property {string} state - pass, fail, pending or skipped
 * @property {string} [url] - Its page
 * @property {number} [job] - A run's job's id
 */

/**
 * The github tool's answer for one item.
 * @typedef {object} GitHubItem
 * @property {GitHubRepo} repo - The repository
 * @property {GitHubEntry} item - The item as a list shows it
 * @property {string} body - What its author wrote, as written; '' for a run
 * @property {boolean} [truncated] - The body was cut short
 * @property {string} state - OPEN, CLOSED or MERGED; a run's status
 * @property {GitHubCheck[]} [checks] - A pull request's checks, or a run's jobs
 */

/**
 * An item's detail as the pin holds it: being read, read, or failed.
 * @typedef {{phase: 'reading'} | {phase: 'read', answer: GitHubItem} | {phase: 'failed', error: string}} Detail
 */

/**
 * What a mount hands the next one (saveViewState), so switching to another pin
 * and back finds this one as it was left: the tab, the search, the open item,
 * and what was read for them, drawn again at once. It holds for the config and
 * workspace it was read in, and for nothing else.
 * @typedef {object} KeptState
 * @property {string} config - The pin's config as it was kept, as JSON
 * @property {string} workspace - The workspace it was read in
 * @property {GitHubKind} kind - The tab
 * @property {string} search - The search the list was read with
 * @property {number} open - The item opened below its row, 0 for none
 * @property {boolean} ready - Whether the list below was read in full
 * @property {GitHubRepo|null} repo - The repository the list came from
 * @property {GitHubEntry[]} items - The list
 * @property {number} readAt - When it was read
 * @property {[number, GitHubItem][]} details - Items read, by number
 * @property {string[]|null} repos - The repositories the tree holds
 * @property {number[]} cancelling - Runs asked to stop, not yet read as stopped
 */

/** The codes the github tool fails with for a state the pin explains (github_ops.go). */
const PROBLEMS = new Set(['GH_MISSING', 'GH_UNAUTHENTICATED', 'GH_NO_REPOSITORY', 'GH_NO_SUCH_REPOSITORY', 'NO_PROJECT']);

/** Where to get gh. */
const GH_HOME = 'https://cli.github.com';

/**
 * How long the list may go unread before coming back into sight reads it
 * again. Every read is two round trips to GitHub, and a window comes and goes
 * from the foreground far more often than issues change.
 */
const STALE_MS = 60_000;

/** How long typing in the search waits for a pause before reading. */
const SEARCH_SETTLE_MS = 300;

injectStylesOnce('github-pin-styles', `
/* The GitHub mark (the Invertocat), GitHub's trademark: the path of
   GitHub_Invertocat_Black.svg from GitHub's own logo kit
   (brand.github.com/foundations/logo), unaltered, used as its guidelines
   allow, to show that the pin is an integration with GitHub. Those guidelines
   also set its colour: black, white or grey, never a tint — so the pin's
   colour (MANIFEST.color) and the head's glyph are the text colour. Not
   covered by this file's licence. No size: the host sizes a pin's glyph
   where it draws one, and this rule, being unlayered, would beat it. */
.icon-github {
  display: inline-block;
  flex-shrink: 0;
  background-color: currentcolor;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 98 96'%3E%3Cpath d='M41.4395 69.3848C28.8066 67.8535 19.9062 58.7617 19.9062 46.9902C19.9062 42.2051 21.6289 37.0371 24.5 33.5918C23.2559 30.4336 23.4473 23.7344 24.8828 20.959C28.7109 20.4805 33.8789 22.4902 36.9414 25.2656C40.5781 24.1172 44.4062 23.543 49.0957 23.543C53.7852 23.543 57.6133 24.1172 61.0586 25.1699C64.0254 22.4902 69.2891 20.4805 73.1172 20.959C74.457 23.543 74.6484 30.2422 73.4043 33.4961C76.4668 37.1328 78.0937 42.0137 78.0937 46.9902C78.0937 58.7617 69.1934 67.6621 56.3691 69.2891C59.623 71.3945 61.8242 75.9883 61.8242 81.252L61.8242 91.2051C61.8242 94.0762 64.2168 95.7031 67.0879 94.5547C84.4102 87.9512 98 70.6289 98 49.1914C98 22.1074 75.9883 6.69539e-07 48.9043 4.309e-07C21.8203 1.92261e-07 -1.9479e-07 22.1074 -4.3343e-07 49.1914C-6.20631e-07 70.4375 13.4941 88.0469 31.6777 94.6504C34.2617 95.6074 36.75 93.8848 36.75 91.3008L36.75 83.6445C35.4102 84.2188 33.6875 84.6016 32.1562 84.6016C25.8398 84.6016 22.1074 81.1563 19.4277 74.7441C18.375 72.1602 17.2266 70.6289 15.0254 70.3418C13.877 70.2461 13.4941 69.7676 13.4941 69.1934C13.4941 68.0449 15.4082 67.1836 17.3223 67.1836C20.0977 67.1836 22.4902 68.9063 24.9785 72.4473C26.8926 75.2227 28.9023 76.4668 31.2949 76.4668C33.6875 76.4668 35.2187 75.6055 37.4199 73.4043C39.0469 71.7773 40.291 70.3418 41.4395 69.3848Z'/%3E%3C/svg%3E") center/contain no-repeat;
}

.github-pin {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap);
  min-height: 100%;
}

/* The head line stands in for the host's item toolbar (MANIFEST.toolbar):
   what the pin shows — the repository, picked or named, and its page — then
   the list's controls, then Refresh. It wraps on a narrow board, the search
   taking the line it lands on. */
.github-pin__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8);
}

.github-pin__glyph {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-primary);
}

.github-pin__glyph > span {
  width: 1.125rem;
  height: 1.125rem;
}

.github-pin__name {
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
  white-space: nowrap;
}

.github-pin__link {
  min-width: 0;
  max-width: 16rem;
}

/* The same segmented control as the Git pin's places switcher
   (.git-pin__tabs), so the board's two switchers read alike. */
.github-pin__tabs {
  display: flex;
  flex-shrink: 0;
  gap: var(--space-2);
  padding: var(--space-2);
  background: var(--bg-tertiary);
  border-radius: var(--radius-lg);
}

.github-pin__tab {
  font: inherit;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  background: none;
  border: 0;
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-10);
  cursor: pointer;
}

.github-pin__tab:hover {
  color: var(--text-primary);
}

.github-pin__tab[aria-selected="true"] {
  color: var(--text-primary);
  background: var(--bg-secondary);
  font-weight: var(--font-weight-semibold);
  box-shadow: var(--shadow-sm);
}

.github-pin__search {
  flex: 1 1 12rem;
  min-width: 8rem;
}

.github-pin__repo {
  flex-shrink: 1;
  min-width: 0;
  max-width: 14rem;
}

.github-pin__note {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap-tight);
  align-items: flex-start;
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.github-pin[data-state="error"] .github-pin__note {
  color: var(--danger);
}

.github-pin__spinner {
  --spinner-size: 1.15em;
}

.github-pin__spinner--lg {
  --spinner-size: 1.75rem;
}

/* A list that is being read again stays where it is, quieter, until the new
   one replaces it. */
.github-pin[data-state="reading"] .github-pin__list {
  opacity: 0.6;
}

.github-pin__waiting {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-8);
  padding: var(--space-24) 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.github-pin__reading {
  display: flex;
  align-items: center;
  gap: var(--space-6);
  margin: 0;
  color: var(--text-secondary);
}

.github-pin__note code {
  font-family: var(--font-mono);
}

.github-pin__list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.github-pin__row {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-8) 0;
  border-bottom: 1px solid var(--border-divider);
}

.github-pin__line {
  display: flex;
  align-items: center;
  gap: var(--space-8);
}

.github-pin__toggle {
  display: flex;
  flex: 1;
  align-items: baseline;
  gap: var(--space-6);
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.github-pin__number {
  flex-shrink: 0;
  color: var(--text-tertiary);
  font-size: var(--font-size-sm);
}

.github-pin__title {
  min-width: 0;
}

.github-pin__row.is-open .github-pin__title {
  white-space: normal;
}

.github-pin__ask,
.github-pin__job-ask,
.github-pin__row-action {
  flex-shrink: 0;
}

/* The shared stop glyph takes its size from where it is drawn; this is the
   trashcan's beside it, so a run's one button is the same size either way. */
.github-pin__cancel > .icon-stop {
  width: 0.875rem;
  height: 0.875rem;
}

.github-pin__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6);
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.github-pin__label,
.github-pin__badge {
  padding: 0 var(--space-6);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  color: var(--text-secondary);
}

.github-pin__checks {
  flex-shrink: 0;
  width: var(--space-8);
  height: var(--space-8);
  border-radius: var(--radius-pill);
  background: var(--text-tertiary);
}

.github-pin__checks[data-checks="pass"] { background: var(--success); }
.github-pin__checks[data-checks="fail"] { background: var(--danger); }
.github-pin__checks[data-checks="pending"] { background: var(--warning); }

.github-pin__detail {
  display: flex;
  flex-direction: column;
  gap: var(--stack-gap-tight);
  padding: var(--space-8);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  font-size: var(--font-size-sm);
}

.github-pin__body {
  max-height: 20rem;
  overflow: auto;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.github-pin__image {
  display: inline-flex;
  vertical-align: middle;
}

.github-pin__check-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin: 0;
  padding: 0;
  list-style: none;
}

.github-pin__check {
  display: flex;
  align-items: center;
  gap: var(--space-6);
}

/* The name takes the room, so a job's buttons line up at the end. */
.github-pin__check-name {
  flex: 1;
  min-width: 0;
}

/* The Ask an agent menu: each choice says what it will do, under its name. */
.github-ask-menu {
  min-width: 16rem;
  max-width: 24rem;
}

.github-ask-menu__item {
  width: 100%;
  text-align: start;
}

.github-ask-menu__text {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  white-space: normal;
}

.github-ask-menu__label {
  font-weight: var(--font-weight-medium);
}

.github-ask-menu__desc {
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
}

.github-ask-menu__note {
  margin: 0;
  padding: var(--space-6) var(--space-12);
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}
`);

/**
 * How long ago a moment was, as the active locale says it.
 * @param {string|undefined} iso - The moment, ISO 8601.
 * @returns {string} "3 days ago", or '' for no moment.
 */
function ago(iso) {
  const at = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(at)) return '';
  const seconds = Math.round((at - Date.now()) / 1000);
  /** @type {[Intl.RelativeTimeFormatUnit, number][]} */
  const units = [['year', 31_536_000], ['month', 2_592_000], ['day', 86_400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return formatRelativeTime(Math.round(seconds / size), unit, { numeric: 'auto' });
  }
  return formatRelativeTime(0, 'minute', { numeric: 'auto' });
}

/**
 * Whether a link is one to open: https, and nothing else.
 * @param {unknown} url - The link.
 * @returns {url is string} Whether it is.
 */
function isWebLink(url) {
  return typeof url === 'string' && /^https:\/\/[^\s]+$/.test(url);
}

/**
 * The app's spinner, hidden from assistive technology: what it stands in says
 * what is happening, as aria-busy or in words.
 * @param {string} [className] - More classes: `github-pin__spinner--lg` for a
 *   placeholder's.
 * @returns {HTMLElement} The spinner.
 */
function spinner(className = '') {
  const el = document.createElement('juggler-spinner');
  el.className = className ? `github-pin__spinner ${className}` : 'github-pin__spinner';
  el.setAttribute('role', 'none');
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/**
 * The text of a failure, in the active locale where the server sent it one.
 * @param {unknown} err - The failure.
 * @returns {string} Its text.
 */
function failureText(err) {
  const e = /** @type {{serverMessage?: {key?: unknown}}} */ (err ?? {});
  return serverText(e.serverMessage, extractErrorMessage(err));
}

/**
 * GitHub's collapsible sections, as Markdown the renderer keeps: the summary
 * in bold, the tags dropped, so the section reads open. Code fences are left
 * as written.
 * @param {string} text - An item's body.
 * @returns {string} The body without details/summary tags outside code.
 */
function unfoldDetails(text) {
  return text.split(/(^```[^\n]*\n[\s\S]*?^```)/m).map((part, i) => (i % 2 ? part : part
    .replace(/<\/?details\b[^>]*>/gi, '')
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_m, summary) => `**${String(summary).trim()}**\n`)))
    .join('');
}

/**
 * An item's body, drawn as GitHub draws it: Markdown with the HTML GitHub
 * allows. It goes through the app's markdown renderer, whose sanitiser is the
 * boundary for a stranger's markup as it is for a model's (no script, no
 * handlers, no custom elements, links opened outside the app). Two things
 * more: ids are dropped, so nothing in the body can shadow one of the app's,
 * and an image — which the page's content policy would not load — becomes a
 * link that opens it.
 * @param {string} text - The body, as written.
 * @returns {HTMLElement} The drawn body.
 */
function renderBody(text) {
  const el = createElement('div', 'markdown github-pin__body');
  el.innerHTML = renderMarkdown(unfoldDetails(text), { escapeXml: false });
  for (const node of el.querySelectorAll('[id]')) node.removeAttribute('id');
  for (const img of [...el.querySelectorAll('img')]) {
    const alt = (img.getAttribute('alt') ?? '').trim();
    const label = alt && alt.toLowerCase() !== 'image' ? t('Image: {name}', { name: alt }) : t('Image');
    const src = img.getAttribute('src');
    // Inside a link already, the image's words stand in the link; elsewhere
    // they are a button of their own.
    if (img.closest('a') || !isWebLink(src)) {
      img.replaceWith(document.createTextNode(`[${label}]`));
      continue;
    }
    const open = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-ghost github-pin__image'));
    open.type = 'button';
    open.title = src;
    open.append(createElement('span', '', label), createElement('span', 'icon-open-in-new'));
    open.addEventListener('click', () => openExternalURL(src));
    img.replaceWith(open);
  }
  decorateCodeBlocks(el);
  return el;
}

/**
 * What an earlier mount kept, when it holds for this one: kept for the same
 * config and workspace, and in the shape it was kept in.
 * @param {unknown} viewState - What the board handed back.
 * @param {string} configKey - The pin's config, as JSON.
 * @param {string} workspace - The workspace followed now.
 * @returns {KeptState|null} The kept state, or null.
 */
function keptStateFor(viewState, configKey, workspace) {
  const kept = /** @type {Partial<KeptState>|null} */ (viewState && typeof viewState === 'object' ? viewState : null);
  if (!kept || kept.config !== configKey || kept.workspace !== workspace) return null;
  if (kept.kind !== 'issues' && kept.kind !== 'prs' && kept.kind !== 'runs') return null;
  if (typeof kept.search !== 'string' || typeof kept.open !== 'number' || typeof kept.readAt !== 'number') return null;
  if (!Array.isArray(kept.items) || !Array.isArray(kept.details) || !Array.isArray(kept.cancelling)) return null;
  return /** @type {KeptState} */ (kept);
}

/**
 * GitHubPin — the open issues and pull requests, and the recent GitHub Actions
 * workflow runs, of the repository the visible conversation works in, each a
 * click away from a conversation about it.
 *
 * It reads through the github tool (github_ops.go), which runs the GitHub CLI
 * the user already has, logged in as they are: the pin stores no token and
 * asks for none. The tool is the client's alone, so nothing here is reachable
 * by the agent's tool calls.
 *
 * The tree is the visible conversation's workspace, followed as it changes,
 * and a hand-off starts its conversation there. Within it, a pin shows one
 * repository: the tree's own, or one in a subfolder (a submodule, say), picked
 * from the repositories the tree holds and kept in the pin's config, so the
 * choice outlives a restart. The board holds a pin per repository.
 *
 * Each row's Ask an agent opens a menu of what an agent can do with the item,
 * each choice saying whether it changes files, and where (`VERB_INFO`). A row
 * with nothing to offer — a run still in progress — has no such button. An
 * open run lists its jobs, and each finished job has an Ask an agent of its
 * own, for a conversation about that job alone.
 * Choosing one starts the conversation and sends its first message at once:
 * `lib/handoff.js`'s, the item's reference, never its text. Every row also
 * opens its item on GitHub; a run's row cancels the run while it is in
 * progress and deletes it once it has finished, each once the user confirms it.
 *
 * It draws no host toolbar: its head line names the repository and carries
 * every control, Refresh included.
 *
 * It reads when mounted, when the followed workspace moves, when the kind or
 * the search changes, on Refresh, after cancelling a run, and on coming back
 * into sight after a minute out of it. Nothing polls. A mount after switching
 * to another pin and back starts from what the last one kept (`KeptState`):
 * the tab, search and open item, drawn at once, and read again only when a
 * minute old. Each read of the list reads the open item
 * again too, so an open run's jobs are as fresh as the list above them. Each
 * read supersedes the one before it, which is aborted. A list is at most the fifty newest (the tool's limit), so
 * every row is drawn; a search reaches the rest of the issues and pull
 * requests, and filters the runs listed.
 * @class
 * @augments PinboardItemType
 */
class GitHubPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'github',
    name: 'GitHub',
    version: '1.0.0',
    description: 'Open issues, pull requests and Actions runs, each a click from a conversation about it',
    instances: 'multiple',
    toolbar: false,
    icon: 'icon-github',
    color: 'var(--text-primary)',
    order: 55,
  };

  /**
   * The repository the pin shows (lib/repo-path.js; absent for the tree's
   * own), and the item it opens on when its config names one: a kind, and a
   * positive whole number. Anything else is dropped.
   * @param {Record<string, unknown>} config - The pin's config.
   * @returns {Record<string, unknown>} What the pin keeps of it.
   */
  normalizeConfig(config) {
    const repo = cleanRepoPath(config?.repo) || '';
    const out = /** @type {Record<string, unknown>} */ (repo ? { repo } : {});
    const kind = config?.kind === 'prs' || config?.kind === 'issues' || config?.kind === 'runs' ? config.kind : undefined;
    const number = config?.number;
    if (!kind) return out;
    if (typeof number === 'number' && Number.isSafeInteger(number) && number > 0) return { ...out, kind, number };
    return { ...out, kind };
  }

  /**
   * Two pins are the same pin when they show the same repository: the item
   * each is open on is where its reader got to, not what it is.
   * @param {Record<string, unknown>} a - One config, normalized.
   * @param {Record<string, unknown>} b - The other, normalized.
   * @returns {boolean} Whether they show one repository.
   */
  isSameConfig(a, b) {
    return (a?.repo || '') === (b?.repo || '');
  }

  /**
   * A pin asked for again is moved to the item the request names, if it names one.
   * @param {Record<string, unknown>} existing - The pin's config, normalized.
   * @param {Record<string, unknown>} requested - The config asked for.
   * @returns {Record<string, unknown>|null} The config to store, or null.
   */
  revisit(existing, requested) {
    const asked = this.normalizeConfig(requested);
    if (!asked.kind) return null;
    const next = this.normalizeConfig({ ...asked, repo: existing?.repo });
    return JSON.stringify(next) === JSON.stringify(existing) ? null : next;
  }

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} True when there is a project to read.
   */
  canAdd(active) {
    return active?.project?.path ? true : t('No project');
  }

  /**
   * The tab names the repository when it is not the tree's own, so pins of
   * several repositories can be told apart.
   * @param {Record<string, unknown>} config - The pin's config, normalized.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's words.
   */
  describe(config) {
    const repo = cleanRepoPath(config?.repo) || '';
    return repo
      ? { title: t('GitHub: {repo}', { repo: repoName(repo) }), subtitle: repo }
      : { title: t('GitHub') };
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;
    const services = context.services;
    const config = this.normalizeConfig(context.pin.config);
    /** The pin's config as it stands, as JSON: what a kept state must match. */
    let configKey = JSON.stringify(config);

    /** @type {GitHubKind} */
    let kind = config.kind === 'prs' || config.kind === 'runs' ? config.kind : 'issues';
    let search = '';
    let workspace = services.workspaces?.followed?.() ?? '';
    const kept = keptStateFor(context.viewState, configKey, workspace);
    /** The repository shown: its folder in the tree, '' for the tree's own. */
    let repoPath = typeof config.repo === 'string' ? config.repo : '';
    /** @type {string[]|null} The repositories the tree holds, once read. */
    let repos = null;
    /** @type {AbortController|null} */
    let reposRead = null;
    /** The picker's options as last drawn, so a redraw leaves an open picker alone. */
    let pickerDrawn = '';

    /** @type {'reading'|'ready'|'problem'|'error'} */
    let status = 'reading';
    let problem = '';
    let failure = '';
    /** @type {GitHubRepo|null} */
    let repo = null;
    /** @type {GitHubEntry[]} */
    let items = [];
    /** The workspace the list on screen was read in: where its hand-offs start. */
    let listWorkspace = workspace;
    let readAt = 0;

    /** The item opened below its row, if any. */
    let open = typeof config.number === 'number' ? /** @type {number} */ (config.number) : 0;
    /** @type {Map<number, Detail>} */
    const details = new Map();
    /** A note under the bar: a hand-off that did not start, a run not deleted. */
    let notice = '';
    /** The runs being deleted, by id: their buttons are held off meanwhile. */
    const deleting = /** @type {Set<number>} */ (new Set());
    /**
     * The runs asked to stop, by id, until a read shows them stopped: GitHub
     * accepts at once and stops the jobs afterwards. Their buttons are held
     * off meanwhile.
     */
    const cancelling = /** @type {Set<number>} */ (new Set());

    if (kept) {
      kind = kept.kind;
      search = kept.search;
      open = kept.open;
      repos = kept.repos;
      for (const id of kept.cancelling) cancelling.add(id);
      if (kept.ready) {
        status = 'ready';
        repo = kept.repo;
        items = kept.items;
        readAt = kept.readAt;
        for (const [number, answer] of kept.details) details.set(number, { phase: 'read', answer });
      }
    }

    /** @type {AbortController|null} */
    let listRead = null;
    /** @type {AbortController|null} */
    let itemRead = null;

    /** The open Ask an agent menu's release, and the button it hangs from. */
    let releaseAsk = /** @type {(() => void)|null} */ (null);
    let askAnchor = /** @type {HTMLButtonElement|null} */ (null);

    const root = createElement('div', 'github-pin');
    const head = createElement('div', 'github-pin__head');
    const tabs = createElement('div', 'github-pin__tabs');
    tabs.setAttribute('role', 'tablist');
    const tabFor = (/** @type {GitHubKind} */ k) => {
      const tab = /** @type {HTMLButtonElement} */ (createElement('button', 'github-pin__tab'));
      tab.type = 'button';
      tab.dataset.kind = k;
      tab.setAttribute('role', 'tab');
      tab.addEventListener('click', () => {
        if (kind === k) return;
        kind = k;
        startOver();
        void readList();
      });
      return tab;
    };
    const issuesTab = tabFor('issues');
    const prsTab = tabFor('prs');
    const runsTab = tabFor('runs');
    tabs.append(issuesTab, prsTab, runsTab);

    const searchBox = /** @type {HTMLInputElement} */ (createElement('input', 'field-input field-input-sm github-pin__search'));
    searchBox.type = 'search';
    const settleSearch = debounce(() => {
      if (searchBox.value.trim() === search) return;
      search = searchBox.value.trim();
      void readList();
    }, SEARCH_SETTLE_MS);
    searchBox.addEventListener('input', () => settleSearch());
    searchBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      settleSearch.cancel();
      search = searchBox.value.trim();
      void readList();
    });
    const picker = /** @type {HTMLSelectElement} */ (createElement('select', 'field-input field-input-sm github-pin__repo'));
    picker.hidden = true;
    picker.addEventListener('change', () => {
      const next = cleanRepoPath(picker.value);
      if (next === null || next === repoPath) return;
      repoPath = next;
      startOver();
      // Kept in the pin's config, in place: the pin is already showing it, and
      // the board keeps the config, so the choice outlives a restart.
      const nextConfig = next ? { repo: next } : {};
      configKey = JSON.stringify(this.normalizeConfig(nextConfig));
      void context.updateConfig(nextConfig, { inPlace: true });
      context.descriptionChanged?.();
      void readList();
    });
    const glyph = createElement('span', 'github-pin__glyph');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.append(createElement('span', 'icon-github'));
    const name = createElement('span', 'github-pin__name');
    const link = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-sm btn-ghost github-pin__link'));
    link.type = 'button';
    const linkText = createElement('span', 'text-truncate');
    link.append(linkText, createElement('span', 'icon-open-in-new'));
    link.addEventListener('click', () => {
      const page = repo?.url;
      if (isWebLink(page)) openExternalURL(page);
    });
    const refresh = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-icon github-pin__refresh'));
    refresh.type = 'button';
    const refreshIcon = createElement('span', 'icon-refresh');
    const refreshSpinner = spinner();
    refresh.append(refreshIcon);
    /** Whether Refresh shows the spinner, so a redraw does not restart it. */
    let refreshBusy = false;
    refresh.addEventListener('click', () => {
      void readRepos();
      void readList();
    });
    head.append(glyph, name, picker, link, tabs, searchBox, refresh);
    const content = createElement('div', 'github-pin__content');
    root.append(head, content);
    container.replaceChildren(root);

    /**
     * Forget the list on screen: what is read next is a different list (the
     * other kind, another repository or tree), and the old one must not stand
     * under it while it is read.
     * @returns {void}
     */
    const startOver = () => {
      items = [];
      open = 0;
      details.clear();
    };

    /**
     * A read's own abort, also aborted when the pin goes.
     * @returns {AbortController} The controller.
     */
    const readController = () => {
      const ac = new AbortController();
      context.signal.addEventListener('abort', () => ac.abort(), { once: true });
      return ac;
    };

    /**
     * Read the list for the current kind, search and workspace, superseding
     * any read still out.
     * @returns {Promise<void>}
     */
    const readList = async () => {
      listRead?.abort();
      const ac = readController();
      listRead = ac;
      const at = workspace;
      status = 'reading';
      draw();
      try {
        const answer = /** @type {{repo: GitHubRepo, items: GitHubEntry[]}} */ (await services.ops.client(
          'github', 'list', { kind, ...(search ? { search } : {}), ...(repoPath ? { repo: repoPath } : {}) }, { workspace: at, signal: ac.signal },
        ));
        if (listRead !== ac || ac.signal.aborted) return;
        repo = answer.repo;
        items = Array.isArray(answer.items) ? answer.items : [];
        listWorkspace = at;
        status = 'ready';
        readAt = Date.now();
        for (const id of [...cancelling]) {
          if (items.find((i) => i.number === id)?.checks !== 'pending') cancelling.delete(id);
        }
        // What was read of an item is as old as the list it came under: the
        // open one is read again with the list, and the rest are read when
        // next opened.
        for (const number of [...details.keys()]) {
          if (number !== open) details.delete(number);
        }
        if (open) void readItem(open);
      } catch (err) {
        if (listRead !== ac || ac.signal.aborted) return;
        const code = /** @type {{code?: string}} */ (err ?? {}).code ?? '';
        status = PROBLEMS.has(code) ? 'problem' : 'error';
        problem = PROBLEMS.has(code) ? code : '';
        failure = failureText(err);
        repo = null;
        items = [];
      }
      draw();
    };

    /**
     * Read one item's detail, superseding any item read still out. A detail
     * already read stays on screen until the new one replaces it.
     * @param {number} number - The item.
     * @returns {Promise<void>}
     */
    const readItem = async (number) => {
      itemRead?.abort();
      const ac = readController();
      itemRead = ac;
      if (details.get(number)?.phase !== 'read') {
        details.set(number, { phase: 'reading' });
        draw();
      }
      try {
        const answer = /** @type {GitHubItem} */ (await services.ops.client(
          'github', 'item', { kind, number, ...(repoPath ? { repo: repoPath } : {}) }, { workspace, signal: ac.signal },
        ));
        if (itemRead !== ac || ac.signal.aborted) return;
        details.set(number, { phase: 'read', answer });
      } catch (err) {
        if (itemRead !== ac || ac.signal.aborted) return;
        details.set(number, { phase: 'failed', error: failureText(err) });
      }
      draw();
    };

    /**
     * Read which repositories the tree holds, for the picker. It runs no gh,
     * and a failure leaves the picker as it was.
     * @returns {Promise<void>}
     */
    const readRepos = async () => {
      reposRead?.abort();
      const ac = readController();
      reposRead = ac;
      try {
        const answer = /** @type {{repos?: unknown}} */ (await services.ops.client('github', 'repos', {}, { workspace, signal: ac.signal }));
        if (reposRead !== ac || ac.signal.aborted) return;
        repos = Array.isArray(answer?.repos)
          ? answer.repos.filter((r) => typeof r === 'string' && cleanRepoPath(r) === r)
          : [];
      } catch {
        if (reposRead !== ac || ac.signal.aborted) return;
      }
      draw();
    };

    /**
     * Show the picker when there is a choice to make — the tree holds more
     * than one repository, or the pin is set to one it does not hold — with
     * the repository shown chosen.
     * @returns {void}
     */
    const drawPicker = () => {
      const listed = repos ?? [];
      const choices = listed.includes(repoPath) ? listed : [repoPath, ...listed];
      picker.hidden = choices.length < 2;
      const key = JSON.stringify([choices, repoPath, t('Project root')]);
      if (key === pickerDrawn) return;
      pickerDrawn = key;
      picker.setAttribute('aria-label', t('Repository'));
      picker.title = t('Repository');
      picker.replaceChildren(...choices.map((path) => {
        const option = /** @type {HTMLOptionElement} */ (createElement('option', '', path || t('Project root')));
        option.value = path;
        return option;
      }));
      picker.value = repoPath;
    };

    /**
     * Where a conversation started from the list works, as the user knows it:
     * the workspace's name, or the project's, then the repository's folder.
     * @returns {string} The place.
     */
    const placeName = () => {
      const row = listWorkspace ? services.workspaces?.list?.().find((w) => w.id === listWorkspace) : null;
      const project = context.active?.project;
      const base = row?.label || listWorkspace
        || project?.displayName || (project?.path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || '/';
      return repoPath ? `${base}/${repoPath}` : base;
    };

    /** Close the Ask an agent menu, if it is open. */
    const closeAsk = () => {
      const release = releaseAsk;
      releaseAsk = null;
      askAnchor?.setAttribute('aria-expanded', 'false');
      askAnchor = null;
      release?.();
    };

    /**
     * Open the Ask an agent menu for an item: each verb the item offers, with
     * what it will do, then a line saying what choosing one does.
     * @param {GitHubEntry} item - The item.
     * @param {HTMLButtonElement} anchor - Its row's button, or its job's.
     * @param {GitHubJob} [job] - One of a run's jobs, to ask about that alone.
     * @returns {void}
     */
    const openAsk = (item, anchor, job) => {
      closeAsk();
      const surface = createElement('nav', 'dropdown-menu github-ask-menu is-open');
      const list = createElement('div', 'github-ask-menu__list');
      list.setAttribute('role', 'menu');
      list.setAttribute('aria-label', t('Ask an agent'));
      for (const verb of verbsFor(kind, item, job)) {
        const info = VERB_INFO[verb];
        const choice = /** @type {HTMLButtonElement} */ (createElement('button', 'menu-item github-ask-menu__item'));
        choice.type = 'button';
        choice.dataset.verb = verb;
        choice.setAttribute('role', 'menuitem');
        const text = createElement('span', 'github-ask-menu__text');
        text.append(
          createElement('span', 'github-ask-menu__label', t(info.label)),
          createElement('span', 'github-ask-menu__desc', t(info.description, { place: placeName() })),
        );
        choice.append(text);
        list.append(choice);
      }
      const note = createElement('p', 'github-ask-menu__note', t('Each starts a new conversation and sends it at once.'));
      surface.append(list, createElement('div', 'menu-divider'), note);
      const release = presentPopup({
        surface,
        anchor,
        id: 'github-ask-menu',
        align: 'right',
        onClose: () => { if (releaseAsk === release) closeAsk(); },
        insideSelectors: [surface],
      });
      releaseAsk = release;
      askAnchor = anchor;
      anchor.setAttribute('aria-expanded', 'true');
      surface.addEventListener('click', (event) => {
        const chosen = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-verb]'));
        const verb = /** @type {GitHubVerb|undefined} */ (chosen?.dataset.verb);
        if (!verb) return;
        closeAsk();
        void handOff(verb, item, anchor, job);
      });
      attachMenuKeyboard(list, { close: closeAsk });
    };

    /**
     * Start a conversation about an item, in the tree its list was read in.
     * @param {GitHubVerb} verb - What to ask.
     * @param {GitHubEntry} item - The item.
     * @param {HTMLButtonElement} [button] - The control that asked, held off meanwhile.
     * @param {GitHubJob} [job] - One of a run's jobs, to ask about that alone.
     * @returns {Promise<void>}
     */
    const handOff = async (verb, item, button, job) => {
      const message = repo && handoffMessage({ kind, verb, repo, item, ...(job ? { job } : {}) });
      if (!message) {
        notice = t('This item can\u2019t be handed to an agent: GitHub described it in a way Juggler doesn\u2019t recognise.');
        draw();
        return;
      }
      if (button) button.disabled = true;
      notice = '';
      try {
        await services.workspaces.startConversation({
          message: markUntranslated(message),
          name: conversationName(kind, item, job),
          workspace: listWorkspace,
        });
      } catch (err) {
        notice = t('Couldn\u2019t start the conversation. {error}', { error: failureText(err) });
        draw();
      } finally {
        if (button) button.disabled = false;
      }
    };

    /**
     * Delete a workflow run, once the user has said so, in the tree its list
     * was read in. It leaves the list when GitHub has deleted it.
     * @param {GitHubEntry} item - The run.
     * @returns {Promise<void>}
     */
    const deleteRun = async (item) => {
      if (deleting.has(item.number)) return;
      const confirm = /** @type {{showConfirm?: (message: string, title: string, options: object) => Promise<boolean>}} */ (/** @type {unknown} */ (window)).showConfirm;
      const shown = typeof item.runNumber === 'number' ? item.runNumber : item.number;
      const ok = await confirm?.(
        t('Run #{number} of {workflow}, \u201c{title}\u201d, and its logs and artifacts will be deleted from GitHub. This can\u2019t be undone.',
          { number: shown, workflow: item.workflow ?? '', title: item.title }),
        t('Delete this workflow run?'),
        { confirmText: t('Delete'), danger: true },
      );
      if (ok !== true || context.signal.aborted) return;
      const at = listWorkspace;
      const shownKind = kind;
      deleting.add(item.number);
      notice = '';
      draw();
      try {
        await services.ops.client('github', 'delete', { kind: 'runs', number: item.number, ...(repoPath ? { repo: repoPath } : {}) },
          { workspace: at, signal: context.signal });
        if (shownKind === kind && at === listWorkspace) {
          items = items.filter((i) => i.number !== item.number);
          details.delete(item.number);
          if (open === item.number) open = 0;
        }
      } catch (err) {
        if (context.signal.aborted) return;
        notice = t('Couldn\u2019t delete the run. {error}', { error: failureText(err) });
      } finally {
        deleting.delete(item.number);
      }
      if (!context.signal.aborted) draw();
    };

    /**
     * Cancel a workflow run in progress, once the user has said so, in the
     * tree its list was read in, then read the list again to see it stop.
     * The request is not tied to the pin's signal: the user has confirmed it,
     * and switching to another pin must not abandon it half-sent.
     * @param {GitHubEntry} item - The run.
     * @returns {Promise<void>}
     */
    const cancelRun = async (item) => {
      if (cancelling.has(item.number)) return;
      const confirm = /** @type {{showConfirm?: (message: string, title: string, options: object) => Promise<boolean>}} */ (/** @type {unknown} */ (window)).showConfirm;
      const shown = typeof item.runNumber === 'number' ? item.runNumber : item.number;
      const ok = await confirm?.(
        t('Run #{number} of {workflow}, \u201c{title}\u201d, will be stopped: its jobs still running are cancelled, and those not started won\u2019t run.',
          { number: shown, workflow: item.workflow ?? '', title: item.title }),
        t('Cancel this workflow run?'),
        { confirmText: t('Cancel run'), cancelText: t('Keep running') },
      );
      if (ok !== true || context.signal.aborted) return;
      const at = listWorkspace;
      const shownKind = kind;
      cancelling.add(item.number);
      notice = '';
      draw();
      try {
        await services.ops.client('github', 'cancel', { kind: 'runs', number: item.number, ...(repoPath ? { repo: repoPath } : {}) },
          { workspace: at });
        if (!context.signal.aborted && shownKind === kind && at === listWorkspace) void readList();
      } catch (err) {
        cancelling.delete(item.number);
        if (context.signal.aborted) return;
        notice = t('Couldn\u2019t cancel the run. {error}', { error: failureText(err) });
        draw();
      }
    };

    /**
     * What a problem says, and the control that deals with it.
     * @returns {HTMLElement} The note.
     */
    const problemNote = () => {
      const note = createElement('div', 'github-pin__note');
      /**
       * @param {string} label - What it says.
       * @param {() => void} run - What it does.
       * @returns {HTMLButtonElement} The button.
       */
      const button = (label, run) => {
        const b = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-sm btn-neutral', label));
        b.type = 'button';
        b.addEventListener('click', run);
        return b;
      };
      const loginInTerminal = () => void services.app?.openPin?.('terminal', { command: 'gh auth login' });
      switch (problem) {
        case 'GH_MISSING':
          note.append(
            createElement('p', '', t('The GitHub CLI (gh) isn\u2019t installed. Install it from {url}, then run {command} in a terminal.', { url: GH_HOME, command: 'gh auth login' })),
            button(t('Get the GitHub CLI'), () => openExternalURL(GH_HOME)),
          );
          break;
        case 'GH_UNAUTHENTICATED':
          note.append(
            createElement('p', '', t('The GitHub CLI isn\u2019t logged in. Run {command} in a terminal, then refresh.', { command: 'gh auth login' })),
            button(t('Open a terminal'), loginInTerminal),
          );
          break;
        case 'GH_NO_REPOSITORY':
          note.append(createElement('p', '', t('This folder isn\u2019t a GitHub repository: none of its git remotes is on GitHub.')));
          if (!picker.hidden) note.append(createElement('p', '', t('Choose another of the project\u2019s repositories above.')));
          break;
        case 'GH_NO_SUCH_REPOSITORY':
          note.append(createElement('p', '', t('This tree has no repository at {path}. Choose another above.', { path: repoPath })));
          break;
        default:
          note.append(createElement('p', '', t('Open a project to see its GitHub issues and pull requests.')));
      }
      return note;
    };

    /**
     * An Ask an agent button.
     * @param {string} className - Its own class, beside the shared ones.
     * @param {() => void} onOpen - Opens its menu; it is handed the button.
     * @returns {HTMLButtonElement} The button.
     */
    const askButton = (className, onOpen) => {
      const ask = /** @type {HTMLButtonElement} */ (createElement('button', `btn btn-xs btn-neutral ${className}`));
      ask.type = 'button';
      ask.setAttribute('aria-haspopup', 'menu');
      ask.setAttribute('aria-expanded', 'false');
      ask.append(createElement('span', '', t('Ask an agent')), createElement('span', 'icon-chevron-down'));
      ask.addEventListener('click', onOpen);
      return ask;
    };

    /**
     * An item's detail, below its row.
     * @param {number} number - The item.
     * @returns {HTMLElement} The detail.
     */
    const detailFor = (number) => {
      const box = createElement('div', 'github-pin__detail');
      box.dataset.number = String(number);
      const detail = details.get(number);
      if (!detail || detail.phase === 'reading') {
        const reading = createElement('p', 'github-pin__reading');
        reading.setAttribute('role', 'status');
        reading.append(spinner(), createElement('span', '', t('Reading\u2026')));
        box.append(reading);
        return box;
      }
      if (detail.phase === 'failed') {
        box.append(createElement('p', 'github-pin__note', t('Couldn\u2019t read it. {error}', { error: detail.error })));
        return box;
      }
      const { answer } = detail;
      // A run has no body: its jobs are what it says.
      if (kind !== 'runs') {
        box.append(answer.body ? renderBody(answer.body) : createElement('p', 'github-pin__note', t('No description.')));
      }
      if (answer.truncated) box.append(createElement('p', 'github-pin__note', t('Cut short: open it on GitHub to read the rest.')));
      const checks = Array.isArray(answer.checks) ? answer.checks : [];
      if (checks.length) {
        const list = createElement('ul', 'github-pin__check-list');
        for (const check of checks) {
          const li = createElement('li', 'github-pin__check');
          const dot = createElement('span', 'github-pin__checks');
          dot.dataset.checks = check.state;
          li.append(dot, createElement('span', 'github-pin__check-name text-truncate', check.workflow ? `${check.workflow} / ${check.name}` : check.name));
          if (isWebLink(check.url)) {
            const url = check.url;
            const link = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-xs btn-ghost', t('Details')));
            link.type = 'button';
            link.addEventListener('click', () => openExternalURL(url));
            li.append(link);
          }
          // A run's job, named by its id, can be handed off alone.
          const job = kind === 'runs' && typeof check.job === 'number' ? { job: check.job, name: check.name, state: check.state } : null;
          if (job && verbsFor(kind, answer.item, job).length) {
            const ask = askButton('github-pin__job-ask', () => openAsk(answer.item, ask, job));
            ask.dataset.job = String(job.job);
            li.append(ask);
          }
          list.append(li);
        }
        box.append(list);
      }
      return box;
    };

    /**
     * One item's row: what it is, and what can be done with it.
     * @param {GitHubEntry} item - The item.
     * @returns {HTMLElement} The row.
     */
    const rowFor = (item) => {
      const row = createElement('li', 'github-pin__row');
      row.dataset.number = String(item.number);
      const isOpen = open === item.number;
      row.classList.toggle('is-open', isOpen);

      const line = createElement('div', 'github-pin__line');
      const toggle = /** @type {HTMLButtonElement} */ (createElement('button', 'github-pin__toggle'));
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(isOpen));
      if (kind === 'prs') {
        const dot = createElement('span', 'github-pin__checks');
        dot.dataset.checks = item.checks || 'none';
        dot.title = item.checks === 'fail' ? t('Checks failing') : item.checks === 'pending' ? t('Checks running') : item.checks === 'pass' ? t('Checks passed') : t('No checks');
        toggle.append(dot);
      } else if (kind === 'runs') {
        const dot = createElement('span', 'github-pin__checks');
        dot.dataset.checks = item.checks || 'none';
        dot.title = item.checks === 'fail' ? t('Run failed') : item.checks === 'pending' ? t('Run in progress') : item.checks === 'pass' ? t('Run succeeded') : t('Run cancelled or skipped');
        toggle.append(dot);
      }
      // A run is shown by its number among its workflow's runs, as GitHub
      // shows it; its id stays the row's key.
      const shown = kind === 'runs' && typeof item.runNumber === 'number' ? item.runNumber : item.number;
      // Text, never markup: a title is whatever its author typed.
      toggle.append(createElement('span', 'github-pin__number', `#${shown}`), createElement('span', 'github-pin__title text-truncate', item.title));
      toggle.addEventListener('click', () => {
        open = isOpen ? 0 : item.number;
        if (open && details.get(open)?.phase !== 'read') void readItem(open);
        else draw();
      });

      const ask = askButton('github-pin__ask', () => openAsk(item, ask));
      line.append(toggle);
      if (verbsFor(kind, item).length) line.append(ask);

      const page = item.url;
      if (isWebLink(page)) {
        const openIt = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-icon btn-sm btn-ghost github-pin__row-action github-pin__open'));
        openIt.type = 'button';
        openIt.title = t('Open on GitHub');
        openIt.setAttribute('aria-label', t('Open on GitHub'));
        openIt.append(createElement('span', 'icon-open-in-new'));
        openIt.addEventListener('click', () => openExternalURL(page));
        line.append(openIt);
      }
      // Every run row has one button in the last column, so the column lines
      // up: a run still going is cancelled, and GitHub refuses to delete one,
      // so a finished one is deleted.
      if (kind === 'runs' && item.checks === 'pending') {
        const asked = cancelling.has(item.number);
        const stop = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-icon btn-sm btn-ghost github-pin__row-action github-pin__cancel'));
        stop.type = 'button';
        stop.disabled = asked;
        stop.title = asked ? t('Cancelling\u2026') : t('Cancel run');
        stop.setAttribute('aria-label', stop.title);
        stop.append(createElement('span', 'icon-stop'));
        stop.addEventListener('click', () => void cancelRun(item));
        line.append(stop);
      } else if (kind === 'runs') {
        const remove = /** @type {HTMLButtonElement} */ (createElement('button', 'btn btn-icon btn-sm btn-ghost github-pin__row-action github-pin__delete'));
        remove.type = 'button';
        remove.disabled = deleting.has(item.number);
        remove.title = t('Delete run');
        remove.setAttribute('aria-label', remove.title);
        remove.append(createElement('span', 'icon-trashcan'));
        remove.addEventListener('click', () => void deleteRun(item));
        line.append(remove);
      }

      const meta = createElement('div', 'github-pin__meta');
      if (item.draft) meta.append(createElement('span', 'github-pin__badge', t('Draft')));
      for (const label of item.labels ?? []) meta.append(createElement('span', 'github-pin__label', label.name));
      const when = ago(item.updatedAt);
      if (kind === 'runs') {
        if (item.branch) meta.append(createElement('span', 'github-pin__label', item.branch));
        const workflow = item.workflow ?? '';
        meta.append(createElement('span', '', when
          ? t('{workflow} \u00b7 {event} \u00b7 updated {when}', { workflow, event: item.event ?? '', when })
          : workflow));
      } else {
        meta.append(createElement('span', '', when
          ? t('{author} \u00b7 updated {when}', { author: item.author ?? '', when })
          : item.author ?? ''));
      }

      row.append(line, meta);
      if (isOpen) row.append(detailFor(item.number));
      return row;
    };

    /**
     * Draw the state the pin is in now.
     * @returns {void}
     */
    function draw() {
      // The rows are drawn afresh, and an open menu would hang from a button
      // no longer on the page.
      closeAsk();
      drawPicker();
      name.textContent = t('GitHub');
      name.hidden = !picker.hidden || !!repo;
      link.hidden = !repo || !isWebLink(repo.url);
      linkText.textContent = repo?.nameWithOwner ?? '';
      link.title = t('Open on GitHub');
      refresh.setAttribute('aria-label', t('Refresh'));
      refresh.title = t('Refresh');
      const busy = status === 'reading';
      root.setAttribute('aria-busy', String(busy));
      if (busy !== refreshBusy) {
        refreshBusy = busy;
        refresh.replaceChildren(busy ? refreshSpinner : refreshIcon);
      }
      root.dataset.state = status;
      if (problem && status === 'problem') root.dataset.problem = problem;
      else delete root.dataset.problem;
      issuesTab.textContent = t('Issues');
      prsTab.textContent = t('Pull requests');
      runsTab.textContent = t('Actions');
      issuesTab.setAttribute('aria-selected', String(kind === 'issues'));
      prsTab.setAttribute('aria-selected', String(kind === 'prs'));
      runsTab.setAttribute('aria-selected', String(kind === 'runs'));
      searchBox.placeholder = kind === 'prs' ? t('Search open pull requests') : kind === 'runs' ? t('Filter recent runs') : t('Search open issues');
      searchBox.setAttribute('aria-label', searchBox.placeholder);

      /** @type {HTMLElement[]} */
      const parts = [];
      if (notice) parts.push(createElement('p', 'github-pin__note', notice));
      if (status === 'problem') {
        parts.push(problemNote());
      } else if (status === 'error') {
        parts.push(createElement('p', 'github-pin__note', t('Couldn\u2019t read GitHub. {error}', { error: failure })));
      } else if (status === 'reading' && !items.length) {
        const waiting = createElement('div', 'github-pin__waiting');
        waiting.setAttribute('role', 'status');
        waiting.append(spinner('github-pin__spinner--lg'), createElement('span', '', t('Reading GitHub\u2026')));
        parts.push(waiting);
      } else {
        // The item the pin was opened on comes first when the list does not
        // hold it: older than the newest fifty, or not matching the search.
        if (open && !items.some((i) => i.number === open)) {
          const detail = details.get(open);
          if (detail?.phase === 'read') {
            const list = createElement('ul', 'github-pin__list');
            list.append(rowFor(detail.answer.item));
            parts.push(list);
          } else {
            parts.push(detailFor(open));
          }
        }
        if (items.length) {
          const list = createElement('ul', 'github-pin__list');
          for (const item of items) list.append(rowFor(item));
          parts.push(list);
        } else if (status === 'ready') {
          /** @type {Record<GitHubKind, string>} */
          const none = { issues: t('No open issues.'), prs: t('No open pull requests.'), runs: t('No recent workflow runs.') };
          parts.push(createElement('p', 'github-pin__note', !search ? none[kind]
            : kind === 'runs' ? t('No recent run matches \u201c{search}\u201d.', { search })
              : t('Nothing open matches \u201c{search}\u201d.', { search })));
        }
      }
      content.replaceChildren(...parts);
    }

    const stopFollowing = services.workspaces?.onChange?.(() => {
      const next = services.workspaces.followed();
      if (next === workspace) return;
      workspace = next;
      startOver();
      void readRepos();
      void readList();
    }) ?? (() => {});

    const stopWatchingSight = context.visibility?.onChange?.((visible) => {
      if (visible && status !== 'reading' && Date.now() - readAt > STALE_MS) void readList();
    }) ?? (() => {});

    searchBox.value = search;
    draw();
    void readRepos();
    // What was kept is drawn as it stands, in this task, so the board's scroll
    // lands where the reader left it; it is read again only once it is as
    // stale as coming back into sight would find it.
    if (!kept || status !== 'ready' || Date.now() - readAt > STALE_MS) void readList();
    else if (open && details.get(open)?.phase !== 'read') void readItem(open);

    return {
      update(next) { context = next; },
      focus() { searchBox.focus(); },
      /** @returns {KeptState} What the next mount draws at once. */
      saveViewState() {
        /** @type {[number, GitHubItem][]} */
        const read = [];
        for (const [number, detail] of details) {
          if (detail.phase === 'read') read.push([number, detail.answer]);
        }
        return {
          config: configKey,
          workspace: listWorkspace,
          kind,
          search,
          open,
          ready: status === 'ready',
          repo,
          items,
          readAt,
          details: read,
          repos,
          cancelling: [...cancelling],
        };
      },
      teardown() {
        closeAsk();
        settleSearch.cancel();
        listRead?.abort();
        itemRead?.abort();
        reposRead?.abort();
        stopFollowing();
        stopWatchingSight();
      },
    };
  }
}

export default GitHubPin;
