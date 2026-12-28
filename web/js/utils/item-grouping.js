//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * item-grouping — folds a column's working detail into display entries.
 *
 * This is a **display transform only**. Nothing here reads or writes the
 * conversation document: `buildDisplayItems` takes the items a column is about
 * to render and returns the same Y.Maps with some of them replaced by an
 * {@link ItemGroup} wrapper. The `detailed` mode renders the identical list
 * unfolded, because the model never changed. The other two
 * (utils/tool-grouping-pref.js):
 *
 *   - `grouped` folds each run of adjacent tool-use rows into a group tile.
 *   - `quiet` folds a whole turn — everything between one user message and
 *     the next — into one turn tile, keeping out of it only the turn's answer
 *     (its trailing assistant text), anything parked on the user, an error or
 *     notice the turn ended on, and rows whose type declines to fold. The
 *     standing context a conversation is seeded with before its first message
 *     (system prompt, agents files, memory, skills…) folds into one preamble
 *     tile of its own. A compaction fold standing before any user message
 *     opens a turn as a message would, since the messages are inside it.
 *
 * ## What counts as groupable — inferred, with one declared exception
 *
 * A tool use is exactly an item whose Yjs `type` is `'tool-action'` (see
 * `model/SCHEMA.md` §2). Every item that must NOT fold already has a different
 * type: `user`, `assistant`, `thinking`, `error`, `thread`, and standing
 * context items (whose `type` IS their context-item id — `system-prompt`,
 * `memory`, `file-content`, …). So for almost everything groupability needs no
 * declaration at all: a new tool groups automatically, and a new
 * standing-context type never does.
 *
 * What the type cannot express is a tool row that is not merely the record of a
 * tool having run. An item that opts out of a standing card (`isVisible()`
 * false — the plan and the todo list) renders its entire state on its tool row,
 * so folding that row hides the item ITSELF, not a record of it; and a row the
 * user must keep in sight (a question they answered, a slash command or a
 * conversation created outside this transcript) is not summary fodder either.
 * Such a type declares `static isGroupable(mode)` false on its `ContextItem`
 * class — the one thing an author opts into — and its rows are left unfolded
 * in that mode, each breaking the run around it like any other real row. The
 * mode is asked because the two folds hide different things: a todo list's row
 * must stay in sight among tool runs, but can sit inside a turn tile, which is
 * a summary of all the turn's work. The same question is put to a standing
 * context item's card in a quiet turn, by its type.
 *
 * The one refinement is invisibility. A tool-action whose result is a context
 * item renders no row at all (`conversation-area-rendering.createToolActionElement`),
 * as does an assistant/thinking bubble with no visible text. Such items are
 * treated as transparent — they neither join a run nor split one — so a fold
 * matches what the user actually sees on screen.
 * @module utils/item-grouping
 */

import contextItemRegistry from '../registries/context-item-registry.js';
import { hasPendingApprovalInTree, hasUnsettledToolInTree } from '../model/thread-navigation.js';
import { TOOL_STATES, MESSAGE_TYPES, itemField } from '../../sdk/lib/message.js';
import { anyThreadLive } from './thread-display.js';
import { hasWords } from './content-utils.js';
import { t, formatList } from '../../sdk/lib/i18n.js';

/** Display `type` reported by a group entry (never a document item type). */
const GROUP_TYPE = 'tool-group';

/** Prefix marking a display id as a group rather than a document itemId. */
const GROUP_ID_PREFIX = 'group:';

/** Prefix of a quiet turn tile's display id — a group id of its own kind. */
const TURN_ID_PREFIX = `${GROUP_ID_PREFIX}turn:`;

/**
 * A quiet preamble tile's display id. A column has at most one preamble, so the
 * id is fixed: it survives any change to which cards the preamble holds.
 */
const PREAMBLE_ID = `${GROUP_ID_PREFIX}preamble`;

/**
 * Item types the app itself defines. Any other `type` is a standing context
 * item's, which is its plugin's id.
 */
const CORE_TYPES = new Set(/** @type {string[]} */ (Object.values(MESSAGE_TYPES)));

/** Longest narration line a running turn tile shows as its title. */
const MAX_NARRATION_CHARS = 160;

/** Minimum number of visible tool rows before a run is worth folding. */
const MIN_RUN = 2;

/** Distinct tool kinds named in a group's summary before it says "+N more". */
const MAX_SUMMARY_KINDS = 3;

/** U+00A0, spelled out so it can't be mistaken for an ordinary space in source. */
const NBSP = '\u00A0';

/**
 * One field of a row, read through its `get` — a Y.Map's, or a group's.
 * @param {unknown} item - The row.
 * @param {string} key - Field name.
 * @returns {unknown} The field value, or undefined for anything with no `get`.
 */
function field(item, key) {
  if (!item || typeof item !== 'object' || !('get' in item) || typeof item.get !== 'function') return undefined;
  return /** @type {unknown} */ (item.get(key));
}

/**
 * The rows a group still has in the document.
 *
 * Deleting a Y.Map clears all of its entries, so a member removed by an undo
 * (or any delete) reports `undefined` for EVERY field — including `type`. Such
 * a row is not part of the run any more and must not be counted or described.
 * @template T
 * @param {ReadonlyArray<T>} members - The group's members, live or stale.
 * @returns {T[]} Only the members the document still holds.
 */
function presentRows(members) {
  return members.filter((m) => field(m, 'type') === 'tool-action');
}

/**
 * The members a group still has in the document, of any type — a turn tile
 * holds text and sub-threads as well as tool rows. See {@link presentRows}.
 * @template T
 * @param {ReadonlyArray<T>} members - The group's members, live or stale.
 * @returns {T[]} Only the members the document still holds.
 */
function presentMembers(members) {
  return members.filter((m) => field(m, 'type') !== undefined);
}

/**
 * How many rows a group actually shows. The tile's badge and its composition
 * summary both count this, so the two always agree.
 * @param {ReadonlyArray<unknown>} members - The group's tool-action items.
 * @returns {number} Number of rows still in the document.
 */
export function countGroupRows(members) {
  return presentRows(members).length;
}

/**
 * A folded run of items: a run of tool-action rows (`kind: 'tools'`), a quiet
 * turn's work (`kind: 'turn'`), which may hold any kind of row, or the standing
 * context a quiet column opens with (`kind: 'preamble'`).
 *
 * Quacks like a Yjs item for the two fields the renderer's id-based diff needs
 * (`itemId`, `type`), so `getItemId`, `identifyElementsToKeep` and
 * `positionElements` handle a group with no special-casing. A tool group's id
 * is derived from its first member, so it stays stable as the run grows — the
 * common case while a turn streams in. A turn tile's is derived from the
 * turn's opening message instead: what its first member is can change under
 * it (a call parks on an approval and steps out, a call's result turns out to
 * be a context item and stops painting), but the turn it summarises cannot.
 * A preamble's id is fixed ({@link PREAMBLE_ID}).
 * @template [T=unknown]
 */
export class ItemGroup {
  /**
   * @param {T[]} members - The Y.Maps in this run, in order.
   * @param {{kind?: 'tools'|'turn'|'preamble', lastTurn?: boolean, anchorId?: string}} [opts] - What the
   *   run is; `lastTurn` marks the column's latest turn, the only one that can be
   *   live; `anchorId` is the itemId a turn tile's id is derived from, its opening
   *   message's.
   */
  constructor(members, opts = {}) {
    /** @type {T[]} */
    this.members = members;
    /** @type {'tools'|'turn'|'preamble'} */
    this.kind = opts.kind ?? 'tools';
    /** @type {boolean} */
    this.lastTurn = !!opts.lastTurn;
    const anchor = opts.anchorId ?? field(members[0], 'itemId');
    /** @type {string} @private */
    this._id = this.kind === 'preamble' ? PREAMBLE_ID
      : (this.kind === 'turn' ? TURN_ID_PREFIX : GROUP_ID_PREFIX) + String(anchor || '');
  }

  /**
   * @overload
   * @param {'itemId'|'type'} key - Field name.
   * @returns {string} The group's display id, or its display type.
   */
  /**
   * @overload
   * @param {'items'} key - Field name.
   * @returns {T[]} The group's members.
   */
  /**
   * @overload
   * @param {string} key - Field name.
   * @returns {string|T[]|undefined} The field value, or undefined.
   */
  /**
   * Yjs-shaped field read. Only the fields the render/selection path asks for
   * are answered; anything else is undefined, exactly as for a Y.Map key that
   * was never set.
   * @param {string} key - Field name.
   * @returns {string|T[]|undefined} The field value, or undefined.
   */
  get(key) {
    switch (key) {
      case 'itemId': return this._id;
      case 'type': return GROUP_TYPE;
      case 'items': return this.members;
      default: return undefined;
    }
  }
}

/**
 * Whether a display entry is a folded group rather than a document item.
 * @param {unknown} entry - Entry from {@link buildDisplayItems}.
 * @returns {entry is ItemGroup} True for a group entry.
 */
export function isGroupEntry(entry) {
  return entry instanceof ItemGroup;
}

/**
 * Whether an id names a group (as opposed to a document itemId).
 * @param {string|null|undefined} id - Candidate id.
 * @returns {boolean} True for a group id.
 */
export function isGroupId(id) {
  return typeof id === 'string' && id.startsWith(GROUP_ID_PREFIX);
}

/**
 * Whether an id names a quiet turn tile (a group of its own kind).
 * @param {string|null|undefined} id - Candidate id.
 * @returns {boolean} True for a turn tile's id.
 */
export function isTurnGroupId(id) {
  return typeof id === 'string' && id.startsWith(TURN_ID_PREFIX);
}

/**
 * Whether an id names a quiet column's preamble tile.
 * @param {string|null|undefined} id - Candidate id.
 * @returns {boolean} True for the preamble tile's id.
 */
export function isPreambleGroupId(id) {
  return id === PREAMBLE_ID;
}

/**
 * The document itemId a group's display id was derived from: a tool group's
 * first row, or a turn tile's opening message. A preamble has none.
 * @param {string} groupId - A group's display id.
 * @returns {string} That itemId ('' for a preamble, the id itself if it is no group's).
 */
export function groupAnchorId(groupId) {
  if (isPreambleGroupId(groupId)) return '';
  if (isTurnGroupId(groupId)) return groupId.slice(TURN_ID_PREFIX.length);
  if (isGroupId(groupId)) return groupId.slice(GROUP_ID_PREFIX.length);
  return groupId;
}

/**
 * The display mode a group's id belongs to.
 * @param {string} groupId - A group's display id.
 * @returns {'grouped'|'quiet'} The mode that folds such a group.
 */
export function modeOfGroupId(groupId) {
  return isTurnGroupId(groupId) || isPreambleGroupId(groupId) ? 'quiet' : 'grouped';
}

/**
 * Read a field off a tool-action's `result`, which may be a Y.Map or a plain
 * object depending on how it was written.
 * @param {unknown} item - Tool-action item.
 * @param {string} key - Result field name.
 * @returns {unknown} The field value, or undefined.
 */
function resultField(item, key) {
  const result = field(item, 'result');
  if (!result || typeof result !== 'object') return undefined;
  return 'get' in result ? field(result, key) : /** @type {Record<string, unknown>} */ (result)[key];
}

/**
 * Each plugin class's answer to {@link cardPaints}, asked once.
 * @type {WeakMap<Function, boolean>}
 */
const cardVisibility = new WeakMap();

/**
 * Whether a standing context item's card is drawn: its type has a registered
 * plugin whose cards are visible. `isVisible()` is an instance method, but a
 * fold has no instances (building one needs the session), so it is read off
 * the plugin's prototype, once per class; an override that needs the item's
 * own data to answer reads as visible, which leaves its card a row as before.
 * @param {string} type - The item's type, which is its plugin's id.
 * @returns {boolean} True when the card paints a row.
 */
function cardPaints(type) {
  const Plugin = contextItemRegistry.get(type);
  if (!Plugin) return false;
  let visible = cardVisibility.get(Plugin);
  if (visible === undefined) {
    try {
      visible = Plugin.prototype.isVisible.call(Object.create(Plugin.prototype)) !== false;
    } catch {
      visible = true;
    }
    cardVisibility.set(Plugin, visible);
  }
  return visible;
}

/**
 * Whether a text bubble's content shows nothing: empty, or only a plan.
 * @param {string} content - The stored content.
 * @param {boolean} thinking - Whether it is reasoning, which must hold a letter or digit.
 * @returns {boolean} True when the bubble would paint nothing.
 */
function isBlankText(content, thinking) {
  // Plan tags are surfaced by the next-steps indicator, not as a bubble, so a
  // message holding only a plan paints nothing — same test the bubble uses,
  // including its rule that reasoning without a letter or digit paints nothing.
  // The common case, no plan tag, is answered without copying the text.
  const visible = content.includes('<plan')
    ? content.replace(/<plan>[\s\S]*?<\/plan>/g, '').replace(/<plan[\s\S]*$/, '')
    : content;
  return !/\S/.test(visible) || (thinking && !hasWords(visible));
}

/**
 * Whether an item renders no row in the transcript, and so should neither join
 * a run nor break one. Mirrors the bubble factory
 * (`conversation-area-rendering.createBubblesForEvent`): a tool-action that
 * produced a context item (rendered as that context item, not as a tool row),
 * a text bubble with nothing visible in it, and a Continue's marker, which is
 * a run record rather than a message. Of the other types, the factory draws
 * errors, notices, provider questions and sub-threads; everything else is drawn as a standing
 * card or not at all — so the app's other types (reminders, guidance, meta-tool
 * results) paint nothing, and a card paints only when its plugin is registered
 * and its cards are visible ({@link cardPaints}).
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True if the item paints nothing.
 */
function rendersNothing(item) {
  const type = field(item, 'type');
  if (type === MESSAGE_TYPES.USER) return !!field(item, 'continuation');
  // A fold a later fold superseded is reached through that fold's stub.
  if (type === MESSAGE_TYPES.THREAD && field(item, 'boundedCompaction') === true && field(item, 'superseded')) return true;
  if (type === MESSAGE_TYPES.TOOL_ACTION) return resultField(item, 'resultType') === 'context';
  if (type === MESSAGE_TYPES.ASSISTANT || type === MESSAGE_TYPES.THINKING) {
    const stored = field(item, 'content');
    return isBlankText(typeof stored === 'string' ? stored : '', type === MESSAGE_TYPES.THINKING);
  }
  if (type === MESSAGE_TYPES.ERROR || type === MESSAGE_TYPES.NOTICE || type === MESSAGE_TYPES.THREAD
    || type === MESSAGE_TYPES.PROVIDER_ASK) return false;
  if (typeof type !== 'string' || CORE_TYPES.has(type)) return true;
  return !cardPaints(type);
}

/**
 * Whether an item paints no row anywhere in the transcript.
 *
 * The grouping fold and the selection both need this, for the same reason: an
 * item with no row on screen is an item the user cannot be pointed at. It is
 * every case {@link rendersNothing} covers, plus durable provider continuation
 * state, which the bubble factory discards before any of them
 * (`conversation-area-rendering.createBubblesForEvent`).
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True if the item has no row of its own.
 */
export function paintsNoRow(item) {
  return itemField(item, 'type') === MESSAGE_TYPES.PROVIDER_STATE || rendersNothing(item);
}

/**
 * The context-item plugin class that owns a tool row, if any is registered for
 * its tool name. A tool no plugin claims (an MCP tool, an unknown name) has no
 * class, and callers fall back to their defaults.
 * @param {unknown} item - Tool-action item.
 * @returns {typeof import('juggler/context-item').default|null} The owning plugin class, or null.
 */
function pluginFor(item) {
  const toolName = field(item, 'toolName');
  return typeof toolName === 'string' && toolName ? contextItemRegistry.getByToolName(toolName) || null : null;
}

/**
 * Whether an item is a tool row eligible to fold into a tool group. A row
 * whose owning plugin declares `static isGroupable('grouped')` false is never
 * folded; a tool with no registered plugin folds, as every ordinary tool does.
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True if the item is a visible, foldable tool-action row.
 */
function isGroupable(item) {
  if (field(item, 'type') !== 'tool-action' || rendersNothing(item)) return false;
  return pluginFor(item)?.isGroupable?.('grouped') !== false;
}

/**
 * The plugin class behind a standing context item's card: its `type` is the
 * plugin's id. Null for the app's own item types and for an unregistered type.
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {typeof import('juggler/context-item').default|null} The plugin class, or null.
 */
function cardPluginFor(item) {
  const type = field(item, 'type');
  if (typeof type !== 'string' || CORE_TYPES.has(type)) return null;
  return contextItemRegistry.get(type) || null;
}

/**
 * Whether a row is parked on the user: a tool call awaiting approval or an
 * answer, or a sub-thread holding one anywhere beneath it.
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True when the row needs the user now.
 */
function needsUser(item) {
  const type = field(item, 'type');
  if (type === 'tool-action') {
    // hasPendingApprovalInTree's test for one call, without walking a tree.
    const state = field(item, 'state');
    return state === TOOL_STATES.PENDING || state === 'awaiting_approval';
  }
  // A provider's question holds its turn until answered.
  if (type === MESSAGE_TYPES.PROVIDER_ASK) return field(item, 'state') === TOOL_STATES.PENDING;
  if (type === MESSAGE_TYPES.THREAD) return hasPendingApprovalInTree(field(item, 'items'));
  return false;
}

/**
 * Whether a row stays out of a quiet turn tile on its own account, whatever
 * its place in the turn: it needs the user, or its type declines to fold in
 * quiet mode (`static isGroupable('quiet')` false, asked of a tool row's
 * plugin and of a standing card's alike).
 * @param {unknown} item - Conversation item Y.Map (one that paints a row).
 * @returns {boolean} True when the row keeps a place of its own.
 */
function staysOutOfTurn(item) {
  if (needsUser(item)) return true;
  const plugin = field(item, 'type') === 'tool-action' ? pluginFor(item) : cardPluginFor(item);
  return plugin?.isGroupable?.('quiet') === false;
}

/**
 * Whether an item opens a turn: a message the user sent. A Continue's marker
 * paints nothing and carries the turn on rather than starting one.
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True for a turn's opening message.
 */
function opensTurn(item) {
  return field(item, 'type') === MESSAGE_TYPES.USER && !field(item, 'continuation');
}

/**
 * Whether an item is a compaction fold — a `/compact`, automatic or
 * `fresh_context` fold, holding the history it replaced.
 * @param {unknown} item - Conversation item Y.Map.
 * @returns {boolean} True for a fold.
 */
function isFold(item) {
  return field(item, 'type') === MESSAGE_TYPES.THREAD && field(item, 'boundedCompaction') === true
    && !field(item, 'superseded');
}

/**
 * Fold one quiet turn — the items after a user message, up to the next one —
 * into a turn tile plus the rows that keep a place of their own.
 *
 * Kept out of the tile, in document order around it:
 *   - the answer: the turn's last row, when it is assistant text — so a reply
 *     streams in plain sight, and narration between tool calls tucks into the
 *     tile as soon as the next call arrives;
 *   - an error or notice the turn ended on (its Retry and its explanation
 *     belong in sight);
 *   - anything {@link staysOutOfTurn} says keeps a place of its own.
 * Everything else that paints a row is a member, and the tile stands where
 * the first of them did. Rows that paint nothing ride along where they were.
 *
 * A turn with nothing to fold, or whose only members are standing cards (a
 * file the turn read, say, which is the turn's one visible trace), is emitted
 * as it was.
 * @template T
 * @param {T} opener - The turn's opening message, which names its tile.
 * @param {T[]} turn - The turn's items, after its opening message.
 * @param {boolean} lastTurn - Whether this is the column's latest turn.
 * @param {Array<T|ItemGroup<T>>} entries - Display entries, appended to.
 * @param {Map<string, string>} memberToGroup - Member → group lookup, added to.
 */
function foldTurn(opener, turn, lastTurn, entries, memberToGroup) {
  const shown = turn.filter((item) => !paintsNoRow(item));
  const last = shown[shown.length - 1];
  const lastType = field(last, 'type');
  const endsOnOwnRow = lastType === MESSAGE_TYPES.ASSISTANT
    || lastType === MESSAGE_TYPES.ERROR || lastType === MESSAGE_TYPES.NOTICE;

  /** @type {T[]} */
  const members = [];
  for (const item of shown) {
    if (endsOnOwnRow && item === last) continue;
    if (staysOutOfTurn(item)) continue;
    members.push(item);
  }
  if (members.length === 0 || members.every((m) => cardPluginFor(m))) {
    for (const item of turn) entries.push(item);
    return;
  }

  const anchorId = field(opener, 'itemId');
  const group = new ItemGroup(members, {
    kind: 'turn', lastTurn, anchorId: typeof anchorId === 'string' ? anchorId : undefined,
  });
  const groupId = String(group.get('itemId'));
  const memberSet = new Set(members);
  for (const member of members) {
    const memberId = field(member, 'itemId');
    if (typeof memberId === 'string') memberToGroup.set(memberId, groupId);
  }
  let placed = false;
  for (const item of turn) {
    if (!memberSet.has(item)) {
      entries.push(item);
    } else if (!placed) {
      entries.push(group);
      placed = true;
    }
  }
}

/**
 * Fold a quiet column's preamble — the standing context it is seeded with
 * before its first message (system prompt, agents files, memory, skills…) —
 * into one tile. Every row it paints is a member unless it stays out on its own
 * account ({@link staysOutOfTurn}); the tile stands where the first member did,
 * and rows that paint nothing ride along where they were.
 * @template T
 * @param {T[]} preamble - The items before the column's first message.
 * @param {Array<T|ItemGroup<T>>} entries - Display entries, appended to.
 * @param {Map<string, string>} memberToGroup - Member → group lookup, added to.
 */
function foldPreamble(preamble, entries, memberToGroup) {
  const members = preamble.filter((item) => !paintsNoRow(item) && !staysOutOfTurn(item));
  if (members.length === 0) {
    entries.push(...preamble);
    return;
  }
  const group = new ItemGroup(members, { kind: 'preamble' });
  const memberSet = new Set(members);
  for (const member of members) {
    const memberId = field(member, 'itemId');
    if (typeof memberId === 'string') memberToGroup.set(memberId, PREAMBLE_ID);
  }
  let placed = false;
  for (const item of preamble) {
    if (!memberSet.has(item)) {
      entries.push(item);
    } else if (!placed) {
      entries.push(group);
      placed = true;
    }
  }
}

/**
 * Fold a column's items in quiet mode: the standing context before the first
 * user message into a preamble tile ({@link foldPreamble}), and each turn's
 * work into a tile of its own ({@link foldTurn}).
 * @template T
 * @param {T[]} list - The column's items, in document order.
 * @param {Map<string, string>} memberToGroup - Member → group lookup, filled in.
 * @returns {Array<T|ItemGroup<T>>} The display entries.
 */
function foldTurns(list, memberToGroup) {
  /** @type {Array<T|ItemGroup<T>>} */
  const entries = [];
  /** @type {T|null} */
  let opener = null;
  /** @type {T[]} */
  let turn = [];
  // The preamble is folded when the first turn opens, or at the end of a
  // column that has none yet; a turn when the next one opens, the one still
  // open at the end being the column's latest.
  const close = (/** @type {boolean} */ lastTurn) => {
    if (opener) foldTurn(opener, turn, lastTurn, entries, memberToGroup);
    else foldPreamble(turn, entries, memberToGroup);
    turn = [];
  };
  for (const item of list) {
    if (!item || typeof item !== 'object' || !('get' in item) || !item.get) continue;
    // A fold met before any turn has opened took the user messages with it
    // (a main-thread fresh_context folds them all, and its run carries on
    // after it), so it opens the turn it carries on. A fold inside an open
    // turn is that turn's work.
    if (opensTurn(item) || (!opener && isFold(item))) {
      close(false);
      entries.push(item);
      opener = item;
    } else {
      turn.push(item);
    }
  }
  close(true);
  return entries;
}

/**
 * Fold a column's items for display in a transcript mode: each maximal run of
 * adjacent tool rows into a tool group (`grouped`), or each turn's work into a
 * turn tile (`quiet`).
 * @template T
 * @param {T[]|null|undefined} items - The column's items, in document order.
 * @param {{mode?: import('./tool-grouping-pref.js').TranscriptMode}} [opts] - The mode;
 *   `detailed` (the default) returns the items untouched.
 * @returns {{entries: Array<T|ItemGroup<T>>, memberToGroup: Map<string, string>}} The entries to
 *   render (items and {@link ItemGroup}s), and a lookup from a folded member's
 *   itemId to the display id of the group hiding it.
 */
export function buildDisplayItems(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Map<string, string>} */
  const memberToGroup = new Map();
  const mode = opts.mode ?? 'detailed';
  if (mode === 'quiet') return { entries: foldTurns(list, memberToGroup), memberToGroup };
  if (mode !== 'grouped') return { entries: list, memberToGroup };

  /** @type {Array<T|ItemGroup<T>>} */
  const entries = [];
  /** @type {T[]} */
  let run = [];
  /** @type {T[]} */
  let passengers = [];

  // Close the open run: fold it when it's long enough to be worth folding,
  // otherwise emit its members as they were. Invisible items picked up mid-run
  // ride along afterwards; they paint nothing, so their position is immaterial.
  const flush = () => {
    if (run.length >= MIN_RUN) {
      const group = new ItemGroup(run);
      const groupId = String(group.get('itemId'));
      for (const member of run) {
        const memberId = field(member, 'itemId');
        if (typeof memberId === 'string') memberToGroup.set(memberId, groupId);
      }
      entries.push(group);
    } else {
      entries.push(...run);
    }
    entries.push(...passengers);
    run = [];
    passengers = [];
  };

  for (const item of list) {
    if (!item || typeof item !== 'object' || !('get' in item) || !item.get) continue;
    if (isGroupable(item)) {
      run.push(item);
    } else if (paintsNoRow(item)) {
      // Transparent: keeps the run open across it.
      (run.length ? passengers : entries).push(item);
    } else {
      flush();
      entries.push(item);
    }
  }
  flush();

  return { entries, memberToGroup };
}

/**
 * Re-derive a group by its display id. Used by the column chain, which holds
 * only the selected id and must recover the run it stands for.
 * @template T
 * @param {T[]|null|undefined} items - The column's items, in document order.
 * @param {string} groupId - Display id of the group to find.
 * @returns {ItemGroup<T>|null} The group, or null if the run no longer exists.
 */
export function findGroup(items, groupId) {
  if (!isGroupId(groupId)) return null;
  const { entries } = buildDisplayItems(items, { mode: modeOfGroupId(groupId) });
  for (const entry of entries) {
    if (isGroupEntry(entry) && entry.get('itemId') === groupId) return entry;
  }
  return null;
}

/**
 * A key that changes whenever a group column must re-render: the group's id,
 * then each member's id and state. States are part of it because no Yjs
 * observer is bound to a group, so a row going pending → completed is only
 * noticed through this key.
 * @param {string} groupId - Display id of the group.
 * @param {ReadonlyArray<unknown>} members - The group's rows, in order.
 * @returns {string} The render key.
 */
export function groupRenderKey(groupId, members) {
  const rows = members.map((member) => `${String(field(member, 'itemId') ?? '')}:${String(field(member, 'state') ?? '')}`);
  return `${groupId}|${rows.join(',')}`;
}

/**
 * Where a group's rows sit in the list it was folded from — the positions a
 * caller must remove to delete the whole run.
 *
 * This stays display-side work: it reads the list it is handed and returns
 * indices into it, exactly as {@link buildDisplayItems} reads that list and
 * returns entries. Mutating the document is entirely the caller's business.
 *
 * A turn tile's work includes the turn's tool calls that paint no row of their
 * own — a call whose result is a context item shows as that item's card — so
 * those go with it; the card itself is a member when it is drawn.
 * @param {unknown[]} items - The column's items, in document order.
 * @param {string} groupId - Display id of the group.
 * @returns {number[]} Ascending indices of the group's rows; empty when the run
 *   no longer exists.
 */
export function groupMemberIndices(items, groupId) {
  const group = findGroup(items, groupId);
  if (!group) return [];
  const memberIds = new Set(presentMembers(group.members).map((member) => field(member, 'itemId')));
  /** @type {number[]} */
  const indices = [];
  items.forEach((item, index) => {
    if (memberIds.has(field(item, 'itemId'))) indices.push(index);
  });
  if (group.kind !== 'turn' || indices.length === 0) return indices;
  const openerId = groupAnchorId(groupId);
  const opener = items.findIndex((item) => field(item, 'itemId') === openerId);
  if (opener < 0) return indices;
  for (let i = opener + 1; i < items.length && !opensTurn(items[i]); i++) {
    const item = items[i];
    if (field(item, 'type') === MESSAGE_TYPES.TOOL_ACTION && paintsNoRow(item)) indices.push(i);
  }
  return indices.sort((a, b) => a - b);
}

/**
 * The user-facing label for one tool row — the owning plugin's manifest name
 * ("Read File", "Execute Command"), falling back to the raw tool name for a
 * tool no plugin claims.
 * @param {unknown} item - Tool-action item.
 * @returns {string} Display label.
 */
function toolLabel(item) {
  const toolName = field(item, 'toolName');
  return pluginFor(item)?.MANIFEST?.name || (typeof toolName === 'string' && toolName) || 'Tool';
}

/**
 * Describe what a group contains: each distinct tool kind with its count,
 * commonest first (e.g. "3× Read File, 2× Execute Command"). Ties keep
 * first-appearance order, since `sort` is stable.
 *
 * Long mixtures are capped at {@link MAX_SUMMARY_KINDS} kinds so the tile stays
 * one line, and the tail is reported as the number of ROWS it stands for, not
 * the number of kinds — every number in the line counts tool rows, so they sum
 * to the row count on the badge ("30 tools" → "4× …, 2× …, 2× …, +22 more").
 * Naming the biggest kinds first is what keeps that tail small.
 *
 * A count is joined to the kind it counts by a NON-BREAKING space, so the two
 * always wrap as one word. The line's only ordinary spaces are the ", "
 * separators between kinds, which makes them the only places it can break — the
 * list wraps between entries, never leaving a bare "3×" stranded at the end of
 * a line from the kind it belongs to.
 * @param {ReadonlyArray<unknown>} members - The group's tool-action items.
 * @returns {string} Composition summary.
 */
export function summarizeGroup(members) {
  return summarizeLabels(presentRows(members).map(toolLabel));
}

/**
 * Count each distinct label in the shape {@link summarizeGroup} documents:
 * commonest first, every kind counted. A list of things rather than of actions
 * (`asNames`) keeps the order they came in and counts only a kind there is
 * more than one of ("System prompt, 2× Agents file, Memory").
 * @param {string[]} labels - One label per row.
 * @param {{asNames?: boolean}} [opts] - How to list them.
 * @returns {string} Composition summary.
 */
function summarizeLabels(labels, opts = {}) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  const kinds = opts.asNames ? [...counts] : [...counts].sort((a, b) => b[1] - a[1]);
  const shown = kinds.slice(0, MAX_SUMMARY_KINDS);
  const parts = shown.map(([label, count]) => (opts.asNames && count === 1 ? label : `${count}×${NBSP}${label}`));
  if (kinds.length > MAX_SUMMARY_KINDS) {
    const count = kinds.slice(MAX_SUMMARY_KINDS).reduce((total, [, n]) => total + n, 0);
    parts.push(t('{count, plural, other {+{count}\u00A0more}}', { count }));
  }
  return formatList(parts);
}

/**
 * Classify a group for tile display, in the same {@link
 * import('./thread-display.js').ThreadStatus} shape a sub-thread tile uses — so
 * the group tile paints through the shared thread-display painters and inherits
 * their styling (notably the orange pulse of `data-kind="paused"`).
 *
 * A group is a run of tool rows, so its state is the aggregate of theirs, using
 * the same tree predicates the thread tiles and the conversation tab already
 * agree on. Awaiting approval wins outright: whatever else is going on, the
 * user has something to act on inside this tile.
 *
 * The classification is deliberately conservative about claiming to be busy: a
 * tile is a summary of rows the user can't see, so busy-ness it shows is
 * something they cannot check or dismiss. It therefore reports live work only
 * from positive evidence — see the two guards below.
 *
 * No group ever asks for a spinner. The live status a running group would
 * report is the conversation's own, already painted in the column footer
 * directly beneath the tile; repeating it word for word buys nothing. The
 * tile's pulse (driven by `kind`, not by `spinner`) is the whole signal.
 * @param {ReadonlyArray<unknown>} members - The group's tool-action items.
 * @param {import('./thread-display.js').ThreadLiveStatus|null} [live] - Live LLM status snapshot.
 * @returns {import('./thread-display.js').ThreadStatus} Classification + display fields.
 */
export function getGroupStatus(members, live) {
  // Rows the document no longer holds say nothing about this group: a deleted
  // member reports no `state` either, which would read as "not completed", i.e.
  // as live work, leaving the tile claiming to be running forever.
  const present = presentRows(members);
  const goal = summarizeGroup(present);

  if (hasPendingApprovalInTree(present)) {
    const waiting = present.filter((m) => {
      const state = field(m, 'state');
      return state === TOOL_STATES.PENDING || state === 'awaiting_approval';
    }).length;
    const message = waiting > 1 ? `${waiting} waiting for approval` : 'Waiting for approval';
    return { kind: 'paused', goal, message, spinner: false };
  }

  // "Live" is a positive test, never "not finished". A row counts as live when
  // it has actually been claimed for execution (approved/running), or — while
  // this conversation is genuinely driving a turn — when it is anything but
  // settled, which covers the beat between a row appearing and its approval
  // being evaluated. Asking the question the other way round ("is it something
  // other than completed/cancelled") makes every unknown or missing state read
  // as running, so an idle conversation shows a spinner nothing will clear.
  //
  // Conversation-wide is the right scope for that second guard even though
  // several threads may be running: it only widens the window in which THESE
  // rows — already required to be unsettled — count as live.
  const claimed = present.some((m) => {
    const state = field(m, 'state');
    return state === TOOL_STATES.APPROVED || state === TOOL_STATES.RUNNING;
  });
  if (claimed || (anyThreadLive(live) && hasUnsettledToolInTree(present))) {
    return { kind: 'running', goal, message: '', spinner: false };
  }

  const failed = present.filter((m) => resultField(m, 'isError')).length;
  if (failed > 0) {
    const message = failed === present.length
      ? (failed === 1 ? 'Failed' : `${failed} failed`)
      : `${failed} of ${present.length} failed`;
    return { kind: 'errored', goal, message, spinner: false };
  }

  // Nothing to report: the run is done and none of it failed. The tile's badge
  // already counts the rows, so a status line here would only say it again — an
  // empty message drops the line entirely, leaving just the composition summary.
  return { kind: 'idle', goal, message: '', spinner: false };
}

/**
 * The first line of the latest thing a turn said between its tool calls,
 * cut to fit a tile's title: what a running turn tile shows it doing.
 * @param {ReadonlyArray<unknown>} members - The turn's members, live only.
 * @returns {string} The line, or '' when the turn has said nothing yet.
 */
function latestNarration(members) {
  for (let i = members.length - 1; i >= 0; i--) {
    const member = members[i];
    if (field(member, 'type') !== MESSAGE_TYPES.ASSISTANT || rendersNothing(member)) continue;
    const stored = field(member, 'content');
    const text = (typeof stored === 'string' ? stored : '')
      .replace(/<plan>[\s\S]*?<\/plan>/g, '').replace(/<plan[\s\S]*$/, '');
    const line = text.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || '';
    return line.length > MAX_NARRATION_CHARS ? `${line.slice(0, MAX_NARRATION_CHARS - 1).trimEnd()}…` : line;
  }
  return '';
}

/**
 * Whether a quiet turn tile's work is still going on: it is the column's latest
 * turn while the conversation is live, or a call it holds — in it or anywhere
 * beneath a sub-thread of it — is unsettled, or a sub-thread of it is running.
 * @param {ItemGroup} group - The turn tile's group.
 * @param {import('./thread-display.js').ThreadLiveStatus|null} [live] - Live LLM status snapshot.
 * @returns {boolean} True while the turn is at work.
 */
export function isTurnWorking(group, live) {
  if (group.lastTurn && anyThreadLive(live)) return true;
  const present = presentMembers(group.members);
  if (hasUnsettledToolInTree(present)) return true;
  return present.some((m) => field(m, 'type') === MESSAGE_TYPES.THREAD
    && !!live?.byThread?.[String(field(m, 'itemId') ?? '')]);
}

/**
 * Classify a quiet turn tile, in the same {@link
 * import('./thread-display.js').ThreadStatus} shape a tool group's tile uses.
 *
 * While the turn is live its title is the latest narration — what the turn is
 * saying it is doing — so the tile reads as one line that keeps changing. At
 * rest it is the composition of the tools it used, as a tool group's is, or
 * its narration when it used none. A turn tile holds no parked rows (they stay
 * out of it), so it is never `paused`; it is `running` only as the column's
 * latest turn, by the same positive evidence a tool group needs. It is
 * `errored` only when the last tool call it made failed: a long turn routinely
 * recovers from a failed call (a search that matched nothing, a test run
 * before the fix), and marking it for that would mark nearly every turn.
 * @param {ItemGroup} group - The turn tile's group.
 * @param {import('./thread-display.js').ThreadLiveStatus|null} [live] - Live LLM status snapshot.
 * @returns {import('./thread-display.js').ThreadStatus} Classification + display fields.
 */
export function getTurnStatus(group, live) {
  const present = presentMembers(group.members);
  const tools = presentRows(present);
  const narration = latestNarration(present);
  const claimed = tools.some((m) => {
    const state = field(m, 'state');
    return state === TOOL_STATES.APPROVED || state === TOOL_STATES.RUNNING;
  });
  const running = group.lastTurn && (claimed || anyThreadLive(live));
  const summary = tools.length ? summarizeGroup(tools) : '';
  const goal = (running ? narration || summary : summary || narration) || t('Thinking');

  if (running) return { kind: 'running', goal, message: '', spinner: false };
  const failed = tools.filter((m) => resultField(m, 'isError')).length;
  if (failed > 0 && resultField(tools[tools.length - 1], 'isError')) {
    return {
      kind: 'errored',
      goal,
      message: t('{failed, plural, other {# of {total} tool uses failed}}', { failed, total: tools.length }),
      spinner: false,
    };
  }
  return { kind: 'idle', goal, message: '', spinner: false };
}

/**
 * Classify a quiet preamble tile. Standing context does no work, so the tile is
 * always at rest, and its title names what the conversation was seeded with,
 * by each card's plugin name, in the order they came.
 * @param {ItemGroup} group - The preamble tile's group.
 * @returns {import('./thread-display.js').ThreadStatus} Classification + display fields.
 */
export function getPreambleStatus(group) {
  const labels = presentMembers(group.members).map((member) => {
    const type = field(member, 'type');
    return cardPluginFor(member)?.MANIFEST?.name || (typeof type === 'string' ? type : '');
  }).filter(Boolean);
  const goal = labels.length ? summarizeLabels(labels, { asNames: true }) : t('Context');
  return { kind: 'idle', goal, message: '', spinner: false };
}
