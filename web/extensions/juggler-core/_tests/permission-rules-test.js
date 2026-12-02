//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the generic permission-rule helpers on MessageThread.
 *
 * These helpers form the plugin-facing contract for auto-approval: each
 * plugin reads its own `itemType` and decides what `kind`/`value` shapes to
 * accept. The helpers themselves treat every rule opaquely. We exercise:
 *
 *   - add / remove / update / clear round-trips
 *   - idempotent re-add (no duplicate created)
 *   - cross-plugin independence (clearing 'execute' leaves 'write-file' alone)
 *   - allowed-paths CRUD + the default falling back to session.projectPath
 * @module unit-tests/permission-rules
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  assert
} from '../../../js-tests/utilities/test-helpers.js';
import { renderExecutePermissionSection } from '../context-items/execute/permission-section.js';
import GroupWorkspaceProvider from '../workspaces/group-workspace-provider.js';
import workspaceProviderRegistry from '../../../js/registries/workspace-provider-registry.js';
import { registerWorkspace, unregisterWorkspace } from '../../../js/services/workspaces.js';

/** @typedef {{passed: number, failed: number, errors: string[]}} TestResult */

/**
 * @returns {Promise<TestResult>} Aggregate pass/fail counts and collected errors.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  await initializeRegistries();
  const session = await createTestSession();

  /**
   * @param {string} name
   * @param {() => void | Promise<void>} fn
   */
  async function t(name, fn) {
    try { await fn(); passed++; }
    catch (e) { failed++; errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
  }

  // addRule + getRulesFor round-trip
  await t('addRule then getRulesFor returns the rule', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const created = mt.addRule('execute', { kind: 'glob', value: 'npm *' });
    assert(created.id !== undefined && created.id.length > 0, 'addRule returns id');
    assert(created.scope === 'session', 'plugin default scope is session for execute');
    const found = mt.getRulesFor('execute');
    assert(found.length === 1, `expected 1 rule, got ${found.length}`);
    assert(found[0]?.kind === 'glob' && found[0]?.value === 'npm *', 'rule shape preserved');
  });

  // Idempotent re-add: same itemType/kind/value returns existing, doesn't duplicate
  await t('addRule is idempotent on equal kind+value', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const a = mt.addRule('execute', { kind: 'glob', value: 'git status' });
    const b = mt.addRule('execute', { kind: 'glob', value: 'git status' });
    assert(a.id === b.id, 'returned the same rule');
    assert(mt.getRulesFor('execute').length === 1, 'no duplicate created');
  });

  // removeRule
  await t('removeRule deletes the rule', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const r = mt.addRule('execute', { kind: 'glob', value: 'ls *' });
    assert(mt.removeRule(r.id) === true, 'removeRule returns true');
    assert(mt.getRulesFor('execute').length === 0, 'rule list empty');
    assert(mt.removeRule('nonexistent') === false, 'unknown id returns false');
  });

  // updateRule
  await t('updateRule patches value', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const r = mt.addRule('execute', { kind: 'glob', value: 'make *' });
    mt.updateRule(r.id, { value: 'make test' });
    assert(mt.getRulesFor('execute')[0]?.value === 'make test', 'value updated');
  });

  await t('session scoped rule is merged into other conversations', async () => {
    const a = await createTestConversation(session);
    const b = await createTestConversation(session);
    a.rootMessageThread.clearRules('execute');
    const created = a.rootMessageThread.addRule('execute', { kind: 'glob', value: 'make *', scope: 'session' });
    assert(created.scope === 'session', 'created session scope');
    const seen = b.rootMessageThread.getRulesFor('execute').find(r => r.value === 'make *');
    assert(!!seen, 'second conversation sees session rule');
    assert(seen?.scope === 'session', 'merged rule retains session scope');
  });

  await t('setRuleScope moves rule between stores preserving id', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const r = mt.addRule('execute', { kind: 'glob', value: 'scope-move *', scope: 'conversation' });
    assert(mt.setRuleScope(r.id, 'session') === true, 'move to session succeeds');
    let moved = mt.getRulesFor('execute').find(x => x.id === r.id);
    assert(moved?.scope === 'session', 'rule is session scoped after move');
    assert(mt.setRuleScope(r.id, 'conversation') === true, 'move to conversation succeeds');
    moved = mt.getRulesFor('execute').find(x => x.id === r.id);
    assert(moved?.scope === 'conversation', 'rule is conversation scoped after move back');
  });

  await t('execute permission UI keeps row order stable on scope toggle', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const first = mt.addRule('execute', { kind: 'glob', value: 'first *', scope: 'session' });
    mt.addRule('execute', { kind: 'glob', value: 'second *', scope: 'conversation' });
    const section = renderExecutePermissionSection(mt);
    document.body.appendChild(section.element);
    const valuesBefore = Array.from(section.element.querySelectorAll('.pattern-text')).map(el => el.textContent);
    assert(valuesBefore.length === 2, `expected two rows, got ${valuesBefore.length}`);
    mt.setRuleScope(first.id, 'conversation');
    const valuesAfter = Array.from(section.element.querySelectorAll('.pattern-text')).map(el => el.textContent);
    assert(valuesAfter.join('|') === valuesBefore.join('|'), `order changed after scope toggle: before=${valuesBefore.join('|')} after=${valuesAfter.join('|')}`);
    const scopeLabel = section.element.querySelector('.rule-scope-btn')?.textContent;
    assert(scopeLabel === 'This conversation', `scope label not updated: ${scopeLabel}`);
    section.dispose();
    section.element.remove();
  });

  await t('execute permission UI updates rows in place without recreating untouched nodes', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    const a = mt.addRule('execute', { kind: 'glob', value: 'alpha *', scope: 'session' });
    const b = mt.addRule('execute', { kind: 'glob', value: 'beta *', scope: 'session' });
    const section = renderExecutePermissionSection(mt);
    document.body.appendChild(section.element);
    /**
     * @param {string} id - Rule id to look up.
     * @returns {Element|null} The matching pattern-row element, or null if not found.
     */
    const rowFor = (id) => section.element.querySelector(`.pattern-row .pattern-text[data-rule-id="${id}"]`)?.closest('.pattern-row') || null;
    const aRowBefore = rowFor(a.id);
    const bRowBefore = rowFor(b.id);
    assert(!!aRowBefore && !!bRowBefore, 'both rows present');
    // Toggling A's scope must update A's row in place and leave B's node alone —
    // a full innerHTML rebuild would replace every node (resetting scroll).
    mt.setRuleScope(a.id, 'conversation');
    assert(rowFor(b.id) === bRowBefore, 'untouched row B kept its DOM node (no full re-render)');
    assert(rowFor(a.id) === aRowBefore, 'changed row A updated in place (same node)');
    assert(rowFor(a.id)?.querySelector('.rule-scope-btn')?.textContent === 'This conversation', 'A scope label updated in place');
    // Deleting A removes only A's row; B's node survives.
    mt.removeRule(a.id);
    assert(rowFor(a.id) === null, 'deleted row removed');
    assert(rowFor(b.id) === bRowBefore, 'remaining row B still the same node after a delete');
    section.dispose();
    section.element.remove();
  });

  // Cross-plugin independence
  await t('rules for one itemType do not affect another', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.clearRules('execute');
    mt.clearRules('write-file');
    mt.addRule('execute', { kind: 'glob', value: 'npm *' });
    mt.addRule('write-file', { kind: 'boolean', value: true });
    mt.clearRules('execute');
    assert(mt.getRulesFor('execute').length === 0, 'execute cleared');
    assert(mt.getRulesFor('write-file').length === 1, 'write-file untouched');
    assert(mt.getRulesFor('write-file')[0]?.value === true, 'write-file value preserved');
  });

  // Allowed paths
  await t('allowed paths CRUD', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    // The implicit project root is always present; count only user paths.
    const userPaths = () => mt.getAllowedPathEntries().filter(e => !e.implicit);
    // setAllowedPaths([]) clears only conversation scope. Session-scoped paths
    // live in the SHARED backend session metadata and can be left behind by
    // another suite in the same pool subprocess (e.g. permission-popup-refresh),
    // so reset BOTH scopes to a clean baseline — mirroring how the rule tests
    // rely on clearRules() clearing session + conversation.
    mt.setAllowedPaths([]);
    for (const e of mt.getAllowedPathEntries()) {
      if (e.scope === 'session' && !e.implicit) mt.removeAllowedPath(e.id);
    }
    assert(userPaths().length === 0, 'cleared');
    assert(mt.addAllowedPath('~/scratch') === true, 'add returns true');
    assert(mt.addAllowedPath('~/scratch') === false, 're-add returns false');
    assert(userPaths().length === 1, 'no duplicate');
    mt.addAllowedPath('~/code/other');
    mt.updateAllowedPath('~/scratch', '~/scratch2');
    assert(mt.getAllowedPaths().includes('~/scratch2'), 'updated entry present');
    assert(!mt.getAllowedPaths().includes('~/scratch'), 'old entry removed');
    mt.removeAllowedPath('~/scratch2');
    assert(userPaths().length === 1, 'one left');
  });

  await t('project root is an implicit, fixed, session-wide first entry', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.setAllowedPaths([]);
    const entries = mt.getAllowedPathEntries();
    const root = entries[0];
    assert(root?.path === session.projectPath, 'project root is listed first');
    if (!root) throw new Error('no allowed-path entries');
    assert(root.implicit === true, 'project root is implicit');
    assert(root.scope === 'session', 'project root is session-wide');
    // Fixed: cannot be removed or re-scoped (no stored entry to locate).
    assert(mt.removeAllowedPath(root.id) === false, 'project root cannot be removed');
    assert(mt.setAllowedPathScope(root.id, 'conversation') === false, 'project root cannot be re-scoped');
    assert(mt.getAllowedPathEntries()[0]?.path === session.projectPath, 'project root still present and first');
    // Adding the project root explicitly is a no-op (dedupes into implicit).
    assert(mt.addAllowedPath(session.projectPath) === false, 'no duplicate project root');
  });

  // Regression: the tool-transport allowed-roots list must OMIT the implicit
  // project root. Read/search/tree backend ops are rooted at the server's LIVE
  // project path, so re-sending a client project root is redundant. Explicit
  // grants still flow.
  await t('explicit allowed paths omit the implicit project root but keep grants', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.setAllowedPaths([]);
    for (const e of mt.getAllowedPathEntries()) {
      if (e.scope === 'session' && !e.implicit) mt.removeAllowedPath(e.id);
    }
    mt.addAllowedPath('~/grant-a');
    mt.addAllowedPath('~/grant-b', { scope: 'session' });

    const full = mt.getAllowedPaths();
    const explicit = mt.getExplicitAllowedPaths();
    // Display list carries the implicit project root; the tool-transport list
    // does NOT — the server supplies the root authoritatively from live state.
    assert(full.includes(session.projectPath), 'display list includes project root');
    assert(!explicit.includes(session.projectPath), 'explicit list omits project root');
    assert(explicit.includes('~/grant-a'), 'conversation grant survives');
    assert(explicit.includes('~/grant-b'), 'session grant survives');
    assert(explicit.length === full.length - 1, 'explicit = full minus the implicit root');

    // Clean up the session-scoped grant (lives in shared backend metadata).
    mt.removeAllowedPath('~/grant-b');
  });

  await t('session scoped allowed path is merged and movable', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    mt.setAllowedPaths([]);
    mt.addAllowedPath('~/shared-root', { scope: 'session' });
    let entry = mt.getAllowedPathEntries().find(p => p.path === '~/shared-root');
    assert(entry?.scope === 'session', 'path added to session scope');
    if (!entry) throw new Error('~/shared-root missing from allowed paths');
    assert(mt.setAllowedPathScope(entry.id, 'conversation') === true, 'path scope move succeeds');
    entry = mt.getAllowedPathEntries().find(p => p.path === '~/shared-root');
    assert(entry?.scope === 'conversation', 'path moved to conversation scope');
  });

  // The project root is always surfaced as the implicit first entry.
  await t('allowed paths include session.projectPath', async () => {
    const c = await createTestConversation(session);
    const mt = c.rootMessageThread;
    // Force a fresh read by clearing the stored value.
    mt.conversation._doc.setMetadata('conversationAllowedPaths', undefined);
    const paths = mt.getAllowedPaths();
    assert(paths.length >= 1, 'at least one path');
    assert(paths[0] === session.projectPath, 'project root = session.projectPath');
  });

  // ---- The workspace ("This group") scope ----
  //
  // Read through the conversation's binding on every call, so what a
  // conversation is allowed to do follows it into and out of a group. Nothing
  // on screen says which scope let a command through, so a lookup that
  // remembered the group, or missed it, would go unnoticed.

  if (!workspaceProviderRegistry.createProvider('group')) {
    workspaceProviderRegistry.registerClass(GroupWorkspaceProvider, { extensionId: '@juggler/core', modulePath: '(test)' });
  }
  const group = await registerWorkspace({ kind: 'local', root: session.projectPath, label: 'Perm group', providerId: 'group', state: 'ready' });
  /**
   * Put the group's row in this window's table, as the broadcast would.
   * @param {Record<string, unknown>} [patch] - Fields to change on it
   */
  function showGroup(patch = {}) {
    const rows = (session.workspaces ?? []).filter((/** @type {any} */ r) => r.id !== group.id);
    const current = (session.workspaces ?? []).find((/** @type {any} */ r) => r.id === group.id) ?? group;
    session.workspaces = [...rows, { ...current, available: true, ...patch }];
  }
  showGroup();

  try {
    await t('a group\'s rules and paths apply to the conversations in it, and only while they are in it', async () => {
      const inGroup = await createTestConversation(session);
      const alsoInGroup = await createTestConversation(session);
      const outside = await createTestConversation(session);
      inGroup.workspaceId = group.id;
      alsoInGroup.workspaceId = group.id;

      const rule = inGroup.rootMessageThread.addRule('execute', { kind: 'glob', value: 'grp-only *', scope: 'workspace' });
      assert(rule.scope === 'workspace', `rule landed in ${rule.scope}, want the group`);
      inGroup.rootMessageThread.addAllowedPath('/tmp/grp-only', { scope: 'workspace' });

      const has = (/** @type {any} */ c) => c.rootMessageThread.getRulesFor('execute').some((/** @type {any} */ r) => r.value === 'grp-only *');
      const hasPath = (/** @type {any} */ c) => c.rootMessageThread.getExplicitAllowedPaths().includes('/tmp/grp-only');
      assert(has(alsoInGroup) && hasPath(alsoInGroup), 'another conversation in the group does not hold its grants');
      assert(!has(outside) && !hasPath(outside), 'a conversation outside the group holds its grants');

      inGroup.workspaceId = '';
      assert(!has(inGroup) && !hasPath(inGroup), 'a conversation moved out of the group kept its grants');
      outside.workspaceId = group.id;
      assert(has(outside) && hasPath(outside), 'a conversation moved into the group did not gain its grants');
    });

    await t('rules are listed project-wide, then the group\'s, then the conversation\'s', async () => {
      const c = await createTestConversation(session);
      c.workspaceId = group.id;
      const mt = c.rootMessageThread;
      mt.clearRules('execute');
      mt.addRule('execute', { kind: 'glob', value: 'order-conv', scope: 'conversation' });
      mt.addRule('execute', { kind: 'glob', value: 'order-group', scope: 'workspace' });
      mt.addRule('execute', { kind: 'glob', value: 'order-session', scope: 'session' });
      const order = mt.getRulesFor('execute').map((/** @type {any} */ r) => r.value).filter((/** @type {string} */ v) => v.startsWith('order-'));
      assert(JSON.stringify(order) === '["order-session","order-group","order-conv"]', `order ${JSON.stringify(order)}`);
      mt.clearRules('execute');
      assert(!mt.getRulesFor('execute').some((/** @type {any} */ r) => String(r.value).startsWith('order-')), 'clearRules left the group\'s rule');
    });

    await t('file edits are never a group grant', async () => {
      const c = await createTestConversation(session);
      c.workspaceId = group.id;
      const mt = c.rootMessageThread;
      const rule = mt.addRule('write-file', { kind: 'boolean', value: true, scope: 'workspace' });
      assert(rule.scope === 'conversation', `write-file landed in ${rule.scope}`);
      assert(mt.setRuleScope(rule.id, 'workspace') === false, 'write-file moved into the group');
      // One stored there anyway is not read: it would block the conversation's
      // own switch through addRule's duplicate check.
      await session.setWorkspaceSettings(group.id, { permissionRules: [{ id: 'stray', itemType: 'write-file', kind: 'boolean', value: false }] });
      assert(!mt.getRulesFor('write-file').some((/** @type {any} */ r) => r.id === 'stray'), 'a stray group write-file rule was read');
      await session.setWorkspaceSettings(group.id, { permissionRules: [] });
    });

    await t('outside a group, or in a closed one, the group scope is neither read nor written', async () => {
      const c = await createTestConversation(session);
      const mt = c.rootMessageThread;
      mt.clearRules('execute');
      const rule = mt.addRule('execute', { kind: 'glob', value: 'nowhere *', scope: 'workspace' });
      assert(rule.scope === 'session', `with no group, a request for it landed in ${rule.scope}, want the default`);
      assert(mt.setRuleScope(rule.id, 'workspace') === false, 'moved into a group it is not in');

      const bound = await createTestConversation(session);
      bound.workspaceId = group.id;
      bound.rootMessageThread.addRule('execute', { kind: 'glob', value: 'closing *', scope: 'workspace' });
      showGroup({ state: 'closed' });
      try {
        assert(!bound.rootMessageThread.getRulesFor('execute').some((/** @type {any} */ r) => r.value === 'closing *'),
          'a closed group\'s rule still applies');
      } finally {
        showGroup({ state: 'ready' });
      }
    });
  } finally {
    await unregisterWorkspace(group.id).catch(() => {});
    session.workspaces = (session.workspaces ?? []).filter((/** @type {any} */ r) => r.id !== group.id);
  }

  return { passed, failed, errors };
}
