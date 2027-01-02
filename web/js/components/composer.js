//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import './permission-controls.js';
import JugglerElement from './juggler-element.js';


import { DRAFT_SAVE_DEBOUNCE_MS } from '../utils/constants.js';
import slashCommandHandler from '../services/slash-command-handler.js';
import { menuOrderedCommands, buildCommandRow, buildCommandsSettingsRow, COMMANDS_SETTINGS_TAB } from '../services/command-manager-entry.js';
import { isAnyPopupOpen } from '../utils/popup-manager.js';
import { isTabListFocused } from '../services/tab-list-focus.js';
import { handleEscapeKey } from '../services/escape-behaviour.js';
import { enterKeyAction } from '../services/enter-key.js';
import { COARSE_POINTER_QUERY } from '../utils/popup-surface.js';
import { applyMenuRoles } from '../utils/menu-roles.js';
import { ComposerPopup } from './composer-popup.js';
import { CompletionMenu } from './completion-menu.js';
import { createFileMentionProvider, extractFileMentionsAsync } from './file-mention-provider.js';
import { slashCommandProvider } from './slash-command-provider.js';
import { shellShortcutCommand } from '../services/shell-shortcut.js';
import {
  createSkillMentionProvider,
  getThreadSkillSnapshot,
  extractSkillMentions,
  renderSkillMenuItem,
} from './skill-mention-provider.js';
import {
  THREAD_ARROW_SVG, PAPERCLIP_SVG, SEND_ARROW_SVG, CLOCK_SVG, OPEN_IN_FULL_SVG, CLOSE_FULLSCREEN_SVG,
  PROMPT_HISTORY_SVG, AUTO_FIX_HIGH_SVG,
} from '../utils/icons.js';
import { showNotice } from './modal-dialog.js';
import { openSettings } from '../services/settings-launcher.js';
import tooltipManager from '../services/tooltip-manager.js';
import { CONTEXT_CACHE_IMPACT_CHANGED } from '../services/context-cache-impact.js';
import { isDesktopWindow } from '../../sdk/lib/window-control.js';
import { isConversationalItemType } from '../../sdk/lib/message.js';
import { t, formatNumber } from '../../sdk/lib/i18n.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import {
  COMPOSER_IDLE_MS,
  COMPOSER_LONG_THREAD_ITEMS,
  pickComposerPlaceholder,
  trailingTurnOutcome,
} from '../utils/composer-placeholders.js';
import { expandPasteTokens } from '../utils/paste-tokens.js';
import { startActionTimer } from '../utils/slow-action.js';
import { applyChromeHide, followChromeHide } from '../utils/strategy-chrome.js';
import {
  isFileDrag,
  splitFiles,
  installFileDropGuard,
  markFileDropAccepted,
} from '../utils/file-drop.js';
import {
  handleFiles,
  handleTextFiles,
  handleVideoFiles,
  stagedImageRefusal,
  stagedVideoRefusal,
  pasteImagesFromAsyncClipboard,
  renderAttachmentChips,
  setPendingAttachments,
  stagePendingAttachments,
  stagePendingTextFiles,
  uploadAndAdd,
} from './composer-attachments.js';
import { isStoredDrop, plainStoredDrop } from '../utils/attachments.js';
import {
  capturePaste,
  handleTokenKeydown,
  onClipboardCopyCut,
  reconcileTokens,
  shouldCapturePaste,
  snapSelectionOutOfTokens,
  syncPasteMirror,
  teardownPasteMirror,
  tokenAtPoint,
  expandTokenWithFeedback,
  insertCodeReference as insertCodeReferenceInto,
  replaceValueUndoably,
} from './composer-paste-tokens.js';
import {
  buildSchedulePicker,
  updateScheduleButton,
} from './composer-schedule.js';
import { buildHistoryMenu } from './composer-history.js';
import {
  activateEnrich,
  attachEnrich,
  cancelEnrich,
  detachEnrich,
  isEnriching,
  onEnrichInput,
  syncEnrichToText,
} from './composer-enrich.js';
import {
  bindComposerNotes,
  notesForSend,
  pendingNotes,
  unbindComposerNotes,
  withNotes,
} from './composer-notes.js';
import { recordUsage } from '../services/guidance/usage-signals.js';

/**
 * Composer component for sending messages.
 *
 * Five self-contained corners of it live in companion modules, each taking
 * this element as their first argument: composer-attachments.js (image and
 * text-file staging), composer-paste-tokens.js (pasted-text placeholders),
 * composer-schedule.js (send after a delay), composer-history.js (the
 * prompt-history popup) and composer-notes.js (the notes on code that go with
 * the next message). What stays here is the box itself — text, drafts,
 * history, sending, and the menus.
 */

/**
 * The prompt textarea grows with its text up to a cap, then scrolls. The cap is
 * a share of the column the box sits in, never more than MAX_TEXTAREA_HEIGHT_PX
 * and never less than MIN_TEXTAREA_CAP_PX: a fixed pixel cap suits a desktop
 * window but takes a phone's whole column once its keyboard is up. Past the
 * cap the expand button lets the box fill the column instead.
 */
const MAX_TEXTAREA_HEIGHT_PX = 400;
const TEXTAREA_CAP_COLUMN_SHARE = 0.4;
const MIN_TEXTAREA_CAP_PX = 96;

/**
 * The textarea's height cap in a column of the given height.
 * @param {number} columnHeight - The column's height in px; 0 when unknown.
 * @returns {number} The cap in px.
 */
function textareaHeightCap(columnHeight) {
  if (!(columnHeight > 0)) return MAX_TEXTAREA_HEIGHT_PX;
  const share = Math.round(columnHeight * TEXTAREA_CAP_COLUMN_SHARE);
  return Math.min(MAX_TEXTAREA_HEIGHT_PX, Math.max(MIN_TEXTAREA_CAP_PX, share));
}

/**
 * Hard cap on a single message's length (characters, ~25k tokens). A message
 * is stored inline in the Yjs doc and re-sent to the model every turn, so a
 * huge paste bloats the doc and the context. This ceiling is forgiving enough
 * to never block a legitimate paste (a stack trace, a source file, a JSON
 * blob); past it the send is rejected and the user is asked to attach a file
 * instead.
 */
const MAX_MESSAGE_CHARS = 100_000;

/**
 * Longest the history button's ⌘S pulse may stay on if its animation never
 * reports an end. A little over the animation's own length in composer.css.
 */
const HISTORY_PULSE_MS = 1000;

class Composer extends JugglerElement {
  constructor() {
    super();
    /** @type {boolean} @private */
    this.disabled = false;

    // True from the moment a send is accepted until its `send-message` event
    // has been dispatched. sendMessage() reads the box, then awaits the skill
    // snapshot and the @-mention/dropped-file reads before dispatching, and the
    // box is only cleared downstream by Conversation.sendMessage — so for the
    // width of those awaits the text is still present and `is-empty` is still
    // off, leaving the button and Enter live. On a slow link that window is
    // seconds wide, and each press would otherwise dispatch its own send and
    // land its own copy of the message (the worker appends unconditionally and
    // queues the rest in pendingItems). This latch is the only thing making the
    // send re-entrancy-safe; every entry point funnels through sendMessage().
    /** @type {boolean} @private */
    this._sending = false;

    /** @type {number|null} @private */
    this._autoResizeFrame = null;

    // History navigation state
    /** @type {import('../model/session.js').default|null} @private */
    this.session = null;           // Session reference for accessing messages
    /** @type {number} @private */
    this.historyIndex = -1;        // -1 = current draft, 0+ = index into history
    /** @type {import('../model/session.js').HistoryMessage} @private */
    this.currentDraft = { content: '', attachments: [] }; // Work-in-progress (text + staged images) saved when navigating
    /** @type {Record<number, import('../model/session.js').HistoryMessage>} @private */
    this._historyEdits = {};       // Per-level edits (text + staged images) preserved across navigation

    // Draft save debounce timer
    /** @type {number|null} @private */
    this._draftSaveTimeoutId = null;

    // Conversation reference for strategy selector
    /** @type {import('../model/conversation.js').default|null} @private */
    this._conversation = null;
    /** @type {((event: any) => void)|null} @private */
    this._conversationMetadataObserver = null;

    // Thread context - when set, messages are routed to this thread's nested items
    /** @type {string|null} */
    this.threadItemId = null;

    // Column-scoped message thread
    /** @type {import('../model/message-thread.js').MessageThread|null} @private */
    this._messageThread = null;

    // Logical key ("conversationId::threadItemId") of the thread whose draft was
    // last restored into the textarea. Restoring writes `textarea.value`, which
    // wipes the browser's native undo stack — so the restore must be STICKY on
    // this key, not on `_messageThread` object/field state: a re-bind to the
    // same logical thread (which happens on every doc-driven rebuild, and after
    // a transient loss of the binding) must be a no-op, never a re-restore.
    /** @type {string|null} @private */
    this._restoredThreadKey = null;

    // The text this box last read from or wrote to its thread's draft. A flush
    // writes only when the box holds something else: more than one box can be
    // bound to a thread (a group column's hidden box shares its parent's), and
    // one that has only ever shown the restored draft must not write that stale
    // copy over what was typed in another.
    /** @type {string} @private */
    this._syncedDraftText = '';

    // The conversation state the placeholder currently on screen was picked
    // for. A bucket can hold several lines and the pick is random, so re-picking
    // on every doc update would leave the empty box reshuffling its own text
    // under the user; remembering the state means the line changes only when
    // the situation it describes does.
    /** @type {string} @private */
    this._placeholderState = '';

    // Staged image attachments for the next send (AssetRefs from uploadAsset).
    // Populated by the paste/drag/picker UI (added in a later step); forwarded
    // on the send-message event and cleared after each dispatch.
    /** @type {Array<{id:string,mime:string,filename:string,bytes:number,width:number,height:number,_uploading?:boolean,_previewURL?:string}>} @private */
    this._pendingAttachments = [];

    // Staged dropped files for the next send. Unlike image attachments (which
    // upload to the asset store and travel as AssetRefs), these become
    // `dropped-file` context items at send time: a small text file carries its
    // content inline, and anything else is stored in the project's
    // `.juggler-drops/` and carries its path. Kept in a separate array
    // precisely because they are NOT AssetRefs and must never leak into the
    // `attachments` send field. An entry still uploading has `_uploading` set.
    /** @type {any[]} @private */
    this._pendingTextFiles = [];

    // Paste-placeholder side table: token id → captured blob. APPEND-ONLY for
    // the draft's life (never pruned when a token vanishes from the text), which
    // is what makes native undo/redo of a token airtight — any resurrected token
    // character still resolves. GC'd only at draft boundaries (send / clear /
    // thread-switch restore). See utils/paste-tokens and _capturePaste.
    /** @type {Map<number, {content:string, bytes:number}>} @private */
    this._pasteBlobs = new Map();
    // Backdrop mirror that renders the styled token pills behind a
    // transparent-text textarea. Built lazily on the first token and torn down
    // when the last token goes, so a token-free composer is a plain textarea.
    /** @type {HTMLElement|null} @private */
    this._pasteMirror = null;
    /** @type {ResizeObserver|null} @private */
    this._pasteMirrorRO = null;
    /** @type {(() => void)|null} @private selectionchange listener while mirrored */
    this._pasteSelectionListener = null;
    /** @type {boolean} @private reentrancy guard while snapping the selection */
    this._snappingSelection = false;
    // Last reconciled textarea value — the revert base for the input-time token
    // reconciler. Any input that damages a token's interior is rolled back to
    // this, so a placeholder's contents can never be edited (only deleted whole).
    /** @type {string} @private */
    this._pasteLastValue = '';
    // Last known caret offset, used to snap a collapsed caret OUT of a token in
    // the direction of travel (word/line jump into a label → bounce past it).
    /** @type {number} @private */
    this._pasteLastCaret = 0;
    // True between compositionstart/end so the reconciler and caret-snapping keep
    // hands off an in-flight IME composition.
    /** @type {boolean} @private */
    this._pasteComposing = false;
    // True while the reconciler's own repair edit runs, so the input that edit
    // fires is not reconciled a second time.
    /** @type {boolean} @private */
    this._pasteRepairing = false;
    // Depth of the undo/redo steps the reconciler is taking past a broken
    // token (see reconcileTokens), bounding that recursion.
    /** @type {number} @private */
    this._pasteHistoryHops = 0;

    // The button-anchored popups, each built fresh on open.
    /** @type {ComposerPopup} @private - The `/` commands menu. */
    this._commandsPopup = new ComposerPopup(this, {
      id: 'slash-commands',
      buttonSelector: '#commands-button',
      surfaceSelector: '.commands-menu',
      build: () => this._buildCommandsMenu(),
    });
    /** @type {ComposerPopup} @private - The prompt history (composer-history.js). */
    this._historyPopup = new ComposerPopup(this, {
      id: 'prompt-history',
      buttonSelector: '#history-button',
      surfaceSelector: '.history-menu',
      build: () => buildHistoryMenu(this),
      menuSelector: '.history-menu-list',
      // The filter field takes the keyboard instead.
      autoFocus: false,
    });
    /** @type {ComposerPopup} @private - The `$` skill picker. */
    this._skillPopup = new ComposerPopup(this, {
      id: 'skill-picker',
      buttonSelector: '#skill-button',
      surfaceSelector: '.skill-menu',
      build: () => this._buildSkillMenu(),
    });
    /** @type {ComposerPopup} @private - The send-later delay picker (composer-schedule.js). */
    this._schedulePopup = new ComposerPopup(this, {
      id: 'schedule-send',
      buttonSelector: '.schedule-send-btn',
      surfaceSelector: '.schedule-send-menu',
      build: () => buildSchedulePicker(this),
      align: 'right',
      gap: 8,
      dialog: true,
    });

    // Disposers for the listeners setupListeners binds on the rendered children.
    // Unlike the host-level ones (which ride JugglerElement's cleanups and are
    // taken up again in connectedCallback), these belong to one binding of one
    // render: each setupListeners releases the last set before binding its own,
    // so the deferred call render() makes and a direct one leave a single set.
    /** @type {Array<() => void>} @private */
    this._renderBindings = [];

    // Set by the first connect, which draws the box. A later connect (a move, or
    // a put-back) keeps the DOM — and the text typed into it, which is restored
    // from the draft only once per thread — and binds its listeners again.
    /** @type {boolean} @private */
    this._rendered = false;

    // Initialized in setupListeners after render
    /** @type {CompletionMenu|null} @private */
    this._completions = null;

    // Stored promise from the last send's mention and dropped-file reads (used by tests)
    /** @type {Promise<any>|null} */
    this._lastMentionPromise = null;

    /**
     * Whether the device is touch-first (COARSE_POINTER_QUERY) — the environment the
     * touch-composer decision reads (see _isTouchComposer). A dependency rather
     * than a direct matchMedia call so a host that cannot drive the media query
     * (the headless test page) can supply the answer.
     * @type {() => boolean}
     */
    this.isCoarsePointer = () => window.matchMedia?.(COARSE_POINTER_QUERY).matches === true;

    /** @type {boolean} @private */
    this._cacheImpactWarning = false;

    /**
     * Stops following the thread's strategy for the hidden-controls mark.
     * @type {(() => void)|null}
     * @private
     */
    this._unfollowChromeHide = null;

    /**
     * The logical thread (`conversationId::threadItemId`) that
     * {@link _unfollowChromeHide} follows.
     * @type {string|null}
     * @private
     */
    this._chromeHideKey = null;
  }

  connectedCallback() {
    if (!this._rendered) {
      this._rendered = true;
      this.render();
    } else {
      // A move or a put-back: the DOM is intact, but the disconnect released
      // its listeners, the token mirror and the metadata observer.
      this.setupListeners();
      this._syncPasteMirror();
      if (this._conversation) this.setConversation(this._conversation);
      // The disconnect let go of a rewrite in flight; take it up again.
      attachEnrich(this);
    }
    this._syncChromeHide();
    this._bindHostListeners();
    bindComposerNotes(this);
    // Take an unclaimed keyboard on arrival — except in a sub-thread column,
    // whose box gets focus only through conversation-tab's Rule 15. That rule
    // stands down while the arrow keys are walking the item list, which is
    // precisely when focus sits on <body>; a thread column created by ↑/↓
    // landing on a thread tile would otherwise pull the keyboard out of the list.
    if (document.activeElement === document.body
      && !this.closest('.thread-column')
      && !isTabListFocused()) {
      this.querySelector('textarea')?.focus();
    }
  }

  disconnectedCallback() {
    // The host-level listeners and the pointer-type watch.
    super.disconnectedCallback();
    this._releaseRenderBindings();
    unbindComposerNotes(this);
    // Drop a queued height measurement: it would resolve against a detached box
    // and measure nothing.
    this._cancelScheduledAutoResize();
    // Tear down an open commands menu, history, skill picker and delay picker
    // (surface, scrim, observer, dismissal) through their close paths, which
    // also clear the open state — state left set would make the first tap after
    // a reattach close a popup that is not there.
    this._commandsPopup.close();
    this._historyPopup.close();
    this._skillPopup.close();
    this._schedulePopup.close();
    // The completion menu is portaled to <body> too.
    this._completions?.close();
    if (this._conversationMetadataObserver && this._conversation) {
      this._conversation.unobserveMetadata(this._conversationMetadataObserver);
      this._conversationMetadataObserver = null;
    }
    this._stopChromeHide();
    // A rewrite in flight carries on without the box, into its thread's draft
    // (a tab switch parks the tab and throws its boxes away).
    detachEnrich(this);
    // Tear down the token mirror — critically, this detaches the document-level
    // selectionchange listener so a removed box leaves no dangling handler.
    teardownPasteMirror(this);
    // Release any object URLs held by in-flight upload previews.
    for (const a of this._pendingAttachments) {
      if (a._previewURL) URL.revokeObjectURL(a._previewURL);
    }
  }

  /**
   * Bind the listeners the rendered box needs, releasing any an earlier call
   * bound — render() defers this a frame, and a caller may also run it
   * directly. The host-level listeners are not here: they live as long as the
   * connection, in _bindHostListeners.
   */
  setupListeners() {
    const textarea = /** @type {HTMLTextAreaElement} */ (this.querySelector('textarea'));
    if (!textarea) return;
    this._releaseRenderBindings();

    this._bindCompletions(textarea);
    this._bindAutoResize(textarea);
    this._bindFocusRetention(textarea);
    this._bindControlButtons();
    this._bindPaste(textarea);
    this._bindTextEditing(textarea);
    this._bindTokenPills(textarea);

    // Render any chips that survived a re-render.
    renderAttachmentChips(this);
    // Seed the Send and clock buttons' empty/disabled state from any restored
    // draft.
    this._updateSendButtonState();
  }

  /**
   * Add a listener to a rendered child, released by the next setupListeners or
   * the disconnect.
   * @param {EventTarget} target
   * @param {string} type
   * @param {(e: any) => void} handler
   * @param {boolean|AddEventListenerOptions} [options]
   * @private
   */
  _listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this._renderBindings.push(() => target.removeEventListener(type, handler, options));
  }

  /** @private */
  _releaseRenderBindings() {
    while (this._renderBindings.length) this._renderBindings.pop()?.();
  }

  /**
   * The listeners on the host itself, which outlive every re-render of its
   * children and so are bound once per connection rather than per
   * setupListeners: a second set would stage every dropped file twice.
   * @private
   */
  _bindHostListeners() {
    // Drag-and-drop files anywhere onto the composer. The listeners live on the
    // host element (`this`) so the whole component is a drop zone — including
    // the padding around the bubble — not just the inner bubble. The drag-over
    // highlight stays on the bubble for visual feedback, looked up per event
    // because a re-render replaces it. The surrounding column is a drop zone
    // too and hands its drops here (see conversation-area's
    // _dropTargetComposer), so this path serves a drop that landed on the box
    // itself.
    installFileDropGuard();
    const bubble = () => this.querySelector('composer-box-wrapper');
    this.on(this, 'dragover', (e) => {
      if (!isFileDrag(/** @type {DragEvent} */ (e).dataTransfer)) return;
      e.preventDefault();
      markFileDropAccepted(e);
      bubble()?.classList.add('drag-over');
    });
    this.on(this, 'dragleave', (e) => {
      // Only clear when the pointer actually leaves the host, not when it
      // crosses between the host's children (which also fire dragleave).
      if (e.target === this) bubble()?.classList.remove('drag-over');
    });
    this.on(this, 'drop', (e) => {
      bubble()?.classList.remove('drag-over');
      if (this.acceptDroppedFiles(/** @type {DragEvent} */ (e).dataTransfer)) e.preventDefault();
    });

    // Context-cache warning — the round alert just before Send. The strategy
    // selector owns detection and fires a bubbling event when its classification
    // flips; mirror that onto the button's visibility.
    this.on(this, CONTEXT_CACHE_IMPACT_CHANGED, (e) => {
      this._cacheImpactWarning = !!(/** @type {CustomEvent} */ (e).detail?.busts);
      this._updateCacheWarningButton();
    });

    this._watchPointerType();
  }

  /**
   * Slash-command completions take precedence at the very start of a message;
   * `@` file mentions apply everywhere else. Both share the one caret-anchored
   * CompletionMenu, which activates the first provider whose trigger matches.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindCompletions(textarea) {
    this._completions?.close();
    this._completions = new CompletionMenu({
      textarea,
      getWrapper: () => this.querySelector('composer-box-wrapper'),
      onResize: () => this.autoResize(textarea),
      // An argument-less slash command runs on the Enter/click that accepts it,
      // so accepting it submits the composer directly instead of leaving the
      // user to press Enter a second time.
      onSubmit: () => this.sendMessage(),
      // `$name` skill mentions resolve against THIS thread's frozen snapshot,
      // and `@` mentions list THIS conversation's working tree — both evaluated
      // lazily per fetch so a later thread swap or a first-send binding is
      // picked up.
      providers: [
        slashCommandProvider,
        createFileMentionProvider(() => this._messageThread?.conversation?.workingWorkspaceId ?? ''),
        createSkillMentionProvider(() => getThreadSkillSnapshot(this._messageThread)),
      ],
    });
  }

  /**
   * Re-run autoResize whenever the textarea's width changes (e.g. column
   * drag-resize reflowing multi-line text to a different line count).
   * Two guards keep this from emitting "ResizeObserver loop completed with
   * undelivered notifications": (1) act on width only, since autoResize
   * mutates height and reacting to that would feed back into the observer;
   * (2) defer the height write to the next frame — _scheduleAutoResize, whose
   * deferral this depends on — so it lands outside the observer's own
   * delivery cycle rather than mutating layout mid-delivery.
   *
   * The column's height is watched too, since the cap is a share of it: a
   * phone keyboard opening or closing resizes the column (utils/viewport-fit).
   * The column's height does not follow the box's, so this cannot feed back.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindAutoResize(textarea) {
    /** @type {number|null|undefined} */
    let lastWidth = null;
    const resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width === lastWidth) return;
      lastWidth = width;
      this._scheduleAutoResize(textarea);
    });
    resizeObserver.observe(textarea);
    this._renderBindings.push(() => resizeObserver.disconnect());

    const column = this.parentElement;
    if (column) {
      /** @type {number|null|undefined} */
      let lastHeight = null;
      const columnObserver = new ResizeObserver((entries) => {
        const height = entries[0]?.contentRect.height;
        if (height === lastHeight) return;
        lastHeight = height;
        this._scheduleAutoResize(textarea);
      });
      columnObserver.observe(column);
      this._renderBindings.push(() => columnObserver.disconnect());
    }
  }

  /**
   * Keep keyboard focus where the pointer type wants it while the controls
   * around the textarea are used.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindFocusRetention(textarea) {
    // A click anywhere in the bubble that is not on a control focuses the
    // textarea — the controls row's empty space included, between and beside
    // its buttons, which is as much the box as the padding round the text.
    // Clicks on a control button are skipped: they must not programmatically
    // focus the textarea, because on mobile that pops the onscreen keyboard
    // just from opening a popup. On desktop the caret already stays in the
    // textarea via the mousedown preventDefault below, so skipping here changes
    // nothing there — focus still "remains" on the composer. Inputs are skipped
    // for the same reason: the paperclip opens the hidden file input with a
    // click that bubbles through here.
    const wrapper = this.querySelector('composer-box-wrapper');
    if (wrapper) {
      this._listen(wrapper, 'click', (e) => {
        const target = /** @type {Element|null} */ (e.target);
        if (target && target.closest('button, input, .input-ctrl-btn')) return;
        textarea.focus();
      });
    }

    // Toggling a control button (commands, strategy, model, permissions) on a
    // DESKTOP must not pull keyboard focus off the textarea: the browser focuses
    // a <button> on mousedown, so suppressing that default keeps the caret in
    // the textarea (there is no focus to "restore" because it never left).
    //
    // On TOUCH we want the opposite: opening a popup should let the textarea
    // blur so the onscreen keyboard dismisses instead of being held up. So the
    // focus-retention is gated on the pointer type of this interaction —
    // preventDefault for a real mouse, leave the default (blur) for touch/pen.
    // pointerdown fires before the compat mousedown for both, so it records the
    // type in time. click still fires either way, so the buttons' own toggle
    // handlers are unaffected. Capture phase so it runs regardless of any inner
    // stopPropagation. The menu surfaces are detached to <body>, outside
    // input-controls, so their own focusable inputs (e.g. the permission path
    // editor) are untouched by this.
    //
    // The expand button keeps focus for every pointer: it opens no popup, and
    // resizing the box is something done mid-edit, keyboard up. A mouse press
    // on the row's empty space keeps it too: the default would blur the
    // textarea onto nothing, and the click that follows hands focus back to it
    // (above), so without this the caret would blink out and back.
    const inputControls = this.querySelector('input-controls');
    if (inputControls) {
      let lastPointerType = 'mouse';
      this._listen(inputControls, 'pointerdown', (e) => {
        lastPointerType = /** @type {PointerEvent} */ (e).pointerType || 'mouse';
      }, true);
      this._listen(inputControls, 'mousedown', (e) => {
        const target = /** @type {Element|null} */ (e.target);
        if (!target) return;
        if (target.closest('.expand-input-btn') || lastPointerType === 'mouse') {
          e.preventDefault();
        }
      }, true);
    }
  }

  /**
   * The buttons in the controls row. Each click stays with its button, so it
   * never reaches the wrapper's click-to-focus.
   * @private
   */
  _bindControlButtons() {
    /**
     * @param {string} selector
     * @param {() => void} action
     * @param {{preventDefault?: boolean}} [opts]
     */
    const onClick = (selector, action, { preventDefault = true } = {}) => {
      const button = this.querySelector(selector);
      if (!button) return;
      this._listen(button, 'click', (e) => {
        if (preventDefault) e.preventDefault();
        e.stopPropagation();
        action();
      });
    };

    onClick('#commands-button', () => this._commandsPopup.toggle(), { preventDefault: false });

    // The prompt history: what ArrowUp walks, as a list to search and pick from.
    onClick('#history-button', () => this._historyPopup.toggle(), { preventDefault: false });

    // Skill picker button: a mouse-first alternative to typing `$`, mirroring the
    // commands (`/`) button. It opens a menu of this thread's skills and inserts
    // NOTHING on open or dismissal — only SELECTING a skill splices `$name ` into
    // the composer, which then flows through the identical send-time activation
    // path.
    onClick('#skill-button', () => this._skillPopup.toggle(), { preventDefault: false });

    // The file picker. It takes any file and routes it exactly as a drop would
    // (acceptFiles): images through _handleFiles, which validates size /
    // capability and uploads to the asset store, and everything else through
    // _handleTextFiles as a text snapshot. A browser picker reads the CLIENT's
    // disk, which is the right machine whether or not the server is local.
    const fileInput = /** @type {HTMLInputElement|null} */ (this.querySelector('.attach-file-input'));
    if (fileInput) {
      onClick('#attach-button', () => fileInput.click());
      this._listen(fileInput, 'change', () => {
        this.acceptFiles(fileInput.files);
        // Reset so selecting the same file again re-fires change.
        fileInput.value = '';
      });
    }

    // New thread button - creates thread immediately
    onClick('.new-thread-btn', () => this._createThread());

    // Schedule-send ("send after a delay") button — opens the delay picker.
    onClick('.schedule-send-btn', () => this._schedulePopup.toggle());

    // Send button (always visible). Send-only — cancelling a running turn is
    // the footer Stop button's job, so this never morphs into a Stop control.
    onClick('#send-button', () => this.sendMessage());

    // Enrich: rewrite the draft, cancel a rewrite, or switch between the
    // rewrite and the original (composer-enrich.js).
    onClick('.composer-enrich-btn', () => activateEnrich(this));

    // Clicking (or tapping) the context-cache warning surfaces its explanation —
    // touch has no hover, so the native-title tooltip would otherwise never
    // appear there.
    const cacheWarnBtn = /** @type {HTMLElement|null} */ (this.querySelector('#context-cache-warning'));
    if (cacheWarnBtn) onClick('#context-cache-warning', () => tooltipManager.showFor(cacheWarnBtn));

    // Expand / shrink the box (shown once the text outgrows its cap).
    onClick('.expand-input-btn', () => this.setExpanded(!this.hasAttribute('expanded')));
  }

  /**
   * Paste image data (screenshot, copied image) — upload it and suppress the
   * default paste of those image items (avoids also pasting a filename) — and
   * collapse a large text paste into a placeholder token.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindPaste(textarea) {
    this._listen(textarea, 'paste', (e) => {
      /** @type {File[]} */
      const imageFiles = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        this._handleFiles(imageFiles);
        return;
      }
      // Large text paste → collapse into an inline placeholder token instead of
      // flooding the textarea. Runs after the image branch (images keep
      // priority) and only for a genuinely large payload; anything smaller falls
      // through to the browser's normal text paste, unchanged.
      let pastedText = '';
      try { pastedText = e.clipboardData?.getData('text/plain') || ''; } catch { /* restricted */ }
      if (pastedText && this._shouldCapturePaste(pastedText)) {
        e.preventDefault();
        this._capturePaste(pastedText);
        return;
      }
      // WebKit desktop (WebKitGTK/WKWebView, i.e. the Wails app) routinely leaves
      // the synchronous paste event without the image file, exposing it only
      // through the async Clipboard API. Fall back to that — but only in the
      // desktop window (no clipboard-read permission prompt there) and only for a
      // text-less paste, so ordinary text pastes never read the clipboard.
      if (!isDesktopWindow()) return;
      let hasText = false;
      try { hasText = !!e.clipboardData?.getData('text/plain'); } catch { /* restricted */ }
      if (!hasText) void this._pasteImagesFromAsyncClipboard();
    });
  }

  /**
   * Typing in the box: the keys it acts on, keeping the size, the draft, the
   * Send button and the completion menu in step with the text, and committing
   * the draft when focus leaves.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindTextEditing(textarea) {
    this._listen(textarea, 'keydown', (e) => this._onTextareaKeydown(e, textarea));

    this._listen(textarea, 'input', (e) => {
      // Token reconciler: reject any edit that damaged a placeholder's interior
      // (revert to the last good value) and strip orphaned delimiters, BEFORE
      // anything else reads the value. Reachable only by paths that dodge the
      // caret/selection interceptors (autocorrect/spell replace, dictation,
      // drag-drop, exotic IME) — the caret can otherwise never rest in a token.
      // The inputType tells it an undo/redo apart from a fresh edit.
      this._reconcileTokens(textarea, /** @type {InputEvent} */ (e).inputType);
      this._scheduleAutoResize(textarea);
      this._updateSendButtonState();
      // A user's edit takes down the note the last rewrite left.
      onEnrichInput(this);
      // Debounced draft save for page reload restoration
      this._scheduleDraftSave(textarea.value);
      // @ file completions
      this._completions?.handleInput();
      // Rebuild/teardown the token mirror to match the current text.
      this._syncPasteMirror();
    });
    // Paste in WKWebView updates value after the input event fires, so
    // re-run detection on the next tick to read the final pasted value.
    this._listen(textarea, 'paste', () => setTimeout(() => this._completions?.handleInput(), 0));

    // Losing focus dismisses the completion menu. It is non-modal with no
    // outside-click handling — typing in the textarea is what drives it — so
    // without this a click away from the textarea would strand an open menu
    // with no path to dismiss it. Menu items accept on pointerdown +
    // preventDefault, which keeps focus in the textarea, so an accept never
    // reaches here; only a genuine focus change does.
    // Losing focus also commits the draft. The debounce exists to keep
    // keystrokes from thrashing the Yjs doc, and the user has demonstrably
    // stopped typing — waiting out the remaining delay only widens the window
    // where the text lives nowhere but this textarea, which is what a crash or
    // a force-quit takes with it.
    this._listen(textarea, 'blur', () => {
      this._completions?.close();
      this.flushDraft();
    });
  }

  /**
   * @param {KeyboardEvent} e
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _onTextareaKeydown(e, textarea) {
    // A key the input method is using (Enter commits a Japanese/Chinese/Korean
    // composition, the arrows pick a candidate, Escape cancels it) is the input
    // method's alone: none of it may send, navigate a menu or stop the turn.
    // WebKit delivers the committing Enter after compositionend, so isComposing
    // is already false there and only keyCode 229 gives it away.
    if (e.isComposing || e.keyCode === 229) return;

    // Completion menu (@ mentions / slash commands) owns navigation keys while
    // open — it consumes Arrow/Enter/Tab/Escape as needed and reports back.
    if (this._completions?.handleKeydown(e)) return;

    // Paste-placeholder atomicity: a token is many characters but acts like a
    // single object under Backspace/Delete/Arrow. A fast no-op when the box
    // holds no tokens.
    if (this._handleTokenKeydown(e, textarea)) return;

    // Escape during a rewrite stops the rewrite, and nothing else.
    if (e.key === 'Escape' && cancelEnrich(this)) {
      e.preventDefault();
      return;
    }

    // Whether a plain Enter sends is the user's choice; Shift+Enter never sends,
    // ⌘/Ctrl+Enter always does and Alt+Enter always inserts a newline. On a
    // touch composer Enter is the onscreen keyboard's return key, so it inserts
    // a newline and the Send button is the send affordance instead. The whole
    // rule: enterKeyAction.
    const enterAction = enterKeyAction(e, { touch: e.key === 'Enter' && this._isTouchComposer() });
    if (enterAction === 'send') {
      e.preventDefault();
      this.sendMessage();
      return;
    }

    if (enterAction === 'newline') {
      e.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const value = textarea.value;
      textarea.value = value.substring(0, start) + '\n' + value.substring(end);
      textarea.selectionStart = textarea.selectionEnd = start + 1;
      this.autoResize(textarea);
      // Direct value writes don't fire input; keep the token mirror and the
      // reconciler's known-good base in step so a later edit isn't misjudged.
      this._syncPasteMirror();
      this._pasteLastValue = textarea.value;
      this._pasteLastCaret = textarea.selectionStart;
      return;
    }

    // Escape to stop the turn or clear the input
    if (e.key === 'Escape') {
      // A popup/modal open over the input owns Escape — it dismisses
      // itself via its own handler / popup-manager. Don't let the key
      // leak through to cancel a running turn or clear the input.
      if (isAnyPopupOpen()) {
        return;
      }

      e.preventDefault();

      // What Escape MEANS on a running/idle conversation is the user's choice
      // (Settings ▸ Keyboard shortcuts ▸ Escape key), so the whole decision —
      // stop, pause, two-step, clear — lives in escape-behaviour.js and is
      // shared with the conversation-area Escape. All this box contributes is
      // the vantage: a sub-thread box (threadItemId set) interrupts that
      // thread without closing it; the root box (null) stops everything.
      handleEscapeKey(e, {
        focusedThreadId: this.threadItemId ?? null,
        getComposer: () => this,
      });
      return;
    }

    // ArrowUp/Down: navigate history, but only when cursor is stuck at
    // the top/bottom. Let the browser move the cursor first, then check
    // in the next task whether it actually moved. No event marks that: a caret
    // move fires no input/beforeinput, and selectionchange fires only when the
    // caret DID move — never in the stuck case this is looking for. The
    // browser applies the key's default action straight after this dispatch,
    // so the next task is ordered after it, not timed against it. Any modifier (Shift for
    // selection, Alt/Ctrl/Meta for word/line jumps) means the user is
    // navigating/selecting text, so leave the keypress alone.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown')
              && (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey)) {
      return;
    }

    if (e.key === 'ArrowUp') {
      const prevStart = textarea.selectionStart;
      const prevEnd = textarea.selectionEnd;
      setTimeout(() => this._navigateHistoryUp(textarea, prevStart, prevEnd), 0);
      return;
    }

    if (e.key === 'ArrowDown') {
      const prevStart = textarea.selectionStart;
      const prevEnd = textarea.selectionEnd;
      setTimeout(() => this._navigateHistoryDown(textarea, prevStart, prevEnd), 0);
      return;
    }
  }

  /**
   * The placeholder-token pills: IME safety, click-to-expand, the hover cursor,
   * expanded clipboard text, and keeping the mirror's scroll aligned.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _bindTokenPills(textarea) {
    // IME safety: caret-snapping and the token reconciler stand down while a
    // composition is in flight (they would fight the input method).
    this._listen(textarea, 'compositionstart', () => { this._pasteComposing = true; });
    this._listen(textarea, 'compositionend', () => {
      this._pasteComposing = false;
      this._reconcileTokens(textarea);
      this._syncPasteMirror();
    });

    // Click on a token pill expands it back to its full content (undoable). The
    // hit-test is against the mirror's rendered pill geometry, not the caret,
    // because a click that lands inside a token is snapped to a boundary before
    // this fires — so a caret-based test would never see the interior.
    this._listen(textarea, 'click', (e) => {
      if (this._pasteBlobs.size === 0 || !this._pasteMirror) return;
      const hit = tokenAtPoint(this, e.clientX, e.clientY);
      if (hit) expandTokenWithFeedback(this, textarea, hit.token, hit.span);
    });

    // Show a pointer cursor while hovering a pill. The transparent textarea sits
    // above the (pointer-events:none) mirror, so its own cursor must be swapped;
    // only meaningful while a mirror exists.
    this._listen(textarea, 'mousemove', (e) => {
      if (this._pasteBlobs.size === 0 || !this._pasteMirror) {
        if (textarea.style.cursor) textarea.style.cursor = '';
        return;
      }
      const want = tokenAtPoint(this, e.clientX, e.clientY) ? 'pointer' : '';
      if (textarea.style.cursor !== want) textarea.style.cursor = want;
    });

    // Copy/cut of a selection that contains any token writes the EXPANDED text
    // to the clipboard — the sentinel characters never leave the composer.
    this._listen(textarea, 'copy', (e) => this._onClipboardCopyCut(e, textarea, false));
    this._listen(textarea, 'cut', (e) => this._onClipboardCopyCut(e, textarea, true));

    // Keep the mirror's scroll aligned with the textarea's.
    this._listen(textarea, 'scroll', () => {
      if (this._pasteMirror) this._pasteMirror.scrollTop = textarea.scrollTop;
    });
  }

  /**
   * Whether the composer currently holds nothing sendable — no non-whitespace
   * text, no staged attachments or dropped text files, and no notes on code
   * waiting on its thread. This is the single
   * definition of "empty" shared by the Send button (which can't send an empty
   * message), the schedule button (which mustn't arm a delayed send that would
   * silently fire nothing), and the "is the user mid-message?" test that decides
   * whether a conversation may pull the user to another tab.
   * @returns {boolean} True when there is nothing sendable.
   */
  isEmpty() {
    const textarea = this.querySelector('textarea');
    const hasText = !!(textarea && textarea.value.trim());
    const hasAttachments = this._resolvedAttachments().length > 0 || this._pendingTextFiles.length > 0;
    return !hasText && !hasAttachments && pendingNotes(this).length === 0;
  }

  /**
   * Refresh both empty-sensitive controls from the current composer contents:
   * the `.is-empty` class on the Send button (so a whitespace-only message
   * can't be sent) and the schedule button's disabled state (so a delayed send
   * can't be armed on an empty box). Cheap;
   * called from the textarea input handler, after programmatic text changes,
   * and on every attachment mutation.
   * @private
   */
  _updateSendButtonState() {
    const empty = this.isEmpty();
    const sendBtn = this.querySelector('#send-button');
    if (sendBtn) {
      sendBtn.classList.toggle('is-empty', empty);
      const title = t('Send message');
      sendBtn.setAttribute('title', title);
      sendBtn.setAttribute('aria-label', title);
    }
    this._updateNewThreadControls();
    // Every change of text comes through here, typed or set: Enrich's offer to
    // switch versions holds only while the box shows one of them.
    syncEnrichToText(this);
    // The schedule button follows the same empty rule; updateScheduleButton
    // re-reads emptiness itself, so just re-render it.
    updateScheduleButton(this);
  }

  _updateNewThreadControls() {
    const busy = this._conversation?.isTurnActive() === true;
    const button = /** @type {HTMLButtonElement|null} */ (this.querySelector('.new-thread-btn'));
    if (button) {
      button.disabled = busy;
      button.title = busy
        ? t('Wait for the current turn to finish before creating a new thread')
        : t('Create a new sub-thread');
    }
    this.querySelectorAll('[data-command="thread"]').forEach((row) => {
      row.classList.toggle('disabled', busy);
      row.setAttribute('aria-disabled', String(busy));
    });
  }

  /**
   * Which placeholder bucket this composer's thread is in — see
   * utils/composer-placeholders. The order of the tests is the priority: how
   * the last turn ENDED outranks anything about the thread as a whole, because
   * it is the more recent and more actionable fact.
   *
   * How the trailing turn ended is read from the items themselves — see
   * trailingTurnOutcome for where that turn begins.
   * @returns {string} A key of COMPOSER_PLACEHOLDERS
   * @private
   */
  _derivePlaceholderState() {
    const thread = this._messageThread;
    const items = thread ? thread.items : [];

    // A new conversation is not an empty one: it is seeded with standing
    // context items (agents files, project memory, the system prompt) before
    // anyone has said anything, so the raw item count is never zero. Only
    // conversation HISTORY counts as something having happened here — and it is
    // the same count that decides whether the thread is long, so both lines
    // speak about the same thing.
    let historyCount = 0;
    for (const item of items) {
      if (isConversationalItemType(item?.get?.('type'))) historyCount++;
    }
    if (!historyCount) return 'fresh';

    const status = this._conversation?.processingState?.status;
    if (status === 'validation-error') return 'error';

    const outcome = trailingTurnOutcome(items);
    if (outcome) return outcome;

    const lastActivityAt = thread ? thread.lastActivityAt : 0;
    if (lastActivityAt && Date.now() - lastActivityAt > COMPOSER_IDLE_MS) return 'idle';
    if (historyCount >= COMPOSER_LONG_THREAD_ITEMS) return 'long';
    return 'ready';
  }

  /**
   * Re-derive the placeholder, picking a fresh line only when the state has
   * actually moved.
   * @private
   */
  _updatePlaceholder() {
    const textarea = this.querySelector('textarea');
    if (!textarea) return;
    const state = this._derivePlaceholderState();
    if (state === this._placeholderState && textarea.placeholder) return;
    this._placeholderState = state;
    textarea.placeholder = pickComposerPlaceholder(state);
  }

  /**
   * Show or hide the cache caution beside Send. It speaks only about the send
   * the user has not made yet: the transcript no longer matches what was last
   * cached, so the next message re-reads a large slice at full price. A miss
   * that has ALREADY happened is a different statement about a different moment,
   * and is recorded as a notice item in the transcript instead.
   * @private
   */
  _updateCacheWarningButton() {
    const btn = this.querySelector('#context-cache-warning');
    if (!btn) return;
    btn.toggleAttribute('hidden', !this._cacheImpactWarning);
  }

  /**
   * Whether this composer should behave as a touch composer: Enter inserts a
   * newline (the onscreen keyboard's return key), so Send is the only way to
   * send, and the controls take finger-sized targets. Gated on a coarse pointer
   * with nothing attached that can hover, so a touchscreen laptop with a
   * trackpad stays a desktop. This is
   * the single source of that decision — _applyTouchLayout turns it into
   * the `touch-composer` class the CSS layout selects on — so the key
   * behaviour and the layout cannot disagree. A narrow DESKTOP window (fine
   * pointer) keeps Enter-to-send.
   *
   * The pointer comes from `isCoarsePointer`.
   * @returns {boolean} True when the composer should treat Enter as newline.
   * @private
   */
  _isTouchComposer() {
    return this.isCoarsePointer();
  }

  /**
   * Follow the pointer type for as long as this box is mounted, so a device
   * that changes it mid-session — an iPad gaining a trackpad, a convertible
   * folding back into a tablet — switches layout to match. The touch layout
   * hangs off a class rather than the media query, so without this the class
   * would keep describing the pointer the box was mounted with.
   * @private
   */
  _watchPointerType() {
    if (typeof window.matchMedia !== 'function') return;
    this.on(window.matchMedia(COARSE_POINTER_QUERY), 'change', () => this._applyTouchLayout());
  }

  /**
   * Write the `touch-composer` class the CSS touch layout selects on, from
   * _isTouchComposer(). Touch has the desktop's layout — every tool on the row
   * in the bubble, every setting on the status line under it — and the CSS only
   * enlarges the tap targets; narrowness, touch or not, is met by each control's
   * compact form (composer.css).
   * @private
   */
  _applyTouchLayout() {
    this.classList.toggle('touch-composer', this._isTouchComposer());
  }

  /**
   * The persistable subset of the staged attachments: fully-uploaded refs only
   * (a resolved AssetRef has an id and is not mid-upload), stripped of the
   * UI-only preview/uploading fields. This is exactly what both a send and a
   * draft-save carry — a mid-upload placeholder has no asset to reference yet.
   * @returns {import('../utils/attachments.js').AssetRef[]} The uploaded refs (no placeholders).
   * @private
   */
  _resolvedAttachments() {
    return this._pendingAttachments
      .filter((a) => a.id && !a._uploading)
      .map(({ id, mime, filename, bytes, width, height }) => ({ id, mime, filename, bytes, width, height }));
  }

  /**
   * Persist the full draft — text, staged image attachments, AND dropped text
   * files — to the thread model as one record. Called from every site that
   * mutates any part (text input, attachment add/remove/restore, text-file
   * drop/remove) so they can never drift: a quit/restart restores the whole
   * draft or nothing. Attachment/text-file changes call this immediately; text
   * changes go through the debounce below.
   * @param {string} [text] - Text to persist; defaults to the live textarea value.
   * @private
   */
  _persistDraft(text) {
    if (!this._messageThread) return;
    const value = (text !== undefined) ? text : this.getText();
    this._syncedDraftText = value;
    /** @type {import('../utils/attachments.js').DroppedFileEntry[]} */
    const textFiles = [];
    for (const entry of this._pendingTextFiles) {
      // A drop still uploading is not persisted: a reload cannot resume it.
      if (entry._uploading) continue;
      if (isStoredDrop(entry)) {
        textFiles.push(plainStoredDrop(entry));
        continue;
      }
      const { filename, content, bytes, extracted } = entry;
      textFiles.push(extracted ? { filename, content, bytes, extracted } : { filename, content, bytes });
    }
    this._messageThread.draft = {
      text: value,
      attachments: this._resolvedAttachments(),
      textFiles,
      // The append-only paste-blob table, so an inline placeholder survives a
      // reload / thread switch / remote client and resolves at send time.
      pasteBlobs: Array.from(this._pasteBlobs, ([id, b]) => ({ id, content: b.content, bytes: b.bytes }))
    };
  }

  /**
   * Immediately persist the live textarea value, bypassing the debounce. Used by
   * page/native-window teardown, where the debounced timer may not get another
   * turn before the webview is destroyed, and by parking a tab and losing focus.
   *
   * Nothing is written when no save is pending and the text is what this box
   * last read from or wrote to the draft: the draft already says it, and
   * another box bound to the same thread may have written since.
   *
   * Returns the conversation id when there were unsaved keystrokes — a debounce
   * was pending, so this call is what rescued them — and null otherwise. Quit
   * teardown uses that to force a synchronous disk write for exactly the
   * conversations that need one. Attachment and text-file changes persist
   * immediately when they happen, so they never arm the timer and never appear
   * here.
   * @returns {string|null} The rescued conversation's id, or null if there was
   *   nothing pending to rescue.
   */
  flushDraft() {
    const pendingSave = this._draftSaveTimeoutId;
    if (pendingSave !== null) {
      clearTimeout(pendingSave);
      this._draftSaveTimeoutId = null;
    }
    if (pendingSave === null && this.getText() === this._syncedDraftText) return null;
    this._persistDraft();
    return pendingSave !== null ? (this._messageThread?.conversationId ?? null) : null;
  }

  /**
   * Whether keystrokes are still waiting out the draft-save debounce — the user
   * typed within the last moment and the text is not yet in the draft.
   * @returns {boolean} True while a draft save is pending.
   */
  hasUnsavedDraft() {
    return this._draftSaveTimeoutId !== null;
  }

  /**
   * Schedule a debounced save of the draft (text + attachments). Debounced so
   * keystrokes don't thrash the Yjs doc; attachment add/remove persist
   * immediately via _persistDraft (a discrete, infrequent event).
   * @param {string} text - Current textarea value
   * @private
   */
  _scheduleDraftSave(text) {
    // Clear any existing timeout
    if (this._draftSaveTimeoutId !== null) {
      clearTimeout(this._draftSaveTimeoutId);
    }
    // Schedule save after debounce delay
    this._draftSaveTimeoutId = setTimeout(() => {
      this._draftSaveTimeoutId = null;
      this._persistDraft(text);
    }, DRAFT_SAVE_DEBOUNCE_MS);
  }

  /**
   * Set the textarea text and auto-resize
   * @param {string} text
   */
  setText(text) {
    const textarea = this.querySelector('textarea');
    if (!textarea) return;
    // Assigning `.value` — even the same string — resets the browser's native
    // undo stack. Skip the write when the value is unchanged so a preceding
    // undoable clear (e.g. New Thread moving the draft out via
    // _clearMovedTextUndoable, then clearInput() calling setText('')) stays
    // recoverable with Ctrl/Cmd+Z instead of being wiped by the empty re-set.
    if (textarea.value !== text) textarea.value = text;
    this.autoResize(textarea);
    this._updateSendButtonState();
    // Programmatic sets (history nav, restored/moved drafts) may carry raw
    // tokens; the blob table lives on the box, so refresh the mirror to match.
    this._syncPasteMirror();
    // Re-baseline the reconciler: a programmatic write is trusted, so it becomes
    // the new known-good value (never something to revert to a stale base).
    this._pasteLastValue = textarea.value;
    this._pasteLastCaret = textarea.selectionStart;
  }

  /**
   * Write a code reference into the box at the caret, on a line of its own,
   * keeping the draft around it and one undo away from it.
   * @param {import('../utils/code-selection.js').CodeSelection|object} reference - What to quote.
   * @returns {boolean} True when the text landed.
   */
  insertCodeReference(reference) {
    return insertCodeReferenceInto(this, reference);
  }

  /**
   * Clear the textarea as an UNDOABLE edit — Ctrl/Cmd+Z restores the text — so a
   * mis-pressed Escape doesn't silently lose a drafted prompt. Assigning
   * `textarea.value = ''` wipes the browser's native undo stack; going through
   * `execCommand` on a full selection keeps the clear on that stack instead.
   * The draft is saved to history first (retrievable with ArrowUp) as a second
   * safety net. Focuses + selects the textarea because execCommand edits target
   * the focused selection, which also makes this work when the box wasn't
   * focused (e.g. Escape from an empty conversation).
   * @returns {boolean} True if there was text to clear
   */
  clearTextUndoable() {
    const textarea = this.querySelector('textarea');
    if (!textarea) return false;
    if (textarea.value === '') return false;

    // Save the draft to history before clearing so ArrowUp can retrieve it.
    this._saveDraftToHistory();

    textarea.focus();
    textarea.select();
    // Clearing the box is the REQUIRED outcome; keeping it on the native undo
    // stack (Ctrl/Cmd+Z restores the draft) is the nice-to-have. So attempt the
    // undoable delete, then unconditionally force-empty if anything survived —
    // never trust execCommand's return value. `delete` on the full selection is
    // the undoable primitive; `insertText('', '')` is NOT usable here (on WebKit
    // — the desktop app — an empty insert is a no-op that still returns true, so
    // the box would silently never clear).
    document.execCommand('delete', false);
    if (textarea.value !== '') {
      textarea.value = '';
    }

    this.currentDraft = { content: '', attachments: [] };
    this.historyIndex = -1;
    this.autoResize(textarea);
    this._updateSendButtonState();
    this._scheduleDraftSave(textarea.value);
    // Cleared to empty: drop the mirror and re-baseline the reconciler (the
    // fallback value write above fires no input event of its own).
    this._syncPasteMirror();
    this._pasteLastValue = textarea.value;
    this._pasteLastCaret = textarea.selectionStart;
    return true;
  }

  /**
   * Clear the textarea as an UNDOABLE edit WITHOUT disturbing focus — used by the
   * New Thread flow, which moves this box's text into a freshly opened thread and
   * needs that new thread's box (not this one) to end up with the keyboard.
   *
   * Unlike {@link clearTextUndoable}, this deliberately does NOT call focus() or
   * select-then-refocus: it only acts when the textarea is ALREADY the active
   * element (execCommand requires a focused, selected target), and it never
   * blurs. So the focus state is left exactly as the caller found it and the
   * subsequent column rebuild's focus lands where it should. No-op (returning
   * false) when the box isn't focused or is empty — the normal clearInput() then
   * empties it non-undoably, which is an acceptable degradation for that case.
   * @returns {boolean} True if the text was cleared undoably in place.
   * @private
   */
  _clearMovedTextUndoable() {
    const textarea = /** @type {HTMLTextAreaElement|null} */ (this.querySelector('textarea'));
    if (!textarea || textarea.value === '') return false;
    if (document.activeElement !== textarea) return false;

    const savedStart = textarea.selectionStart;
    const savedEnd = textarea.selectionEnd;
    textarea.select();
    // `delete` keeps the clear on the native undo stack (Ctrl/Cmd+Z restores it).
    // Not `insertText('', '')`: an empty insert is a no-op that still returns true
    // on WebKit (so the box wouldn't actually clear) and corrupts Chromium's undo
    // stack. If the host rejects the editing command there is nothing we can do
    // undoably without a focus()-based fallback, so leave it to clearInput.
    const ok = document.execCommand('delete', false);
    if (!ok) {
      try { textarea.setSelectionRange(savedStart, savedEnd); } catch { /* non-fatal */ }
      return false;
    }

    this.currentDraft = { content: '', attachments: [] };
    this.historyIndex = -1;
    this.autoResize(textarea);
    this._updateSendButtonState();
    this._syncPasteMirror();
    this._pasteLastValue = textarea.value;
    this._pasteLastCaret = textarea.selectionStart;
    return true;
  }

  /**
   * Set the textarea to a supplied draft, focus it, and place the caret at the
   * end so the user can immediately continue typing. Used by suggested-reply and
   * starter-prompt chips, user-defined slash commands in 'draft' run mode (via
   * the setDraft command side effect), and the rewind/branch restore.
   *
   * Whatever the box held is never lost to this: it goes to history first
   * (ArrowUp or the history popup brings it back), and the replacement is one
   * native edit, so ⌘Z restores it in place. A plain `textarea.value` write
   * would wipe the undo stack, and with it the user's only way back.
   * @param {string} text
   */
  setDraft(text) {
    const textarea = this.querySelector('textarea');
    if (!textarea) return;
    if (textarea.value !== text) {
      this._saveDraftToHistory();
      textarea.focus();
      replaceValueUndoably(this, textarea, text);
    }
    // The value already matches, so this writes nothing (keeping the undo
    // stack) and only settles the size, Send button, mirror and reconciler.
    this.setText(text);
    textarea.focus();
    const end = textarea.value.length;
    try {
      textarea.setSelectionRange(end, end);
    } catch {
      // setSelectionRange throws on some input types — non-fatal.
    }
  }

  /**
   * Open the slash-command menu, as typing "/" into an empty box does. A draft
   * already in the box is left alone — the menu is offered, never forced.
   * @returns {void}
   */
  openCommandMenu() {
    const textarea = this.querySelector('textarea');
    if (!textarea || textarea.value.trim() !== '') {
      textarea?.focus();
      return;
    }
    this.setDraft('/');
    this._completions?.handleInput();
  }

  /**
   * Put a stored user message back into the box as the live draft: its text AND
   * its staged image attachments, since a message is one unit. Used by the
   * rewind and branch flows, which delete a message and hand it back for
   * editing and re-sending.
   *
   * Whatever was already typed goes to history first, so overwriting a draft
   * never loses it (ArrowUp retrieves it). The attachment set is replaced
   * wholesale rather than merged — restoring a message with no images clears
   * any that were staged — which is also what persists the restored draft.
   * @param {{content?: string, attachments?: Array<import('../utils/attachments.js').AssetRef>}} message - The message to restore.
   */
  restoreMessage({ content = '', attachments = [] } = {}) {
    this.setDraft(content);
    this.setPendingAttachments(attachments);
  }

  /**
   * Save whatever is currently in the box to the shared message history, so an
   * ArrowUp or the history popup brings it back after the box is cleared or
   * overwritten. The entry is the whole message: the text with any paste
   * placeholders expanded (as a send stores it — a placeholder's blob does not
   * outlive this draft) and the uploaded images. No-op on a box with no text,
   * or before a session is wired up.
   * @private
   */
  _saveDraftToHistory() {
    const trimmed = expandPasteTokens(this.getText(), this._pasteBlobs).trim();
    if (trimmed && this.session) {
      this.session.addMessageToHistory({ content: trimmed, attachments: this._resolvedAttachments() });
    }
  }

  /**
   * Put the message in the box — text and images — into history and empty the
   * box: ⌘S / Ctrl+S, for setting a prompt aside to come back to. The text is
   * cleared as an undoable edit, so ⌘Z brings it back; the images are taken
   * off the box, and the history entry keeps them. Does nothing to a box with
   * no text.
   * @returns {boolean} Whether there was a message to save.
   */
  saveAndClear() {
    if (!this.getText().trim()) return false;
    // Saves the whole message to history first, then clears the text undoably.
    if (!this.clearTextUndoable()) return false;
    this.setPendingAttachments([]);
    this._pulseHistoryButton();
    return true;
  }

  /**
   * Flash the history button, so a ⌘S shows where the prompt went. The class is
   * taken off when its animation ends, or after a fallback span for a window
   * that never runs it (reduced motion, a hidden window).
   * @private
   */
  _pulseHistoryButton() {
    const button = /** @type {HTMLElement|null} */ (this.querySelector('#history-button'));
    if (!button) return;
    button.classList.remove('is-pulsing');
    // Reading layout restarts the animation when a second save lands mid-pulse.
    void button.offsetWidth;
    button.classList.add('is-pulsing');
    const done = () => {
      clearTimeout(fallback);
      button.classList.remove('is-pulsing');
    };
    const fallback = setTimeout(done, HISTORY_PULSE_MS);
    button.addEventListener('animationend', done, { once: true });
  }

  /**
   * Get the current textarea text
   * @returns {string} Current text value
   */
  getText() {
    const textarea = this.querySelector('textarea');
    return textarea ? textarea.value : '';
  }

  /**
   * Auto-resize textarea to fit content.
   *
   * Resetting the height and then reading `scrollHeight` is a forced synchronous
   * layout: the read cannot be answered until every pending layout in the
   * document has been resolved, the whole transcript included. That is cheap
   * against a settled page and expensive against a streaming one, so the
   * per-keystroke path goes through _scheduleAutoResize instead of here.
   * @param {HTMLTextAreaElement} textarea
   */
  autoResize(textarea) {
    // This measurement supersedes any frame already queued for the same job.
    this._cancelScheduledAutoResize();
    // Expanded, the column decides the height (CSS) and the box scrolls.
    if (this.hasAttribute('expanded')) {
      textarea.style.height = '';
      textarea.style.overflowY = 'auto';
      this._updateExpandButton(true);
      return;
    }
    const cap = textareaHeightCap(this.parentElement?.clientHeight ?? 0);
    textarea.style.overflowY = 'hidden'; // Temporarily hide scrollbar for accurate measurement
    textarea.style.height = 'auto'; // Reset height to auto to get correct scrollHeight
    const newHeight = Math.min(textarea.scrollHeight, cap);
    textarea.style.height = newHeight + 'px';
    // Enable scrolling if the maximum height is reached
    const atCap = newHeight >= cap;
    textarea.style.overflowY = atCap ? 'auto' : 'hidden';
    this._updateExpandButton(atCap);
  }

  /**
   * Show the expand button while the text has outgrown the cap, or while the
   * box is expanded (it is then the way back), and label it for its state.
   * @param {boolean} show
   * @private
   */
  _updateExpandButton(show) {
    const button = /** @type {HTMLButtonElement|null} */ (this.querySelector('.expand-input-btn'));
    if (!button) return;
    const expanded = this.hasAttribute('expanded');
    button.hidden = !show;
    button.setAttribute('aria-pressed', String(expanded));
    const label = expanded ? t('Shrink the message box') : t('Expand the message box');
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  /**
   * Fill the column with the box, or return it to its capped height.
   * @param {boolean} expanded
   */
  setExpanded(expanded) {
    if (expanded === this.hasAttribute('expanded')) return;
    this.toggleAttribute('expanded', expanded);
    const textarea = this.querySelector('textarea');
    if (textarea) this.autoResize(textarea);
  }

  /**
   * Coalesce an autoResize onto the next frame, for callers that fire faster
   * than the box can meaningfully change size.
   *
   * Typing is the case that matters. Measuring inline makes every keystroke wait
   * on a full-document layout, and while a turn streams the document is dirtied
   * again between one keystroke and the next — so each character pays for a
   * relayout of the entire conversation before it is echoed, which is what turns
   * a busy window's composer to treacle. Deferring collapses a burst of
   * keystrokes into one measurement per frame and, more to the point, takes the
   * layout off the keystroke entirely: the character lands now and the box
   * catches up on the next frame.
   *
   * The height is one frame late, which is not a perceptible thing for a box
   * that grows a line at a time. Callers that need the new height to have landed
   * — anything about to measure or scroll to it — call autoResize directly.
   * @param {HTMLTextAreaElement} textarea
   * @private
   */
  _scheduleAutoResize(textarea) {
    if (this._autoResizeFrame !== null) return;
    this._autoResizeFrame = requestAnimationFrame(() => {
      this._autoResizeFrame = null;
      this.autoResize(textarea);
    });
  }

  /**
   * Drop a queued autoResize.
   * @returns {void}
   * @private
   */
  _cancelScheduledAutoResize() {
    if (this._autoResizeFrame === null) return;
    cancelAnimationFrame(this._autoResizeFrame);
    this._autoResizeFrame = null;
  }

  /**
   * Validate and dispatch the current input as a send-message event.
   *
   * `schedule` makes it a held send ("Send later"): the worker queues the
   * message at once, whatever the thread is doing, and fires it at `notBefore`
   * (epoch ms) or when the thread's run ends (`hold: 'run-end'`). The box is
   * consumed exactly as by a plain send, and the message's reads ride the queue
   * with it. A slash command is held only when running it would just send its
   * prompt (a user-defined `send`-mode command); any other is refused, saying
   * why, before anything is read.
   * @param {{schedule?: import('../model/conversation.js').SendSchedule}} [options]
   * @returns {Promise<string|null>} null when the message was dispatched;
   *   otherwise a short reason describing which guard blocked the send.
   *   Callers that must know the message went out (the test driver, most
   *   importantly) check the return value — a blocked send is otherwise
   *   indistinguishable from a sent one.
   */
  async sendMessage({ schedule } = {}) {
    const textarea = this.querySelector('textarea');
    if (!textarea) return 'no textarea';

    // Expand any inline paste placeholders to their full content at their exact
    // positions BEFORE any downstream logic. From here on `message` is the plain
    // text a normal paste would have produced, so the size cap, @-mention
    // extraction, the stored user message, and every consumer are unchanged.
    const message = expandPasteTokens(textarea.value, this._pasteBlobs).trim();
    // A staged image OR a dropped text file makes an otherwise-empty message a
    // valid send: the text files become context items ahead of the (empty) user
    // message, exactly like a caption-less image attachment.
    const hasAttachments = this._resolvedAttachments().length > 0 || this._pendingTextFiles.length > 0;
    // The thread's notes on code go with any message that is not a command, and
    // make an empty box a valid send on their own (composer-notes.js).
    const notes = notesForSend(this, message);

    // An image-only message (no text but staged attachments) is a valid send:
    // the worker treats an attachment-bearing message as non-empty
    // (UserMessageInput.isEmpty) and each provider omits the empty text block on
    // the wire, so nothing forces the user to type a caption.
    if ((!message && !hasAttachments && !notes) || this.disabled) {
      return 'empty or disabled';
    }

    // A rewrite in flight is about to replace the text: send what it gives.
    if (isEnriching(this)) return 'enriching';

    // A dropped file still uploading to the project would be left out of the
    // message, so the send waits for it, the draft untouched.
    const uploading = this._pendingTextFiles.find((/** @type {any} */ entry) => entry._uploading);
    if (uploading) {
      this.showWarning(t('"{name}" is still uploading. Send once it has finished.', { name: uploading.filename }));
      return 'drop still uploading';
    }

    // Refuse a second send while the first is still resolving its mentions.
    // Until it dispatches, the box still holds the text and the button is still
    // live, so a repeat press arrives here with identical input; letting it
    // through would post the message twice. See the `_sending` field.
    if (this._sending) {
      return 'send already in flight';
    }

    // Reject an oversized message. A message is stored inline in the Yjs doc
    // and re-sent to the model every turn, so a huge paste bloats the doc and
    // the context. The cap is forgiving (a stack trace, a source file, a JSON
    // blob all fit); past it the user should put the data in a file and point
    // the model at it instead.
    const length = withNotes(message, notes).length;
    if (length > MAX_MESSAGE_CHARS) {
      this.showWarning(notes ? t(
        'Message and notes are too large together ({length} characters, max {max}). Remove some notes, or send them first.',
        { length: formatNumber(length), max: formatNumber(MAX_MESSAGE_CHARS) },
      ) : t(
        'Message is too large ({length} characters, max {max}). Save it to a file and reference the path instead.',
        { length: formatNumber(length), max: formatNumber(MAX_MESSAGE_CHARS) },
      ));
      return 'message too large';
    }

    // A video staged for a model that took it, when the target has since
    // changed to one that does not: the server would send a note in its place,
    // so say so now, while the user can still switch back or remove it.
    const videoRefusal = stagedVideoRefusal(this);
    if (videoRefusal) {
      this.showWarning(videoRefusal);
      return 'video not accepted';
    }
    // Likewise an image, for a model whose provider would strip it: the model
    // would see only a note that it was not sent.
    const imageRefusal = stagedImageRefusal(this);
    if (imageRefusal) {
      this.showWarning(imageRefusal);
      return 'image not accepted';
    }

    // Held for the whole resolve-and-dispatch body below. Released in the
    // `finally` so a mention read that rejects (an unreadable path, a dropped
    // connection) leaves the box usable rather than latched shut — sendMessage()
    // is called un-awaited from the click and keydown handlers, so a throw here
    // surfaces nowhere and would otherwise strand the flag set.
    this._sending = true;
    // Times the awaits below, which all run before the box clears (see
    // utils/slow-action.js).
    const convId = this._messageThread?.conversation?.id;
    const timer = startActionTimer('send', convId ? `conv=${convId}` : '');
    /** @type {string|null} */
    let outcome = 'threw';
    try {
      // A held slash command is refused here, before any mention is read into
      // the queue for it, unless it is one a held send can carry (see
      // SlashCommandHandler.resolveScheduled). One that can is dispatched as
      // typed: Conversation.sendMessage expands it, as it would run it.
      if (schedule && /^\/[a-zA-Z]/.test(message)) {
        const held = await slashCommandHandler.resolveScheduled(message);
        if ('refusal' in held) {
          this.showWarning(held.refusal);
          outcome = 'refused';
          return 'slash command scheduled';
        }
      }

      // A send while a turn is in flight on THIS thread is QUEUED, not refused
      // (MessageThread.sendWillQueue), so we don't block here; we just nudge
      // the status into view so the user sees the queued bubble land.
      if (this._messageThread?.sendWillQueue) {
        this._scrollToStatus();
      }

      // The prose actually sent: the typed text with any `$name` skill triggers
      // removed (they become tool-calls, never prose). Reassigned in the thread
      // block below; equals `message` when there is no thread or no `$name`.
      let outgoingMessage = message;
      // Agent Skills the user explicitly chose via `$name` mentions, forwarded to
      // the worker (NOT loaded here). Resolved against THIS thread's FROZEN
      // snapshot — never the live catalog — so we only ever forward names the
      // `skill` tool will accept; unknown `$foo` is left verbatim as prose. The
      // worker loads each as a real, visible `skill` TOOL-ACTION before the turn:
      // that document-driven action is the only path that injects the SKILL.md
      // body (a plain context-item call would merely re-seed the standing
      // "## Skills" list), so the composer forwards names rather than loading.
      /** @type {string[]} */
      let skillNames = [];
      // A shell command line is the shell's text, not prose: an `@` or a `$` in
      // it (`npm i pkg@latest`, `echo $HOME`) is the command's own.
      const isShellCommand = shellShortcutCommand(message) !== null || /^\/shell(\s|$)/.test(message);
      if (this._messageThread && !isShellCommand) {
        const mt = this._messageThread;

        // The mention and dropped-file reads below are the first content to
        // reach the document on this send, and they are read relative to the
        // conversation's workspace — so the conversation commits to one here,
        // before them, rather than a moment later in Conversation.sendMessage.
        await mt.conversation?.ensureInitialised?.();
        timer.step('initialise');

        const snapshot = await getThreadSkillSnapshot(mt);
        timer.step('skills');
        const extracted = extractSkillMentions(message, snapshot.map((s) => s.name));
        skillNames = extracted.names;
        outgoingMessage = extracted.text;

        // Context items for every @-mention and dropped text file, written
        // before the message is (from the trigger-stripped prose — stripping
        // `$name` never affects an `@` token). Whether they go into the
        // transcript or ride the pending queue with a queued message is the
        // thread's call (MessageThread.addSendContext), except that a held send
        // is always queued, so its reads always are too.
        const paths = await extractFileMentionsAsync(outgoingMessage, mt.conversation?.workingWorkspaceId ?? '');
        timer.step('mentions');
        const textFiles = this._pendingTextFiles;
        this._pendingTextFiles = [];
        if (paths.length > 0 || textFiles.length > 0) {
          this._lastMentionPromise = mt.addSendContext({ paths, droppedFiles: textFiles, queue: !!schedule });
          await this._lastMentionPromise;
          timer.step('context');
        }
        renderAttachmentChips(this);
      }

      // The notes go after the prose, and after the mention and skill reads
      // above: the code they quote is the agent's to read, not a request to
      // load a file or a skill.
      outgoingMessage = withNotes(outgoingMessage, notes);

      // The Conversation calls clearInput() after successful validation, so the
      // message survives in the textarea if the send fails.
      // Forward any attachments staged on this composer (populated by the
      // paste/drag/picker UI in a later step). Pass a copy and clear after
      // dispatch so the next message starts empty.
      // Only forward fully-uploaded attachments (a resolved AssetRef has an id);
      // strip the UI-only preview/uploading fields before they leave the box.
      const attachments = this._pendingAttachments
        .filter((a) => a.id && !a._uploading)
        .map(({ id, mime, filename, bytes, width, height }) => ({ id, mime, filename, bytes, width, height }));
      for (const a of this._pendingAttachments) {
        if (a._previewURL) URL.revokeObjectURL(a._previewURL);
      }
      this._pendingAttachments = [];
      renderAttachmentChips(this);
      this.dispatchEvent(new CustomEvent('send-message', {
        detail: {
          message: outgoingMessage,
          threadItemId: this.threadItemId || null,
          messageThread: this._messageThread || null,
          attachments,
          skills: skillNames,
          schedule: schedule || null,
          // Taken off the thread's draft when the box is cleared, i.e. once the
          // send is accepted (Conversation.sendMessage).
          reviewNotes: notes ? notes.ids : [],
        },
        bubbles: true,
        composed: true
      }));
      timer.step('dispatch');
      outcome = null;
      return null;
    } finally {
      timer.end(outcome ?? '');
      // The listener chain runs synchronously inside dispatchEvent, so on an
      // accepted send Conversation.sendMessage has already emptied the box by
      // the time this runs and `is-empty` keeps the button inert. On a refused
      // one the text is still there, deliberately, and the user can retry.
      this._sending = false;
    }
  }

  /**
   * Clear the input field after message is accepted
   * Called by Conversation after successful validation
   */
  clearInput() {
    const textarea = this.querySelector('textarea');
    if (!textarea) return;

    // Dismiss any open completion popup (@ mentions / slash commands). A send
    // via Enter keeps focus in the textarea, so the blur handler that normally
    // closes the menu never fires — without this, submitting a command like
    // `/clear` with nothing highlighted leaves the popup stranded over the now
    // empty box. Every successful send funnels through here, so this covers the
    // Enter, touch Send button, and Send later paths alike.
    this._completions?.close();

    // A sent message gives the column back to the transcript.
    this.toggleAttribute('expanded', false);

    // Reset history navigation state
    this.historyIndex = -1;
    this.currentDraft = { content: '', attachments: [] };
    this._historyEdits = {};

    // Drop any staged text files — they were flushed into context items at send.
    this._pendingTextFiles = [];

    // GC the paste-blob side table and tear down the mirror — this draft is done,
    // so the append-only table's life ends here (a fresh draft starts empty).
    this._pasteBlobs = new Map();
    teardownPasteMirror(this);
    this._pasteLastValue = '';
    this._pasteLastCaret = 0;

    // Clear any pending draft save and clear the saved draft (text +
    // attachments) as one unit.
    if (this._draftSaveTimeoutId !== null) {
      clearTimeout(this._draftSaveTimeoutId);
      this._draftSaveTimeoutId = null;
    }
    if (this._messageThread) {
      this._messageThread.draft = null;
    }
    this._syncedDraftText = '';

    // Clear input; callers manage focus explicitly.
    this.setText('');
  }

  /**
   * Set disabled state for the input
   * @param {boolean} disabled
   */
  setDisabled(disabled) {
    this.disabled = disabled;
    const textarea = this.querySelector('textarea');

    if (textarea) textarea.disabled = disabled;
  }

  /**
   * Set the session reference for accessing message history
   * @param {import('../model/session.js').default} session - Session instance
   */
  setSession(session) {
    this.session = session;
  }

  /**
   * Set the conversation reference for the strategy selector and permission controls
   * @param {import('../model/conversation.js').default|null} conversation - Conversation instance
   */
  setConversation(conversation) {
    if (this._conversationMetadataObserver && this._conversation) {
      this._conversation.unobserveMetadata(this._conversationMetadataObserver);
    }
    this._conversation = conversation;
    this._conversationMetadataObserver = null;
    if (conversation) {
      this._conversationMetadataObserver = (event) => {
        const keys = event.keysChanged;
        if (keys?.has?.('processingState')) {
          this._updateNewThreadControls();
        }
        // `completedTurns` is the durable "a turn just ended" edge, and
        // `processingState` carries the error statuses — between them they
        // cover every transition the placeholder distinguishes.
        if (keys?.has?.('processingState') || keys?.has?.('completedTurns')) {
          this._updatePlaceholder();
        }
      };
      conversation.observeMetadata(this._conversationMetadataObserver);
    }
    this._updateNewThreadControls();
    this._updatePlaceholder();

    this._syncPermissionControls();
    const modelSelector = this.querySelector('model-selector');
    if (modelSelector && 'setConversation' in modelSelector) {
      /** @type {any} */ (modelSelector).setConversation(this._conversation);
    }
  }

  /**
   * Bind the strategy selector to this composer's thread. Strategy is
   * per-thread with walk-up inheritance: a sub-thread shows its effective
   * strategy (inherited from the conversation unless it sets its own override),
   * and selecting one writes to the bound thread (MessageThread.setStrategy).
   * @private
   */
  _syncStrategySelector() {
    const strategySelector = this.querySelector('strategy-selector');
    if (!strategySelector || !('setMessageThread' in strategySelector)) return;
    /** @type {{setMessageThread: function(import('../model/message-thread.js').default|null): void}} */
    (strategySelector).setMessageThread(this._messageThread);
  }

  /**
   * Bind the permissions control to this composer's thread. Called from both
   * setConversation and setMessageThread, so it is bound whichever arrives last
   * — column-builder sets the conversation first, while the thread is still
   * null, and a reused box is handed a new thread on its own. Unbound, the
   * control renders nothing.
   * @private
   */
  _syncPermissionControls() {
    const permissionControls = this.querySelector('permission-controls');
    if (!permissionControls || !('setMessageThread' in permissionControls)) return;
    /** @type {{setMessageThread: function(import('../model/message-thread.js').default|null): void}} */
    (permissionControls).setMessageThread(this._messageThread);
  }

  /**
   * Mark this box with how its conversation's strategy shapes it — the
   * controls it hides and the strategy selector's form (`MANIFEST.ui`, see
   * utils/strategy-chrome.js) — and keep the marks in step with strategy
   * switches while connected. The status line's strategy selector is inside
   * the box, so its chip form follows the box's mark. A sub-thread column
   * hands the box a fresh wrapper on every rebuild, so the follow is keyed on
   * the logical thread (conversation + thread item) and re-taken only when
   * that changes; the marks are re-applied on every bind.
   * @private
   */
  _syncChromeHide() {
    if (!this.isConnected) return;
    const mt = this._messageThread;
    const key = mt ? `${mt.conversationId}::${mt.threadItemId ?? 'root'}` : null;
    if (key === this._chromeHideKey && this._unfollowChromeHide) {
      applyChromeHide(this, mt);
      return;
    }
    this._stopChromeHide();
    this._chromeHideKey = key;
    this._unfollowChromeHide = followChromeHide(this, () => this._messageThread);
  }

  /**
   * Stop following the strategy for the hidden-controls mark.
   * @private
   */
  _stopChromeHide() {
    this._unfollowChromeHide?.();
    this._unfollowChromeHide = null;
    this._chromeHideKey = null;
  }

  /**
   * Set the message thread for this composer
   * @param {import('../model/message-thread.js').MessageThread} messageThread
   */
  setMessageThread(messageThread) {
    // Key on LOGICAL identity (conversation + thread item), and make the guard
    // STICKY via `_restoredThreadKey`: a sub-thread column rebuilds a fresh
    // MessageThread wrapper for the SAME underlying thread on every doc update,
    // and the binding can transiently reset — either would make an
    // object/field-identity check think the thread is new, re-run the restore
    // below, and reset the textarea to the last debounce-saved draft, clobbering
    // in-flight typing AND wiping the native undo stack. Restoring only when the
    // logical key genuinely changes means a same-thread re-bind never touches
    // the textarea. Restore the draft only on a real switch to a different thread.
    const key = `${messageThread.conversationId}::${messageThread.threadItemId ?? 'root'}`;
    const isNewThread = this._restoredThreadKey !== key;
    // Enrich's rewrite and its offer to switch versions belong to the draft
    // of the thread being left: a rewrite in flight carries on into it.
    if (isNewThread) detachEnrich(this);

    // Switching away from a previously-bound thread: flush its live draft first,
    // so in-flight typing isn't stranded by the keystroke debounce (which may
    // not have fired). Guarded — the outgoing thread's container may already be
    // gone (a deleted sub-thread), and losing the flush there is benign.
    if (isNewThread && this._messageThread && this._restoredThreadKey !== null) {
      try {
        this.flushDraft();
      } catch { /* outgoing thread torn down — nothing to preserve */ }
    }

    this._messageThread = messageThread;
    this.threadItemId = messageThread.threadItemId;
    bindComposerNotes(this);

    this._syncStrategySelector();
    this._syncPermissionControls();
    this._syncChromeHide();

    const modelSelector = this.querySelector('model-selector');
    if (modelSelector && 'setMessageThread' in modelSelector) {
      /** @type {any} */ (modelSelector).setMessageThread(messageThread);
    }

    // Restore the draft when switching to a new thread — text AND attachments,
    // as one unit (they were persisted together). Stage the attachments
    // without re-persisting (we're reading from the model, not changing it).
    if (isNewThread) {
      // Mark this thread's draft as restored BEFORE the writes below, so any
      // re-entrant/rebuild bind that lands mid-restore sees the key and skips.
      this._restoredThreadKey = key;
      const draft = messageThread.draft;
      stagePendingAttachments(this, draft.attachments);
      stagePendingTextFiles(this, draft.textFiles);
      // Restore the append-only paste-blob table for this thread before staging
      // its text, so any inline placeholder in that text resolves and renders.
      this._pasteBlobs = new Map((draft.pasteBlobs || []).map((b) => [b.id, { content: b.content, bytes: b.bytes }]));
      const textarea = this.querySelector('textarea');
      if (textarea) {
        const draftText = draft.text || '';
        if (textarea.value !== draftText) {
          textarea.value = draftText;
        }
        this._syncedDraftText = draftText;
        // Rebuild (or tear down) the token mirror for the newly-bound thread.
        this._syncPasteMirror();
        // Baseline the reconciler on the restored text (trusted).
        this._pasteLastValue = textarea.value;
        this._pasteLastCaret = textarea.selectionStart;
        textarea.style.height = 'auto';
        // Settle synchronously when the textarea is already laid out (the
        // tab-switch case) so the column's scroll-to-bottom runs against a
        // stable composer-box height instead of a still-growing one — otherwise
        // the textarea inflates a few frames later and shoves the footer
        // below the fold. A textarea not laid out yet (a hidden or still-building
        // column) is sized when it is: its width changes on the way, and the
        // width observer (_bindAutoResize) re-measures on every width change,
        // which also corrects any width-dependent wrap.
        if (textarea.offsetHeight > 0) this.autoResize(textarea);
      }
      // This thread's rewrite, still running or landed while no box showed it.
      attachEnrich(this);
    }

    // A different thread is a different situation, so let it re-pick even when
    // the state happens to match the one being left behind.
    if (isNewThread) this._placeholderState = '';
    this._updatePlaceholder();
  }

  /**
   * Get user message history from session (most recent first).
   * @returns {import('../model/session.js').HistoryMessage[]} History entries, newest first.
   */
  getUserHistory() {
    if (!this.session) return [];

    // Return session-level message history (shared across all conversations)
    // Reverse for arrow-up navigation (most recent first)
    return [...this.session.messageHistory].reverse();
  }

  /**
   * Forget where ArrowUp had got to in the history, and the edits made along
   * the way: for when the history has been reordered or cut under it (the
   * history popup picked or deleted an entry), so its indices no longer point
   * at the entries they did.
   */
  resetHistoryNavigation() {
    this.historyIndex = -1;
    this.currentDraft = { content: '', attachments: [] };
    this._historyEdits = {};
  }

  /**
   * Snapshot the live composer as a history level: its text plus the currently
   * staged (uploaded) image attachments. Used to preserve the -1 draft and any
   * per-level edits before navigating away from them.
   * @returns {import('../model/session.js').HistoryMessage} The composer's current text and staged attachments.
   * @private
   */
  _snapshotComposerLevel() {
    return { content: this.getText(), attachments: this._resolvedAttachments() };
  }

  /**
   * Load a history level into the composer: set the text, re-stage its image
   * attachments as chips (a GC'd asset simply renders broken and is dropped at
   * send), park the caret at the end, and persist the whole draft.
   * @param {HTMLTextAreaElement} textarea
   * @param {import('../model/session.js').HistoryMessage} entry
   * @private
   */
  _applyHistoryLevel(textarea, entry) {
    this.setText(entry.content);
    stagePendingAttachments(this, entry.attachments || []);
    textarea.selectionStart = textarea.selectionEnd = entry.content.length;
    this._scheduleDraftSave(textarea.value);
  }

  /**
   * @param {HTMLTextAreaElement} textarea
   * @param {number} prevStart
   * @param {number} prevEnd
   * @private
   */
  _navigateHistoryUp(textarea, prevStart, prevEnd) {
    if (this._completions?.isActive()) return;
    if (textarea.selectionStart !== prevStart || textarea.selectionEnd !== prevEnd) return;
    const history = this.getUserHistory();
    if (history.length === 0) return;
    // Preserve the level we're leaving: the work-in-progress draft at -1,
    // otherwise this level's in-place edit (text + staged attachments).
    if (this.historyIndex === -1) {
      this.currentDraft = this._snapshotComposerLevel();
    } else {
      this._historyEdits[this.historyIndex] = this._snapshotComposerLevel();
    }
    if (this.historyIndex < history.length - 1) {
      this.historyIndex++;
      const entry = /** @type {import('../model/session.js').HistoryMessage} */ (
        this._historyEdits[this.historyIndex] !== undefined
          ? this._historyEdits[this.historyIndex]
          : history[this.historyIndex]);
      this._applyHistoryLevel(textarea, entry);
    }
  }

  /**
   * @param {HTMLTextAreaElement} textarea
   * @param {number} prevStart
   * @param {number} prevEnd
   * @private
   */
  _navigateHistoryDown(textarea, prevStart, prevEnd) {
    if (this._completions?.isActive()) return;
    if (textarea.selectionStart !== prevStart || textarea.selectionEnd !== prevEnd) return;
    if (this.historyIndex > -1) {
      this._historyEdits[this.historyIndex] = this._snapshotComposerLevel();
      this.historyIndex--;
      /** @type {import('../model/session.js').HistoryMessage} */
      let entry;
      if (this.historyIndex === -1) {
        entry = this.currentDraft;
      } else {
        const history = this.getUserHistory();
        entry = /** @type {import('../model/session.js').HistoryMessage} */ (
          this._historyEdits[this.historyIndex] !== undefined
            ? this._historyEdits[this.historyIndex]
            : history[this.historyIndex]);
      }
      this._applyHistoryLevel(textarea, entry);
    }
  }

  /**
   * Show a prominent, transient warning notice to the user. Delegates to the
   * app-level `showNotice` (a centered modal-dialog): the composer owns no
   * warning state of its own.
   * @param {string} message - Warning message to display
   * @param {number} [duration=5000] - Duration to show warning in milliseconds (0 = manual dismissal only)
   */
  showWarning(message, duration = 5000) {
    showNotice(message, { duration });
  }

  /**
   * Scroll the parent conversation-area's footer into view.
   * Called when send is blocked so the user can see what's happening.
   * @private
   */
  _scrollToStatus() {
    const convArea = this.closest('conversation-area');
    if (!convArea) return;
    const footer = convArea.querySelector('conversation-footer');
    if (footer) {
      footer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  // ── Attachments ───────────────────────────────────────────────────────────
  //
  // The staging, upload, size gates and chip row live in
  // composer-attachments.js. What stays here is the handful of methods the
  // tests drive on a mounted element (and, for _uploadAndAdd, replace): every
  // internal caller reaches them through the instance, so a stub is seen.

  /**
   * Read any images out of the async Clipboard API and route them through
   * {@link Composer#_handleFiles} — the WebKit desktop-app paste path.
   * @returns {Promise<void>}
   */
  async _pasteImagesFromAsyncClipboard() {
    return pasteImagesFromAsyncClipboard(this);
  }

  /**
   * Stage dropped/pasted/picked image files, subject to the size gates.
   * @param {FileList|File[]} fileList
   */
  _handleFiles(fileList) {
    if (fileList?.length) recordUsage('attach:image');
    handleFiles(this, fileList);
  }

  /**
   * Stage dropped text files as dropped-file context items.
   * @param {FileList|File[]} fileList
   */
  _handleTextFiles(fileList) {
    if (fileList?.length) recordUsage('attach:file');
    handleTextFiles(this, fileList);
  }

  /**
   * Stage files however they arrived — dropped on the box or the column around
   * it, or chosen in the attach button's picker — so the two can never treat
   * the same file differently. Images and videos upload to the asset store as
   * bytes (a video only for a model that takes it) and everything else is
   * inlined as a text snapshot, so a mixed set is routed one kind at a time.
   * @param {FileList|File[]|null|undefined} fileList - The files to stage.
   * @returns {boolean} True when files were taken.
   */
  acceptFiles(fileList) {
    const { images, videos, texts } = splitFiles(fileList);
    if (images.length === 0 && videos.length === 0 && texts.length === 0) return false;
    if (images.length > 0) this._handleFiles(images);
    if (videos.length > 0) handleVideoFiles(this, videos);
    if (texts.length > 0) this._handleTextFiles(texts);
    return true;
  }

  /**
   * Stage the files from a drop, whatever surface caught it ({@link acceptFiles}).
   * The caller cancels the event iff this took something, leaving a drag that
   * carried nothing to the document-level guard.
   * @param {DataTransfer|null|undefined} dataTransfer - The drop's payload.
   * @returns {boolean} True when files were taken.
   */
  acceptDroppedFiles(dataTransfer) {
    return this.acceptFiles(dataTransfer?.files);
  }

  /**
   * Upload one image and add it to the pending attachments.
   * @param {File} file
   * @returns {Promise<void>}
   */
  async _uploadAndAdd(file) {
    return uploadAndAdd(this, file);
  }

  /**
   * Re-stage attachments from saved references (draft restore, history level).
   * @param {Array<{id:string,mime:string,filename:string,bytes:number,width:number,height:number}>} refs
   * @returns {number} Count of attachments actually staged.
   */
  setPendingAttachments(refs) {
    return setPendingAttachments(this, refs);
  }

  // ── Pasted-text tokens ────────────────────────────────────────────────────
  //
  // The capture thresholds, atomic-token editing, clipboard expansion and
  // mirror overlay live in composer-paste-tokens.js. These stay methods
  // because paste-token-test.js drives them on a mounted element.

  /**
   * Whether a pasted string is big enough to become a placeholder token.
   * @param {string} text
   * @returns {boolean} True to capture, false to paste normally.
   */
  _shouldCapturePaste(text) {
    return shouldCapturePaste(text);
  }

  /**
   * Capture pasted content into a placeholder token at the caret.
   * @param {string} content
   */
  _capturePaste(content) {
    capturePaste(this, content);
  }

  /**
   * Apply the atomic-token editing rules to a keydown.
   * @param {KeyboardEvent} e
   * @param {HTMLTextAreaElement} textarea
   * @returns {boolean} Whether the key was handled as a token operation.
   */
  _handleTokenKeydown(e, textarea) {
    return handleTokenKeydown(this, e, textarea);
  }

  /**
   * Put the expanded text on the clipboard when a token is copied or cut.
   * @param {ClipboardEvent} e
   * @param {HTMLTextAreaElement} textarea
   * @param {boolean} isCut
   */
  _onClipboardCopyCut(e, textarea, isCut) {
    onClipboardCopyCut(this, e, textarea, isCut);
  }

  /**
   * Revert an edit that damaged a token, and drop stray delimiters.
   * @param {HTMLTextAreaElement} textarea
   * @param {string} [inputType] - The `inputType` of the input being reconciled.
   * @returns {boolean} True if the value was changed (reverted, cleaned or stepped).
   */
  _reconcileTokens(textarea, inputType) {
    return reconcileTokens(this, textarea, inputType);
  }

  /** Bring the backdrop mirror into line with the textarea's current value. */
  _syncPasteMirror() {
    syncPasteMirror(this);
  }

  /**
   * Move a collapsed caret out of a token's interior.
   * @param {HTMLTextAreaElement} textarea
   */
  _snapSelectionOutOfTokens(textarea) {
    snapSelectionOutOfTokens(this, textarea);
  }

  /**
   * Create a new thread, including textarea text as initial message
   * @private
   */
  _createThread() {
    if (this._conversation?.isTurnActive()) {
      this.showWarning(t('Wait for the current turn to finish before creating a new thread.'));
      return;
    }
    const textarea = this.querySelector('textarea');
    // Expand any inline paste placeholders before moving the text: the new
    // thread's draft carries the full content inline (no blob table travels
    // through the slash command), matching what a send would have produced.
    const text = textarea ? expandPasteTokens(textarea.value, this._pasteBlobs).trim() : '';
    let command = '/thread';
    if (text) {
      command += ` --draft-message ${text}`;
      // The text is being MOVED into the new thread, so this box must clear. The
      // plain clearInput() that the dispatched '/thread' triggers empties it via
      // `textarea.value = ''`, which wipes the browser's native undo stack — so
      // the user can't Ctrl/Cmd+Z the moved prompt back. Clear it undoably here
      // FIRST (an execCommand edit stays on the undo stack; setText() then skips
      // the no-op re-set of ''), but ONLY when the textarea already holds focus.
      // execCommand needs a focused, selected target, yet we must NOT call
      // focus() ourselves: grabbing focus to this box would rob the new thread's
      // box of the keyboard (its column-rebuild focus is what should win). When
      // the box isn't focused we simply leave it to clearInput() — undo isn't
      // preserved in that rare case, but focus behaviour is untouched.
      this._clearMovedTextUndoable();
    }

    this.dispatchEvent(new CustomEvent('send-message', {
      detail: {
        message: command,
        threadItemId: this.threadItemId || null,
        messageThread: this._messageThread || null
      },
      bubbles: true,
      composed: true
    }));
  }

  /**
   * Build the commands dropdown: the "Browse/edit slash commands…" button, then
   * one row per slash command. Presented by `_commandsPopup`.
   * @returns {Promise<HTMLElement>} The detached menu.
   * @private
   */
  async _buildCommandsMenu() {
    await slashCommandHandler.init();

    const menu = document.createElement('menu');
    menu.className = 'dropdown-menu commands-menu';
    menu.id = 'commands-menu';

    // The settings page leads as a button rather than sitting in the list as
    // `/commands`, which is the row nobody reads as "you can write your own".
    const settingsRow = buildCommandsSettingsRow();
    settingsRow.addEventListener('click', () => {
      this._commandsPopup.close();
      openSettings(COMMANDS_SETTINGS_TAB);
    });
    menu.appendChild(settingsRow);

    for (const cmd of menuOrderedCommands(slashCommandHandler.getCommands())) {
      const item = buildCommandRow(cmd);
      item.addEventListener('click', () => {
        this._executeSlashCommand(cmd.name);
      });

      menu.appendChild(item);
    }

    applyMenuRoles(menu, t('Commands'));
    return menu;
  }

  /**
   * Build the skill picker: a button-anchored menu of this thread's available
   * skills, mirroring the commands (`/`) button. Nothing is inserted on open or
   * on dismissal — only SELECTING a skill splices `$name ` into the composer (via
   * {@link _insertSkillMention}), so the choice flows through the same send-time
   * activation path as typing `$name`. It is built on an empty snapshot too: with
   * no skills the menu is the only place that says so and points at the Skills
   * page.
   *
   * One row per skill (mono `$name` + one-line description), followed by a
   * "Manage skills…" footer that opens the Skills settings page. With no skills
   * the rows are replaced by a hint saying so, since the footer is then the whole
   * point of the menu. Carries the `commands-menu` class so it borrows the
   * slash-command popup's justified two-column grid and colour scheme verbatim,
   * and shares the `$` completion menu's row builder ({@link renderSkillMenuItem}).
   * Presented by `_skillPopup`.
   * @param {import('../services/skills.js').SkillMeta[]} [given] - Skills to list
   *   instead of reading this thread's snapshot.
   * @returns {Promise<HTMLElement>} The detached menu.
   * @private
   */
  async _buildSkillMenu(given) {
    const skills = given ?? await getThreadSkillSnapshot(this._messageThread);
    const menu = document.createElement('menu');
    menu.className = 'dropdown-menu commands-menu skill-menu';
    menu.id = 'skill-menu';

    // Name-sorted, matching the `$` autocomplete's stable ordering.
    const sorted = [...(Array.isArray(skills) ? skills : [])]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const skill of sorted) {
      // Same row builder as the `$` completion menu; only the click handler
      // differs (the picker splices the mention; the autocomplete accepts it).
      const item = renderSkillMenuItem(skill);
      item.addEventListener('click', () => {
        this._insertSkillMention(skill.name);
      });
      menu.appendChild(item);
    }

    // Nothing to list: one line where the rows would have been, and the footer
    // below it reads as the remedy — so no divider, which would only rule off a
    // sentence from its own answer. `skill-menu-empty` drops the wide fixed width
    // the description column needs, leaving the popup the size of its message.
    if (sorted.length === 0) {
      menu.classList.add('skill-menu-empty');
      const hint = document.createElement('li');
      hint.className = 'menu-item menu-item-hint';
      const text = document.createElement('span');
      text.className = 'menu-hint-text';
      text.textContent = t('No skills installed.');
      hint.appendChild(text);
      menu.appendChild(hint);
    } else {
      const divider = document.createElement('li');
      divider.className = 'menu-divider';
      menu.appendChild(divider);
    }

    // Footer: a jump to the Skills settings page (install / edit / remove
    // skills). The picker is a deliberate, mouse-first surface — unlike the `$`
    // autocomplete — so it carries the management affordance the typed path omits.

    const manage = document.createElement('li');
    manage.className = 'menu-item skill-menu-manage';
    manage.dataset.action = 'manage-skills';
    manage.textContent = t('Manage skills…');
    manage.addEventListener('click', () => {
      this._skillPopup.close();
      openSettings('skills');
    });
    menu.appendChild(manage);

    applyMenuRoles(menu, t('Skills'));
    return menu;
  }

  /**
   * Splice a `$name ` skill mention into the composer at the caret (prefixed with
   * a space when the preceding char isn't a mention boundary), then close the
   * menu and focus the textarea. Identical to accepting the `$` autocomplete, so
   * the mention is loaded and stripped by the normal send-time path.
   * @param {string} name - Exact skill name
   * @private
   */
  _insertSkillMention(name) {
    this._skillPopup.close();
    const textarea = /** @type {HTMLTextAreaElement|null} */ (this.querySelector('textarea'));
    if (!textarea) return;
    const pos = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, pos);
    // Mirror the mention-boundary rule: a `$` only triggers at start-of-text or
    // after whitespace, so insert a leading space when the caret sits on a
    // non-boundary char.
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const insertText = (needsSpace ? ' ' : '') + '$' + name + ' ';
    textarea.value = before + insertText + textarea.value.slice(pos);
    const newPos = pos + insertText.length;
    textarea.selectionStart = textarea.selectionEnd = newPos;
    this.autoResize(textarea);
    textarea.focus();
  }

  /**
   * Execute a slash command
   * @param {string} commandName
   * @private
   */
  async _executeSlashCommand(commandName) {
    this._commandsPopup.close();

    if (!this._conversation) return;

    await this._conversation.sendMessage('/' + commandName, null, this._messageThread || undefined);
  }

  render() {
    this.innerHTML = `
            <composer-notes hidden></composer-notes>
            <composer-box-wrapper data-help-anchor="composer">
                <composer-box-attachments></composer-box-attachments>
                <div class="paste-mirror" aria-hidden="true" hidden></div>
                <textarea
                    aria-label="${escapeHtml(t('Message input'))}"
                    autocorrect="off"
                    autocapitalize="off"
                    spellcheck="false"
                    enterkeyhint="enter"
                ></textarea>
                <input type="file" class="attach-file-input" multiple hidden />
                <div class="composer-enrich-note" role="status" hidden></div>
                <input-controls class="input-controls">
                    <input-controls-tools>
                        <input-controls-actions>
                            <button class="commands-button input-ctrl-btn btn-ghost" id="commands-button"
                                    title="${escapeHtml(t('Commands'))}"
                                    aria-label="${escapeHtml(t('Commands menu'))}"
                                    aria-haspopup="menu" aria-expanded="false">
                                <span class="icon-slash"></span>
                            </button>
                            <button class="history-button input-ctrl-btn btn-ghost" id="history-button"
                                    title="${escapeHtml(t('Prompt history'))}"
                                    aria-label="${escapeHtml(t('Prompt history'))}"
                                    aria-haspopup="menu" aria-expanded="false">
                                <span class="history-icon">${PROMPT_HISTORY_SVG}</span>
                            </button>
                            <button class="skill-button input-ctrl-btn btn-ghost" id="skill-button"
                                    title="${escapeHtml(t('Load a skill ($)'))}"
                                    aria-label="${escapeHtml(t('Load a skill'))}"
                                    aria-haspopup="menu" aria-expanded="false">
                                <span class="skill-glyph" aria-hidden="true">$</span>
                            </button>
                            <button class="schedule-send-btn input-ctrl-btn btn-ghost"
                                    title="${escapeHtml(t('Send later'))}"
                                    aria-label="${escapeHtml(t('Send later'))}"
                                    aria-haspopup="dialog" aria-expanded="false">
                                <span class="schedule-send-icon">${CLOCK_SVG}</span>
                            </button>
                            <button class="expand-input-btn input-ctrl-btn btn-ghost" hidden
                                    title="${escapeHtml(t('Expand the message box'))}"
                                    aria-label="${escapeHtml(t('Expand the message box'))}"
                                    aria-pressed="false">
                                <span class="expand-input-icon">${OPEN_IN_FULL_SVG}</span>
                                <span class="shrink-input-icon">${CLOSE_FULLSCREEN_SVG}</span>
                            </button>
                            <button class="attach-btn input-ctrl-btn btn-ghost" id="attach-button"
                                    title="${escapeHtml(t('Attach files — or drop or paste them here'))}"
                                    aria-label="${escapeHtml(t('Attach files'))}">
                                <span class="attach-icon">${PAPERCLIP_SVG}</span>
                            </button>
                        </input-controls-actions>
                        <input-controls-send>
                            <button class="composer-enrich-btn input-ctrl-btn btn-ghost is-empty" aria-disabled="true"
                                    title="${escapeHtml(t('Rewrite the prompt with more detail and context'))}"
                                    aria-label="${escapeHtml(t('Rewrite the prompt with more detail and context'))}">
                                <span class="composer-enrich-icon" aria-hidden="true" data-mode="idle">${AUTO_FIX_HIGH_SVG}</span>
                                <span class="composer-enrich-label">${escapeHtml(t('Enrich'))}</span>
                            </button>
                            <button class="new-thread-btn input-ctrl-btn btn-ghost" title="${escapeHtml(t('Create a new sub-thread'))}">
                                <span class="new-thread-arrow" aria-hidden="true">${THREAD_ARROW_SVG}</span>
                                <span class="new-thread-label">${escapeHtml(t('Thread'))}</span>
                            </button>
                            <button class="context-cache-warning-btn" id="context-cache-warning" hidden
                                    title="${escapeHtml(t('Items in the conversation have changed, so the next message will cause a cache-miss'))}"
                                    aria-label="${escapeHtml(t('Items in the conversation have changed, so the next message will cause a cache-miss'))}">
                                <span class="icon-warning" aria-hidden="true"></span>
                            </button>
                            <button class="send-btn is-empty" id="send-button"
                                    title="${escapeHtml(t('Send message'))}"
                                    aria-label="${escapeHtml(t('Send message'))}">
                                <span class="send-icon">${SEND_ARROW_SVG}</span>
                            </button>
                        </input-controls-send>
                    </input-controls-tools>
                </input-controls>
            </composer-box-wrapper>
            <composer-status-line>
                <strategy-selector data-help-anchor="strategy-picker"></strategy-selector>
                <permission-controls></permission-controls>
                <model-selector id="conversation-model-selector" data-help-anchor="model-picker"></model-selector>
            </composer-status-line>
        `;
    // Apply the touch layout synchronously, in the same frame as the DOM it
    // styles: deferring it would paint a touch row once with the desktop's
    // controls in it.
    this._applyTouchLayout();
    // Seed the placeholder synchronously: the textarea exists as of the write
    // above, and the box is on screen before the deferred setup below runs.
    this._updatePlaceholder();
    // Defer listener setup a frame so the just-written DOM is laid out. A box
    // removed before the frame binds nothing: no disconnect is left to release
    // it, and the next connect binds its own.
    requestAnimationFrame(() => {
      if (!this.isConnected) return;
      this.setupListeners();
      // Pass conversation to strategy selector and permission controls if already set
      if (this._conversation) {
        this.setConversation(this._conversation);
      }
    });
  }
}

customElements.define('composer-box', Composer);

/**
 * The Enrich command: what the Enrich button of the composer that holds focus
 * would do — rewrite its draft, stop a rewrite, or switch versions.
 * @returns {boolean} Whether a composer held focus to act on.
 */
export function enrichFocusedComposer() {
  const box = /** @type {Composer|null} */ (document.activeElement?.closest?.('composer-box') ?? null);
  if (!box) return false;
  activateEnrich(box);
  return true;
}

/**
 * The ⌘S / Ctrl+S command: save and clear the composer that holds focus — the
 * main column's or a sub-thread's. With focus anywhere else it does nothing,
 * but still claims the key, so the browser never opens its Save Page dialog.
 * @returns {boolean} Always true: the key is handled.
 */
export function saveAndClearFocusedComposer() {
  const box = /** @type {Composer|null} */ (document.activeElement?.closest?.('composer-box') ?? null);
  box?.saveAndClear();
  return true;
}

export default Composer;
