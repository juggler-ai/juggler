//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
/* eslint-disable jsdoc/require-jsdoc, jsdoc/require-param, jsdoc/require-returns, jsdoc/require-returns-description, jsdoc/require-property-description, jsdoc/escape-inline-tags */
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Generic permission storage with three scopes:
 *
 *   - session:      project-wide, stored as JSON in session.metadata
 *   - workspace:    every conversation bound to the conversation's workspace
 *                   for as long as it is bound there, stored on the
 *                   workspace's row; offered only where the workspace's
 *                   provider offers settings ({@link isWorkspaceScopeAvailable})
 *   - conversation: this conversation tab, stored in the conversation Yjs doc
 *
 * Plugins consume a merged view via `messageThread.getRulesFor(...)` and
 * remain scope-agnostic. UI code can inspect/toggle `scope`.
 *
 * Rules and allowed paths are two instances of the same two-scope collection
 * ({@link module:model/scoped-permission-store}); only the entry shape, the
 * defaults and the identity test differ. What lives here is that per-kind
 * configuration plus the semantics on top: scope policy, dedupe on add, and
 * the implicit project-root path entry.
 * @module model/message-thread-permissions
 */

import { approvePermittedPendingApprovals } from './conversation-tool-actions.js';
import { createScopedStore, knownScope, SCOPE_SESSION, SCOPE_WORKSPACE, SCOPE_CONVERSATION } from './scoped-permission-store.js';
import { settingsWordsFor } from '../services/workspace-settings-words.js';

/**
 * @typedef {import('./scoped-permission-store.js').PermissionScope} PermissionScope
 * @typedef {import('./message-thread.js').default} MessageThread
 */

/**
 * @typedef {object} PermissionRule
 * @property {string} id
 * @property {string} itemType
 * @property {string} kind
 * @property {unknown} value
 * @property {PermissionScope} [scope]
 */

/**
 * @typedef {object} AllowedPathEntry
 * @property {string} id
 * @property {string} path
 * @property {PermissionScope} [scope]
 * @property {boolean} [implicit] Derived project-root entry: always present, session-wide, not editable or removable.
 */

const SESSION_RULES_KEY = 'sessionPermissionRules';
const SESSION_PATHS_KEY = 'sessionAllowedPaths';
export const CONVERSATION_RULES_KEY = 'conversationPermissionRules';
export const CONVERSATION_PATHS_KEY = 'conversationAllowedPaths';

function newRuleId() {
  return 'r_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function newPathId() {
  return 'p_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * A stored entry's fields; anything that is not an object has none.
 * @param {unknown} value - The stored entry
 * @returns {Record<string, unknown>} Its fields
 */
function fieldsOf(value) {
  return value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : {};
}

/**
 * A stored field as text; anything that is not a string reads as ''.
 * @param {unknown} value - The stored field
 * @returns {string} The text
 */
function textOf(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Whether this conversation can be given a permission in its workspace's
 * scope: it is bound to a workspace that is open, and whose provider offers
 * settings. Entries already stored there apply whatever this says; this only
 * decides whether one may be written.
 * @param {MessageThread} mt @returns {boolean}
 */
function isWorkspaceScopeAvailable(mt) {
  const conversation = mt?.conversation;
  return !!settingsWordsFor(conversation?.session, conversation?.workspaceId);
}

/**
 * What a scope toggle calls the workspace scope: the words of the workspace's
 * provider, or, where that provider is not loaded here, the workspace's own
 * name. '' when the conversation is in no workspace.
 * @param {MessageThread} mt @returns {string}
 */
export function workspaceScopeLabel(mt) {
  const conversation = mt?.conversation;
  const words = settingsWordsFor(conversation?.session, conversation?.workspaceId);
  if (words) return words.scope;
  return conversation?.workspaceId ? String(conversation.session?.getWorkspace?.(conversation.workspaceId)?.label ?? '') : '';
}

/**
 * The scope a toggle moves an entry to next, widening one step at a time —
 * this conversation, this workspace, every conversation, and round again —
 * past any scope the entry cannot be written to here. Rules name their item
 * type; allowed paths pass null, and are writable to any scope this
 * conversation has.
 * @param {MessageThread} mt @param {string|null} itemType @param {PermissionScope} current @returns {PermissionScope}
 */
export function nextPermissionScope(mt, itemType, current) {
  const ring = /** @type {PermissionScope[]} */ ([SCOPE_CONVERSATION, SCOPE_WORKSPACE, SCOPE_SESSION]);
  const at = ring.indexOf(knownScope(current));
  for (let step = 1; step < ring.length; step++) {
    const candidate = /** @type {PermissionScope} */ (ring[(at + step) % ring.length]);
    const writable = itemType === null
      ? candidate !== SCOPE_WORKSPACE || isWorkspaceScopeAvailable(mt)
      : scopeWritable(mt, itemType, candidate);
    if (writable) return candidate;
  }
  return knownScope(current);
}

/** @param {MessageThread} mt @param {string} itemType @param {PermissionScope|undefined} requested @returns {PermissionScope} */
function defaultScopeFor(mt, itemType, requested) {
  const policy = mt.getPermissionScopePolicy?.(itemType);
  if (requested && scopeWritable(mt, itemType, requested)) return requested;
  if (policy?.allowedScopes && !policy.allowedScopes.includes(policy.defaultScope)) return policy.allowedScopes[0] || SCOPE_CONVERSATION;
  return policy?.defaultScope || SCOPE_CONVERSATION;
}

/**
 * Whether an item type's scope policy admits a scope. A policy that admits the
 * project-wide scope admits the workspace's too, whether or not it names it: a
 * workspace is a narrower place than the project, so a grant safe for every
 * conversation is safe for some of them, and a policy written before the
 * workspace scope existed is read as it was meant.
 * @param {MessageThread} mt @param {string} itemType @param {PermissionScope} scope @returns {boolean}
 */
function scopeAllowedFor(mt, itemType, scope) {
  const policy = mt.getPermissionScopePolicy?.(itemType);
  if (!policy?.allowedScopes) return true;
  if (policy.allowedScopes.includes(scope)) return true;
  return scope === SCOPE_WORKSPACE && policy.allowedScopes.includes(SCOPE_SESSION);
}

/**
 * Whether an entry of this item type may be written to this scope now: the
 * item's policy allows the scope, and a workspace scope is one this
 * conversation has ({@link isWorkspaceScopeAvailable}).
 * @param {MessageThread} mt @param {string} itemType @param {PermissionScope} scope @returns {boolean}
 */
function scopeWritable(mt, itemType, scope) {
  if (!scopeAllowedFor(mt, itemType, scope)) return false;
  return scope !== SCOPE_WORKSPACE || isWorkspaceScopeAvailable(mt);
}

/** @param {unknown} entry @param {PermissionScope} fallbackScope @returns {PermissionRule} */
function normalizeRule(entry, fallbackScope) {
  const r = fieldsOf(entry);
  return {
    id: textOf(r.id) || syntheticRuleId(r),
    itemType: textOf(r.itemType),
    kind: textOf(r.kind),
    value: r.value,
    scope: r.scope === SCOPE_SESSION || r.scope === SCOPE_WORKSPACE ? r.scope : fallbackScope
  };
}

/** @param {PermissionRule} a @param {PermissionRule} b @returns {boolean} */
function sameRuleIdentity(a, b) {
  return a.itemType === b.itemType && a.kind === b.kind && a.value === b.value;
}

const rulesStore = createScopedStore({
  sessionKey: SESSION_RULES_KEY,
  conversationKey: CONVERSATION_RULES_KEY,
  workspacePart: 'rules',
  workspacePatchKey: 'permissionRules',
  normalize: normalizeRule,
  sameIdentity: sameRuleIdentity,
  matches: (rule, ruleId) => rule.id === ruleId,
  defaults: mt => getDefaultRules(mt),
  // Session rules are restricted to itemTypes whose owning plugin actually
  // permits session scope. A stored rule under a conversation-only itemType
  // (e.g. `write-file`) is inert — the plugin's `isPermitted` ignores it — yet
  // it would still match {@link addRule}'s dedupe and silently swallow the
  // conversation-scoped grant a "don't ask again" button is trying to write,
  // leaving the permission permanently unflippable for that project. Dropping
  // it on read keeps the stored shape and the enforced shape in agreement. An
  // itemType with no loaded plugin keeps both scopes, so rules belonging to an
  // extension that hasn't registered yet are never discarded.
  sessionAllows: (mt, rule) => scopeAllowedFor(mt, rule.itemType, SCOPE_SESSION),
  // The same reasoning for a workspace: a `write-file` rule there is inert,
  // and must not stand in for the conversation's own switch.
  workspaceAllows: (mt, rule) => scopeAllowedFor(mt, rule.itemType, SCOPE_WORKSPACE),
  afterConversationSave: (mt, rules) => approvePermittedPendingApprovals(mt.conversation, {
    allowViewer: true,
    itemTypes: [...new Set(rules.map(r => r.itemType))]
  })
});

/** @param {MessageThread} mt @returns {PermissionRule[]} */
export function getAllRules(mt) {
  return rulesStore.all(mt);
}

/**
 * Saved permission rules that do nothing: those stored for the whole project
 * or a workspace under a tool that honours rules only per conversation (read
 * drops them — see the rules store), and those missing the tool or kind they
 * apply to.
 * @param {MessageThread} mt
 * @returns {Array<{rule: PermissionRule, reason: 'wrong-scope'|'incomplete'}>} Each rule and why it does nothing
 */
export function ineffectiveRules(mt) {
  /** @type {Array<{rule: PermissionRule, reason: 'wrong-scope'|'incomplete'}>} */
  const out = rulesStore.ignored(mt).map(rule => ({ rule, reason: /** @type {const} */ ('wrong-scope') }));
  for (const rule of getAllRules(mt)) {
    if (!rule.itemType || !rule.kind) out.push({ rule, reason: 'incomplete' });
  }
  return out;
}

/** @param {MessageThread} mt @param {string} itemType @returns {PermissionRule[]} */
export function getRulesFor(mt, itemType) {
  return getAllRules(mt).filter(r => r.itemType === itemType);
}

/**
 * Add a new rule. Defaults to conversation scope unless `rule.scope` is set.
 * Dedupe checks both scopes so identical rules are not shown twice.
 * @param {MessageThread} mt
 * @param {string} itemType
 * @param {Partial<PermissionRule> & {kind: string, value: unknown}} rule
 * @returns {PermissionRule}
 */
export function addRule(mt, itemType, rule) {
  const scope = defaultScopeFor(mt, itemType, rule.scope);
  const desired = normalizeRule({ ...rule, id: rule.id || newRuleId(), itemType, scope }, scope);
  // Prefer a match in the requested scope, so a rule present in both scopes
  // returns the one the caller asked for rather than whichever is read first.
  const all = getAllRules(mt);
  const existing = all.find(r => sameRuleIdentity(r, desired) && r.scope === scope)
    || all.find(r => sameRuleIdentity(r, desired));
  if (existing) return existing;
  rulesStore.append(mt, desired, scope);
  return desired;
}

/** @param {MessageThread} mt @param {string} ruleId @returns {boolean} */
export function removeRule(mt, ruleId) {
  return rulesStore.remove(mt, ruleId);
}

/** @param {MessageThread} mt @param {string} ruleId @param {Partial<PermissionRule>} patch @returns {boolean} */
export function updateRule(mt, ruleId, patch) {
  return rulesStore.update(mt, ruleId, (cur, scope) =>
    normalizeRule({ ...cur, ...patch, id: cur.id, itemType: cur.itemType }, scope));
}

/** @param {MessageThread} mt @param {string} ruleId @param {PermissionScope} targetScope @returns {boolean} */
export function setRuleScope(mt, ruleId, targetScope) {
  return rulesStore.move(mt, ruleId, targetScope, {
    canMoveTo: (m, rule) => scopeWritable(m, rule.itemType, rule.scope ?? targetScope)
  });
}

/** @param {MessageThread} mt @param {string} itemType */
export function clearRules(mt, itemType) {
  for (const scope of /** @type {PermissionScope[]} */ ([SCOPE_CONVERSATION, SCOPE_SESSION])) {
    rulesStore.save(mt, scope, rulesStore.read(mt, scope).filter(r => r.itemType !== itemType));
  }
  // The workspace's are written only when there is something to take out: the
  // write goes to the server and to every other conversation in the workspace.
  const inWorkspace = rulesStore.read(mt, SCOPE_WORKSPACE);
  const kept = inWorkspace.filter(r => r.itemType !== itemType);
  if (kept.length !== inWorkspace.length) rulesStore.save(mt, SCOPE_WORKSPACE, kept);
}

// ============================================================================
// Allowed paths
// ============================================================================

/** @param {unknown} entry @param {PermissionScope} fallbackScope @returns {AllowedPathEntry} */
function normalizePathEntry(entry, fallbackScope) {
  if (typeof entry === 'string') return { id: defaultPathId(entry), path: entry, scope: fallbackScope };
  const p = fieldsOf(entry);
  return {
    id: textOf(p.id) || defaultPathId(textOf(p.path)),
    path: textOf(p.path) || textOf(p.value),
    scope: p.scope === SCOPE_SESSION || p.scope === SCOPE_WORKSPACE ? p.scope : fallbackScope
  };
}

/** @param {string} path @returns {string} */
function defaultPathId(path) { return `path:${path}`; }

const pathsStore = createScopedStore({
  sessionKey: SESSION_PATHS_KEY,
  conversationKey: CONVERSATION_PATHS_KEY,
  workspacePart: 'allowedPaths',
  workspacePatchKey: 'allowedPaths',
  normalize: normalizePathEntry,
  sameIdentity: (a, b) => a.path === b.path,
  matches: (entry, idOrPath) => entry.id === idOrPath || entry.path === idOrPath,
  defaults: mt => getDefaultAllowedPaths(mt).map(path => ({ id: defaultPathId(path), path })),
  afterConversationSave: mt => approvePermittedPendingApprovals(mt.conversation, {
    allowViewer: true,
    itemTypes: ['execute']
  })
});

/**
 * The directory this conversation works in: its workspace root when it is bound
 * to one, and the session's project path when it is not.
 *
 * Everything that must agree about where the conversation works asks here, so
 * that it is answered once. A second copy of this expression is how a grant
 * ends up describing one tree while the command it authorises runs in another:
 * the server roots every operation at whatever the request's `workspaceId`
 * resolves to, and a caller that reaches for `session.projectPath` instead is
 * describing the tree a bound conversation left.
 *
 * Null when a binding cannot be honoured — never the project as a fallback, for
 * the reason given on {@link getWorkspaceRootEntry}.
 * @param {MessageThread} mt @returns {string|null}
 */
export function getWorkingRoot(mt) {
  const conversation = mt?.conversation;
  if (!conversation) return null;
  const root = conversation.workspaceId
    ? conversation.workspaceRoot
    : conversation.session?.projectPath;
  return root || null;
}

/**
 * Where this conversation works is implicitly allowed: an always-present entry
 * that is never persisted and cannot be toggled or removed.
 *
 * For a conversation bound to the default workspace that is `session.projectPath`,
 * shared by every conversation in the project — which is what it meant before
 * workspaces existed. A bound conversation's is its workspace root instead, and
 * NOT the project as well: a worktree conversation may read the main tree (the
 * server widens reads for that), but writing to it is a different tree's
 * business and should be asked about like any other out-of-root write.
 *
 * A binding that cannot be honoured yields no implicit root at all, rather than
 * falling back to the project. Every operation this conversation makes is going
 * to be refused by the server anyway, and quietly granting it the project root
 * meanwhile would describe a permission it does not have.
 *
 * This entry is the only one that moves by itself, because it is the only one
 * derived rather than stored. The explicit grants beside it are absolute paths
 * frozen when they were given, so they are rewritten when a conversation moves
 * (`services/workspace-rebinding`): a conversation-scoped grant is re-rooted in
 * place, while a session-scoped one belongs to the project rather than to the
 * conversation and is copied down re-rooted instead of edited.
 * @param {MessageThread} mt @returns {AllowedPathEntry|null}
 */
function getWorkspaceRootEntry(mt) {
  const root = getWorkingRoot(mt);
  if (!root) return null;
  return { id: defaultPathId(root), path: root, scope: SCOPE_SESSION, implicit: true };
}

/** @param {MessageThread} mt @returns {AllowedPathEntry[]} */
export function getAllowedPathEntries(mt) {
  const root = getWorkspaceRootEntry(mt);
  const stored = pathsStore.all(mt).filter(p => p.path);
  if (!root) return stored;
  // The implicit root is listed first; any stored entry equal to it (e.g. a
  // legacy per-tab copy) collapses into the implicit one.
  return [root, ...stored.filter(p => p.path !== root.path)];
}

/** @param {MessageThread} mt @returns {string[]} */
export function getAllowedPaths(mt) {
  return getAllowedPathEntries(mt).map(p => p.path);
}

/**
 * The roots a read may reach without asking: the allowed paths, the user's
 * skill folders, and the project when the conversation works in a workspace it
 * can honour.
 *
 * The skill folders (`session.skillDirs`) are in the server's read scope
 * everywhere (`PathScope.Resolve`), so a loaded skill's own files never prompt.
 *
 * This is the read half of the boundary the server draws for a workspace
 * (`workspace/local.go` scope): rooted at the workspace, with the project
 * added as a READ root so a worktree conversation can consult the tree it
 * branched from. Writes and shell commands keep to {@link getAllowedPaths},
 * where the project is a different tree's business. A binding that cannot be
 * honoured adds nothing, for the reason given on {@link getWorkspaceRootEntry}.
 * @param {MessageThread} mt @returns {string[]}
 */
export function getReadablePaths(mt) {
  const conversation = mt?.conversation;
  const skillDirs = conversation?.session?.skillDirs;
  const readable = [...getAllowedPaths(mt), ...(Array.isArray(skillDirs) ? skillDirs : [])];
  const project = conversation?.session?.projectPath;
  if (!conversation?.workspaceId || !getWorkingRoot(mt) || !project) return readable;
  return readable.includes(project) ? readable : [...readable, project];
}

/**
 * The explicit (user-added) allowed-path grants only — session- and
 * conversation-scoped entries WITHOUT the implicit root the conversation works
 * in.
 *
 * This is what travels to the backend ops as `allowedPaths`. Those ops build
 * their PathScope rooted at wherever the request's `workspaceId` resolves to
 * server-side — the session's LIVE project path when it names none — so the
 * root is already supplied authoritatively there and re-sending a client copy is
 * redundant. Sending explicit grants only keeps the server the sole authority
 * for the project boundary.
 * @param {MessageThread} mt @returns {string[]}
 */
export function getExplicitAllowedPaths(mt) {
  return getAllowedPathEntries(mt).filter(p => !p.implicit).map(p => p.path);
}

/** @param {MessageThread} mt @param {string[]} paths */
export function setAllowedPaths(mt, paths) {
  pathsStore.save(mt, SCOPE_CONVERSATION, paths.map(path => ({ id: defaultPathId(path), path, scope: SCOPE_CONVERSATION })));
}

/** @param {MessageThread} mt @param {string} p @param {{scope?: PermissionScope}} [options] @returns {boolean} */
export function addAllowedPath(mt, p, options = {}) {
  const normalized = (p || '').trim();
  if (!normalized) return false;
  if (getAllowedPathEntries(mt).some(entry => entry.path === normalized)) return false;
  const requested = knownScope(options.scope);
  const scope = requested === SCOPE_WORKSPACE && !isWorkspaceScopeAvailable(mt) ? SCOPE_CONVERSATION : requested;
  pathsStore.append(mt, { id: newPathId(), path: normalized, scope }, scope);
  return true;
}

/** @param {MessageThread} mt @param {string} idOrPath @returns {boolean} */
export function removeAllowedPath(mt, idOrPath) {
  return pathsStore.remove(mt, idOrPath);
}

/** @param {MessageThread} mt @param {string} idOrPath @param {string} newPath @returns {boolean} */
export function updateAllowedPath(mt, idOrPath, newPath) {
  const normalized = (newPath || '').trim();
  if (!normalized) return false;
  return pathsStore.update(mt, idOrPath, entry => ({ ...entry, path: normalized }));
}

/** @param {MessageThread} mt @param {string} idOrPath @param {PermissionScope} targetScope @returns {boolean} */
export function setAllowedPathScope(mt, idOrPath, targetScope) {
  return pathsStore.move(mt, idOrPath, targetScope, {
    canMoveTo: m => targetScope !== SCOPE_WORKSPACE || isWorkspaceScopeAvailable(m)
  });
}

// ============================================================================
// Strategy defaults
// ============================================================================

/** @param {MessageThread} mt @returns {PermissionRule[]} */
function getDefaultRules(mt) {
  const manifest = mt.strategy?.getManifest?.();
  const defaults = Array.isArray(manifest?.defaultRules) ? manifest.defaultRules : [];
  // A manifest is the strategy author's code, so a rule may carry fields
  // DefaultRule does not declare (an `id`); normalizeRule reads them as stored.
  return defaults.map(r => normalizeRule({ ...r, scope: SCOPE_CONVERSATION }, SCOPE_CONVERSATION));
}

/** @param {{itemType?: unknown, kind?: unknown, value?: unknown}} r @returns {string} */
function syntheticRuleId(r) {
  const v = typeof r.value === 'string' ? r.value : JSON.stringify(r.value);
  return `default:${String(r.itemType)}:${String(r.kind)}:${v}`;
}

/**
 * Strategy-provided default conversation paths. The project root is NOT included
 * here — the root a conversation works in is surfaced implicitly by
 * `getWorkspaceRootEntry`.
 * @param {MessageThread} mt @returns {string[]}
 */
function getDefaultAllowedPaths(mt) {
  const manifest = mt.strategy?.getManifest?.();
  return Array.isArray(manifest?.defaultAllowedPaths) ? [...manifest.defaultAllowedPaths] : [];
}
