//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Tool-run grouping — folding a run of adjacent tool rows into one tile.
 *
 * The feature is display-only, so the assertions are about the display
 * transform and the things that read it, never about the document:
 *   1. Which runs fold (and which items break a run) — derived from item type
 *      alone, except for the types that declare `static isGroupable(mode)` false.
 *   2. The tile's composition summary and its aggregate status.
 *   3. The column chain: a group id resolves to a column listing that run,
 *      still bound to the same thread, and a selection inside it resolves on.
 *   4. The presentational guarantee: folding and unfolding leaves the Yjs
 *      document byte-identical.
 *   5. The group column's footer: a status strip scoped to the run, with none
 *      of the thread-level controls or the thread's token meter.
 *   6. Quiet mode: each turn's work folds into one turn tile, leaving the
 *      user's message, the answer, whatever is parked on the user, and rows
 *      whose type declines to fold — decided by item state and the plugins'
 *      own `isGroupable('quiet')`, never by naming a type.
 *
 * Pure-module level throughout (plus detached elements), so the suite needs no
 * session, worker or network. It IS marked needsExclusiveRun, for a different
 * reason than the focus suites: the preference is one localStorage key on an
 * origin every lane shares, so writing it while a sibling renders could fold
 * that sibling's rows out from under its assertions.
 * @module unit-tests/tool-grouping-test
 */

import {
  assert,
  initializeRegistries,
  createTestSession,
  createApprovalTestConversation,
  waitFor,
} from '../utilities/test-helpers.js';
import {
  createUserMessage,
  createToolActionMessage,
  TOOL_STATES,
} from '../../sdk/lib/message.js';
import '../../js/components/conversation-tab.js';
import { underPseudoLocale } from '../utilities/pseudo-locale.js';
import {
  buildDisplayItems,
  findGroup,
  isGroupEntry,
  isGroupId,
  summarizeGroup,
  getGroupStatus,
  getTurnStatus,
  getPreambleStatus,
  countGroupRows,
  groupMemberIndices,
  isTurnGroupId,
  isPreambleGroupId,
  groupAnchorId,
  paintsNoRow,
} from '../../js/utils/item-grouping.js';
import contextItemRegistry from '../../js/registries/context-item-registry.js';
import { setUserPref, setWindowPref } from '../../js/services/prefs.js';
import { ColumnSelectionState } from '../../js/utils/column-selection.js';
import { positionElements, buildElementMap } from '../../js/components/conversation-area-rendering.js';
import {
  transcriptModePref,
  setTranscriptMode,
  cycleTranscriptMode,
} from '../../js/utils/tool-grouping-pref.js';
import { groupBadgeBackground } from '../../js/components/tool-group-message.js';
import '../../js/components/conversation-footer.js';

/**
 * @param {unknown} e
 * @returns {string} the message to surface for an assertion failure
 */
function msg(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} the aggregate test result
 */
export async function runTests() {
  const Y = await import('../../js/vendor/yjs.mjs');
  // Groupability is a property of the owning plugin, so the opt-outs below are
  // asserted against the real registered classes rather than a stub policy.
  await initializeRegistries();
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  let seq = 0;
  /**
   * @param {Record<string, any>} fields - Item fields to set.
   * @returns {any} A Y.Map shaped like a conversation item.
   */
  const item = (fields) => {
    const m = new Y.Map();
    m.set('itemId', fields.itemId || `it_${++seq}`);
    for (const [k, v] of Object.entries(fields)) {
      if (k !== 'itemId') m.set(k, v);
    }
    return m;
  };
  /**
   * @param {string} toolName - Tool name to stamp on the row.
   * @param {Record<string, any>} [extra] - Extra fields (state, result, itemId).
   * @returns {any} A Y.Map shaped like a tool-action item.
   */
  const tool = (toolName, extra = {}) =>
    item({ type: 'tool-action', toolName, toolUseId: `tu_${++seq}`, state: 'completed', ...extra });
  /**
   * @param {any[]} items - Items to place in a fresh doc-integrated array.
   * @returns {{doc: any, items: any[]}} The doc and its integrated items.
   */
  const build = (items) => {
    const doc = new Y.Doc();
    const arr = doc.getArray('items');
    doc.transact(() => { arr.insert(0, items); });
    return { doc, items: arr.toArray() };
  };
  /**
   * @param {any[]} items - Items to fold.
   * @returns {any[]} Display entries with grouping enabled.
   */
  const fold = (items) => buildDisplayItems(items, { mode: 'grouped' }).entries;

  // --- 1: a run of tool rows folds; a lone one doesn't ---
  try {
    const { items } = build([
      item({ type: 'user', content: 'go' }),
      tool('read'), tool('read'), tool('bash'),
      item({ type: 'assistant', content: 'done' }),
      tool('read'),
    ]);
    const entries = fold(items);
    assert(entries.length === 4,
      `user + group + assistant + lone tool = 4 entries, got ${entries.length}`);
    assert(isGroupEntry(entries[1]), 'the run of three tool rows folds into a group');
    assert(entries[1].members.length === 3, 'the group holds all three rows');
    assert(isGroupEntry(entries[3]) === false, 'a single tool row is left alone');

    const flat = buildDisplayItems(items, { mode: 'detailed' }).entries;
    assert(flat.length === 6 && flat.every((e) => !isGroupEntry(e)),
      'with the preference off nothing folds');
    passed++;
  } catch (e) { failed++; errors.push(`fold basics: ${msg(e)}`); }

  // --- 2: the group id is stable as the run grows ---
  try {
    const first = tool('read', { itemId: 'tu_first' });
    const { items } = build([first, tool('read'), tool('read')]);
    const before = fold(items)[0].get('itemId');
    const { items: grown } = build([item({ type: 'tool-action', toolName: 'read', itemId: 'tu_first', toolUseId: 'x', state: 'completed' }), tool('read'), tool('read'), tool('bash')]);
    const after = fold(grown)[0].get('itemId');
    assert(before === after, `group id must be derived from the first row (${before} vs ${after})`);
    assert(isGroupId(before) && !isGroupId('tu_first'), 'group ids are distinguishable from item ids');
    passed++;
  } catch (e) { failed++; errors.push(`stable id: ${msg(e)}`); }

  // --- 2b: a row parked on the user stands out of a run, as in a quiet turn ---
  try {
    for (const state of ['pending', 'awaiting_approval']) {
      const parked = tool('bash', { state });
      const { items } = build([tool('read'), tool('read'), parked, tool('read'), tool('read')]);
      const { entries, memberToGroup } = buildDisplayItems(items, { mode: 'grouped' });
      assert(entries.length === 3 && isGroupEntry(entries[0]) && isGroupEntry(entries[2]),
        `a ${state} call splits the run (got ${entries.length} entries)`);
      assert(entries[1] === parked && !memberToGroup.has(parked.get('itemId')),
        `the ${state} call is a row of its own, in sight`);
    }
    // Once answered it folds back into the run.
    const answered = tool('bash', { state: 'pending' });
    const { items } = build([tool('read'), answered, tool('read')]);
    answered.set('state', 'completed');
    const entries = fold(items);
    assert(entries.length === 1 && isGroupEntry(entries[0]) && entries[0].members.length === 3,
      `an answered call rejoins the run, got ${entries.length} entries`);
    passed++;
  } catch (e) { failed++; errors.push(`parked call stands out: ${msg(e)}`); }

  // --- 3: what breaks a run, and what doesn't ---
  try {
    // Messages, sub-threads and errors are real rows: they split the run.
    for (const barrier of [
      { type: 'user', content: 'hi' },
      { type: 'assistant', content: 'text' },
      { type: 'error', message: 'boom' },
      { type: 'thread', goal: 'sub' },
      // A standing context item's `type` IS its context-item id — never a tool row.
      { type: 'file-content', data: {} },
    ]) {
      const { items } = build([tool('read'), tool('read'), item(barrier), tool('read'), tool('read')]);
      const entries = fold(items);
      assert(entries.length === 3 && isGroupEntry(entries[0]) && isGroupEntry(entries[2]),
        `a '${barrier.type}' item must split the run (got ${entries.length} entries)`);
      assert(!isGroupEntry(entries[1]), `the '${barrier.type}' item itself is never folded`);
    }

    // Rows that paint nothing are transparent: the run reads as adjacent
    // on screen, so it must fold as one.
    for (const invisible of [
      { type: 'assistant', content: '   ' },
      // Reasoning with no letter or digit in it (a model streaming `" "` as its
      // thinking) says nothing and paints no row.
      { type: 'thinking', content: '" "' },
      { type: 'thinking', content: '\u201c\u201d' },
      { type: 'thinking', content: '...' },
      { type: 'tool-action', toolName: 'memory', state: 'completed', result: { resultType: 'context' } },
      // Provider continuation state is durable but has no transcript row. It can
      // occur between tools, so treating it as a barrier leaves visibly adjacent
      // tools stranded outside the group.
      { type: 'provider-state', provider: 'test', state: {} },
      // A Continue's marker is a run record, not a message: it paints nothing,
      // so unlike the user message above it must not wedge a run in half.
      { type: 'user', continuation: true },
    ]) {
      const { items } = build([tool('read'), tool('read'), item(invisible), tool('read')]);
      const entries = fold(items);
      const groups = entries.filter(isGroupEntry);
      assert(groups.length === 1 && groups[0].members.length === 3,
        `an invisible '${invisible.type}' row must not split the run`);
    }

    // Hidden provider state on both sides of an existing fold must not strand
    // tools as apparently adjacent individual rows around the group.
    const { items: providerSplit } = build([
      tool('read'), item({ type: 'provider-state', provider: 'test', state: {} }),
      tool('replace'), tool('bash'),
      item({ type: 'provider-state', provider: 'test', state: {} }), tool('read'),
    ]);
    const providerSplitEntries = fold(providerSplit);
    const providerSplitGroups = providerSplitEntries.filter(isGroupEntry);
    assert(providerSplitGroups.length === 1 && providerSplitGroups[0].members.length === 4,
      'provider state around a fold leaves all four visible tool rows in one group');
    passed++;
  } catch (e) { failed++; errors.push(`run boundaries: ${msg(e)}`); }

  // --- 3b: a type that declares itself ungroupable is never folded away ---
  try {
    // These rows are ordinary tool-actions, so type alone would fold them. The
    // plan and the todo list have no standing card — the row IS the item, and a
    // plan or checklist hidden behind a "+N more" tile is one the user cannot
    // follow. The others are records the user must be able to find: what they
    // were asked and answered, and artifacts created outside this transcript.
    for (const toolName of ['plan', 'todo', 'AskUserQuestion', 'define_command', 'new_conversation']) {
      const ActionClass = /** @type {any} */ (contextItemRegistry.getByToolName(toolName));
      assert(!!ActionClass, `precondition: a plugin is registered for '${toolName}'`);
      assert(ActionClass.isGroupable('grouped') === false,
        `'${toolName}' must declare itself ungroupable`);

      // Unfolded AND a barrier: it splits the run rather than riding along as a
      // passenger, so no tile ever spans it and its position is preserved.
      const { items } = build([tool('read'), tool('read'), tool(toolName), tool('read'), tool('read')]);
      const entries = fold(items);
      assert(entries.length === 3 && isGroupEntry(entries[0]) && isGroupEntry(entries[2]),
        `a '${toolName}' row must split the run (got ${entries.length} entries)`);
      assert(!isGroupEntry(entries[1]) && entries[1].get('toolName') === toolName,
        `the '${toolName}' row itself is left unfolded, in place`);

      // Not even a run made only of these folds — MIN_RUN must not rescue them.
      const solid = fold(build([tool(toolName), tool(toolName), tool(toolName)]).items);
      assert(solid.length === 3 && !solid.some(isGroupEntry),
        `a run of '${toolName}' rows still doesn't fold (got ${solid.length} entries)`);
    }

    // The default is unchanged: a tool that declares nothing still folds, and so
    // does one no plugin claims at all (an MCP tool, an unknown name).
    const { items } = build([tool('read'), tool('mcp__acme__deploy')]);
    assert(isGroupEntry(fold(items)[0]), 'an unclaimed tool name folds by default');
    passed++;
  } catch (e) { failed++; errors.push(`declared opt-out: ${msg(e)}`); }

  // --- 4: composition summary counts each kind, commonest first, and adds up ---
  try {
    const { items } = build([tool('bash'), tool('read'), tool('read'), tool('read')]);
    const group = fold(items)[0];
    const summary = summarizeGroup(group.members);
    assert(summary.startsWith('3×') && summary.includes(','),
      `summary leads with the commonest kind and lists both: "${summary}"`);
    assert(/3×[^,]+, 1×/.test(summary), `summary counts each kind: "${summary}"`);

    // Capped: only the biggest kinds are named, and the tail counts the ROWS it
    // stands for — so every number on the line sums to the row count the badge
    // shows. ("+N more" counting KINDS is the bug: "30 tools" summarised as
    // "4× …, 2× …, 2× …, +2 more" accounts for 10 of 30 rows.)
    const many = build([
      ...Array.from({ length: 4 }, () => tool('replace')),
      ...Array.from({ length: 3 }, () => tool('read')),
      // All groupable: a row that declares itself ungroupable (`todo`, `plan`)
      // would break this run rather than join it — that is case 3b's business.
      tool('bash'), tool('glob'), tool('grep'), tool('write'), tool('query_code'),
    ]).items;
    const capped = summarizeGroup(fold(many)[0].members);
    const total = [...capped.matchAll(/(\d+)(?:×|\u00A0more)/g)].reduce((n, m) => n + Number(m[1]), 0);
    assert(total === many.length,
      `every number in "${capped}" counts rows, so they sum to ${many.length} (got ${total})`);
    assert(/^4×\u00A0.+, 3×\u00A0.+, 1×\u00A0.+, \+4\u00A0more$/.test(capped),
      `the biggest kinds are named first and the rest are counted as rows: "${capped}"`);

    // The space joining a count to its kind is non-breaking (asserted above), so
    // the pair wraps as one word. Stated here as the negative too, because that
    // is the regression: an ordinary space there lets a line end on a bare "3×"
    // with the kind it counts wrapped onto the next line.
    assert(!/\d+× /.test(capped) && !/\+\d+ more/.test(capped),
      `no count may be separated from its label by a breaking space: "${capped}"`);
    assert(countGroupRows(fold(many)[0].members) === many.length,
      'the badge counts the same rows the summary describes');
    // "+N more" is a message, not English glued on.
    await underPseudoLocale('tool-grouping-test', () => {
      const xa = summarizeGroup(fold(many)[0].members);
      assert(!/more/.test(xa) && /\[\+4\u00A0[^\]]*\]$/.test(xa), `the overflow under en-XA: "${xa}"`);
    });
    passed++;
  } catch (e) { failed++; errors.push(`summary: ${msg(e)}`); }

  // --- 4b: badge colours describe consequences, and groups summarise them ---
  try {
    const ResearchClass = /** @type {any} */ (contextItemRegistry.getByToolName('Research'));
    const TodoClass = /** @type {any} */ (contextItemRegistry.getByToolName('todo'));
    const SystemClass = /** @type {any} */ (contextItemRegistry.get('system-prompt'));
    assert(ResearchClass.getBadgeOptions().color === 'thread',
      'Research shares the delegation family with other subthreads');
    assert(TodoClass.getBadgeOptions().color === 'plan',
      'Todo shares the organisational family with Plan');
    assert(SystemClass.getBadgeOptions().color === 'meta',
      'the system prompt uses the neutral metadata family');

    const solid = groupBadgeBackground(build([tool('read'), tool('read')]).items);
    assert(solid.includes('--ci-family-badge-read') && !solid.startsWith('linear-gradient'),
      `a homogeneous group keeps its family colour, got "${solid}"`);

    const mixed = build([tool('read'), tool('bash'), tool('read')]);
    const striped = groupBadgeBackground(mixed.items);
    assert(striped.startsWith('linear-gradient(90deg, '),
      `a mixed group gets hard-edged colour bands, got "${striped}"`);
    assert((striped.match(/--ci-family-badge-read/g) || []).length === 2,
      'interleaved reads combine into one contiguous segment');
    assert(striped.includes('66.66666666666666%') && striped.includes('100%'),
      `band widths are proportional to the 2:1 composition, got "${striped}"`);

    mixed.doc.transact(() => { mixed.doc.getArray('items').delete(0, 1); });
    const withoutStale = groupBadgeBackground(mixed.items);
    assert(withoutStale.includes('50%'),
      `deleted rows are excluded from proportions, got "${withoutStale}"`);

    const fallback = groupBadgeBackground(build([tool('unclaimed-tool'), tool('unclaimed-tool')]).items);
    assert(fallback.includes('--ci-preset-badge-slate'),
      `an unsupported badge colour falls back to slate, got "${fallback}"`);
    passed++;
  } catch (e) { failed++; errors.push(`badge composition: ${msg(e)}`); }

  // --- 5: aggregate status — live work, then failed, then settled ---
  try {
    const running = build([tool('read'), tool('bash', { state: 'running' })]).items;
    assert(getGroupStatus(running).kind === 'running', 'an unsettled row keeps the group live');
    // The live wording belongs to the conversation, and the footer under the
    // tile is already showing it: the tile says the run is live by pulsing.
    const liveStatus = getGroupStatus(running, { byThread: { '': 'Streaming • 40 tokens' } });
    assert(liveStatus.message === '' && liveStatus.spinner === false,
      `a live group repeats neither the status line nor its spinner, got "${liveStatus.message}"`);

    const settled = build([tool('read'), tool('bash')]).items;
    const status = getGroupStatus(settled);
    // The badge already counts the rows, so a settled run has nothing to add.
    assert(status.kind === 'idle' && status.message === '',
      `a settled group says nothing beyond its composition, got "${status.message}"`);

    const failedRun = build([tool('read', { result: { isError: true } }), tool('bash')]).items;
    assert(getGroupStatus(failedRun).kind === 'errored', 'a failed row surfaces on the tile');
    passed++;
  } catch (e) { failed++; errors.push(`group status: ${msg(e)}`); }

  // --- 5b: a group never invents live work out of an unknown state ---
  try {
    // Rows an undo (or any delete) removed report `undefined` for every field,
    // because Yjs clears a deleted map's entries. Read as "not completed", that
    // is indistinguishable from a running tool — which is how a tile ends up
    // stuck showing a spinner in a conversation where nothing is running.
    const { doc, items } = build([tool('read'), tool('bash')]);
    const stale = fold(items)[0];
    doc.transact(() => { doc.getArray('items').delete(0, 2); });
    assert(stale.members[0].get('state') === undefined,
      'precondition: a deleted row reports no state at all');
    const gone = getGroupStatus(stale.members, null);
    assert(gone.kind === 'idle', `a group of deleted rows is not running, got "${gone.kind}"`);
    assert(getGroupStatus(stale.members, { byThread: { '': 'Streaming' } }).kind === 'idle',
      'nor is it running just because the conversation is busy elsewhere');
    assert(countGroupRows(stale.members) === 0, 'and it counts none of them as rows');

    // An unevaluated row (state never stamped) is live only while the
    // conversation is actually driving a turn — never once it has gone idle.
    const fresh = build([tool('read'), tool('bash', { state: '' })]).items;
    assert(getGroupStatus(fresh, null).kind === 'idle',
      'an idle conversation cannot have a running group');
    assert(getGroupStatus(fresh, { byThread: { '': 'Streaming' } }).kind === 'running',
      'the same row mid-turn is live work');

    // A claimed row is live on its own evidence, idle conversation or not.
    for (const state of ['approved', 'running']) {
      const claimed = build([tool('read'), tool('bash', { state })]).items;
      assert(getGroupStatus(claimed, null).kind === 'running',
        `a ${state} row is live work in its own right`);
    }
    passed++;
  } catch (e) { failed++; errors.push(`stale members: ${msg(e)}`); }

  // --- 6: the tile paints the shared status block (so it inherits its styling) ---
  try {
    const { items } = build([tool('read', { result: { isError: true } }), tool('bash')]);
    const group = fold(items)[0];
    const tile = /** @type {any} */ (document.createElement('tool-group-message'));
    tile.updateFromItem(group, null);
    document.body.appendChild(tile);
    try {
      const block = tile.querySelector('.thread-summary.thread-status');
      assert(!!block, 'the tile paints the shared thread-status block');
      assert(block.dataset.kind === 'errored',
        'a group holding a failure is marked errored, so it gets the same highlight as a thread');
      assert(tile.querySelector('.context-item-type-badge')?.textContent === '2 tools',
        'the lozenge counts what is inside');
      const iconBackground = /** @type {HTMLElement} */ (tile.querySelector('.message-icon-box')).style.background;
      const badgeBackground = /** @type {HTMLElement} */ (tile.querySelector('.context-item-type-badge')).style.background;
      assert(iconBackground.startsWith('linear-gradient') && badgeBackground === iconBackground,
        'the icon and lozenge share the group composition stripes');

      // The composition summary is the tile's TITLE, in the same slot and at
      // the same depth as every other item's title — a bare `.message-text`
      // directly inside `.message-content-box`. That is exactly what the shared
      // title-row rule selects, so the summary sits on the icon/lozenge band
      // instead of being styled ad-hoc.
      const title = tile.querySelector('.message-content-box > .message-text');
      assert(!!title, 'the summary is painted into the standard title slot');
      assert(title.textContent === summarizeGroup(group.members),
        `the title carries the composition summary, got "${title.textContent}"`);
      assert(!block.querySelector('.thread-status-goal'),
        'and it is NOT repeated inside the status block');
      assert(tile.getBusyState() === null, 'the tile owns its own status, so the footer stays quiet');
    } finally {
      tile.remove();
    }
    passed++;
  } catch (e) { failed++; errors.push(`tile paint: ${msg(e)}`); }

  // --- 6b: only LIVE work marks the tile busy, and the mark tracks both ways ---
  try {
    const settled = fold(build([tool('read'), tool('bash')]).items)[0];
    const failedRun = fold(build([tool('read', { result: { isError: true } }), tool('bash')]).items)[0];
    const running = fold(build([tool('read'), tool('bash', { state: 'running' })]).items)[0];

    const tile = /** @type {any} */ (document.createElement('tool-group-message'));
    document.body.appendChild(tile);
    try {
      /** @returns {boolean} whether the tile face is marked as live work. */
      const busy = () => tile.querySelector('article')?.getAttribute('data-processing') === 'true';

      tile.updateFromItem(settled, null);
      assert(!busy(), 'a settled run is finished — nothing to pulse');
      assert(!tile.querySelector('.thread-status-message'),
        'a settled run paints no status line — the badge already counts the rows');
      assert(tile.querySelector('.message-content-box > .message-text')?.textContent,
        'the composition summary is still shown, in the title slot');
      // The regression: a failed row is terminal, but classified 'errored'. It
      // must not leave the tile pulsing forever in an idle conversation.
      tile.updateFromItem(failedRun, null);
      assert(!busy(), 'a run holding a failed row is still finished — it must not pulse');

      // The mirror regression: the mark must appear on a state change that
      // doesn't add a spinner (failed → running), and clear again.
      assert(!!tile.querySelector('.thread-status-message > span')?.textContent,
        'a failed run says so on its status line');
      tile.updateFromItem(running, null);
      assert(busy(), 'a run with a running row is live work');
      assert(!tile.querySelector('.thread-status-message'),
        'a live run paints no status line either — the footer beneath it already has one');
      tile.updateFromItem(settled, null);
      assert(!busy(), 'the mark clears once the run settles');

      // The icon box survives every one of those updates, so its pulse runs
      // uninterrupted rather than restarting from frame zero on each tick.
      const icon = tile.querySelector('.message-icon-box');
      tile.updateFromItem(running, null);
      assert(tile.querySelector('.message-icon-box') === icon,
        'the icon box is never rebuilt, so the pulse animation is never restarted');

      const grown = fold(build([tool('read'), tool('bash'), tool('read')]).items)[0];
      tile.updateFromItem(grown, null);
      assert(tile.querySelector('.context-item-type-badge')?.textContent === '3 tools',
        'the lozenge follows the run as it grows');
    } finally {
      tile.remove();
    }
    passed++;
  } catch (e) { failed++; errors.push(`tile busy mark: ${msg(e)}`); }

  // --- 7: the column chain opens a group, then resolves on into it ---
  try {
    const { doc, items } = build([item({ type: 'user', content: 'go' }), tool('read'), tool('bash')]);
    const container = doc.getMap('root');
    const rootThread = { container, items };
    const groupId = fold(items)[1].get('itemId');
    const memberId = items[2].get('itemId');

    const state = new ColumnSelectionState();
    state.selections = [groupId, memberId];
    const chain = state.resolveColumnChain(rootThread, (/** @type {any} */ it) => it.get('type') === 'thread',
      { mode: 'grouped' });

    assert(chain.length === 3, `root + group + properties = 3 columns, got ${chain.length}`);
    assert(chain[1].type === 'conversation' && chain[1].groupId === groupId,
      'selecting a group opens a conversation column for the run');
    assert(chain[1].groupItems?.length === 2, 'that column lists the folded rows');
    assert(chain[1].container === container,
      'the group column stays bound to the same thread — its rows never moved');
    assert(chain[2].type === 'properties' && chain[2].selectedItemId === memberId,
      'selecting a row inside the group opens its properties panel, as in the parent');

    // With grouping off the same selection resolves to nothing beyond the root.
    const off = state.resolveColumnChain(rootThread, () => false, { mode: 'detailed' });
    assert(off.length === 1, 'a group id names nothing when grouping is off');
    passed++;
  } catch (e) { failed++; errors.push(`column chain: ${msg(e)}`); }

  // --- 7b: a group resolves to the exact rows a delete has to remove ---
  try {
    const { items } = build([
      item({ type: 'user', content: 'go' }),
      tool('read'), tool('bash'), tool('read'),
      item({ type: 'assistant', content: 'done' }),
      tool('read'), tool('read'),
    ]);
    const groupId = fold(items)[1].get('itemId');
    assert(groupMemberIndices(items, groupId).join(',') === '1,2,3',
      `deleting a group means deleting its own rows and nothing else, got [${groupMemberIndices(items, groupId)}]`);
    assert(groupMemberIndices(items, 'group:gone').length === 0,
      'a run that no longer exists resolves to no rows, so a stale delete removes nothing');
    passed++;
  } catch (e) { failed++; errors.push(`group member indices: ${msg(e)}`); }

  // --- 8: presentational only — the document is untouched by folding ---
  try {
    const { doc, items } = build([item({ type: 'user', content: 'go' }), tool('read'), tool('bash'), tool('read')]);
    const before = Y.encodeStateAsUpdate(doc);
    buildDisplayItems(items, { mode: 'grouped' });
    buildDisplayItems(items, { mode: 'detailed' });
    findGroup(items, fold(items)[1].get('itemId'));
    getGroupStatus(fold(items)[1].members);
    const after = Y.encodeStateAsUpdate(doc);
    assert(before.length === after.length && before.every((/** @type {number} */ b, /** @type {number} */ i) => b === after[i]),
      'folding, unfolding and reading a group must not touch the document');
    passed++;
  } catch (e) { failed++; errors.push(`document untouched: ${msg(e)}`); }

  // --- 9: the render seam — folded entries paint one tile, not N rows ---
  try {
    const { items } = build([item({ type: 'user', content: 'go' }), tool('read'), tool('bash'), tool('read')]);
    /** @type {any} */
    const area = { snapshotLiveStatus: () => null };

    /**
     * @param {any[]} entries - Display entries to paint.
     * @returns {HTMLElement} A detached list containing the painted rows.
     */
    const paint = (entries) => {
      const list = document.createElement('div');
      const footer = document.createElement('conversation-footer');
      list.appendChild(footer);
      positionElements(area, list, footer, entries, buildElementMap(list));
      return list;
    };

    const folded = paint(fold(items));
    const tiles = folded.querySelectorAll('tool-group-message');
    assert(tiles.length === 1, `one group tile, got ${tiles.length}`);
    assert(folded.querySelectorAll('tool-action-message').length === 0,
      'the folded rows are not also painted individually');
    assert(isGroupId(tiles[0]?.getAttribute('message-id') || ''),
      'the tile carries the group id, so selection and the DOM diff agree');
    assert(folded.querySelectorAll('user-message').length === 1,
      'items outside the run are painted as usual');

    const flat = paint(buildDisplayItems(items, { mode: 'detailed' }).entries);
    assert(flat.querySelectorAll('tool-group-message').length === 0
      && flat.querySelectorAll('tool-action-message').length === 3,
    'with grouping off the same items paint as three tool rows');
    passed++;
  } catch (e) { failed++; errors.push(`render seam: ${msg(e)}`); }

  // --- 10: the preference round-trips, cycles, and defaults to detailed ---
  try {
    const original = transcriptModePref();
    try {
      setTranscriptMode('detailed');
      assert(transcriptModePref() === 'detailed', 'the preference reads back what was written');
      assert(cycleTranscriptMode() === 'grouped' && transcriptModePref() === 'grouped', 'the shortcut cycles to grouped');
      assert(cycleTranscriptMode() === 'quiet' && transcriptModePref() === 'quiet', 'then to quiet');
      assert(cycleTranscriptMode() === 'detailed' && transcriptModePref() === 'detailed', 'then round to detailed');
      // A window that chose grouping when the control was an on/off toggle
      // stored `true`: it keeps the grouped transcript it chose.
      void setWindowPref('juggler-tool-grouping', true);
      assert(transcriptModePref() === 'grouped', 'a stored true reads as grouped');
      void setWindowPref('juggler-tool-grouping', 'bogus');
      assert(transcriptModePref() === 'detailed', 'an unknown value reads as detailed');
      void setWindowPref('juggler-tool-grouping', null);
      assert(transcriptModePref() === 'detailed', 'unset means detailed — the flat transcript is the default');
    } finally {
      await setTranscriptMode(original);
    }
    passed++;
  } catch (e) { failed++; errors.push(`preference: ${msg(e)}`); }

  // --- 10b: the preference is this window's, not the person's ---
  // A choice made in another window, project or remote client arrives as a
  // settings.json change; it must not flip the transcript drawn here.
  try {
    const original = transcriptModePref();
    try {
      setTranscriptMode('detailed');
      await setUserPref('juggler-tool-grouping', 'quiet');
      assert(transcriptModePref() === 'detailed',
        'a user-wide value does not override this window\'s choice');
    } finally {
      await setUserPref('juggler-tool-grouping', null);
      await setTranscriptMode(original);
    }
    passed++;
  } catch (e) { failed++; errors.push(`preference realm: ${msg(e)}`); }

  /**
   * @param {any[]} items - Items to fold.
   * @returns {{entries: any[], memberToGroup: Map<string, string>}} The quiet fold.
   */
  const quiet = (items) => buildDisplayItems(items, { mode: 'quiet' });
  /**
   * @param {any[]} entries - Display entries.
   * @returns {string} Each entry as `tile(n)` or its type, comma-separated.
   */
  const shape = (entries) => entries
    .map((e) => (isGroupEntry(e) ? `tile(${e.members.length})` : String(e.get('type'))))
    .join(',');

  // --- 12: quiet mode folds a turn's work into one tile, leaving the answer ---
  try {
    const { items } = build([
      // Standing context seeded before the first message is no turn's.
      item({ type: 'system-prompt', data: {} }),
      item({ type: 'user', content: 'go' }),
      item({ type: 'thinking', content: 'Let me think about it' }),
      item({ type: 'assistant', content: 'Looking at the code.' }),
      tool('read'), tool('bash'),
      item({ type: 'assistant', content: 'Now the tests.' }),
      tool('bash'),
      item({ type: 'assistant', content: 'All done — here is the answer.' }),
    ]);
    const { entries, memberToGroup } = quiet(items);
    assert(shape(entries) === 'tile(1),user,tile(6),assistant',
      `context, message, one tile, the answer — got ${shape(entries)}`);
    const tile = entries[2];
    assert(tile.kind === 'turn' && isTurnGroupId(tile.get('itemId')) && isGroupId(tile.get('itemId')),
      'the tile is a turn group, with an id of its own kind that is still a group id');
    assert(groupAnchorId(tile.get('itemId')) === items[1].get('itemId'),
      'its id is derived from the turn\'s opening message, which no change to its rows can move');
    assert(entries[3].get('content') === 'All done — here is the answer.',
      'the answer is the turn\'s trailing assistant text');
    assert(memberToGroup.get(items[3].get('itemId')) === tile.get('itemId'),
      'narration between tool calls is folded with them');
    assert(tile.lastTurn, 'the only turn is the latest');

    // Narration streamed so far stays in sight until a tool call follows it.
    const { items: streaming } = build([
      item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'assistant', content: 'Now let me' }),
    ]);
    assert(shape(quiet(streaming).entries) === 'user,tile(1),assistant',
      `trailing narration is shown, got ${shape(quiet(streaming).entries)}`);

    // A turn that only answered has nothing to fold.
    const { items: chat } = build([item({ type: 'user', content: 'hi' }), item({ type: 'assistant', content: 'Hello!' })]);
    assert(shape(quiet(chat).entries) === 'user,assistant', 'a plain reply folds nothing');

    // Each turn has its own tile; only the latest can be live.
    const { items: two } = build([
      item({ type: 'user', content: 'one' }), tool('read'), item({ type: 'assistant', content: 'a' }),
      item({ type: 'user', content: 'two' }), tool('read'), tool('bash'), item({ type: 'assistant', content: 'b' }),
    ]);
    const twoEntries = quiet(two).entries;
    assert(shape(twoEntries) === 'user,tile(1),assistant,user,tile(2),assistant',
      `two turns, two tiles — got ${shape(twoEntries)}`);
    assert(!twoEntries[1].lastTurn && twoEntries[4].lastTurn, 'only the latest turn is marked last');

    // A Continue's marker carries the turn on rather than starting one.
    const { items: continued } = build([
      item({ type: 'user', content: 'go' }), tool('read'),
      item({ type: 'user', continuation: true }), tool('bash'), item({ type: 'assistant', content: 'done' }),
    ]);
    assert(quiet(continued).entries.filter(isGroupEntry).length === 1,
      'a Continue does not split the turn\'s tile');

    // A main-thread fresh_context folds every user message into its fold and
    // the run carries on after it: the fold opens the turn it carries on, so
    // the work after it is not swept into the preamble.
    const handoffFold = () => {
      const folded = new Y.Array();
      folded.push([item({ type: 'user', content: 'go' }), tool('read')]);
      return item({ type: 'thread', boundedCompaction: true, handedOff: true, items: folded });
    };
    const { items: afterHandoff } = build([
      item({ type: 'system-prompt', data: {} }), handoffFold(),
      tool('read'), tool('bash'), item({ type: 'assistant', content: 'done' }),
    ]);
    const handoffEntries = quiet(afterHandoff).entries;
    assert(shape(handoffEntries) === 'tile(1),thread,tile(2),assistant',
      `context, the fold, the work after it, the answer — got ${shape(handoffEntries)}`);
    assert(groupAnchorId(handoffEntries[2].get('itemId')) === afterHandoff[1].get('itemId') && handoffEntries[2].lastTurn,
      'the tile is the fold\'s turn, and the latest');
    const { items: replied } = build([
      item({ type: 'system-prompt', data: {} }), handoffFold(), tool('read'),
      item({ type: 'user', content: 'next' }), tool('bash'), item({ type: 'assistant', content: 'ok' }),
    ]);
    assert(shape(quiet(replied).entries) === 'tile(1),thread,tile(1),user,tile(1),assistant',
      `the next message opens its own turn, got ${shape(quiet(replied).entries)}`);

    // A fold inside an open turn (an automatic compaction keeps the turn's
    // request ahead of it) is that turn's work, not a turn of its own.
    const { items: compacted } = build([
      item({ type: 'user', content: 'go' }), item({ type: 'thread', boundedCompaction: true, items: new Y.Array() }),
      tool('read'), item({ type: 'assistant', content: 'done' }),
    ]);
    assert(shape(quiet(compacted).entries) === 'user,tile(2),assistant',
      `a fold mid-turn folds with it, got ${shape(quiet(compacted).entries)}`);
    passed++;
  } catch (e) { failed++; errors.push(`quiet fold: ${msg(e)}`); }

  // --- 12b: what stays out of a quiet tile — by state and by declaration ---
  try {
    // Parked on the user: out while it waits, back in once answered.
    const pending = tool('bash', { state: 'pending' });
    const { items } = build([item({ type: 'user', content: 'go' }), tool('read'), pending]);
    assert(shape(quiet(items).entries) === 'user,tile(1),tool-action',
      `a call awaiting approval stays in sight, got ${shape(quiet(items).entries)}`);
    items[2].set('state', 'completed');
    assert(shape(quiet(items).entries) === 'user,tile(2)', 'once answered it folds with the rest');

    // A sub-thread holding an approval anywhere beneath it stays in sight.
    const nested = new Y.Array();
    nested.push([tool('write', { state: 'pending' })]);
    const { items: withThread } = build([
      item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'thread', goal: 'sub', items: nested }), tool('read'),
    ]);
    assert(shape(quiet(withThread).entries) === 'user,tile(2),thread',
      `a parked sub-thread stays out, got ${shape(quiet(withThread).entries)}`);
    const settledThread = new Y.Array();
    settledThread.push([tool('write')]);
    const { items: withDone } = build([
      item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'thread', goal: 'sub', items: settledThread }),
    ]);
    assert(shape(quiet(withDone).entries) === 'user,tile(2)', 'a settled sub-thread is part of the turn\'s work');

    // An error the turn ended on stays in sight; one it recovered from folds.
    const { items: ended } = build([item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'error', message: 'boom' })]);
    assert(shape(quiet(ended).entries) === 'user,tile(1),error', 'the error a turn ended on is shown');
    const { items: recovered } = build([
      item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'error', message: 'blip' }), tool('read'),
      item({ type: 'assistant', content: 'ok' }),
    ]);
    assert(shape(quiet(recovered).entries) === 'user,tile(3),assistant', 'an error mid-turn folds with the work');

    // Declared by the plugins themselves, asked with the mode: rows that must
    // stay in sight among tool runs (todo, plan, define_command) fold into a
    // turn's summary, while the record of a question the user answered and a
    // tab opened outside this transcript stay out in both modes.
    for (const toolName of ['todo', 'plan', 'define_command']) {
      const ActionClass = /** @type {any} */ (contextItemRegistry.getByToolName(toolName));
      assert(ActionClass.isGroupable('grouped') === false && ActionClass.isGroupable('quiet') === true,
        `'${toolName}' stays out of tool groups but folds into a quiet turn`);
      const { items: run } = build([item({ type: 'user', content: 'go' }), tool('read'), tool(toolName), tool('read')]);
      assert(shape(quiet(run).entries) === 'user,tile(3)', `a settled '${toolName}' row folds in quiet mode`);
    }
    for (const toolName of ['AskUserQuestion', 'new_conversation']) {
      const ActionClass = /** @type {any} */ (contextItemRegistry.getByToolName(toolName));
      assert(ActionClass.isGroupable('quiet') === false, `'${toolName}' stays out in quiet mode too`);
      const { items: run } = build([item({ type: 'user', content: 'go' }), tool('read'), tool(toolName), tool('read')]);
      assert(shape(quiet(run).entries) === `user,tile(2),tool-action`,
        `a '${toolName}' row keeps its own place, got ${shape(quiet(run).entries)}`);
    }

    // A turn whose only foldable rows are standing cards (which may paint
    // nothing of their own) gets no tile.
    const { items: cards } = build([item({ type: 'user', content: 'go' }), item({ type: 'file-content', data: {} })]);
    assert(shape(quiet(cards).entries) === 'user,file-content', 'a tile of cards alone is not drawn');
    passed++;
  } catch (e) { failed++; errors.push(`quiet breakthroughs: ${msg(e)}`); }

  // --- 12c: a turn tile resolves, deletes and opens like a tool group ---
  try {
    const { doc, items } = build([
      item({ type: 'user', content: 'go' }),
      item({ type: 'thinking', content: 'Hmm, let me see' }), tool('read'),
      item({ type: 'assistant', content: 'Answer.' }),
    ]);
    const tileId = quiet(items).entries[1].get('itemId');
    assert(findGroup(items, tileId)?.members.length === 2, 'a turn id re-derives its tile from the items');
    assert(groupMemberIndices(items, tileId).join(',') === '1,2',
      'its rows are every member, text and reasoning included — never the message or the answer');

    const state = new ColumnSelectionState();
    state.selections = [tileId];
    const isThread = (/** @type {any} */ it) => it.get('type') === 'thread';
    const chain = state.resolveColumnChain({ container: doc.getMap('root'), items }, isThread, { mode: 'quiet' });
    assert(chain.length === 2 && chain[1].groupId === tileId && chain[1].groupItems?.length === 2,
      'selecting the tile opens a column listing the turn\'s work');
    state.selections = [tileId];
    const grouped = state.resolveColumnChain({ container: doc.getMap('root'), items }, isThread, { mode: 'grouped' });
    assert(grouped.length === 1, 'a turn id names nothing in grouped mode');

    // A member selected in quiet mode lands on its tile, and stays selected
    // inside it: the tile's column opens with the member chosen in it.
    state.selections = [items[2].get('itemId')];
    const drilled = state.resolveColumnChain({ container: doc.getMap('root'), items }, isThread, { mode: 'quiet' });
    assert(state.selections[0] === tileId, 'a folded member is selected through its tile');
    assert(state.selections[1] === items[2].get('itemId') && drilled.length === 3 && drilled[2].type === 'properties',
      `the member stays selected in the tile's column, got [${state.selections.join(', ')}]`);
    passed++;
  } catch (e) { failed++; errors.push(`quiet tile chain: ${msg(e)}`); }

  // --- 12d: the turn tile's face — narration while live, composition at rest ---
  try {
    const { items } = build([
      item({ type: 'user', content: 'go' }),
      tool('read'), item({ type: 'assistant', content: '## Checking the tests\nmore detail' }), tool('bash', { state: 'running' }),
    ]);
    const tile = quiet(items).entries[1];
    const live = getTurnStatus(tile, { byThread: { '': 'Streaming' } });
    assert(live.kind === 'running' && live.goal === 'Checking the tests',
      `a live turn's title is its latest narration line, got "${live.goal}" (${live.kind})`);
    items[3].set('state', 'completed');
    const rest = getTurnStatus(tile, null);
    assert(rest.kind === 'idle' && rest.goal === summarizeGroup(tile.members),
      `at rest it names the tools it used, got "${rest.goal}"`);

    // Only the latest turn can be live.
    const { items: two } = build([
      item({ type: 'user', content: 'a' }), tool('read'), item({ type: 'assistant', content: 'x' }),
      item({ type: 'user', content: 'b' }), tool('read'),
    ]);
    assert(getTurnStatus(quiet(two).entries[1], { byThread: { '': 'Streaming' } }).kind === 'idle',
      'an earlier turn is never live, whatever the conversation is doing');

    const el = /** @type {any} */ (document.createElement('tool-group-message'));
    el.updateFromItem(tile, null);
    document.body.appendChild(el);
    try {
      assert(el.querySelector('article')?.dataset.groupKind === 'turn', 'the tile says it is a turn');
      assert(el.querySelector('.context-item-type-badge')?.textContent === '3 steps',
        `the lozenge counts every row it holds, got "${el.querySelector('.context-item-type-badge')?.textContent}"`);
    } finally {
      el.remove();
    }
    passed++;
  } catch (e) { failed++; errors.push(`turn tile face: ${msg(e)}`); }

  // --- 12e: rows that paint nothing are no step, and no tile's anchor ---
  try {
    // The worker appends system-reminders (the context meter before a call, a
    // date notice, a finish hold) and strategies append guidance; the bubble
    // factory draws none of them, and a card whose plugin hides it is no row.
    const meter = () => item({ type: 'system-reminder', source: 'meter', content: 'context 12k / 200k' });
    const { items: chat } = build([item({ type: 'user', content: 'hi' }), meter(), item({ type: 'assistant', content: 'Hello!' })]);
    assert(shape(quiet(chat).entries) === 'user,system-reminder,assistant',
      `a reply after a meter line folds nothing, got ${shape(quiet(chat).entries)}`);
    const { items: work } = build([
      item({ type: 'user', content: 'go' }), meter(), tool('read'), meter(), tool('bash'),
      item({ type: 'guidance', content: 'keep going' }), item({ type: 'todo', data: {} }), meter(),
      item({ type: 'assistant', content: 'Done.' }), item({ type: 'system-reminder', source: 'finish', content: 'check' }),
    ]);
    const workEntries = quiet(work).entries;
    const workTile = workEntries.find(isGroupEntry);
    assert(workTile?.members.length === 2, `only the two calls are steps, got ${workTile?.members.length}`);
    assert(workEntries.some((e) => !isGroupEntry(e) && e.get('content') === 'Done.'),
      'a reminder after the answer leaves the answer in sight');
    assert(shape(buildDisplayItems(work, { mode: 'grouped' }).entries).includes('tile(2)'),
      'in grouped mode a meter line between two calls does not split their run');

    // The tile keeps its id whatever happens to its first row.
    const first = tool('read', { state: 'running' });
    const { items: turn } = build([item({ type: 'user', content: 'go', itemId: 'U1' }), first, tool('bash'), tool('bash')]);
    const tileIdOf = () => quiet(turn).entries.find(isGroupEntry)?.get('itemId');
    assert(tileIdOf() === 'group:turn:U1', `a turn tile is named for its message, got ${tileIdOf()}`);
    turn[1].set('state', 'pending');
    assert(tileIdOf() === 'group:turn:U1', 'its first call parking on an approval does not rename it');
    turn[1].set('state', 'completed');
    turn[1].set('result', { resultType: 'context', itemType: 'file-content' });
    assert(tileIdOf() === 'group:turn:U1', 'its first call turning out to be a context item does not rename it');

    // Deleting the tile takes the turn's calls that paint nothing.
    assert(groupMemberIndices(turn, 'group:turn:U1').join(',') === '1,2,3',
      `the tile's delete covers the context call among its rows, got ${groupMemberIndices(turn, 'group:turn:U1').join(',')}`);

    // A failure the turn recovered from is routine; one it ended on is not.
    const failedRead = () => tool('read', { result: { isError: true, content: 'no such file' } });
    const { items: recovered } = build([item({ type: 'user', content: 'go' }), failedRead(), tool('read')]);
    assert(getTurnStatus(quiet(recovered).entries[1], null).kind === 'idle', 'a recovered failure leaves the tile at rest');
    const { items: ended } = build([item({ type: 'user', content: 'go' }), tool('read'), failedRead()]);
    assert(getTurnStatus(quiet(ended).entries[1], null).kind === 'errored', 'a turn whose last call failed is errored');
    passed++;
  } catch (e) { failed++; errors.push(`quiet rows that paint nothing: ${msg(e)}`); }

  // --- 12f: a quiet column's standing context folds into one preamble tile ---
  try {
    const reminder = item({ type: 'system-reminder', source: 'meter', content: 'context 1k / 200k' });
    const { doc, items } = build([
      item({ type: 'system-prompt', data: {} }), item({ type: 'memory', data: {} }), reminder,
      item({ type: 'skill', data: {} }),
      item({ type: 'user', content: 'go' }), tool('read'), item({ type: 'assistant', content: 'Done.' }),
    ]);
    const { entries, memberToGroup } = quiet(items);
    assert(shape(entries) === 'tile(3),system-reminder,user,tile(1),assistant',
      `the preamble's cards are one tile, rows that paint nothing ride along — got ${shape(entries)}`);
    const preamble = entries[0];
    assert(preamble.kind === 'preamble' && isPreambleGroupId(preamble.get('itemId')) && isGroupId(preamble.get('itemId')),
      'the tile is a preamble, with an id of its own kind that is still a group id');
    assert(memberToGroup.get(items[0].get('itemId')) === preamble.get('itemId'),
      'a card selected in quiet mode lands on the preamble');
    assert(!isTurnGroupId(preamble.get('itemId')), 'a preamble is no turn: nothing asks it whether it is working');
    assert(getPreambleStatus(preamble).goal === 'System prompt, Project memory, Skills',
      `it names its cards in the order they came, got "${getPreambleStatus(preamble).goal}"`);
    assert(shape(buildDisplayItems(items, { mode: 'grouped' }).entries).startsWith('system-prompt,memory,'),
      'only quiet mode folds the preamble');

    // The id survives a change to what the preamble holds, and opens a column.
    items[0].set('type', 'system-reminder');
    assert(quiet(items).entries.find(isGroupEntry)?.get('itemId') === preamble.get('itemId'), 'its id is fixed');
    items[0].set('type', 'system-prompt');
    const state = new ColumnSelectionState();
    state.selections = [preamble.get('itemId')];
    const isThread = (/** @type {any} */ it) => it.get('type') === 'thread';
    const chain = state.resolveColumnChain({ container: doc.getMap('root'), items }, isThread, { mode: 'quiet' });
    assert(chain.length === 2 && chain[1].groupItems?.length === 3, 'selecting it opens a column listing its cards');

    // A conversation not yet started is all preamble.
    const { items: fresh } = build([item({ type: 'system-prompt', data: {} })]);
    assert(shape(quiet(fresh).entries) === 'tile(1)', `a fresh conversation folds too, got ${shape(quiet(fresh).entries)}`);
    passed++;
  } catch (e) { failed++; errors.push(`quiet preamble: ${msg(e)}`); }

  // --- 11: the group column's footer is a status strip, not a thread footer ---
  try {
    const footer = /** @type {any} */ (document.createElement('conversation-footer'));
    document.body.appendChild(footer);
    try {
      footer.setStatusOnly(true);
      // Every thread-level field is set, to prove the mode ignores them all.
      footer.update({
        isProcessing: true,
        canContinue: true,
        statusMessage: 'Running…',
        showSpinner: true,
        nextSteps: 'next: ship it',
        showDuplicateTab: true,
        busyItemMessageId: 'it_1',
      });

      /**
       * @param {string} selector - Selector for a part of the footer.
       * @returns {boolean} True when that part is hidden.
       */
      const hidden = (selector) => !!footer.querySelector(selector)?.classList.contains('hidden');

      assert(!footer.classList.contains('hidden'), 'a live run shows its status strip');
      assert(!hidden('footer-processing'), 'the status line is what survives in a group column');
      assert(!!footer.querySelector('.llm-busy-text')?.textContent,
        'the strip carries the status its column computed for the run');
      assert(hidden('footer-idle'),
        'no thread controls: Continue, Duplicate and Add Context Item all act on the parent thread');
      assert(hidden('token-display'),
        'no token meter: it counts the whole thread, not the run of tool rows on screen');
      assert(hidden('.footer-pause-btn') && hidden('.footer-stop-btn'),
        'Pause and Stop drive the thread, so they stay on the thread column');
      assert(hidden('.llm-next-steps'), 'the plan belongs to the thread, not to a run of its tool calls');
      assert(!footer.querySelector('footer-processing')?.dataset.messageId,
        'no click-to-select — the busy row is already on screen in this column');

      footer.update({ isProcessing: false, canContinue: true });
      assert(footer.classList.contains('hidden'),
        'a settled run leaves no footer at all, so the column ends at its last row');

      footer.setStatusOnly(false);
      assert(!footer.classList.contains('hidden') && !hidden('token-display'),
        'a column reused as a thread column gets its full footer back');
    } finally {
      footer.remove();
    }
    passed++;
  } catch (e) { failed++; errors.push(`status-only footer: ${msg(e)}`); }

  // --- 13: quiet mode in a mounted tab — what a field change re-folds, and
  // where the selection goes when a row folds or the mode changes ---
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1600px;height:800px;';
  document.body.appendChild(host);
  const originalMode = transcriptModePref();
  try {
    const session = await createTestSession();
    /**
     * Stand up a tab, in quiet mode, on a conversation holding one turn: a
     * message, a read, a write, and no answer yet.
     * @param {string} readState - The read's state.
     * @param {string} writeState - The write's state.
     * @returns {Promise<{tab: any, col: any, root: any, userId: string, readId: string, writeId: string}>} The mounted tab.
     */
    const mountTurn = async (readState, writeState) => {
      await setTranscriptMode('quiet');
      const conversation = await createApprovalTestConversation(session);
      const tab = /** @type {any} */ (document.createElement('conversation-tab'));
      host.appendChild(tab);
      tab.setConversation(conversation);
      tab.setActive();
      const root = conversation.rootMessageThread;
      conversation._doc.doc.transact(() => {
        root.addEvent(createUserMessage('Do the thing'));
        root.addEvent(createToolActionMessage({
          toolUseId: `tu_q_read_${++seq}`, toolName: 'read', toolInput: { file_path: 'a.txt' }, state: readState,
        }));
        root.addEvent(createToolActionMessage({
          toolUseId: `tu_q_write_${++seq}`, toolName: 'write', toolInput: { file_path: 'b.txt', content: 'b' },
          state: writeState,
        }));
      }, conversation._doc.authorId);
      const ids = root.items.map((/** @type {any} */ i) => String(i.get('itemId')));
      const col = /** @type {any} */ (tab.querySelector('conversation-area'));
      return {
        tab, col, root,
        userId: /** @type {string} */ (ids[ids.length - 3]),
        readId: /** @type {string} */ (ids[ids.length - 2]),
        writeId: /** @type {string} */ (ids[ids.length - 1]),
      };
    };
    /**
     * @param {any} root - The root message thread.
     * @param {string} itemId - The row.
     * @param {string} state - Its new state.
     */
    const setState = (root, itemId, state) => {
      const target = root.items.find((/** @type {any} */ i) => i.get('itemId') === itemId);
      root.conversation._doc.doc.transact(() => target.set('state', state), root.conversation._doc.authorId);
    };
    /**
     * @param {any} col - A conversation-area.
     * @returns {string[]} The display ids it paints rows for, in order.
     */
    const paintedIds = (col) => Array.from(col.querySelectorAll('#message-list-inner > [message-id]'))
      .map((el) => /** @type {Element} */ (el).getAttribute('message-id') || '');
    /**
     * @param {any} tab - The conversation-tab.
     * @returns {string} Its selections, root first.
     */
    const selections = (tab) => tab._selection.selections.filter(Boolean).join(' > ');

    // 13a: a call that parks on an approval steps out of its tile, in sight —
    // a change of fields only, while the column's render key is its item ids.
    try {
      const { tab, col, root, userId, writeId } = await mountTurn(TOOL_STATES.COMPLETED, TOOL_STATES.COMPLETED);
      const tileId = `group:turn:${userId}`;
      await waitFor(() => paintedIds(col).includes(tileId) && !paintedIds(col).includes(writeId),
        () => `the settled turn to fold into its tile, painted: ${paintedIds(col).join(', ')}`);
      setState(root, writeId, TOOL_STATES.PENDING);
      await waitFor(() => paintedIds(col).includes(writeId),
        () => `a call awaiting approval to step out of the tile, painted: ${paintedIds(col).join(', ')}`);
      assert(paintedIds(col).includes(tileId), 'the rest of the turn stays folded, under the same tile id');
      tab.remove();
      passed++;
    } catch (e) { failed++; errors.push(`quiet tab, a parked call steps out: ${msg(e)}`); }

    // 13b: approving the selected row folds it back in; the reader keeps it,
    // one column further in, rather than losing it to a closed panel. The
    // approved call is the tile's FIRST row: a column opening on a tile picks
    // its last, so only a selection that followed the row lands on this one.
    try {
      const { tab, col, root, userId, readId } = await mountTurn(TOOL_STATES.PENDING, TOOL_STATES.COMPLETED);
      const tileId = `group:turn:${userId}`;
      await waitFor(() => paintedIds(col).includes(readId), 'the parked call to paint as a row of its own');
      col.selectItem(readId);
      await waitFor(() => selections(tab) === readId, () => `the parked call to be selected, got "${selections(tab)}"`);
      setState(root, readId, TOOL_STATES.COMPLETED);
      await waitFor(() => !paintedIds(col).includes(readId), 'the answered call to fold back into the tile');
      await waitFor(() => selections(tab) === `${tileId} > ${readId}`,
        () => `the selection to follow the row into its tile, got "${selections(tab)}"`);
      await waitFor(() => col.getSelectedItemId() === tileId,
        () => `the root column to highlight the tile, got ${col.getSelectedItemId()}`);
      const areas = /** @type {any[]} */ (Array.from(tab.querySelectorAll('conversation-area')));
      assert(areas.length === 2 && areas[1].getSelectedItemId() === readId,
        `the tile's column is open with the row selected in it (${areas.length} columns, `
        + `selected ${areas[1]?.getSelectedItemId()})`);
      tab.remove();
      passed++;
    } catch (e) { failed++; errors.push(`quiet tab, approving folds the selection in: ${msg(e)}`); }

    // 13c: a mode change carries a row selected inside a tile to where it
    // stands in the new mode, rather than dropping it for the tile's anchor.
    try {
      const { tab, col, userId, readId, writeId } = await mountTurn(TOOL_STATES.COMPLETED, TOOL_STATES.COMPLETED);
      const tileId = `group:turn:${userId}`;
      await waitFor(() => paintedIds(col).includes(tileId), 'the turn to fold into its tile');
      tab._selection.selectItem(0, tileId);
      tab._selection.selectItem(1, readId);
      tab._rebuildColumns();
      await waitFor(() => tab.querySelectorAll('conversation-area').length === 2, 'the tile\'s column to open');
      await setTranscriptMode('detailed');
      await waitFor(() => selections(tab) === readId,
        () => `detailed: the row itself to be selected, got "${selections(tab)}"`);
      await setTranscriptMode('quiet');
      await waitFor(() => selections(tab) === `${tileId} > ${readId}`,
        () => `back to quiet: the row selected inside its tile, got "${selections(tab)}"`);
      await setTranscriptMode('grouped');
      await waitFor(() => selections(tab) === `group:${readId} > ${readId}`,
        () => `grouped: the row selected inside its tool group, got "${selections(tab)}"`);

      // A tile left with nothing selected inside lands on itself in the new
      // mode, as a group always has: no row is chosen for the reader.
      await setTranscriptMode('quiet');
      tab._selection.selections = [tileId];
      tab._rebuildColumns();
      await setTranscriptMode('grouped');
      await waitFor(() => selections(tab) === `group:${readId}`,
        () => `a bare tile to become the group its first row is in, got "${selections(tab)}" (write ${writeId})`);
      tab.remove();
      passed++;
    } catch (e) { failed++; errors.push(`quiet tab, mode change carries the selection: ${msg(e)}`); }

    // 13d: Delete on a turn tile hands a sub-thread's transcript to its view in
    // a later turn, and leaves a turn still at work alone.
    try {
      await setTranscriptMode('quiet');
      const conversation = await createApprovalTestConversation(session);
      const tab = /** @type {any} */ (document.createElement('conversation-tab'));
      host.appendChild(tab);
      tab.setConversation(conversation);
      tab.setActive();
      const root = conversation.rootMessageThread;
      const call = (/** @type {string} */ name, /** @type {string} */ state) => createToolActionMessage({
        toolUseId: `tu_q_del_${++seq}`, toolName: name, toolInput: {}, state,
        result: state === TOOL_STATES.COMPLETED ? { state: 'completed', content: 'ok' } : undefined,
      });
      conversation._doc.doc.transact(() => {
        root.addEvent(createUserMessage('First'));
        root.addEvent(call('read', TOOL_STATES.COMPLETED));
        root.addEvent(/** @type {any} */ ({
          type: 'thread', itemId: 'T_canon', goal: 'Sub', items: [createUserMessage('inner task')],
        }));
        root.addEvent(call('bash', TOOL_STATES.COMPLETED));
        root.addEvent(createUserMessage('Second'));
        root.addEvent(/** @type {any} */ ({ type: 'thread', itemId: 'T_view', goal: 'Sub', aliasOf: 'T_canon' }));
        root.addEvent(call('read', TOOL_STATES.COMPLETED));
        root.addEvent(call('bash', TOOL_STATES.RUNNING));
      }, conversation._doc.authorId);
      const ids = root.items.map((/** @type {any} */ i) => String(i.get('itemId')));
      const firstTile = `group:turn:${ids[ids.length - 8]}`;
      const secondTile = `group:turn:${ids[ids.length - 4]}`;
      const col = /** @type {any} */ (tab.querySelector('conversation-area'));
      await waitFor(() => paintedIds(col).includes(firstTile) && paintedIds(col).includes(secondTile),
        () => `both turns to fold, painted: ${paintedIds(col).join(', ')}`);
      const press = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));

      col.selectItem(secondTile);
      const countBefore = root.items.length;
      press();
      assert(root.items.length === countBefore, 'a turn with a call still running is not deleted');

      col.selectItem(firstTile);
      press();
      await waitFor(() => root.items.length < countBefore, 'the first turn\'s work to be deleted');
      const view = root.items.find((/** @type {any} */ i) => i.get('itemId') === 'T_view');
      assert(!!view && !view.get('aliasOf') && view.get('items')?.length === 1,
        'the later view of the deleted sub-thread holds its transcript now, rather than pointing at nothing');
      assert(root.items.some((/** @type {any} */ i) => i.get('content') === 'First'),
        'the turn\'s message is not part of its tile');
      tab.remove();
      passed++;
    } catch (e) { failed++; errors.push(`quiet tab, deleting a turn tile: ${msg(e)}`); }

    // 13e: arriving work that folds into the turn tile is never auto-selected —
    // that would open the tile's run beside the transcript. In one batch, a
    // running bash call (a tool that asks to be auto-selected, folded) comes
    // ahead of a call parked on an approval (in sight): the parked call is the
    // one picked, and no second column opens.
    try {
      const { tab, col, root, userId } = await mountTurn(TOOL_STATES.COMPLETED, TOOL_STATES.COMPLETED);
      const tileId = `group:turn:${userId}`;
      await waitFor(() => paintedIds(col).includes(tileId), 'the turn to fold into its tile');
      root.conversation._doc.doc.transact(() => {
        root.addEvent(createToolActionMessage({
          toolUseId: `tu_q_bash_${++seq}`, toolName: 'bash', toolInput: { command: 'ls' }, state: TOOL_STATES.RUNNING,
        }));
        root.addEvent(createToolActionMessage({
          toolUseId: `tu_q_park_${++seq}`, toolName: 'write', toolInput: { file_path: 'c.txt', content: 'c' },
          state: TOOL_STATES.PENDING,
        }));
      }, root.conversation._doc.authorId);
      const ids = root.items.map((/** @type {any} */ i) => String(i.get('itemId')));
      const bashId = /** @type {string} */ (ids[ids.length - 2]);
      const parkedId = /** @type {string} */ (ids[ids.length - 1]);
      await waitFor(() => paintedIds(col).includes(parkedId) && !paintedIds(col).includes(bashId),
        () => `the bash call to fold and the parked call to stand out, painted: ${paintedIds(col).join(', ')}`);
      col.onItemsInserted([bashId, parkedId], root.items);
      await waitFor(() => selections(tab) === parkedId,
        () => `the parked call to be auto-selected, not the tile, got "${selections(tab)}"`);
      assert(tab.querySelectorAll('conversation-area').length === 1, 'no column opens for the turn tile');
      tab.remove();
      passed++;
    } catch (e) { failed++; errors.push(`quiet tab, folded work is not auto-selected: ${msg(e)}`); }
  } catch (e) {
    failed++;
    errors.push(`quiet tab harness: ${msg(e)}`);
  } finally {
    await setTranscriptMode(originalMode);
    host.remove();
  }

  // --- a superseded fold paints no row ---
  // A fold a later fold superseded stays in place with its transcript, reached
  // through the later fold's stub. It has no row of its own (paintsNoRow, which
  // the grouping and the selection both consult), and in quiet mode it rides
  // along as an item rather than opening a turn tile of its own.
  try {
    const { items } = build([
      item({ type: 'thread', itemId: 'fold-a', boundedCompaction: true, result: 'first', superseded: 'fold-b' }),
      item({ type: 'thread', itemId: 'fold-b', boundedCompaction: true, result: 'second' }),
      item({ type: 'user', itemId: 'u-next', content: 'carry on' }),
    ]);
    assert(paintsNoRow(items[0]), 'a superseded fold paints no row');
    assert(!paintsNoRow(items[1]), 'the live fold paints its row');
    const entries = buildDisplayItems(items, { mode: 'quiet' }).entries;
    assert(entries.every((/** @type {any} */ e) => !isGroupEntry(e) || !e.members?.includes(items[0])),
      'quiet mode folds no superseded fold into a tile');
    passed++;
  } catch (e) { failed++; errors.push(`superseded fold row: ${msg(e)}`); }

  return { passed, failed, errors };
}
