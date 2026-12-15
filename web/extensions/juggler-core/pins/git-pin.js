//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
import { translator, formatNumber, markForTranslation, markUntranslated, serverText } from 'juggler/i18n';
import { createElement, createReviewPanel, errorText, injectStylesOnce, shortcutMatches } from 'juggler/ui';
import { pinEmpty } from '../lib/pin-empty.js';
import {
  branchPhrase,
  divergencePhrase,
  repoLabel,
  truncationNote,
} from '../lib/git-status.js';
import {
  DEFAULT_SCOPE,
  SCOPE_PRESETS,
  SCOPE_SYNTAX,
  TURN_SCOPE,
  compareRepoOf,
  comparisonName,
  normalizeGitPinParameters,
  isPinned,
  pinnedWorkspace,
  treeKeyOf,
  normalizeRecent,
  normalizeScope,
  scopeName,
  scopePreset,
  turnConversation,
} from '../lib/git-scope.js';
import { createAbsence } from './git/absence.js';
import { createActions } from './git/actions.js';
import { createBusy, waiting } from './git/busy.js';
import { createChangesPlace } from './git/changes-place.js';
import { createCommandLog } from './git/command-log.js';
import { createHead } from './git/head.js';
import { createHistoryPlace } from './git/history-place.js';
import { inlineError } from './git/inline-error.js';
import { createMenuSelect } from './git/menu-select.js';
import { hasSidebar, markHeight, measureMode } from './git/layout.js';
import { reviewFile } from './git/manifest.js';
import { branchOf, createOperationBanner } from './git/operation-banner.js';
import { askText, chooseAction, closePopover, confirmAction } from './git/popover.js';
import { NETWORK_KINDS, isRunningNetworkJob, primaryOf } from './git/primary.js';
import { createRefsPlace } from './git/refs-place.js';
import { applySplits, createSplitHandle, normalizeSplits } from './git/splitter.js';
import { createToast } from './git/toast.js';
import { injectGitClientStyles } from './git/styles.js';
import { createTreeEvents } from './git/tree-events.js';
import { gitClientOf } from '../lib/git-client.js';

const t = translator('@juggler/core');

injectStylesOnce('git-pin-styles', `
.git-pin__place--review {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: var(--pane-inset) var(--pane-inset) 0;
}

.git-pin__place--review[hidden] {
  display: none;
}

.git-pin__quiet {
  color: var(--text-tertiary);
}


.git-pin__content {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.git-pin__scope-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--toolbar-gap);
  margin-bottom: var(--stack-gap);
  font-size: var(--font-size-meta);
}

/* In the review panel's scope row, which spaces it. */
.git-pin__scope-bar--in-panel {
  margin-bottom: 0;
}

/* The select and the input are .field-input .field-input-xs. */
.git-pin__scope-input {
  flex: 1 1 12rem;
  min-width: 8rem;
  font-family: var(--font-mono);
}

.git-pin__scope-label {
  color: var(--text-secondary);
}

/* The scope control's row while there is no review panel to stand in: laid
   out as the panel's own scope row, so the control does not move. */
.git-pin__scope-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--stack-gap-tight) var(--space-12);
  margin-bottom: var(--stack-gap);
  color: var(--text-secondary);
  font-size: var(--font-size-meta);
}

/* What an expression may be, on a line of its own under the field. */
.git-pin__scope-hint {
  flex: 1 0 100%;
  color: var(--text-tertiary);
}

.git-pin__scope-hint[hidden],
.git-pin__scope-back[hidden] {
  display: none;
}

`);

/** What a pin with the default scope compares, said once, at the top, in words (English source text). */
const SCOPE_LABEL = markForTranslation('Working tree against HEAD');

/**
 * How a scope line is worded: `t` for the line on screen, {@link english} for
 * the words a comment stores.
 * @typedef {(source: string, params?: Record<string, unknown>) => string} Wording
 */

/**
 * A message in its English source, its `{params}` filled in. A comment stores
 * the scope line it was written under, and the review message hands it to the
 * model (`Comparing {scopeLabel}:`), so those words stay English whatever the
 * UI's language. The scope messages hold plain placeholders only.
 * @type {Wording}
 */
function english(source, params) {
  return markUntranslated(source.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? '')));
}

/** The places, in the switcher's order, with their names and what each is for (English source text). */
const PLACES = /** @type {const} */ ([
  { id: 'changes', label: markForTranslation('Changes'), hint: markForTranslation('Stage and commit your changes') },
  { id: 'history', label: markForTranslation('History'), hint: markForTranslation('Browse the commits') },
  { id: 'review', label: markForTranslation('Compare'), hint: markForTranslation('See what changed between two states of the tree, and comment on it for the agent') },
  { id: 'refs', label: markForTranslation('Refs'), hint: markForTranslation('Worktrees, branches, tags and stashes') },
]);

/** @typedef {'changes'|'history'|'review'|'refs'} PlaceId */

/** @type {ReadonlySet<string>} The places a full or column pin shows the Refs list beside, as a sidebar. */
const BESIDE_SIDEBAR = new Set(['changes', 'history', 'review']);

/**
 * What the pin asks of each place.
 * @typedef {object} PinPlace
 * @property {HTMLElement} element - The place; its `data-level`, if any, says
 *   which pane a stack shows.
 * @property {() => void} shown - It was brought forward.
 * @property {() => void} refresh - Read again.
 * @property {() => void} setTree - The pin names another tree.
 * @property {(event: KeyboardEvent) => boolean} handleKey - A key outside a text field; true when used.
 * @property {() => void} focus - Focus it.
 * @property {() => void} teardown - Stop.
 */

/**
 * @param {unknown} value - A config's `place`.
 * @returns {value is PlaceId} Whether it names a place.
 */
function isPlace(value) {
  return PLACES.some((p) => p.id === value);
}

/**
 * The place a config asks for: the place last chosen, else Review for a pin
 * scoped to something other than the working tree (how the agent opens it on a
 * commit or a range), else History, the place most visits are for. A scope
 * chosen within the pin saves Review as the place too, so a saved place is
 * never older than the scope beside it.
 * @param {Record<string, unknown>} config - The pin's config.
 * @returns {PlaceId} The place.
 */
function placeOf(config) {
  if (isPlace(config?.place)) return config.place;
  return normalizeScope(config?.scope) !== DEFAULT_SCOPE ? 'review' : 'history';
}

/**
 * The Refs sections the user folded or opened, by id: `config.sections`, or,
 * from a config written before that, `config.folded`'s list of folded ones.
 * @param {Record<string, unknown>} config - The pin's config.
 * @returns {Record<string, 'open'|'folded'>} The choices.
 */
function sectionChoices(config) {
  /** @type {Record<string, 'open'|'folded'>} */
  const out = {};
  const sections = config?.sections;
  if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
    for (const [id, choice] of Object.entries(sections)) {
      if (choice === 'open' || choice === 'folded') out[id] = choice;
    }
    return out;
  }
  if (Array.isArray(config?.folded)) {
    for (const id of config.folded) if (typeof id === 'string') out[id] = 'folded';
  }
  return out;
}

/** The select's value for "type an expression". */
const CUSTOM = 'custom';

/** The select's value for a comparison opened from elsewhere, which no expression can be. */
const VISIT = '\u0000visit';

/** The select's value for the pin's own comparison of commits, named in words ({@link comparisonName}). */
const NAMED = '\u0000named';

/**
 * A short object id, as a person reads one.
 * @param {string|undefined} id - The id.
 * @returns {string} Its first seven characters, or ''.
 */
function shortId(id) {
  return id ? id.slice(0, 7) : '';
}

/**
 * The repository a scope resolved the same way in everywhere — which is the
 * ordinary case, and the only one a single line can say honestly.
 * @param {import('../lib/git-client.js').GitReview} review - What the server reported.
 * @returns {import('../lib/git-client.js').GitReviewRepo|null} One of
 *   them, or null when they disagree or none resolved anything.
 */
function uniformResolution(review) {
  const repos = (review.repos || []).filter((repo) => repo.base);
  const first = repos[0];
  if (!first) return null;
  const same = repos.every((repo) => repo.base === first.base
    && repo.target === first.target && repo.baseName === first.baseName);
  return same ? first : null;
}

/**
 * The scope line for one review, whole: what a comment written in it stores,
 * and what the model reads (on screen, {@link scopeDetail} says only what the
 * control beside it does not). A workspace's tree is named in it: the pin
 * follows the visible conversation, so the same pin shows the project one moment
 * and a worktree the next, and without the name the two read identically. Any
 * scope but the default is named as it was asked for, with the commits it came
 * to, since `main` today is not `main` yesterday.
 * @param {import('../lib/git-client.js').GitReview} review - What the server reported.
 * @param {string} scope - The scope the review was asked for.
 * @param {Wording} say - `t` for the screen, {@link english} for a comment.
 * @returns {string} e.g. 'Working tree of feat/tunnels against HEAD'.
 */
function scopeLabel(review, scope, say) {
  if (scope === DEFAULT_SCOPE) {
    return review.workspace
      ? say(markForTranslation('Working tree of {workspace} against HEAD'), { workspace: review.workspace })
      : say(SCOPE_LABEL);
  }
  // The dropdown beside this already names the preset, so the line says only
  // what it came to. A range is followed by its two commits; a comparison with
  // one commit by that commit, in brackets after the name it was asked by.
  const resolved = uniformResolution(review);
  // The server's label is its English, and its message the same words for the
  // screen; a comment keeps the English. A range has no message: its label is
  // git's notation, shown as the server gave it.
  const named = review.scope?.label || scope;
  let label = say === english ? named : serverText(review.scope?.labelMessage, named);
  if (scope === '@branch' && resolved?.baseName) {
    label = say(markForTranslation('Working tree against the merge-base with {base}'), { base: resolved.baseName });
  }
  if (review.workspace) label = say(markForTranslation('{label} in {workspace}'), { label, workspace: review.workspace });
  if (!resolved) return label;
  return resolved.target
    ? say(markForTranslation('{label} · {base}..{target}'),
      { label, base: shortId(resolved.base), target: shortId(resolved.target) })
    : say(markForTranslation('{label} ({base})'), { label, base: shortId(resolved.base) });
}

/**
 * The commits a comparison came to, in words: two for a range, one for a
 * comparison against a commit.
 * @param {{base?: string, target?: string}} resolved - What the server resolved it to.
 * @returns {string} e.g. 'abc1234 to def5678', 'against abc1234'.
 */
function resolvedPhrase(resolved) {
  return resolved.target
    ? t('{base} to {target}', { base: shortId(resolved.base), target: shortId(resolved.target) })
    : t('against {base}', { base: shortId(resolved.base) });
}

/**
 * What the scope row says beside the control, on screen. The control already
 * names a preset — its full meaning is the control's tooltip — so this says
 * only what that name leaves out: the tree, for a workspace's; the branch a
 * branch is measured from; the commits anything but the working tree came to,
 * since `main` today is not `main` yesterday. An expression is shown as typed.
 * A comparison opened from elsewhere (a stash) is named by the control, which
 * offers it by the words it came with, so this says nothing of it but the tree.
 * The comment's own words are {@link scopeLabel}'s.
 * @param {import('../lib/git-client.js').GitReview} review - What the server reported.
 * @param {string} scope - The scope the review was asked for.
 * @param {string} [named] - The words of a comparison opened from elsewhere.
 * @returns {string} The phrase, '' when the control says it all.
 */
function scopeDetail(review, scope, named) {
  const resolved = uniformResolution(review);
  /** @type {string[]} */
  const parts = [];
  if (!named) {
    // An expression in the server's words where it has them (a range is git's
    // notation, shown as given).
    if (!scopePreset(scope)) parts.push(serverText(review.scope?.labelMessage, review.scope?.label || scope));
    else if (scope === '@branch' && resolved?.baseName) parts.push(t('measured from {base}', { base: resolved.baseName }));
  }
  if (review.workspace) parts.push(t('in {workspace}', { workspace: review.workspace }));
  if (resolved && scope !== DEFAULT_SCOPE && !named) parts.push(resolvedPhrase(resolved));
  // The repositories that do not have the commits compared: not failures, just
  // not part of this comparison, so counted rather than each listed.
  const without = (review.without || []).length;
  if (without > 0) {
    parts.push(t('{count, plural, one {not in # other repository} other {not in # other repositories}}', { count: without }));
  }
  return parts.join(' · ');
}

/**
 * Whether a review reached nothing for one reason the server has already said
 * once for all of them: every repository failed, listed no file, and failed in
 * the very words of a warning — a revision none of them has. There is no panel
 * to show then, only that sentence. A repository that failed for its own
 * reason (one git could not read) is still listed with it.
 * @param {import('../lib/git-client.js').GitReview} review - What the server reported.
 * @returns {boolean} Whether nothing was reached.
 */
function reachedNothing(review) {
  const repos = review.repos || [];
  const said = new Set(review.warnings || []);
  return repos.length > 0 && repos.every((repo) => repo.error && said.has(repo.error) && (repo.files || []).length === 0);
}

/**
 * A repository's second line. Reviewing the working tree, it is where HEAD is
 * and how far that has drifted from what it tracks. Reviewing anything else,
 * it is what the comparison came to here — said once, on the scope row, when
 * every repository came to the same.
 * @param {import('../lib/git-client.js').GitReviewRepo} repo - The repository.
 * @param {string} scope - The scope the review was asked for.
 * @param {boolean} uniform - Whether every repository resolved it alike.
 * @returns {string} The phrase, e.g. 'develop · 2 ahead · abcdef1'.
 */
function repoDetail(repo, scope, uniform) {
  if (scope !== DEFAULT_SCOPE) return !uniform && repo.base ? resolvedPhrase(repo) : '';
  /** @type {string[]} */
  const parts = [branchPhrase(repo)];
  if (repo.upstream) parts.push(`→ ${repo.upstream}`);
  const divergence = divergencePhrase(repo);
  if (divergence) parts.push(divergence);
  else if (repo.upstream) parts.push(t('Up to date'));
  if (repo.initial) parts.push(t('No commits yet'));
  else if (repo.head) parts.push(repo.head.slice(0, 7));
  return parts.filter(Boolean).join(' · ');
}

/**
 * What could not be read here, in git's own words. Listing a repository with its
 * complaint is the whole point of listing it: dropping it would turn "I could
 * not read this" into "there is nothing here".
 * @param {import('../lib/git-client.js').GitReviewRepo} repo - The repository.
 * @returns {string} The note, or '' when there is nothing to say.
 */
function repoNote(repo) {
  return [repo.error || '', truncationNote(repo)].filter(Boolean).join(' ');
}

/**
 * The review manifest as the panel takes it: groups and files, already worded.
 * The panel knows nothing about git, so everything git-shaped is said here.
 * @param {import('../lib/git-client.js').GitReview} review - What the server reported.
 * @param {string} scope - The scope it was asked for.
 * @param {{label: string, comment: string}|null} [named] - The words of a
 *   comparison opened from elsewhere: on screen, and as a comment stores them.
 * @returns {any} The manifest.
 */
function toManifest(review, scope, named = null) {
  const repos = review.repos || [];
  // Only a lone repo at the project root goes unnamed; anything else is one of
  // several, and an unlabelled block would not say which.
  const showNames = !(repos.length === 1 && !repos[0]?.path);
  const uniform = uniformResolution(review) !== null;
  return {
    scope: scopeDetail(review, scope, named?.label),
    commentScope: named ? named.comment : scopeLabel(review, scope, english),
    scopeKey: scope === DEFAULT_SCOPE ? '' : scope,
    complete: review.complete === true,
    warnings: review.warnings || [],
    warningMessages: review.warningMessages,
    groups: repos.map((repo) => ({
      key: repo.path || '',
      name: showNames ? repoLabel(review.root, repo.path) : '',
      detail: repoDetail(repo, scope, uniform),
      note: repoNote(repo),
      // A comparison ending at a commit shows that commit's files, not the
      // ones on disk today, which Open and Reveal would reach.
      files: (repo.files || []).map((file) => reviewFile(review.root, repo.path, file, { past: Boolean(repo.target) })),
    })),
  };
}

/**
 * GitPin — the project's working tree, in the space to review it in.
 *
 * The info card beside it answers "is there anything uncommitted"; this answers
 * "what, exactly, and what is wrong with it". The complete tree against `HEAD`,
 * a file at a time, with comments written onto the lines they are about and sent
 * to the conversation as one ordinary message.
 *
 * Each pin keeps a scope in its config — the working tree against `HEAD` unless
 * it says otherwise, or what is staged, a branch, a commit range — so a board can
 * hold one pin per comparison, and the type is multiple-instance for that reason
 * alone: two pins with the same scope are one pin.
 *
 * Git is the authority here, and nothing is attributed to anyone. A transcript
 * cannot establish what changed — shell commands, formatters, generators and
 * hand edits all miss it — so the question this answers is the one git can
 * answer: what am I currently going to commit?
 *
 * The manifest is a deliberate read, not a poll: the file watcher never reports
 * anything under `.git`, so `Refresh` is how the user asks again. Only the file
 * being read is fetched as a patch, because a dirty tree of four hundred files
 * is not four hundred diffs.
 * @class
 * @augments PinboardItemType
 */
class GitPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'git',
    name: 'Git',
    version: '1.0.0',
    description: 'Review changes, comment on diffs, commit and push',
    // Where a project's work is reviewed and shipped, so a new board opens on it.
    order: 10,
    icon: 'icon-git-branch',
    color: 'var(--pin-colour-git)',
    defaultPin: true,
    instances: 'multiple',
    // Kept mounted across tab switches: the History session, the selections,
    // the open diff and every scroller's position are a reader's place that
    // config cannot rebuild, and the tree's watch keeps the pin current while
    // it is out of sight.
    retain: true,
    // The head line names the repository and branch and carries Refresh: a
    // board toolbar above it would be a second header saying less.
    toolbar: false,
  };

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} True when there is a project whose tree to read.
   */
  canAdd(active) {
    return active?.project?.path ? true : t('No project');
  }

  /**
   * The title and what the pin is for. `describe` is called during layout and
   * may not do work, so it cannot read the tree — the branch and the counts are
   * in the body, which has the service. A scoped pin says its scope, which is
   * what tells two Git tabs apart. The title is the manifest name, which the
   * host translates in this extension's catalogue.
   * @param {Record<string, unknown>} [config] - The pin's config.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's words.
   */
  describe(config) {
    const scope = normalizeScope(config?.scope);
    if (scope === DEFAULT_SCOPE) return { title: this.name, subtitle: t('Review changes') };
    return { title: this.name, subtitle: comparisonName(scope, compareRepoOf(config)) || scopeName(scope) };
  }

  /**
   * The scope, folded, and the expressions this pin remembers. Anything else a
   * config carries — `agentRequested`, say — is kept as it was.
   * @param {Record<string, unknown>} config - The stored or supplied config.
   * @returns {Record<string, unknown>} The normalized config.
   */
  normalizeConfig(config) {
    const { scope: _scope, recent: _recent, place, repo, workspace: _workspace, follow: _follow, conv: _conv, splits, ...rest } = config && typeof config === 'object' ? config : {};
    const out = { ...rest, ...normalizeGitPinParameters(config || {}) };
    if (isPlace(place)) out.place = place;
    const moved = normalizeSplits(splits);
    if (Object.keys(moved).length) out.splits = moved;
    if (typeof repo === 'string' && repo) out.repo = repo;
    const recent = normalizeRecent(config?.recent);
    if (recent.length) out.recent = recent;
    return out;
  }

  /**
   * Two Git pins are the same pin when they compare the same thing.
   * @param {Record<string, unknown>} a - One config.
   * @param {Record<string, unknown>} b - The other.
   * @returns {boolean} True for the same scope of the same tree (and, for
   *   `@turn`, of the same conversation; for one confined to a repository, of
   *   the same repository).
   */
  isSameConfig(a, b) {
    return normalizeScope(a?.scope) === normalizeScope(b?.scope) && treeKeyOf(a) === treeKeyOf(b)
      && turnConversation(a) === turnConversation(b) && compareRepoOf(a) === compareRepoOf(b);
  }

  /**
   * The Git status info card offers to open this, and asks the registry rather
   * than naming this class.
   * @param {import('juggler/pinboard-item-type').PinSource} source - What the user asked to pin.
   * @returns {boolean} True for the git working tree.
   */
  static canPinSource(source) {
    return source?.kind === 'git' || (source?.kind === 'workspace' && typeof source.workspace === 'string' && source.workspace !== '');
  }

  /**
   * A workspace's panel offers its tree here under this name.
   * @param {import('juggler/pinboard-item-type').PinSource} source - What is on offer.
   * @returns {string} The action's label, or '' to leave it to the host.
   */
  static sourceLabel(source) {
    return source?.kind === 'workspace' ? t('Show in Git view') : '';
  }

  /**
   * A pin asked for again on one repository of its tree shows that one. The
   * root repository's path is '', which a stored config leaves out, so only the
   * request as asked can say it was named.
   * @param {Record<string, unknown>} existing - The pin's config.
   * @param {Record<string, unknown>} requested - The config asked for, as asked.
   * @returns {Record<string, unknown>|null} The pin's config on that repository, or null.
   */
  revisit(existing, requested) {
    if (typeof requested?.repo !== 'string') return null;
    if ((existing?.repo || '') === requested.repo) return null;
    const { repo: _repo, ...rest } = existing || {};
    return requested.repo ? { ...rest, repo: requested.repo } : rest;
  }

  /**
   * @param {import('juggler/pinboard-item-type').PinSource} source - What the user asked to pin.
   * @returns {Record<string, unknown>|null} The config: for a workspace, that
   *   workspace and its comparison; otherwise the source's scope, if it named
   *   one, and its repository, if it named one.
   */
  static configFromSource(source) {
    if (!GitPin.canPinSource(source)) return null;
    // A workspace is shown fixed to its tree, comparing its branch with the one
    // it was made from — what landing it would bring in — or, where its
    // provider names neither, the branch against where it left the default.
    if (source.kind === 'workspace') {
      const { branch, base } = source;
      return { workspace: source.workspace, scope: base && branch ? `${base}...${branch}` : '@branch' };
    }
    const config = normalizeGitPinParameters(/** @type {any} */ (source));
    const { repo } = /** @type {import('../lib/git-client.js').GitPinSource} */ (source);
    return typeof repo === 'string' ? { ...config, repo } : config;
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;
    // The one git service every place and the pin itself use: one watch of the
    // tree, and a write ending told to all of them as a change (tree-events.js).
    /** @type {WeakMap<object, import('../lib/git-client.js').GitClient>} The client made over each services object. */
    const clients = new WeakMap();
    /** @returns {import('../lib/git-client.js').GitClient} The pin's git client, over its services as they now are. */
    const gitOf = () => {
      let client = clients.get(context.services);
      if (!client) {
        client = gitClientOf(context.services, context.signal);
        clients.set(context.services, client);
      }
      return client;
    };
    const events = createTreeEvents(gitOf);
    injectGitClientStyles();
    const root = createElement('div', 'git-pin');
    root.tabIndex = 0;
    const body = createElement('div', 'git-pin__place git-pin__place--review');
    const content = createElement('div', 'git-pin__content');
    // Review's sign of work, after the scope control: a review read again over
    // the one on screen — the first read's placeholder spins for itself.
    const reviewBusy = createBusy(body);
    container.replaceChildren(root);

    /** @type {import('../lib/git-client.js').GitReview|null} */
    let review = null;
    /** The scope `review` was read in, which every patch of it is read in too. */
    let reviewScope = DEFAULT_SCOPE;
    /**
     * A comparison shown at another place's asking (a stash) or a comment's (one
     * written in another comparison), without becoming the pin's own: its scope,
     * its words on screen and in a comment, and the place to go Back to.
     * @type {{scope: string, label: string, comment: string, from: PlaceId}|null}
     */
    let visit = null;
    /** @type {{label: string, comment: string}|null} The words of the visit `review` was read for, null for the pin's own comparison. */
    let reviewVisit = null;
    /** Where the scope control stands, drawn as the panel's scope row is, while there is no panel to stand in. */
    const barRow = createElement('div', 'git-pin__scope-row');
    /** @type {any} */
    let drawn = null;
    let error = '';
    let live = true;
    let generation = 0;
    /** @type {Record<string, unknown>} The config as this pin last knew it. */
    let config = context.pin?.config || {};
    let scope = normalizeScope(config.scope);
    /**
     * The tree this pin is fixed to, as an option for the reads, or nothing for
     * a pin that follows the visible conversation.
     * @returns {{workspace?: string}} The option.
     */
    const workspaceOption = () => {
      return isPinned(config) ? { workspace: pinnedWorkspace(config) } : {};
    };
    /**
     * The conversation whose turn `@turn` compares: the one the pin was opened
     * for, else the visible one, '' with neither.
     * @returns {string} The conversation id.
     */
    const turnConv = () => turnConversation(config) || context.active?.conversation?.id || '';
    /** The conversation `review` was read for, '' unless it was read in `@turn`. */
    let reviewConv = '';
    /** The conversation the latest review was asked for, read or not. */
    let askedConv = '';
    // Every config this pin writes — its scope, its tree, its place — is one it
    // has already put on screen, so each is written in place: a write the board
    // took for a change made elsewhere would mount the pin afresh, losing the
    // repository picked, the selection and the History session.
    /**
     * Scope saves still on their way to the board. Until they land, a context
     * update carries the config from before them, and adopting its scope would
     * undo the choice the user just made.
     */
    let saving = 0;
    /**
     * Write a config this pin is already showing.
     * @param {Record<string, unknown>} saved - The config.
     * @param {string} what - What was chosen, for the warning if it can't be saved.
     */
    const writeInPlace = (saved, what) => {
      config = saved;
      saving++;
      Promise.resolve(context.updateConfig?.(saved, { inPlace: true })).catch((/** @type {any} */ e) => {
        console.warn(`[Git pin] Could not save the ${what}:`, e);
      }).finally(() => { saving--; });
    };

    // Everything a panel is given goes through the context the pin currently
    // holds rather than the one it was built with, so a context update reaches
    // it without the panel being rebuilt around the new services. Review's
    // panel and History's write their comments to the same draft.
    const reviewService = {
      draft: () => context.services.review.draft(),
      onChange: (/** @type {() => void} */ listener) => context.services.review.onChange(listener),
      save: (/** @type {any} */ next) => context.services.review.save(next),
      clear: () => context.services.review.clear(),
      compose: () => context.services.review.compose(),
    };
    /**
     * The repository of the review on screen a file is in.
     * @param {string} repo - The file's repository, as the panel names it.
     * @returns {import('../lib/git-client.js').GitReviewRepo|undefined} It.
     */
    const reviewRepo = (repo) => (review?.repos || []).find((r) => (r.path || '') === repo);
    const panel = createReviewPanel({
      scopeLabel: t(SCOPE_LABEL),
      loadPatch: (file, options) => gitOf().diff(file.repo, file.path,
        { ...options, scope: reviewScope, ...(reviewConv ? { conv: reviewConv } : {}), ...workspaceOption() }),
      review: reviewService,
      // The file as the comparison's newer side has it: the commit it ends at,
      // or the working tree ('') for one that ends there.
      loadBlame: (file, options) => gitOf().read('blame', {
        repo: file.repo, ...workspaceOption(), blame: { path: file.path, rev: reviewRepo(file.repo)?.target || '' }, signal: options?.signal,
      }),
      showScope: (key, label) => openScope(key, label),
      // The line between its list and the diff under it, kept with the pin's other splits.
      railShare: normalizeSplits(config.splits)['review-rows'],
      onRailShareChange: (share) => {
        const { 'review-rows': _old, ...rest } = normalizeSplits(config.splits);
        saveSplits(share === undefined ? rest : { ...rest, 'review-rows': share });
      },
    });

    // The scope control: "Compare", the presets by name with what each means,
    // the expressions this pin was asked before, and Custom… for a new one,
    // which is typed into a field with its syntax said under it. While a
    // comparison opened from elsewhere is shown, it is the control's choice,
    // and Back beside it returns to where it was opened from.
    const bar = createElement('div', 'git-pin__scope-bar');
    const compareLabel = createElement('span', 'git-pin__scope-label', t('Compare'));
    const back = /** @type {HTMLButtonElement} */ (createElement('button', 'git-pin__scope-back btn btn-xs btn-neutral'));
    back.type = 'button';
    back.hidden = true;
    back.addEventListener('click', () => leaveVisit());
    const select = createMenuSelect({
      className: 'git-pin__scope-select',
      label: t('Compare'),
      onChoose: (value) => {
        // The comparison already shown, by its name: nothing to change.
        if (value === NAMED) return;
        if (value === CUSTOM) {
          input.hidden = false;
          apply.hidden = false;
          hint.hidden = false;
          input.value = scopePreset(scope) || visit ? '' : scope;
          input.focus();
          return;
        }
        choose(value);
      },
    });
    const listId = `git-pin-scopes-${Math.random().toString(36).slice(2, 8)}`;
    const recentList = createElement('datalist');
    recentList.id = listId;
    const input = /** @type {HTMLInputElement} */ (createElement('input', 'git-pin__scope-input field-input field-input-xs'));
    input.type = 'text';
    input.spellcheck = false;
    // i18n-ignore: a git expression, shown as typed
    input.placeholder = 'main...HEAD';
    input.title = t(SCOPE_SYNTAX);
    input.setAttribute('aria-label', t('Git diff expression'));
    input.setAttribute('list', listId);
    const apply = /** @type {HTMLButtonElement} */ (createElement('button', 'git-pin__scope-apply btn btn-xs btn-neutral', t('Apply')));
    apply.type = 'button';
    const hint = createElement('div', 'git-pin__scope-hint', t(SCOPE_SYNTAX));
    bar.append(back, compareLabel, select.element, input, apply, reviewBusy.element, recentList, hint);

    /** @returns {string[]} The expressions this pin remembers. */
    const recent = () => normalizeRecent(config.recent);

    /**
     * The pin's own comparison in words, when it compares commits by id.
     * @param {Wording} [say] - `t` for the screen, {@link english} for a comment.
     * @returns {string} The name, or '' when it has none.
     */
    const ownName = (say = t) => (scopePreset(scope) ? '' : comparisonName(scope, compareRepoOf(config), say));

    const syncControls = () => {
      // @turn compares a conversation's turn, so it is offered only when there is
      // one, and kept while the pin shows it so the control still names it.
      const offerTurn = Boolean(turnConv()) || scope === TURN_SCOPE;
      // A comparison of commits — the agent's, usually — is offered by its name,
      // not as an expression in the custom field.
      const named = visit ? '' : ownName();
      const custom = !visit && !scopePreset(scope) && !named;
      /** @type {import('./git/menu-select.js').MenuChoice[]} */
      const choices = SCOPE_PRESETS.filter((preset) => offerTurn || preset.id !== TURN_SCOPE)
        .map((preset) => ({ value: preset.id, label: t(preset.label), detail: t(preset.description), title: t(preset.description) }));
      // The expression in force is Custom…, with its field; the others asked
      // before are a pick away, under their own header.
      for (const entry of recent()) {
        if (entry !== scope || visit) choices.push({ value: entry, label: entry, group: t('Recent') });
      }
      choices.push({ value: CUSTOM, label: t('Custom…'), group: t('Other') });
      if (visit) choices.push({ value: VISIT, label: visit.label, group: t('Other') });
      if (named) choices.push({ value: NAMED, label: named, group: t('Other') });
      select.set(choices, visit ? VISIT : named ? NAMED : custom ? CUSTOM : scope);
      input.hidden = !custom;
      apply.hidden = !custom;
      hint.hidden = !custom;
      if (custom) input.value = scope;
      back.hidden = !visit;
      if (visit) {
        back.textContent = t('{place, select, refs {‹ Back to Refs} history {‹ Back to History} changes {‹ Back to Changes} other {‹ Back to {scope}}}',
          { place: visit.from, scope: scopeName(scope) });
      }
      recentList.replaceChildren(...recent().map((entry) => {
        const option = /** @type {HTMLOptionElement} */ (createElement('option'));
        option.value = entry;
        return option;
      }));
    };

    const render = () => {
      // The control is shown with whatever it governs, and with a failure it may
      // have caused — a scope the server refused has to be correctable from where
      // it is reported. It stays out of the way of a first read still under way.
      // With a review on screen the control sits in the panel's scope row,
      // beside the words describing what it chose; without one there is no
      // panel, and it sits above the message it may have caused in a row of
      // its own, drawn as the panel's is, so it stays where it was.
      const unreached = Boolean(review && !review.gitMissing && reachedNothing(review));
      const inPanel = Boolean(review && !review.gitMissing && !unreached && (review.repos || []).length > 0);
      // In either row, the row spaces it.
      bar.classList.toggle('git-pin__scope-bar--in-panel', inPanel || Boolean(error || visit || unreached));
      if (inPanel) {
        body.replaceChildren(content);
        panel.setScopeControl(bar);
      } else {
        panel.setScopeControl(null);
        if (error || visit || unreached) {
          barRow.replaceChildren(bar);
          body.replaceChildren(barRow, content);
        } else {
          body.replaceChildren(content);
        }
      }

      if (!review) {
        // Nothing read yet is not the same as no repository, and saying the
        // wrong one of those is worse than saying neither.
        const parts = [waiting('git-pin__quiet', t('Checking…'))];
        if (error) {
          parts.push(inlineError('git-pin__error', scope === DEFAULT_SCOPE
            ? t("Couldn't read the working tree. {error}", { error })
            : t("Couldn't compare {scope}. {error}", { scope: scopeName(scope), error }), () => { void refresh(); }));
        }
        content.replaceChildren(...parts);
        return;
      }

      if (review.gitMissing) {
        // Every repository fails the same way, for a reason fixed outside the
        // app: one sentence saying what to install, not a panel of repositories
        // each quoting the missing executable.
        content.replaceChildren(pinEmpty(serverText(review.gitMissing)));
        if (error) content.append(inlineError('git-pin__error', t("Couldn't refresh. {error}", { error }), () => { void refresh(); }));
        return;
      }

      if (unreached) {
        // The sentence the server made of however many repositories it went
        // wrong in, not a panel of repositories each with nothing in it.
        const messages = review.warningMessages || [];
        const said = (review.warnings || []).map((warning, i) => serverText(messages[i], warning)).join(' ');
        content.replaceChildren(inlineError('git-pin__error',
          t("Couldn't compare {scope}. {error}", { scope: visit ? visit.label : ownName() || scopeName(scope), error: said }), () => { void refresh(); }));
        if (error) content.append(inlineError('git-pin__error', t("Couldn't refresh. {error}", { error }), () => { void refresh(); }));
        return;
      }

      if ((review.repos || []).length === 0) {
        // Already the whole answer: the tab says what the pin is for, and this
        // says why there is none of it. Centred like every other empty card.
        content.replaceChildren(pinEmpty(review.workspace
          ? t('No git repository in {workspace}.', { workspace: review.workspace })
          : t('No git repository.')));
        return;
      }

      if (panel.element.parentNode !== content) content.replaceChildren(panel.element);
      if (drawn !== review) {
        // A re-read of what is already on screen keeps the diff being read,
        // and the comment being written, where they are: anything else that
        // changes what is shown sets `drawn` back to null first.
        const again = drawn !== null;
        drawn = review;
        // A comparison named in words — opened from elsewhere, or the pin's own
        // commits — is called that on screen and in the comments written in it.
        const own = !reviewVisit && reviewScope === scope && ownName() ? { label: ownName(), comment: ownName(english) } : null;
        panel.setManifest(toManifest(review, reviewScope, reviewVisit || own), again ? { quiet: true } : undefined);
      }
      // A failed refresh keeps the last good review on screen and says so
      // underneath: blanking the panel loses more than the staleness costs.
      panel.setError(error ? t("Couldn't refresh. {error}", { error }) : '');
    };

    const refresh = async () => {
      const mine = ++generation;
      const asked = visit ? visit.scope : scope;
      const named = visit ? { label: visit.label, comment: visit.comment } : null;
      const conv = asked === TURN_SCOPE ? turnConv() : '';
      askedConv = conv;
      // A pin confined to one repository reads that one; a comparison opened
      // from elsewhere says nothing of it, and reads them all.
      const confined = visit ? null : compareRepoOf(config);
      try {
        const reading = gitOf().review({ scope: asked, ...(conv ? { conv } : {}), ...(confined !== null ? { repo: confined } : {}), ...workspaceOption() });
        if (review) reviewBusy.track(reading);
        const next = await reading;
        if (!live || mine !== generation) return;
        review = next;
        reviewScope = asked;
        reviewVisit = named;
        reviewConv = conv;
        error = '';
      } catch (e) {
        if (!live || mine !== generation) return;
        error = e instanceof Error ? errorText(e) : String(e ?? '');
      }
      render();
    };

    // Review follows the tree as Changes does: a change re-reads it while it
    // is on screen — one read out at a time, and one more after it for
    // whatever changed meanwhile — and is only noted while it is not, to be
    // read once when it is shown again.
    let following = false;
    let followAgain = false;
    let reviewStale = false;
    const followTree = () => {
      if (!live || !reviewRead || review === null) return;
      if (place !== 'review') {
        reviewStale = true;
        return;
      }
      if (following) {
        followAgain = true;
        return;
      }
      following = true;
      void refresh().finally(() => {
        following = false;
        if (followAgain) {
          followAgain = false;
          followTree();
        }
      });
    };

    /** Drop the review on screen, which no longer answers what is asked, and read the one that does. */
    const rereview = () => {
      review = null;
      drawn = null;
      error = '';
      reviewStale = false;
      syncControls();
      render();
      void refresh();
    };

    /**
     * Review something else. A different scope is a different review, so what
     * was on screen goes rather than sitting under a control that no longer
     * describes it; the pin's config is what remembers the choice. A
     * comparison opened from elsewhere is left for it.
     * @param {string} raw - The scope as chosen or typed.
     */
    const choose = (raw) => {
      const next = normalizeScope(raw);
      visit = null;
      if (next !== scope) {
        scope = next;
        const saved = { ...config };
        delete saved.scope;
        // A turn chosen here is the visible conversation's, whichever that is,
        // and any comparison chosen here is of every repository.
        delete saved.conv;
        delete saved.compareRepo;
        if (next !== DEFAULT_SCOPE) saved.scope = next;
        if (!scopePreset(next)) saved.recent = normalizeRecent([next, ...recent()]);
        writeInPlace(saved, 'scope');
      }
      rereview();
    };

    /**
     * Show a comparison another place, or a comment, asked for: a stash, a
     * commit's changes. It is a visit, not a choice — the pin's own comparison
     * and the place it opens on stay as they were, so nothing about the pin
     * changes until the user chooses in the control — and it is named by the
     * words it came with, not by git's notation for it.
     * @param {string} key - The scope; '' for the working tree.
     * @param {{label?: string, comment?: string}} [words] - What to call it on
     *   screen, and in the comments written in it (English). Absent: its name.
     */
    const showScope = (key, words = {}) => {
      const target = normalizeScope(key || DEFAULT_SCOPE);
      const from = visit ? visit.from : place;
      visit = target === scope ? null : {
        scope: target,
        label: words.label || scopeName(target),
        comment: words.comment || words.label || target,
        from,
      };
      reviewRead = true;
      rereview();
      showPlace('review');
    };

    /**
     * A comment's comparison, picked from the draft's footer: shown as a visit,
     * named as the comments there name it, or the pin's own when it is that.
     * @param {string} key - The comments' scope, '' for the working tree.
     * @param {string} label - Their words for it.
     */
    const openScope = (key, label) => {
      showScope(key, { label, comment: label });
    };

    /** Back: leave the comparison opened from elsewhere for the place it was opened from, which reads the pin's own afresh when shown. */
    const leaveVisit = () => {
      const from = visit?.from || 'review';
      visit = null;
      review = null;
      drawn = null;
      error = '';
      syncControls();
      render();
      if (from === 'review') {
        void refresh();
        return;
      }
      reviewRead = false;
      showPlace(from);
    };

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (input.value.trim()) choose(input.value);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        syncControls();
      }
    });
    apply.addEventListener('click', () => {
      if (input.value.trim()) choose(input.value);
    });

    // --- the places -----------------------------------------------------
    // Review is read the first time it is shown: a pin opened in Changes does
    // not read the whole tree for a review nobody has looked at.
    let reviewRead = false;
    /** @type {import('../lib/git-client.js').GitReview|null} The pinned tree's last repository list. */
    let pinnedReview = null;
    // A warning or failure toast with nothing else to offer opens the log at
    // the command that failed; `log` is made below, before anything can fail.
    const toast = createToast({ showLog: () => log.reveal() });
    /** @returns {import('../lib/git-client.js').GitStatus|null} The visible tree's status. */
    const status = () => {
      try {
        return gitOf().status();
      } catch (_) {
        return null;
      }
    };
    const treeRoot = () => (isPinned(config) ? (pinnedReview?.root || review?.root) : status()?.root)
      || context.active?.project?.path || '';
    const log = createCommandLog({ repoName: (repo) => repoLabel(treeRoot(), repo) });
    /** @returns {string} The tree's identity: the pinned workspace, or the one in view. */
    const treeKey = () => (isPinned(config) ? pinnedWorkspace(config) : status()?.workspace || '');
    const head = createHead();
    /** Lays the head line out again; set once the switcher is built. */
    let fitHead = () => {};
    const banner = createOperationBanner();
    /** Whether one of the banner's writes is out. */
    let operationBusy = false;
    /** @type {Record<PlaceId, PinPlace>|null} Set once every place is built. */
    let places = null;
    /** Copy the shown place's level onto the root, where the stack layout reads it. */
    const syncLevel = () => {
      if (places) root.dataset.level = places[place].element.dataset.level || 'list';
    };
    /**
     * A read failed. When the pin is fixed to a tree and the server refused
     * the read, that tree has gone: follow the conversation's workspace again.
     * @param {any} e - The failure.
     * @returns {boolean} True when it was that, and is handled.
     */
    const treeGone = (e) => {
      if (!live || !isPinned(config) || e?.status !== 400) return false;
      setWorkspace(null);
      toast.warn(t('That worktree is gone — following the conversation’s workspace again'));
      return true;
    };
    // --- the head: its primary action and the network writes -------------
    /** @type {import('./git/changes-place.js').ChangesState|null} What Changes last said of the repository in view. */
    let shownRepo = null;
    /** @type {Map<string, import('../lib/git-client.js').GitJob>} The tree's running network writes, by id. */
    const netJobs = new Map();
    /** @type {{kind: string, repo: string}|null} A network write this pin asked for, until it ends. */
    let starting = null;
    /** @type {Map<string, {fetching: boolean, offline: string}>} The fetch on first showing, by tree and repository. */
    const firstFetches = new Map();
    /** @type {import('./git/primary.js').Primary|null} What the primary button does now. */
    let current = null;
    /** The last question this pin opened by itself, by id: each opens once, unasked. */
    let promptOpened = '';
    /** @type {HTMLElement|null} The open question's popover, while it is open. */
    let promptSurface = null;
    /** @type {Set<string>} Jobs whose question was declined here: their failure needs no toast. */
    const declinedHere = new Set();
    /** @type {Map<string, number>} The local writes Refs and History started that are still out, counted by kind. */
    const localWrites = new Map();

    /**
     * A write from Refs or History started: the head spins until it settles.
     * @param {string} kind - Its kind.
     * @param {Promise<unknown>} work - It, until it settles.
     */
    const working = (kind, work) => {
      localWrites.set(kind, (localWrites.get(kind) || 0) + 1);
      renderHead();
      void work.catch(() => {}).finally(() => {
        const left = (localWrites.get(kind) || 1) - 1;
        if (left) localWrites.set(kind, left);
        else localWrites.delete(kind);
        if (live) renderHead();
      });
    };

    /**
     * @param {string} repo - A repository of the tree in view.
     * @returns {string} Its key among `firstFetches`.
     */
    const fetchKey = (repo) => `${treeKey()}\u0000${repo}`;

    /**
     * The network write the user started in a repository, while it runs.
     * @param {string} repo - The repository.
     * @returns {import('../lib/git-client.js').GitJob|null} The newest, or null.
     */
    const runningJobOf = (repo) => {
      const mine = [...netJobs.values()].filter((j) => !j.auto && (j.repo || '') === repo);
      if (mine.length) return mine[mine.length - 1] || null;
      if (starting?.repo !== repo) return null;
      return /** @type {any} */ ({
        id: '', workspace: '', repo, kind: starting.kind, commands: [], state: 'running', output: '', errorKind: '', result: {},
      });
    };

    const renderHead = () => {
      if (!shownRepo) return;
      const { repo, repoName, read, changed, staged, conflicts, committing } = shownRepo;
      const first = firstFetches.get(fetchKey(repo));
      const fetching = Boolean(first?.fetching) || [...netJobs.values()].some((j) => j.auto && (j.repo || '') === repo);
      current = primaryOf({ read, changed, staged, conflicts, committing, job: runningJobOf(repo), fetching });
      head.update({ repoName, read, changed, primary: current, fetching, offline: first?.offline || '', writing: new Set(localWrites.keys()) });
      fitHead();
      banner.update({ stopped: stoppedOf(read), conflicts, head: read?.head?.sha || '', busy: operationBusy });
      const prompt = current.kind === 'answer' ? current.job?.prompt : null;
      if (promptSurface && (!promptSurface.isConnected || promptSurface.dataset.prompt !== prompt?.id)) {
        // Answered — here or in another window — or no longer asked.
        if (promptSurface.isConnected) closePopover();
        promptSurface = null;
      }
      if (prompt && current.job && prompt.id !== promptOpened) {
        promptOpened = prompt.id;
        askPrompt(current.job);
      }
    };

    /**
     * Ask the question a network write is waiting on, on a popover off the
     * primary: a username in the open, a password masked, a host key as a yes
     * or no. Its Cancel declines; Escape or a click elsewhere only closes it,
     * and the primary asks it again. The answer goes to the server and is kept
     * nowhere here.
     * @param {import('../lib/git-client.js').GitJob} job - The job asking.
     */
    const askPrompt = (job) => {
      const prompt = job.prompt;
      if (!prompt) return;
      /** @param {{answer?: string, decline?: boolean}} reply - The answer, or a decline. */
      const reply = (reply) => {
        if (reply.decline) declinedHere.add(job.id);
        gitOf().answer?.(job.id, { prompt: prompt.id, ...reply }, workspaceOption())
          .catch((/** @type {any} */ e) => {
            // Answered first from somewhere else: nothing to say.
            if (e?.status !== 409) toast.error(errorText(e));
          });
      };
      promptSurface = prompt.kind === 'confirm'
        ? confirmAction(head.primaryButton, root, {
          text: prompt.text, title: t('Git asks'), ok: t('Yes'), cancel: t('No'), tone: 'primary',
          onConfirm: () => reply({ answer: 'yes' }),
          onCancel: () => reply({ decline: true }),
        })
        : askText(head.primaryButton, root, {
          label: prompt.text, ok: t('Send'), secret: prompt.kind !== 'text', allowEmpty: true,
          onSubmit: (value) => reply({ answer: value }),
          onCancel: () => reply({ decline: true }),
        });
      promptSurface.classList.add('git-pop--prompt');
      promptSurface.dataset.prompt = prompt.id;
    };

    /**
     * The first time this pin shows a repository with a remote, ask for the
     * fetch made on first showing — the server makes it once per repository,
     * whichever pin or tree asks. It is quiet: a failure is the head's offline
     * mark, never a toast.
     * @param {import('./git/changes-place.js').ChangesState} state - What is shown.
     */
    const fetchOnFirstShow = (state) => {
      if (!state.read?.remotes) return;
      const key = fetchKey(state.repo);
      if (firstFetches.has(key)) return;
      const entry = { fetching: true, offline: '' };
      firstFetches.set(key, entry);
      const asked = gitOf().fetchOnShow?.({ repo: state.repo, ...workspaceOption() });
      if (!asked) {
        entry.fetching = false;
        return;
      }
      asked.then(() => {
        entry.fetching = false;
      }, (/** @type {any} */ e) => {
        entry.fetching = false;
        if (e?.job?.state !== 'cancelled') entry.offline = errorText(e);
      }).finally(() => { if (live) renderHead(); });
    };

    /**
     * Run a network write from the head, and offer what to do instead when it
     * can't go ahead.
     * @param {import('../lib/git-client.js').GitOp} op - The write.
     * @param {Element} [anchor] - What a choice it fails with hangs off: the
     *   primary unless another place asked.
     */
    const runNetwork = async (op, anchor) => {
      starting = { kind: op.kind, repo: op.repo };
      toast.userActed();
      renderHead();
      let id = '';
      try {
        const job = await events.git().run(op, workspaceOption());
        id = job?.id || '';
        if (op.kind === 'fetch') {
          const first = firstFetches.get(fetchKey(op.repo));
          if (first) first.offline = '';
        }
      } catch (/** @type {any} */ e) {
        id = e?.job?.id || '';
        if (live) networkFailed(op, e, anchor);
      } finally {
        starting = null;
        if (id) netJobs.delete(id);
        if (live) renderHead();
      }
    };

    /**
     * Fetch at once; ask before a push or pull, which change what others see
     * or the checked-out branch and offer no Undo, saying what moves where.
     * @param {'fetch'|'pull'|'push'} kind - Which.
     * @param {Element} anchor - What asked.
     */
    const askNetwork = (kind, anchor) => {
      const repo = shownRepo?.repo || '';
      if (kind === 'fetch') {
        void runNetwork({ kind, repo });
        return;
      }
      const read = shownRepo?.read;
      const branch = read?.branch || 'HEAD';
      const upstream = read?.upstream || '';
      const text = kind === 'push'
        ? (!upstream ? t('Publish {branch} to the remote, and track it there?', { branch })
          : read?.ahead ? t('Push {count, plural, one {# commit} other {# commits}} from {branch} to {upstream}?', { count: read.ahead, branch, upstream })
            : t('Push {branch} to {upstream}?', { branch, upstream }))
        : (read?.behind && upstream ? t('Pull {count, plural, one {# commit} other {# commits}} from {upstream} into {branch}?', { count: read.behind, branch, upstream })
          : upstream ? t('Pull {upstream} into {branch}?', { branch, upstream }) : t('Pull into {branch}?', { branch }));
      // Forcing replaces what the upstream has, so it is offered only where
      // there is one; it is leased as the rejected push's offer is.
      const forcible = kind === 'push' && Boolean(upstream);
      confirmAction(anchor, root, {
        text,
        ok: kind === 'push' ? (upstream ? t('Push') : t('Publish')) : t('Pull'),
        tone: 'primary',
        check: forcible ? { label: t('Force push with lease'), ok: t('Force push'), danger: true } : undefined,
        onConfirm: (force) => {
          if (force) void forceLeased({ kind, repo });
          else void runNetwork({ kind, repo });
        },
      });
    };

    /**
     * The remote branch a push goes to: the one it names (`remote/name`, a
     * push from Refs), else the upstream of the branch shown.
     * @param {import('../lib/git-client.js').GitOp} op - The push.
     * @returns {string} e.g. 'origin/develop', '' when there is none.
     */
    const pushTarget = (op) => (op.remote && op.name ? `${op.remote}/${op.name}` : shownRepo?.read?.upstream || '');
    /**
     * @param {import('../lib/git-client.js').GitOp} op - The push.
     * @returns {string} The local branch it pushes.
     */
    const pushedBranch = (op) => op.branch || shownRepo?.read?.branch || '';

    /**
     * What a network write that failed offers instead, on a popover hung off
     * `anchor` with git's whole complaint in it; anything else is a toast.
     * A push from Refs that was turned down comes here too, so it offers what
     * the head's does: Pull — when that pulls into the branch pushed, from
     * where it went — or a forced push.
     * @param {import('../lib/git-client.js').GitOp} op - The write.
     * @param {any} e - Its failure.
     * @param {Element} [anchor] - What the choice hangs off: the primary unless another place asked.
     */
    const networkFailed = (op, e, anchor = head.primaryButton) => {
      const job = e?.job;
      if (job?.state === 'cancelled') return;
      const upstream = shownRepo?.read?.upstream || '';
      const detail = errorText(e);
      switch (e?.kind) {
        case 'diverged': {
          const ways = [
            { id: 'rebase', label: t('Rebase onto {upstream}', { upstream }) },
            { id: 'merge', label: t('Merge {upstream}', { upstream }) },
          ];
          if (job?.prefer !== 'rebase') ways.reverse();
          chooseAction(anchor, root, {
            detail,
            choices: ways,
            onChoose: (mode) => { void runNetwork({ ...op, mode: /** @type {'merge'|'rebase'} */ (mode) }, anchor); },
          });
          return;
        }
        case 'dirty':
          chooseAction(anchor, root, {
            detail,
            choices: [{ id: 'stash', label: t('Stash them first, then go on') }],
            onChoose: () => { void runNetwork({ ...op, dirty: 'stash' }, anchor); },
          });
          return;
        case 'rejected': {
          const read = shownRepo?.read;
          const pullable = pushedBranch(op) === (read?.branch || '') && pushTarget(op) === upstream && Boolean(upstream);
          chooseAction(anchor, root, {
            detail,
            choices: [
              ...(pullable ? [{ id: 'pull', label: t('Pull') }] : []),
              { id: 'force', label: t('Force push with lease…') },
            ],
            onChoose: (choice) => {
              if (choice === 'pull') void runNetwork({ kind: 'pull', repo: op.repo }, anchor);
              else void forcePush(op, anchor);
            },
          });
          return;
        }
        case 'remote':
          chooseAction(anchor, root, {
            title: detail,
            choices: (job?.remotes || []).map((/** @type {string} */ r) => ({ id: r, label: r })),
            onChoose: (remote) => { void runNetwork({ ...op, remote }, anchor); },
          });
          return;
        case 'conflicts':
          // The banner says so, with what to do about them, once the tree is read again.
          return;
        case 'auth':
          // Declined here: the user knows why it stopped.
          if (job && declinedHere.delete(job.id)) return;
          toast.error(detail);
          return;
        default:
          toast.error(detail);
      }
    };

    /**
     * A write another place ran failed: when it is a push turned down, or one
     * that needs a remote named, offer what the head's would. A tag the remote
     * has elsewhere is not one Pull or force answers.
     * @param {import('../lib/git-client.js').GitOp} op - The write, with its repository.
     * @param {any} e - Its failure.
     * @param {Element} anchor - What asked.
     * @returns {boolean} True when it was that, and is handled.
     */
    const pushFailed = (op, e, anchor) => {
      const kind = e?.kind;
      if (!live || !NETWORK_KINDS.has(op.kind)) return false;
      if (kind !== 'remote' && !(kind === 'rejected' && op.kind === 'push')) return false;
      networkFailed(op, e, anchor);
      return true;
    };

    /**
     * Push over what the remote has, after saying what is replaced — and only
     * over that: the push is leased on the sha the remote was last seen at, so
     * one that has moved since is refused rather than overwritten.
     * @param {import('../lib/git-client.js').GitOp} op - The push turned down.
     * @param {Element} [anchor] - What asked.
     */
    const forcePush = async (op, anchor = head.primaryButton) => {
      const target = pushTarget(op);
      const sha = await leaseSha(op);
      if (!sha) return;
      confirmAction(anchor, root, {
        text: t('Replace {upstream} (at {sha}) with {branch}? Commits only {upstream} has are lost from it. If it has moved since, the push is refused.',
          { upstream: target, sha: sha.slice(0, 7), branch: pushedBranch(op) }),
        ok: t('Force push'),
        onConfirm: () => { void runNetwork({ ...op, kind: 'push', force: true, expectSha: sha }, anchor); },
      });
    };

    /**
     * Push over what the remote has, asked for up front by the push's own
     * confirmation — leased as `forcePush`'s is.
     * @param {import('../lib/git-client.js').GitOp} op - The push.
     */
    const forceLeased = async (op) => {
      const sha = await leaseSha(op);
      if (sha) void runNetwork({ ...op, kind: 'push', force: true, expectSha: sha });
    };

    /**
     * The sha the branch a push goes to was last fetched at, for a forced push
     * to be leased on; '' — having said why — when there is none to lease on,
     * or the pin has gone.
     * @param {import('../lib/git-client.js').GitOp} op - The push.
     * @returns {Promise<string>} The sha.
     */
    const leaseSha = async (op) => {
      const target = pushTarget(op);
      let sha = '';
      try {
        const refsRead = /** @type {import('../lib/git-client.js').GitRefs} */ (
          await gitOf().read('refs', { repo: op.repo, ...workspaceOption() }));
        for (const remote of refsRead.remotes || []) {
          if (!target.startsWith(`${remote.name}/`)) continue;
          const branch = target.slice(remote.name.length + 1);
          sha = remote.branches.find((b) => b.name === branch)?.sha || sha;
        }
      } catch (/** @type {any} */ e) {
        toast.error(errorText(e));
        return '';
      }
      if (!live) return '';
      if (!sha) toast.warn(t("{upstream} hasn't been fetched: fetch it and look before forcing over it.", { upstream: target }));
      return sha;
    };

    // --- the operation in progress: the banner's writes --------------------
    /**
     * @param {import('../lib/git-client.js').GitChanges|null|undefined} read - A changes read.
     * @returns {import('../lib/git-client.js').GitStopped|null} The operation in progress in it.
     */
    const stoppedOf = (read) => read?.stopped || (read?.operation
      ? { kind: /** @type {import('../lib/git-client.js').GitStopped['kind']} */ (read.operation) } : null);
    const showConflicts = () => {
      showPlace('changes', true);
      changes.showFirstConflict();
    };
    const operationActions = createActions({
      git: events.git,
      repo: () => shownRepo?.repo || '',
      workspaceOption,
      toast,
      element: root,
      live: () => live,
      reread: () => changes.refresh(),
      dirty: () => changes.dirtyCount() || 0,
      trees: () => [],
      viewTree: () => {},
    });

    /**
     * Continue, skip, abort or quit the operation the banner shows, naming it
     * as it was seen; say so once it has ended.
     * @param {'continue'|'skip'|'abort'|'quit'} verb - Which.
     */
    const runOperation = async (verb) => {
      const stopped = stoppedOf(shownRepo?.read);
      if (!stopped || operationBusy) return;
      operationBusy = true;
      renderHead();
      const job = await operationActions.run({ kind: `operation-${verb}`, operation: stopped.kind });
      operationBusy = false;
      if (!live) return;
      renderHead();
      if (!job) return;
      if (verb === 'quit') {
        toast.show(t('{kind, select, cherry-pick {Cherry-pick forgotten — nothing else changed} other {Revert forgotten — nothing else changed}}', { kind: stopped.kind }));
        return;
      }
      toast.show(verb === 'abort'
        ? t('{kind, select, merge {Merge aborted — back where you started} rebase {Rebase aborted — back where you started} cherry-pick {Cherry-pick aborted — back where you started} other {Revert aborted — back where you started}}', { kind: stopped.kind })
        : t('{kind, select, merge {Merge finished} rebase {Rebase finished} cherry-pick {Cherry-pick finished} other {Revert finished}}', { kind: stopped.kind }));
    };

    /**
     * Open a new conversation in the tree in view, asked to resolve the
     * conflicts in the repository shown — and, when an operation stopped on
     * them, to see it through — and switch to it.
     */
    const resolveWithAgent = async () => {
      const read = shownRepo?.read;
      const stopped = stoppedOf(read);
      const repo = shownRepo?.repo || '';
      const files = changes.conflictPaths();
      const workspaces = context.services.workspaces;
      if (!workspaces?.startConversation) {
        toast.error(t('Conversations can’t be started from here.'));
        return;
      }
      const where = repo ? ` in the repository at ${repo}` : '';
      const what = stopped
        ? `The ${stopped.kind}${where}${stopped.branch ? ` (branch ${stopped.branch})` : ''} stopped on conflicts`
        : `Files${where} are left in conflict`;
      const continued = stopped
        ? `Then run \`GIT_EDITOR=true git ${stopped.kind} --continue\`${repo ? ` in ${repo}` : ''}; if it stops again, resolve that too. Do not abort it.`
        : 'Do not commit.';
      // The model reads this, so it stays English whatever the UI language.
      const message = `${what}${files.length ? `: ${files.join(', ')}` : ''}. `
        + 'Read both sides of each conflict and what each branch was for, resolve it keeping what both sides meant, '
        + `and stage the result. ${continued}`;
      try {
        await workspaces.startConversation({ message: markUntranslated(message), name: t('Resolve conflicts'), workspace: treeKey() });
      } catch (/** @type {any} */ e) {
        if (live) toast.error(errorText(e));
      }
    };
    banner.handlers.resolve = () => { void resolveWithAgent(); };
    banner.handlers.show = () => showConflicts();
    banner.handlers.continue = () => { void runOperation('continue'); };
    // Quitting changes nothing in the tree, so it does not ask.
    banner.handlers.quit = () => { void runOperation('quit'); };
    // Skipping drops the commit the operation stopped on, so it asks too.
    banner.handlers.skip = (anchor) => {
      const stopped = stoppedOf(shownRepo?.read);
      if (!stopped) return;
      const sha = (stopped.commit?.sha || '').slice(0, 7);
      confirmAction(anchor || head.primaryButton, root, {
        text: sha
          ? t('Skip {sha}? Its change is left out, and the {kind, select, rebase {rebase} cherry-pick {cherry-pick} other {revert}} goes on with the next commit.', { sha, kind: stopped.kind })
          : t('Skip this commit? Its change is left out, and the {kind, select, rebase {rebase} cherry-pick {cherry-pick} other {revert}} goes on with the next commit.', { kind: stopped.kind }),
        title: t('Skip commit'),
        ok: t('Skip'),
        onConfirm: () => { void runOperation('skip'); },
      });
    };
    // The one step of an operation nothing undoes, so it asks.
    banner.handlers.abort = (anchor) => {
      const read = shownRepo?.read;
      const stopped = stoppedOf(read);
      if (!stopped) return;
      confirmAction(anchor, root, {
        text: t('{kind, select, rebase {Abort the rebase? Resolutions so far are lost; {branch} goes back to {sha}.} merge {Abort the merge? Resolutions so far are lost; {branch} goes back to {sha}.} cherry-pick {Abort the cherry-pick? Resolutions so far are lost; {branch} goes back to {sha}.} other {Abort the revert? Resolutions so far are lost; {branch} goes back to {sha}.}}', {
          kind: stopped.kind,
          branch: branchOf(stopped, read?.head?.sha || ''),
          sha: (stopped.from || read?.head?.sha || '').slice(0, 7),
        }),
        ok: t('Abort'),
        onConfirm: () => { void runOperation('abort'); },
      });
    };

    head.handlers.primary = () => {
      const repo = shownRepo?.repo || '';
      switch (current?.kind) {
        case 'answer': if (current.job) askPrompt(current.job); break;
        case 'resolve': showConflicts(); break;
        case 'continue': void runOperation('continue'); break;
        case 'commit': changes.commit(head.primaryButton); break;
        case 'publish': case 'push': askNetwork('push', head.primaryButton); break;
        case 'pull': askNetwork('pull', head.primaryButton); break;
        case 'fetch': void runNetwork({ kind: 'fetch', repo }); break;
        default: break;
      }
    };
    head.handlers.cancel = () => {
      const id = current?.job?.id;
      if (id) void gitOf().cancel(id, workspaceOption()).catch((/** @type {any} */ e) => toast.error(errorText(e)));
    };

    const changes = createChangesPlace({
      git: events.git,
      workspaceOption,
      treeKey,
      root: treeRoot,
      pinId: context.pin?.id || '',
      rootElement: root,
      head,
      workspaces: () => context.services.workspaces,
      conversationId: () => context.active?.conversation?.id || '',
      treeGone: (e) => treeGone(e),
      toast,
      log,
      showChanges: () => showPlace('changes', true),
      showHistory: (target) => {
        showPlace('history', true);
        void history.reveal(target);
      },
      showFileHistory: (path) => {
        showPlace('history', true);
        history.showPath(path);
      },
      levelChanged: () => syncLevel(),
      initialRepo: typeof config.repo === 'string' ? config.repo : '',
      repoChanged: (repo) => {
        refs.setTree();
        history.setTree();
        if ((config.repo || '') !== repo) {
          const saved = { ...config };
          delete saved.repo;
          if (repo) saved.repo = repo;
          writeInPlace(saved, 'repository');
        }
      },
      stateChanged: (state) => {
        shownRepo = state;
        fetchOnFirstShow(state);
        renderHead();
        // The first state is told while the places are still being built.
        if (places) {
          drawCounts();
          history.dirtyChanged();
        }
      },
      jobChanged: (job) => {
        if (!NETWORK_KINDS.has(job.kind)) return;
        if (isRunningNetworkJob(job)) netJobs.set(job.id, job);
        else netJobs.delete(job.id);
        renderHead();
      },
      jobsLoaded: (jobs) => {
        netJobs.clear();
        for (const job of jobs) if (isRunningNetworkJob(job)) netJobs.set(job.id, job);
        renderHead();
      },
    });
    changes.element.classList.add('git-pin__place', 'git-pin__place--changes');

    /**
     * Fix the pin to a tree by hand, or (with null) follow the conversation's
     * workspace again, and read the tree it now names.
     * @param {string|null} id - The tree's id ('' for the project's), or null to follow.
     * @param {string} [repo] - The repository to open at, by its path in that
     *   tree; another tree otherwise opens at its root repository.
     */
    const setWorkspace = (id, repo = '') => {
      const saved = { ...config };
      delete saved.workspace;
      delete saved.follow;
      delete saved.repo;
      if (id !== null) Object.assign(saved, { workspace: id, follow: false });
      if (repo) saved.repo = repo;
      if (treeKeyOf(saved) === treeKeyOf(config)) return;
      writeInPlace(saved, 'tree');
      moveTree();
    };

    /**
     * Show a tree the worktree read listed, at the repository it names there.
     * The tree in view already is: picking it changes nothing, rather than
     * fixing the pin to where it already looks.
     * @param {import('./git/refs-model.js').TreeView} view - The tree.
     */
    const viewTree = (view) => {
      if (view.tree.current || typeof view.viewId !== 'string') return;
      setWorkspace(view.viewId, view.viewRepo);
    };

    const refs = createRefsPlace({
      git: events.git,
      workspaces: () => context.services.workspaces,
      workspaceOption,
      rootElement: root,
      toast,
      repo: () => changes.repo(),
      dirtyCount: () => changes.dirtyCount(),
      following: () => !isPinned(config),
      logOpen: () => log.isOpen(),
      toggleLog: () => log.toggle(),
      toggleFollow: () => {
        if (isPinned(config)) setWorkspace(null);
        else setWorkspace(context.services.workspaces?.followed?.() || '');
      },
      showRefs: () => showPlace('refs', true),
      network: (kind) => askNetwork(kind, head.primaryButton),
      pushFailed: (op, e, anchor) => pushFailed(op, e, anchor),
      sections: () => sectionChoices(config),
      setSections: (choices) => {
        const saved = { ...config };
        delete saved.folded;
        delete saved.sections;
        if (Object.keys(choices).length) saved.sections = choices;
        writeInPlace(saved, 'folded sections');
      },
      repos: () => changes.repos(),
      root: treeRoot,
      refreshAll: () => {
        changes.refresh();
        refs.refresh();
        history.refresh();
        void readRepos();
        if (reviewRead) void refresh();
      },
      viewTree,
      showScope,
      showHistory: (target) => {
        showPlace('history', true);
        void history.reveal(target);
      },
      showChanges: () => showPlace('changes', true),
      levelChanged: () => syncLevel(),
      treeGone: (e) => treeGone(e),
      sidebar: () => sidebarShown(),
      visible: () => place === 'refs' || sidebarShown(),
      showRepo: (repo) => changes.showRepo(repo),
      working,
    });
    refs.element.classList.add('git-pin__place', 'git-pin__place--refs');

    const history = createHistoryPlace({
      git: events.git,
      workspaces: () => context.services.workspaces,
      workspaceOption,
      root: treeRoot,
      review: reviewService,
      rootElement: root,
      repo: () => changes.repo(),
      toast,
      dirtyCount: () => changes.dirtyCount(),
      following: () => !isPinned(config),
      logOpen: () => log.isOpen(),
      showScope,
      viewTree,
      showChanges: () => showPlace('changes', true),
      levelChanged: () => syncLevel(),
      treeGone: (e) => treeGone(e),
      working,
    });
    history.element.classList.add('git-pin__place', 'git-pin__place--history');
    head.handlers.branch = (anchor) => refs.openSwitcher(anchor);
    head.handlers.more = (anchor) => refs.openMenu('repo', anchor);
    head.handlers.action = (action, anchor) => {
      if (action === 'fetch' || action === 'pull' || action === 'push') askNetwork(action, anchor);
      else refs.act(action, anchor);
    };
    // Every place, and the review once it has been read: what moved under the
    // pin may show in any of them.
    head.handlers.refresh = () => {
      changes.refresh();
      refs.refresh();
      history.refresh();
      return Promise.all([readRepos(), reviewRead ? refresh() : null]);
    };

    // The repositories the tree holds: the visible tree's status follows the
    // conversation, so a pin fixed to a workspace asks that tree's review.
    // Until the first answer, the picker says they are still being found.
    // Refs lists them too, with their status, when the tree holds several.
    /**
     * @param {import('../lib/git-client.js').GitRepo[]} repos - The tree's repositories.
     * @param {boolean} [pending] - Whether they are still being found.
     */
    const setRepos = (repos, pending = false) => {
      changes.setRepos(repos, pending);
      refs.reposChanged();
    };
    const followedRepos = () => setRepos(status()?.repos || [], gitOf().scanning?.() ?? false);
    const readRepos = async () => {
      if (isPinned(config)) {
        const known = pinnedReview?.repos || [];
        if (!pinnedReview) setRepos(known, true);
        try {
          pinnedReview = await gitOf().review(workspaceOption());
          if (live) setRepos(pinnedReview.repos || []);
        } catch (_) {
          // The root repository is shown regardless.
          if (live) setRepos(known);
        }
      } else {
        followedRepos();
      }
    };
    const unwatchStatus = gitOf().onChange?.(() => {
      if (live && !isPinned(config)) followedRepos();
    });
    const watchResync = () => events.git().watch?.((event) => {
      if (!live) return;
      if (event.type === 'git-resync') void readRepos();
      if (event.type === 'git-resync' || event.type === 'git-change') followTree();
    }, workspaceOption());
    let unwatchResync = watchResync();
    /** The workspace the watches were taken out for. */
    let watchedWorkspace = treeKeyOf(config);

    /**
     * The config names another tree than the one watched: watch and read that
     * one, in every place, from the repository the config names in it.
     * @param {boolean} [rereview] - Read the review again too, if it was read;
     *   an update that moved the tree does that itself, with the scope.
     * @returns {boolean} Whether it had moved.
     */
    const moveTree = (rereview = true) => {
      if (treeKeyOf(config) === watchedWorkspace) return false;
      watchedWorkspace = treeKeyOf(config);
      unwatchResync?.();
      unwatchResync = watchResync();
      pinnedReview = null;
      netJobs.clear();
      starting = null;
      changes.setTree(typeof config.repo === 'string' ? config.repo : '');
      refs.setTree();
      history.setTree();
      void readRepos();
      if (rereview) {
        visit = null;
        syncControls();
        review = null;
        drawn = null;
        error = '';
        render();
        if (reviewRead) void refresh();
      }
      return true;
    };

    // The switcher: the tabs, in a strip over the place they switch — beside
    // the Refs sidebar when there is one, which they do not switch — and at
    // the strip's right end the toast: one place for it whatever is shown,
    // where it covers no action in any place.
    const switcher = createElement('div', 'git-pin__places');
    const tabList = createElement('div', 'git-pin__tabs');
    tabList.setAttribute('role', 'tablist');
    switcher.append(tabList, toast.element);
    /** @type {Record<string, HTMLButtonElement>} */
    const tabs = {};
    for (const p of PLACES) {
      const tab = /** @type {HTMLButtonElement} */ (createElement('button', 'git-pin__place-btn'));
      tab.append(createElement('span', 'git-pin__place-label', t(p.label)));
      tab.title = t(p.hint);
      tab.type = 'button';
      tab.dataset.place = p.id;
      tab.setAttribute('role', 'tab');
      tab.addEventListener('click', () => showPlace(p.id, true));
      tabs[p.id] = tab;
      tabList.append(tab);
    }
    // Changes says how many files are changed, as a count on its tab.
    const changesCount = createElement('span', 'git-pin__place-count');
    changesCount.hidden = true;
    tabs.changes?.append(changesCount);
    const drawCounts = () => {
      const count = shownRepo?.changed || 0;
      changesCount.hidden = !count;
      changesCount.textContent = count ? formatNumber(count) : '';
      tabs.changes?.setAttribute('aria-label', count
        ? t('Changes, {count, plural, one {# changed file} other {# changed files}}', { count })
        : t('Changes'));
    };
    /** @type {PlaceId} */
    let place = placeOf(config);
    places = {
      changes: { ...changes, shown: () => {} },
      history,
      review: {
        element: body,
        shown: () => {
          if (reviewRead && !reviewStale) return;
          reviewRead = true;
          reviewStale = false;
          void refresh();
        },
        refresh: () => { void refresh(); },
        setTree: () => {},
        handleKey: () => false,
        focus: () => panel.focus(),
        teardown: () => panel.destroy(),
      },
      refs,
    };
    // The places sit in a row, so a full or column pin can show the Refs list
    // as a sidebar beside Changes, History or Review.
    const main = createElement('div', 'git-pin__main');
    main.append(switcher, changes.element, history.element, body, refs.element);

    // The splits between each place's list and detail, and the sidebar's
    // width, as the user last left them.
    applySplits(root, normalizeSplits(config.splits));
    /** Put the pin in the mode its size puts it in; set below, with the modes. */
    let relayout = () => {};
    /** @param {import('./git/splitter.js').Splits} next - The splits. */
    const saveSplits = (next) => {
      const { splits: _old, ...rest } = config;
      writeInPlace(Object.keys(next).length ? { ...rest, splits: next } : rest, 'pane sizes');
      // The sidebar's width decides whether the pin is full (pins/git/layout),
      // and moving it resizes nothing the pin is watching.
      relayout();
    };
    /**
     * @param {HTMLElement|null} on - What the handle is placed in.
     * @param {import('./git/splitter.js').SplitName} name - The split.
     * @param {string} label - What it resizes.
     */
    const splitHandle = (on, name, label) => {
      if (!on) return;
      on.append(createSplitHandle({
        name, label, root, box: () => on.getBoundingClientRect(), splits: () => normalizeSplits(config.splits), onChange: saveSplits,
      }));
    };
    // A list beside its detail and a list above it each have a split of their
    // own; the stylesheet shows the one for the mode in force.
    splitHandle(changes.element.querySelector('.git-changes__body'), 'changes', t('Resize the file list'));
    splitHandle(changes.element.querySelector('.git-changes__body'), 'changes-rows', t('Resize the file list'));
    splitHandle(history.element.querySelector('.git-history__body'), 'history', t('Resize the commit list'));
    splitHandle(history.element.querySelector('.git-history__body'), 'history-rows', t('Resize the commit list'));
    splitHandle(refs.element.querySelector('.git-refs__body'), 'refs', t('Resize the refs list'));
    splitHandle(refs.element, 'sidebar', t('Resize the sidebar'));
    // The log is the tree's, under every place: History, Refs and the head run
    // git too, and the repository menu opens it from anywhere.
    root.append(head.element, banner.element, main, log.element);

    /**
     * Write the mode the pin's size puts it in onto the root, where tests and
     * the places' keys read it, and the chip's styles key off it; the
     * stylesheet decides the width-driven modes the same with container
     * queries. Its height goes on the root too (markHeight).
     */
    /** Whether the Refs list was on screen as the sidebar when last measured. */
    let sidebarWasShown = false;
    /** @returns {boolean} Whether the Refs list is on screen as the sidebar: a full or column pin, beside Changes, History or Review. */
    const sidebarShown = () => hasSidebar(measureMode(root)) && BESIDE_SIDEBAR.has(place);
    /**
     * The place shown for the one chosen. A full or column pin shows Refs only
     * as the sidebar, so Refs chosen there is the place beside it — the one
     * shown, if it has the sidebar, else History — while the config keeps Refs,
     * which a pin of another mode shows again.
     * @param {PlaceId} chosen - The place asked for.
     * @returns {PlaceId} The place to show.
     */
    const placeFor = (chosen) => {
      if (chosen !== 'refs' || !hasSidebar(measureMode(root))) return chosen;
      return BESIDE_SIDEBAR.has(place) ? place : 'history';
    };
    const syncMode = () => {
      const mode = measureMode(root);
      if (root.dataset.mode !== mode) root.dataset.mode = mode;
      markHeight(root);
      head.fit();
      // The toast's home is the empty end of a row of controls, so it covers
      // no button anyone wants next: the switcher's strip, or over the head
      // line in a chip, which has no strip.
      const toastHome = mode === 'chip' ? root : switcher;
      if (toast.element.parentElement !== toastHome) toastHome.append(toast.element);
      // The sidebar is read as the place is, the first time it comes on
      // screen; after that the place's watch keeps it current.
      const sidebar = hasSidebar(mode) && BESIDE_SIDEBAR.has(place);
      if (sidebar && !sidebarWasShown) refs.shown();
      sidebarWasShown = sidebar;
    };
    fitHead = syncMode;
    relayout = () => {
      if (!live) return;
      // Refs, chosen, becomes the sidebar's neighbour as the pin grows to a
      // column or full, and Refs again as it shrinks.
      const chosen = placeOf(config);
      const shown = chosen === 'refs' ? placeFor('refs') : place;
      if (shown !== place) showPlace(shown);
      else syncMode();
    };
    const resizes = new ResizeObserver(() => relayout());
    resizes.observe(root);

    // Back in sight after STALE_AFTER_MS or more, every place reads again, as
    // Refresh does. Whether it is in sight is the host's to say (another board
    // tab, the board put away, the window in the background, scrolled out);
    // how long away is worth a re-read is this pin's.
    const absence = createAbsence({ onReturn: () => { if (live) void head.handlers.refresh(); } });
    const sight = context.visibility;
    const stopWatchingSight = sight?.onChange((visible) => { if (live) absence.set('host', !visible); }) ?? null;
    if (sight) absence.set('host', !sight.isVisible());

    /**
     * @param {PlaceId} chosen - The place to show; a full or column pin shows
     *   another for Refs (placeFor).
     * @param {boolean} [save] - Whether the user chose it, so it is remembered.
     */
    const showPlace = (chosen, save = false) => {
      const next = placeFor(chosen);
      place = next;
      root.dataset.place = next;
      const table = /** @type {Record<PlaceId, PinPlace>} */ (places);
      // Refs is left unhidden beside Changes, History and Review: the stylesheet shows
      // it there as a sidebar when the pin is full or a column, and not otherwise.
      for (const [id, p] of Object.entries(table)) {
        p.element.hidden = id !== next && !(id === 'refs' && BESIDE_SIDEBAR.has(next));
      }
      for (const [id, tab] of Object.entries(tabs)) tab.setAttribute('aria-selected', String(id === next));
      syncLevel();
      syncMode();
      table[next].shown();
      if (save && config.place !== chosen) writeInPlace({ ...config, place: chosen }, 'place');
    };

    root.addEventListener('keydown', (event) => {
      const target = /** @type {HTMLElement} */ (event.target);
      // Refresh and Fetch are the pin's while focus is in it, the commit box
      // included. The keys are claimed even when there is nothing to fetch:
      // they are the page's reload keys, and a reload is never what was meant.
      const refreshing = shortcutMatches('git-refresh', event);
      if (!event.isComposing && (refreshing || shortcutMatches('git-fetch', event))) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (refreshing) head.refresh();
        else head.fetch();
        return;
      }
      if (target.matches('input, textarea, select')) {
        if (event.key === 'Escape' && target.closest('.git-commit')) {
          event.preventDefault();
          target.blur();
          root.focus();
        }
        return;
      }
      if (places?.[place].handleKey(event)) event.preventDefault();
    });

    syncControls();
    render();
    showPlace(place);
    drawCounts();
    void readRepos();

    return {
      update: (next) => {
        context = next;
        if (saving === 0) config = next.pin?.config || config;
        // A pin moved to another tree watches and reads that one; its review,
        // if read, is read again below with the scope.
        const movedTree = moveTree(false);
        // Another window, or the agent, may have rescoped this pin, which
        // brings Review forward; a place chosen elsewhere is followed too.
        const configured = normalizeScope(config.scope);
        const rescoped = configured !== scope;
        // An @turn pin not fixed to a conversation compares the visible one's
        // turn, so another conversation coming into view is another review.
        const turnMoved = !rescoped && scope === TURN_SCOPE && turnConv() !== askedConv;
        if (rescoped || movedTree || turnMoved) {
          scope = configured;
          // The pin is asked for another comparison, or another tree: what was
          // opened from elsewhere is about the one it was showing.
          visit = null;
          review = null;
          drawn = null;
          error = '';
          syncControls();
          render();
          if (rescoped && configured !== DEFAULT_SCOPE && place !== 'review') showPlace('review');
          else if (reviewRead) void refresh();
          if (rescoped) return;
        }
        if (isPlace(config.place) && placeFor(config.place) !== place) showPlace(config.place);
        // Another repository named from outside (the Git status card, say): a
        // tree that moved has already been read from the one its config names.
        const named = typeof config.repo === 'string' ? config.repo : '';
        if (!movedTree && named !== changes.repo()) changes.showRepo(named);
        syncControls();
        render();
      },
      focus: () => {
        // Asked as the board opens, while it is still sliding in from past the
        // workspace's edge: a scrolling focus() would chase it there.
        if (place === 'review') panel.focus();
        else root.focus({ preventScroll: true });
      },
      // Out of sight, a popover or a toast hung off it would be left floating
      // over another tab; everything else carries on, watched as before.
      hide: () => {
        closePopover();
        toast.hide();
      },
      teardown: () => {
        live = false;
        resizes.disconnect();
        stopWatchingSight?.();
        for (const p of Object.values(/** @type {Record<PlaceId, PinPlace>} */ (places))) p.teardown();
        unwatchStatus?.();
        unwatchResync?.();
        events.stop();
      },
    };
  }
}

export default GitPin;
