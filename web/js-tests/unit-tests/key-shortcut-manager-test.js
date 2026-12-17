//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * KeyShortcutManager + file-editing-permission unit tests.
 *
 * Covers the central shortcut table, platform-agnostic binding matching, the
 * customisation override seam, platform-correct display formatting, the
 * dispatcher's text-field policy for the bin chord, and the shared file-editing
 * toggle the "toggle file editing" shortcut drives. Tests are
 * platform-independent: display/matching assertions branch on the same exported
 * {@link isMac} the manager itself uses. The one suite that does register a
 * handler on a real dispatchable id puts the page's own handler back afterwards,
 * so the shared singleton is never left clobbered for other suites.
 * @module unit-tests/key-shortcut-manager-test
 */

import { assert } from '../utilities/test-helpers.js';
import { fetchJson } from '../../js/services/http.js';
import { apiUrl } from '../../js/utils/api-url.js';
import {
  t, setLocale, registerCatalog, unregisterCatalog, isPseudoLocalized, PSEUDO_LOCALE,
} from '../../sdk/lib/i18n.js';
import keyShortcutManager, {
  isMac,
  eventMatchesBinding,
  formatBindingForPlatform,
  EDIT_GESTURE_WINDOW_MS,
} from '../../js/services/key-shortcut-manager.js';
import * as shortcutModule from '../../js/services/key-shortcut-manager.js';
import { markPopupOpen } from '../../js/utils/popup-manager.js';
import { popupAwareShouldHandle } from '../../js/services/hold-to-cycle.js';
import {
  isFileEditingAllowed,
  toggleFileEditing,
  setFileEditingAllowed,
  isDefaultFileEditingOn,
  setDefaultFileEditingOn,
  DEFAULT_FILE_EDITING_META_KEY,
  WRITE_FILE_ITEM_TYPE,
} from '../../js/services/file-editing-permission.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * Build a fake KeyboardEvent carrying only the props eventMatchesBinding reads.
 * @param {object} overrides - Property overrides.
 * @returns {any} A minimal event-like object.
 */
function evt(overrides) {
  return { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', ...overrides };
}

/**
 * A minimal MessageThread stand-in backing the file-write permission rules with
 * a plain array — matches the getRulesFor/addRule/removeRule surface the helper
 * uses.
 * @returns {any} The fake thread.
 */
function fakeThread() {
  let rules = [];
  let n = 1;
  return {
    getRulesFor(type) { return rules.filter((r) => r.type === type); },
    addRule(type, rule) { rules.push({ id: `r${n++}`, type, ...rule }); },
    removeRule(id) { rules = rules.filter((r) => r.id !== id); },
    allRules() { return rules; },
  };
}

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<TestResult>} Aggregated results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  const mac = isMac();
  // The command modifier for this platform, as an event-prop override.
  const modProp = mac ? { metaKey: true } : { ctrlKey: true };

  /**
   * @param {string} label - Test label.
   * @param {() => (void | Promise<void>)} fn - Test body.
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // ── Definition table ────────────────────────────────────────────────
  await run('all() lists the expected command ids', () => {
    const ids = keyShortcutManager.all().map((d) => d.id);
    for (const id of ['jump-to-attention', 'new-conversation', 'bin-conversation',
      'toggle-file-editing', 'pause-conversation', 'undo', 'redo', 'zoom-in', 'zoom-out',
      'show-shortcuts', 'toggle-tool-grouping', 'strategy-switch', 'cycle-model',
      'cycle-thinking', 'open-model-picker']) {
      assert(ids.includes(id), `expected shortcut "${id}" in the table`);
    }
  });

  await run('byCategory() groups without dropping any shortcut', () => {
    const groups = keyShortcutManager.byCategory();
    const grouped = groups.reduce((n, g) => n + g.shortcuts.length, 0);
    assert(grouped === keyShortcutManager.all().length, 'grouped count must equal total');
    const cats = groups.map((g) => g.category);
    assert(new Set(cats).size === cats.length, 'each category should appear once');
  });

  // prev/next-tab pair a mac-only chord with a key that ships everywhere, so the
  // command itself is no longer platform-restricted — only one of its keys is.
  await run('prev/next-tab pair the mac-only ⌥⌘↑/↓ chord with Page Up/Down', () => {
    const ids = keyShortcutManager.all().map((d) => d.id);
    assert(ids.includes('prev-tab') && ids.includes('next-tab'), 'tab-nav commands present');
    // Asked for an EXPLICIT platform, so these hold whatever host runs the suite.
    const macPrev = keyShortcutManager.getBindings('prev-tab', true);
    const macNext = keyShortcutManager.getBindings('next-tab', true);
    assert(macPrev.length === 2 && macPrev[0].mod && macPrev[0].alt && macPrev[0].key === 'ArrowUp',
      'mac prev-tab leads with Mod+Alt+ArrowUp');
    assert(macNext.length === 2 && macNext[0].mod && macNext[0].alt && macNext[0].key === 'ArrowDown',
      'mac next-tab leads with Mod+Alt+ArrowDown');
    assert(macPrev[1].key === 'PageUp' && macNext[1].key === 'PageDown',
      'the Page keys follow the chord on macOS');
    // Off macOS the ⌥⌘ chord isn't shipped (Ctrl+Alt+Up collides with screen
    // rotation), so the Page key is all there is — and it is now the advertised one.
    const winPrev = keyShortcutManager.getBindings('prev-tab', false);
    const winNext = keyShortcutManager.getBindings('next-tab', false);
    assert(winPrev.length === 1 && winPrev[0].key === 'PageUp', 'off macOS prev-tab is PageUp alone');
    assert(winNext.length === 1 && winNext[0].key === 'PageDown', 'off macOS next-tab is PageDown alone');
    // The advertised binding follows the host platform.
    assert(keyShortcutManager.getBinding('prev-tab').key === (mac ? 'ArrowUp' : 'PageUp'),
      'the advertised prev-tab key suits the host');
    assert(formatBindingForPlatform(macPrev[0], true) === '⌥⌘↑', `prev-tab mac label wrong: ${formatBindingForPlatform(macPrev[0], true)}`);
    assert(formatBindingForPlatform(macNext[0], true) === '⌥⌘↓', `next-tab mac label wrong: ${formatBindingForPlatform(macNext[0], true)}`);
    assert(formatBindingForPlatform(macPrev[1], true) === '⇞', `PageUp mac glyph wrong: ${formatBindingForPlatform(macPrev[1], true)}`);
    assert(formatBindingForPlatform(winNext[0], false) === 'Page Down', `PageDown label wrong: ${formatBindingForPlatform(winNext[0], false)}`);
  });

  // The pinboard's pair answers the conversation list's, one axis over, and is
  // window-scoped: it is aimed at the floating board, so it fires over the
  // board's own panel token.
  await run('prev/next-pin mirror the tab pair and fire over the board', () => {
    const prev = keyShortcutManager.all().find((d) => d.id === 'prev-pin');
    const next = keyShortcutManager.all().find((d) => d.id === 'next-pin');
    assert(!!prev && !!next, 'the pinboard commands are listed, so they are customisable and documented');
    assert(prev.scope === 'window' && next.scope === 'window', 'both must fire over the floating board');
    const macPrev = keyShortcutManager.getBindings('prev-pin', true);
    const macNext = keyShortcutManager.getBindings('next-pin', true);
    assert(macPrev[0].mod && macPrev[0].alt && macPrev[0].key === 'ArrowLeft',
      'mac prev-pin leads with Mod+Alt+ArrowLeft, the tab chord one axis over');
    assert(formatBindingForPlatform(macNext[0], true) === '⌥⌘→',
      `next-pin mac label wrong: ${formatBindingForPlatform(macNext[0], true)}`);
    // Off macOS the ⌥⌘ chord is not shipped, for the reason the tab pair is not:
    // Ctrl+Alt+arrow is screen rotation and workspace switching.
    const winPrev = keyShortcutManager.getBindings('prev-pin', false);
    assert(winPrev.length === 1 && winPrev[0].mod && winPrev[0].key === 'PageUp',
      'off macOS prev-pin is Ctrl+Page Up alone');
    // The command modifier is what keeps it clear of the bare Page key that
    // switches conversation — which the case below pins from the other side.
    assert(eventMatchesBinding(winPrev[0], evt({ ...modProp, key: 'PageUp' })),
      'Mod+PageUp is the pinboard\'s');
    assert(!eventMatchesBinding(winPrev[0], evt({ key: 'PageUp' })),
      'and a bare PageUp is not');
  });

  // The Page keys are bare, so every modifier has to disqualify them: Shift+Page
  // selects a page of text in the composer, and the command modifier is free for
  // anything else to claim.
  await run('a bare Page key switches conversation, a modified one does not', () => {
    const prev = keyShortcutManager.getBindings('prev-tab', mac).find((b) => b.key === 'PageUp');
    const next = keyShortcutManager.getBindings('next-tab', mac).find((b) => b.key === 'PageDown');
    assert(eventMatchesBinding(prev, evt({ key: 'PageUp' })), 'PageUp should match prev-tab');
    assert(eventMatchesBinding(next, evt({ key: 'PageDown' })), 'PageDown should match next-tab');
    assert(!eventMatchesBinding(prev, evt({ key: 'PageDown' })), 'PageDown must not step backwards');
    assert(!eventMatchesBinding(prev, evt({ shiftKey: true, key: 'PageUp' })),
      'Shift+PageUp is a text selection, not a conversation switch');
    assert(!eventMatchesBinding(prev, evt({ ...modProp, key: 'PageUp' })), 'Mod+PageUp is left alone');
    assert(!eventMatchesBinding(prev, evt({ altKey: true, key: 'PageUp' })), 'Alt+PageUp is left alone');
  });

  // The Shift-ed Page keys move the tab the bare ones select, and stay clear of
  // them: prev-tab pins shift off, move-tab pins it on.
  await run('Shift+Page moves the conversation, and only Shift+Page does', () => {
    const up = keyShortcutManager.getBindings('move-tab-up', mac);
    const down = keyShortcutManager.getBindings('move-tab-down', mac);
    assert(up.length === 1 && down.length === 1, 'one key each, on every platform');
    assert(eventMatchesBinding(up[0], evt({ shiftKey: true, key: 'PageUp' })), 'Shift+PageUp moves up');
    assert(eventMatchesBinding(down[0], evt({ shiftKey: true, key: 'PageDown' })), 'Shift+PageDown moves down');
    assert(!eventMatchesBinding(up[0], evt({ key: 'PageUp' })), 'a bare PageUp selects, it does not move');
    assert(!eventMatchesBinding(up[0], evt({ ...modProp, shiftKey: true, key: 'PageUp' })),
      'Mod+Shift+PageUp is left alone');
    assert(formatBindingForPlatform(up[0], true) === '⇧⇞', `mac label wrong: ${formatBindingForPlatform(up[0], true)}`);
    assert(formatBindingForPlatform(down[0], false) === 'Shift+Page Down',
      `non-mac label wrong: ${formatBindingForPlatform(down[0], false)}`);
  });

  await run('toggle-tool-grouping is Mod+Alt+G and survives the ⌥ glyph remap', () => {
    const grouping = keyShortcutManager.getBinding('toggle-tool-grouping');
    assert(grouping.mod && grouping.alt && grouping.key === 'g', 'tool grouping is Mod+Alt+G');
    assert(formatBindingForPlatform(grouping, true) === '⌥⌘G',
      `mac label wrong: ${formatBindingForPlatform(grouping, true)}`);
    assert(formatBindingForPlatform(grouping, false) === 'Ctrl+Alt+G',
      `non-mac label wrong: ${formatBindingForPlatform(grouping, false)}`);
    // macOS reports the Option-modified glyph in `key` (⌥G → '©'), so the chord
    // only matches via the physical-code fallback.
    assert(eventMatchesBinding(grouping, evt({ ...modProp, altKey: true, key: '©', code: 'KeyG' })),
      'matches through the Option glyph via e.code');
    assert(!eventMatchesBinding(grouping, evt({ ...modProp, key: 'g' })),
      'bare Mod+G (find-next) must not toggle grouping');
  });

  await run('byCategoryForPlatform lists a command wherever it has a key', () => {
    const idsIn = (groups) => groups.flatMap((g) => g.shortcuts.map((s) => s.id));
    const onMac = idsIn(keyShortcutManager.byCategoryForPlatform(true));
    const offMac = idsIn(keyShortcutManager.byCategoryForPlatform(false));
    // Tab-nav keeps a key on both platforms (the Page keys), so both listings show
    // it — with the platform-restricted chord dropped from the non-mac one.
    assert(onMac.includes('prev-tab') && offMac.includes('prev-tab'), 'tab-nav is listed on both platforms');
    assert(onMac.includes('undo') && offMac.includes('undo'), 'unrestricted commands appear on both');
    assert(keyShortcutManager.getBindings('prev-tab', false).length === 1,
      'the non-mac listing shows only the keys that ship there');
    // byCategory() (unfiltered) still lists everything.
    assert(idsIn(keyShortcutManager.byCategory()).includes('prev-tab'), 'byCategory lists every command');
  });

  // ── Binding matching (platform-aware) ───────────────────────────────
  await run('undo matches Mod+Z but not Mod+Shift+Z', () => {
    const undo = keyShortcutManager.getBinding('undo');
    assert(eventMatchesBinding(undo, evt({ ...modProp, key: 'z' })), 'Mod+Z should match undo');
    assert(!eventMatchesBinding(undo, evt({ ...modProp, shiftKey: true, key: 'z' })),
      'Mod+Shift+Z should NOT match undo (shift is significant)');
  });

  await run('redo matches Mod+Shift+Z but not Mod+Z', () => {
    const redo = keyShortcutManager.getBinding('redo');
    assert(eventMatchesBinding(redo, evt({ ...modProp, shiftKey: true, key: 'z' })), 'Mod+Shift+Z should match redo');
    assert(!eventMatchesBinding(redo, evt({ ...modProp, key: 'z' })), 'Mod+Z should NOT match redo');
  });

  await run('a bare key (no mod) does not match a mod binding', () => {
    const undo = keyShortcutManager.getBinding('undo');
    assert(!eventMatchesBinding(undo, evt({ key: 'z' })), 'Z alone should not match undo');
  });

  await run('a mod binding tolerates the other command modifier being held too', () => {
    const undo = keyShortcutManager.getBinding('undo');
    // Both meta and ctrl set is how the header shortcut test dispatches
    // platform-agnostically; a command-modifier binding must still fire.
    assert(eventMatchesBinding(undo, evt({ metaKey: true, ctrlKey: true, key: 'z' })),
      'Cmd+Ctrl+Z should still match undo');
  });

  await run('a modifier-less binding rejects an extra command modifier', () => {
    const strat = keyShortcutManager.getBinding('strategy-switch'); // {shift:true, key:'Tab'}
    assert(eventMatchesBinding(strat, evt({ shiftKey: true, key: 'Tab' })), 'Shift+Tab should match strategy-switch');
    assert(!eventMatchesBinding(strat, evt({ ...modProp, shiftKey: true, key: 'Tab' })),
      'Mod+Shift+Tab should not match a modifier-less binding');
  });

  await run('strategy-switch matches the Linux ISO_Left_Tab keysym via e.code', () => {
    const strat = keyShortcutManager.getBinding('strategy-switch'); // {shift:true, key:'Tab'}
    // Linux/WebKit2GTK delivers Shift+Tab with the ISO_Left_Tab keysym, so `key`
    // is not 'Tab'; the physical `code` is still 'Tab' and must carry the match.
    assert(eventMatchesBinding(strat, evt({ shiftKey: true, key: 'ISO_Left_Tab', code: 'Tab' })),
      'Shift+ISO_Left_Tab with code Tab should match strategy-switch');
    // The code fallback must not bypass the modifier gate: an extra command
    // modifier still disqualifies the modifier-less binding.
    assert(!eventMatchesBinding(strat, evt({ ...modProp, shiftKey: true, key: 'ISO_Left_Tab', code: 'Tab' })),
      'Mod+Shift+ISO_Left_Tab must still be rejected');
  });

  await run('zoom-in folds the shifted "+" onto "=" and ignores Shift', () => {
    const zoomIn = keyShortcutManager.getBinding('zoom-in');
    assert(eventMatchesBinding(zoomIn, evt({ ...modProp, key: '=' })), 'Mod+= should match zoom-in');
    assert(eventMatchesBinding(zoomIn, evt({ ...modProp, key: '+' })), 'Mod++ should match zoom-in');
    assert(eventMatchesBinding(zoomIn, evt({ ...modProp, shiftKey: true, key: '+' })),
      'Mod+Shift++ should match zoom-in (shift not significant)');
  });

  await run('show-shortcuts matches Mod+/', () => {
    const showShortcuts = keyShortcutManager.getBinding('show-shortcuts');
    assert(showShortcuts.mod && showShortcuts.key === '/', 'show-shortcuts is Mod+/');
    assert(eventMatchesBinding(showShortcuts, evt({ ...modProp, key: '/' })),
      'Mod+/ should match show-shortcuts');
  });

  await run('open-settings matches Mod+, and fires from a text field', () => {
    const def = keyShortcutManager.all().find((d) => d.id === 'open-settings');
    const openSettingsBinding = def?.defaultBinding;
    assert(!!openSettingsBinding && openSettingsBinding.mod && openSettingsBinding.key === ',',
      'open-settings is Mod+,');
    assert(eventMatchesBinding(openSettingsBinding, evt({ ...modProp, key: ',' })),
      'Mod+, should match open-settings');
    assert(!!def && def.allowInInput === true, 'the composer holds focus almost always');
  });

  // ⌘, is every macOS browser's own Settings key; Ctrl+, is claimed by no browser
  // on Windows or Linux. So in a browser tab on macOS (this suite runs in one —
  // there is no native host here) the key is not bound, listed or advertised.
  await run('open-settings leaves ⌘, to a macOS browser and binds Ctrl+, elsewhere', () => {
    assert(keyShortcutManager.getBindings('open-settings', true).length === 0,
      'a macOS browser tab keeps ⌘, for its own Settings');
    assert(keyShortcutManager.getBindings('open-settings', false).length === 1,
      'Ctrl+, opens Settings in a browser tab off macOS');
  });

  // A Windows or Linux desktop window has no menu bar to carry Exit, so
  // Ctrl+Shift+Q quits there. ⌘⇧Q is macOS's Log Out, so the Mac never has it,
  // and a browser tab off macOS leaves the chord to the browser.
  await run('quit is Ctrl+Shift+Q in a Windows/Linux desktop window and nowhere else', () => {
    const desktop = keyShortcutManager.getBindings('quit', false, true);
    assert(desktop.length === 1 && formatBindingForPlatform(desktop[0], false) === 'Ctrl+Shift+Q',
      `a Windows/Linux desktop window quits on Ctrl+Shift+Q, got [${desktop.map((b) => formatBindingForPlatform(b, false))}]`);
    assert(eventMatchesBinding(desktop[0], evt({ ...modProp, shiftKey: true, key: 'Q' })), 'the chord matches');
    assert(!eventMatchesBinding(desktop[0], evt({ ...modProp, key: 'q' })), 'without Shift it does not');
    assert(keyShortcutManager.getBindings('quit', true, true).length === 0, 'a Mac window leaves ⌘⇧Q to Log Out');
    assert(keyShortcutManager.getBindings('quit', true, false).length === 0, 'and so does a Mac browser tab');
    assert(keyShortcutManager.getBindings('quit', false, false).length === 0,
      'a browser tab off macOS leaves Ctrl+Shift+Q to the browser');

    const idsIn = (groups) => groups.flatMap((g) => g.shortcuts.map((s) => s.id));
    assert(idsIn(keyShortcutManager.byCategoryForPlatform(false, true)).includes('quit'),
      'a Windows/Linux desktop window lists it');
    assert(!idsIn(keyShortcutManager.byCategoryForPlatform(true, true)).includes('quit'), 'a Mac window does not');
    assert(!idsIn(keyShortcutManager.byCategoryForPlatform(false, false)).includes('quit'),
      'nor does a browser tab off macOS');
    assert(!idsIn(shortcutModule.shortcutTableForPlatform(true)).includes('quit'), 'nor the macOS key table');
  });

  // Going between projects: ⌘K the session switcher's hold-to-cycle gesture,
  // ⇧⌘J the next wait in any project (⌘J's twin, so ⌘J does not answer a
  // Shifted J), and ⌘1–9 the app's Nth window, which every browser keeps for
  // its own tabs — so only a desktop window has them. The switcher is the one
  // list of sessions: ⌘K is its key and nothing else's, and the controller
  // that drives the gesture dispatches it, so the manager never does.
  await run('the project keys: ⌘K the switcher\'s alone, ⇧⌘J beside ⌘J, ⌘1–9 on the desktop only', () => {
    const one = (/** @type {string} */ id, mac = isMac(), host = false) => keyShortcutManager.getBindings(id, mac, host)[0];
    const modK = evt({ ...modProp, key: 'k' });
    for (const host of [false, true]) {
      const onK = keyShortcutManager.all().filter((d) => keyShortcutManager.getBindings(d.id, isMac(), host)
        .some((b) => eventMatchesBinding(b, modK)));
      assert(onK.map((d) => d.id).join() === 'switch-session',
        `Mod+K in a ${host ? 'desktop window' : 'browser tab'} is bound to [${onK.map((d) => d.id).join(', ')}], want switch-session alone`);
    }
    const sw = keyShortcutManager.all().find((d) => d.id === 'switch-session');
    assert(sw?.external === true, 'switch-session is dispatched by its gesture controller, not the manager');
    assert(!eventMatchesBinding(/** @type {any} */ (one('switch-session')), evt({ ...modProp, shiftKey: true, key: 'K' })),
      'Mod+Shift+K is not the switcher');
    assert(!keyShortcutManager.all().some((d) => d.id === 'open-home'), 'the Home overlay\'s key is gone');

    const jump = one('jump-to-attention');
    const anywhere = one('jump-to-attention-anywhere');
    assert(!!jump && !!anywhere, 'a jump key is missing');
    const shiftJ = evt({ ...modProp, shiftKey: true, key: 'J' });
    assert(eventMatchesBinding(/** @type {any} */ (anywhere), shiftJ), 'Mod+Shift+J does not jump anywhere');
    assert(!eventMatchesBinding(/** @type {any} */ (jump), shiftJ), 'Mod+Shift+J still jumps within the project');
    assert(eventMatchesBinding(/** @type {any} */ (jump), evt({ ...modProp, key: 'j' })), 'Mod+J no longer jumps within the project');
    assert(!eventMatchesBinding(/** @type {any} */ (anywhere), evt({ ...modProp, key: 'j' })), 'Mod+J jumps anywhere');
    assert(keyShortcutManager.all().find((d) => d.id === 'jump-to-attention-anywhere')?.allowInInput === true, 'jump-anywhere does not fire while typing');

    for (let n = 1; n <= 9; n++) {
      const id = `switch-window-${n}`;
      assert(keyShortcutManager.all().find((d) => d.id === id)?.external === true,
        `${id} is the desktop app's to dispatch, natively, so it reaches every window`);
      for (const mac of [true, false]) {
        assert(keyShortcutManager.getBindings(id, mac, false).length === 0, `${id} is bound in a ${mac ? 'Mac' : 'Windows/Linux'} browser tab`);
        const desk = keyShortcutManager.getBindings(id, mac, true)[0];
        assert(!!desk && desk.mod === true && desk.key === String(n) && !desk.shift && !desk.alt,
          `${id} in a ${mac ? 'Mac' : 'Windows/Linux'} window is ${JSON.stringify(desk)}`);
      }
    }
  });

  // This suite runs in a browser tab, which on every platform leaves the chord
  // alone: the handler is never reached and the press is not taken.
  await run('Ctrl+Shift+Q reaches no handler in a browser tab', () => {
    const appHandler = keyShortcutManager._handlers.get('quit');
    let count = 0;
    const unregister = keyShortcutManager.register('quit', () => { count += 1; return true; });
    try {
      const e = new KeyboardEvent('keydown', {
        key: 'Q', shiftKey: true, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true,
      });
      document.body.dispatchEvent(e);
      assert(count === 0 && !e.defaultPrevented, 'the browser keeps the chord');
    } finally {
      unregister();
      if (appHandler) keyShortcutManager._handlers.set('quit', appHandler);
    }
  });

  await run('alt bindings match the macOS Option glyph via the code fallback', () => {
    const cycleModel = keyShortcutManager.getBinding('cycle-model');
    assert(cycleModel.mod && cycleModel.alt && cycleModel.key === 'm', 'cycle-model is Mod+Alt+M');
    // Windows/Linux report the base letter in `key`.
    assert(eventMatchesBinding(cycleModel, evt({ ...modProp, altKey: true, key: 'm', code: 'KeyM' })),
      'Mod+Alt+m should match cycle-model');
    // macOS reports the Option-modified glyph ('µ' for ⌥M, '†' for ⌥T) — the
    // physical `code` carries the match there.
    assert(eventMatchesBinding(cycleModel, evt({ ...modProp, altKey: true, key: 'µ', code: 'KeyM' })),
      'Mod+Alt+µ (macOS ⌥M glyph) should match cycle-model via code');
    const cycleThinking = keyShortcutManager.getBinding('cycle-thinking');
    assert(eventMatchesBinding(cycleThinking, evt({ ...modProp, altKey: true, key: '†', code: 'KeyT' })),
      'Mod+Alt+† (macOS ⌥T glyph) should match cycle-thinking via code');
    // The code fallback is Alt-only: without Alt the glyph must not match.
    assert(!eventMatchesBinding(cycleModel, evt({ ...modProp, key: 'µ', code: 'KeyM' })),
      'no Alt ⇒ no code fallback');
    // And the wrong physical key must not match even with the modifiers right.
    assert(!eventMatchesBinding(cycleModel, evt({ ...modProp, altKey: true, key: 'µ', code: 'KeyN' })),
      'a different code must not match');
  });

  // Cycling the model (⌥⌘M) and opening the picker (⇧⌥⌘M) are one Shift apart,
  // and an omitted shift is TOLERANT — so cycle-model pins shift:false or the
  // Shift-ed chord fires both. It would win, too: the cycler matches on its own
  // capture listener, ahead of the command table.
  await run('Shift disambiguates cycling the model from opening the picker', () => {
    const cycle = keyShortcutManager.getBinding('cycle-model');
    const open = keyShortcutManager.getBinding('open-model-picker');
    assert(open.mod && open.alt && open.shift === true && open.key === 'm',
      'open-model-picker is Mod+Alt+Shift+M');
    const shifted = evt({ ...modProp, altKey: true, shiftKey: true, key: 'm', code: 'KeyM' });
    assert(eventMatchesBinding(open, shifted), '⇧⌥⌘M should open the picker');
    assert(!eventMatchesBinding(cycle, shifted), '⇧⌥⌘M must not also reach the cycler');
    const plain = evt({ ...modProp, altKey: true, key: 'm', code: 'KeyM' });
    assert(eventMatchesBinding(cycle, plain), '⌥⌘M should still cycle the model');
    assert(!eventMatchesBinding(open, plain), '⌥⌘M must not open the picker');
  });

  await run('open-model-picker fires from a text field, dispatched by the manager', () => {
    const def = keyShortcutManager.all().find((d) => d.id === 'open-model-picker');
    assert(!!def && def.allowInInput === true,
      'the composer is where it is pressed, so it must fire inside an input');
    assert(!def.external,
      'one press, one action — nothing here needs a hold gesture to dispatch it');
  });

  await run('an unwanted Alt modifier blocks the match', () => {
    const newConv = keyShortcutManager.getBinding('new-conversation');
    assert(eventMatchesBinding(newConv, evt({ ...modProp, key: 'n' })), 'Mod+N should match new-conversation');
    assert(!eventMatchesBinding(newConv, evt({ ...modProp, altKey: true, key: 'n' })),
      'Mod+Alt+N should not match a non-Alt binding');
  });

  // New tab (⌘N) vs New window (⇧⌘N) must not overlap: new-conversation pins
  // shift:false so ⇧⌘N doesn't also open a tab, and new-window owns ⇧⌘N.
  await run('Shift disambiguates New tab (⌘N) from New window (⇧⌘N)', () => {
    const newConv = keyShortcutManager.getBinding('new-conversation');
    const newWin = keyShortcutManager.getBinding('new-window');
    assert(!eventMatchesBinding(newConv, evt({ ...modProp, shiftKey: true, key: 'n' })),
      'Mod+Shift+N must NOT match new-conversation');
    assert(eventMatchesBinding(newWin, evt({ ...modProp, shiftKey: true, key: 'n' })),
      'Mod+Shift+N should match new-window');
    assert(!eventMatchesBinding(newWin, evt({ ...modProp, key: 'n' })),
      'bare Mod+N must NOT match new-window');
  });

  // A browser keeps ⌘N/Ctrl+N for its own New window and never delivers it to
  // the page, so in a browser tab the primary binding cannot fire at all. The
  // ⌥N/Alt+N alias is the key that reaches the command on every surface.
  await run('new-conversation answers to its Alt+N alias as well as Mod+N', () => {
    const bindings = keyShortcutManager.getBindings('new-conversation');
    assert(bindings.length === 2, `expected primary + alias, got ${bindings.length}`);
    const matches = (e) => bindings.some((b) => eventMatchesBinding(b, e));
    assert(matches(evt({ ...modProp, key: 'n' })), 'Mod+N should still create a conversation');
    assert(matches(evt({ altKey: true, key: 'n' })), 'Alt+N should create a conversation');
    // macOS reports the Option-modified glyph (⌥N is the '˜' dead key), so the
    // physical `code` carries the match there.
    assert(matches(evt({ altKey: true, key: '˜', code: 'KeyN' })),
      'macOS ⌥N glyph should match the alias via code');
    // The alias is Alt ALONE: with the command modifier down neither binding
    // matches, so ⌥⌘N/Ctrl+Alt+N stays free for a future command.
    assert(!matches(evt({ ...modProp, altKey: true, key: 'n', code: 'KeyN' })),
      'Mod+Alt+N must match neither the binding nor its alias');
    // getBinding stays the single advertised combo (tooltips show one key).
    const advertised = keyShortcutManager.getBinding('new-conversation');
    assert(advertised.mod && !advertised.alt && advertised.key === 'n',
      'the advertised binding is still Mod+N');
    // A command without aliases reports exactly its one binding.
    assert(keyShortcutManager.getBindings('undo').length === 1, 'unaliased command has one binding');
    assert(keyShortcutManager.getBindings('does-not-exist').length === 0, 'unknown id has no bindings');
  });

  await run('a user override replaces a command\u2019s keys, aliases included', () => {
    keyShortcutManager.setBinding('new-conversation', { mod: true, key: 'k' });
    try {
      const bindings = keyShortcutManager.getBindings('new-conversation');
      assert(bindings.length === 1, 'an overridden command answers only to the chosen key');
      assert(eventMatchesBinding(bindings[0], evt({ ...modProp, key: 'k' })), 'the override matches');
      assert(!bindings.some((b) => eventMatchesBinding(b, evt({ altKey: true, key: 'n' }))),
        'the shipped alias is gone once the user picks their own key');
    } finally {
      keyShortcutManager.setBinding('new-conversation', null);
    }
    assert(keyShortcutManager.getBindings('new-conversation').length === 2, 'clearing restores the defaults');
  });

  // ── Display formatting (platform-correct) ───────────────────────────
  await run('formatBinding renders platform-correct labels', () => {
    assert(keyShortcutManager.formatBinding('undo') === (mac ? '⌘Z' : 'Ctrl+Z'),
      `undo label wrong: ${keyShortcutManager.formatBinding('undo')}`);
    assert(keyShortcutManager.formatBinding('redo') === (mac ? '⇧⌘Z' : 'Ctrl+Shift+Z'),
      `redo label wrong: ${keyShortcutManager.formatBinding('redo')}`);
    assert(keyShortcutManager.formatBinding('bin-conversation') === (mac ? '⌘⌫' : 'Ctrl+Backspace'),
      `bin label wrong: ${keyShortcutManager.formatBinding('bin-conversation')}`);
    assert(keyShortcutManager.formatBinding('zoom-in') === (mac ? '⌘+' : 'Ctrl++'),
      `zoom-in label wrong: ${keyShortcutManager.formatBinding('zoom-in')}`);
    assert(keyShortcutManager.formatBinding('does-not-exist') === '', 'unknown id formats to empty string');
    // formatBindings renders the whole key set (primary first), so a listing can
    // show an alias that formatBinding's single advertised combo would hide.
    const combos = keyShortcutManager.formatBindings('new-conversation');
    assert(combos.length === 2, `expected two labels, got: ${combos.join(', ')}`);
    assert(combos[0] === keyShortcutManager.formatBinding('new-conversation'), 'the advertised combo leads');
    assert(combos[1] === (mac ? '⌥N' : 'Alt+N'), `alias label wrong: ${combos[1]}`);
    assert(keyShortcutManager.formatBindings('does-not-exist').length === 0, 'unknown id formats to no labels');
  });

  // formatBindingForPlatform renders for an EXPLICIT platform, independent of
  // the running host — the seam the About-Juggler help corpus uses to describe
  // shortcuts for session.platform rather than the client's navigator.
  await run('formatBindingForPlatform renders both platforms regardless of host', () => {
    const redo = keyShortcutManager.getBinding('redo');
    assert(formatBindingForPlatform(redo, true) === '⇧⌘Z', `mac redo wrong: ${formatBindingForPlatform(redo, true)}`);
    assert(formatBindingForPlatform(redo, false) === 'Ctrl+Shift+Z', `non-mac redo wrong: ${formatBindingForPlatform(redo, false)}`);
    const bin = keyShortcutManager.getBinding('bin-conversation');
    assert(formatBindingForPlatform(bin, true) === '⌘⌫', `mac bin wrong: ${formatBindingForPlatform(bin, true)}`);
    assert(formatBindingForPlatform(bin, false) === 'Ctrl+Backspace', `non-mac bin wrong: ${formatBindingForPlatform(bin, false)}`);
    // And it agrees with the navigator-based instance method on this host.
    assert(formatBindingForPlatform(redo, mac) === keyShortcutManager.formatBinding('redo'),
      'explicit-platform formatter should match formatBinding on this host');
  });

  // ── Customisation override seam ─────────────────────────────────────
  await run('setBinding overrides and reverts the effective binding', () => {
    const original = keyShortcutManager.getBinding('undo');
    try {
      keyShortcutManager.setBinding('undo', { mod: true, key: 'y' });
      assert(keyShortcutManager.getBinding('undo').key === 'y', 'override should take effect');
      assert(keyShortcutManager.formatBinding('undo') === (mac ? '⌘Y' : 'Ctrl+Y'), 'display reflects override');
    } finally {
      keyShortcutManager.setBinding('undo', null);
    }
    assert(keyShortcutManager.getBinding('undo').key === original.key, 'clearing reverts to default');
  });

  // ── register() guards (no real handler mutation) ────────────────────
  await run('register() ignores unknown and external ids, returning a noop', () => {
    const a = keyShortcutManager.register('no-such-shortcut', () => true);
    const b = keyShortcutManager.register('strategy-switch', () => true); // external — rejected
    assert(typeof a === 'function' && typeof b === 'function', 'register always returns an unregister function');
    // Neither call should throw or take effect; nothing to assert beyond the noop.
    a();
    b();
  });

  // ── Dispatcher: the 'empty' input policy and its editing cooldown ────
  // ⌘⌫ / Ctrl+⌫ deletes text in a composer and bins the conversation when the
  // composer is empty, so these drive the manager's real document listener with
  // a real textarea as the target: every gate under test (is it editable, is it
  // empty, was the chord just deleting text) reads the live event.

  /**
   * Press the bin chord at an element. Both command modifiers are set so the
   * binding matches whichever one this platform calls `mod`.
   * @param {EventTarget} target - Element to dispatch from; the event bubbles to document.
   * @param {boolean} [repeat] - Mark the press as an auto-repeat (key held down).
   * @returns {void}
   */
  const pressBinChord = (target, repeat = false) => {
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Backspace', metaKey: true, ctrlKey: true, repeat, bubbles: true, cancelable: true,
    }));
  };

  /**
   * Run a test body with a counting stand-in for the real bin command, then put
   * the app's own handler back — the singleton is shared with the live page.
   * @param {function({presses: function(): number, textarea: HTMLTextAreaElement}): (void|Promise<void>)} fn
   * @returns {Promise<void>} Resolves when the body has run and the handler is restored.
   */
  const withBinChord = async (fn) => {
    const appHandler = keyShortcutManager._handlers.get('bin-conversation');
    keyShortcutManager._lastEditingUseAt.delete('bin-conversation');
    let count = 0;
    const unregister = keyShortcutManager.register('bin-conversation', () => { count += 1; return true; });
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    try {
      await fn({ presses: () => count, textarea });
    } finally {
      unregister();
      if (appHandler) keyShortcutManager._handlers.set('bin-conversation', appHandler);
      keyShortcutManager._lastEditingUseAt.delete('bin-conversation');
      textarea.remove();
    }
  };

  await run('the bin chord fires from an empty composer, not from a draft', () => withBinChord(({ presses, textarea }) => {
    pressBinChord(textarea);
    assert(presses() === 1, 'an empty composer hands the chord to the command');
    textarea.value = 'a draft';
    pressBinChord(textarea);
    assert(presses() === 1, 'a composer with text keeps the chord for its own delete');
  }));

  await run('the press after the one that emptied a composer does not bin', () => withBinChord(({ presses, textarea }) => {
    textarea.value = 'the last word';
    pressBinChord(textarea); // deletes the text, natively — the field ends up empty
    textarea.value = '';
    pressBinChord(textarea); // the press one too many
    assert(presses() === 0, 'a press moments after deleting text must not bin');
    // A cooldown, not a latch: once the gesture is over the same press bins.
    keyShortcutManager._lastEditingUseAt.set('bin-conversation', Date.now() - EDIT_GESTURE_WINDOW_MS - 1);
    pressBinChord(textarea);
    assert(presses() === 1, 'the chord still bins when it isn\u2019t following an edit');
  }));

  await run('holding the chord down to eat a draft never runs into the bin', () => withBinChord(({ presses, textarea }) => {
    // The window is judged by Date.now(), so the clock is the test's: with the
    // real one, any pause between two presses meant to land inside the window
    // could carry the second outside it. Every press below is synchronous, so
    // nothing else on the page reads the stand-in.
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      textarea.value = 'a draft being eaten word by word';
      pressBinChord(textarea, true);
      textarea.value = '';
      // Hold the key across the moment the first press's window would expire:
      // each repeat carries the window along.
      clock += EDIT_GESTURE_WINDOW_MS - 60;
      pressBinChord(textarea, true);
      clock += 120;
      pressBinChord(textarea, true);
    } finally {
      Date.now = realNow;
    }
    assert(presses() === 0, 'auto-repeat extends the cooldown for as long as the key is held');
  }));

  // ── Dispatcher: the 'unscrolled' input policy ───────────────────────
  // ⇧⇞ selects a page of text, which a field only has to give when it holds
  // more than it shows. Driven through the real listener with a real textarea,
  // sized so that one draft fits and another overflows.
  await run('Shift+PageUp moves the tab from a draft that fits, not from one that scrolls', async () => {
    const appHandler = keyShortcutManager._handlers.get('move-tab-up');
    let count = 0;
    const unregister = keyShortcutManager.register('move-tab-up', () => { count += 1; return true; });
    const textarea = document.createElement('textarea');
    textarea.style.cssText = 'height:60px;font-size:12px;line-height:14px;padding:0;overflow:auto;';
    document.body.appendChild(textarea);
    /** @returns {KeyboardEvent} The press, after dispatch. */
    const press = () => {
      const e = new KeyboardEvent('keydown', { key: 'PageUp', shiftKey: true, bubbles: true, cancelable: true });
      textarea.dispatchEvent(e);
      return e;
    };
    try {
      textarea.value = 'a short draft';
      assert(press().defaultPrevented && count === 1, 'a draft that fits hands the key to the command');
      textarea.value = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
      assert(textarea.scrollHeight > textarea.clientHeight + 1, 'the fixture must overflow');
      const e = press();
      assert(count === 1, 'a draft with a page to select keeps the key');
      assert(!e.defaultPrevented, 'and the press is left to the field\u2019s own selection');
    } finally {
      unregister();
      if (appHandler) keyShortcutManager._handlers.set('move-tab-up', appHandler);
      textarea.remove();
    }
  });

  // ── File-editing permission toggle ──────────────────────────────────
  await run('toggleFileEditing turns editing on then off', () => {
    const mt = fakeThread();
    assert(isFileEditingAllowed(mt) === false, 'starts disallowed');

    assert(toggleFileEditing(mt) === true, 'first toggle returns the new (on) state');
    assert(isFileEditingAllowed(mt) === true, 'editing now allowed');
    const on = mt.getRulesFor(WRITE_FILE_ITEM_TYPE).filter((r) => r.kind === 'boolean');
    assert(on.length === 1 && on[0].value === true && on[0].scope === 'conversation',
      'exactly one conversation-scoped value:true rule');

    assert(toggleFileEditing(mt) === false, 'second toggle returns the new (off) state');
    assert(isFileEditingAllowed(mt) === false, 'editing now disallowed');
    assert(mt.getRulesFor(WRITE_FILE_ITEM_TYPE).filter((r) => r.kind === 'boolean').length === 0,
      'no boolean rules remain when off');
  });

  await run('toggleFileEditing normalises a stale value:false rule when turning on', () => {
    const mt = fakeThread();
    mt.addRule(WRITE_FILE_ITEM_TYPE, { kind: 'boolean', value: false, scope: 'conversation' });
    assert(isFileEditingAllowed(mt) === false, 'value:false is not "allowed"');
    assert(toggleFileEditing(mt) === true, 'toggle turns editing on');
    const booleans = mt.getRulesFor(WRITE_FILE_ITEM_TYPE).filter((r) => r.kind === 'boolean');
    assert(booleans.length === 1 && booleans[0].value === true, 'stale rule replaced by a single value:true');
  });

  await run('setFileEditingAllowed sets an explicit state idempotently', () => {
    const mt = fakeThread();
    assert(setFileEditingAllowed(mt, true) === true, 'enabling returns true');
    assert(isFileEditingAllowed(mt) === true, 'editing allowed after enable');
    // Re-enabling must not stack duplicate rules.
    setFileEditingAllowed(mt, true);
    assert(mt.getRulesFor(WRITE_FILE_ITEM_TYPE).filter((r) => r.kind === 'boolean').length === 1,
      'still exactly one boolean rule after a redundant enable');
    assert(setFileEditingAllowed(mt, false) === false, 'disabling returns false');
    assert(isFileEditingAllowed(mt) === false, 'editing disallowed after disable');
    assert(mt.getRulesFor(WRITE_FILE_ITEM_TYPE).filter((r) => r.kind === 'boolean').length === 0,
      'no boolean rules remain when disabled');
  });

  // ── Background navigation stand-down ────────────────────────────────
  // The document-level arrow handlers (conversation nav, tab-list nav) act on
  // the app BEHIND focus, so they share one rule for when a key is not theirs.
  await run('backgroundNavStandsDown yields to text fields, selects and editables', () => {
    /** @type {HTMLElement[]} */
    const made = [];
    try {
      for (const tag of ['input', 'textarea', 'select']) {
        const el = document.createElement(tag);
        document.body.appendChild(el);
        made.push(el);
        assert(keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target: el })),
          `an arrow key in a <${tag}> is the field's to handle, not the transcript's behind it`);
      }
      const editable = document.createElement('div');
      editable.contentEditable = 'true';
      document.body.appendChild(editable);
      made.push(editable);
      assert(keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target: editable })),
        'a contenteditable owns its arrows');

      const plain = document.createElement('div');
      document.body.appendChild(plain);
      made.push(plain);
      assert(!keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target: plain })),
        'a key on a plain element is background navigation');
    } finally {
      for (const el of made) el.remove();
    }
  });

  await run('backgroundNavStandsDown yields to an action-confirmation widget', () => {
    const widget = document.createElement('action-confirmation');
    const button = document.createElement('button');
    widget.appendChild(button);
    document.body.appendChild(widget);
    try {
      assert(keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target: button })),
        'focus inside an approval widget keeps its arrow/Enter/Escape keys');
    } finally {
      widget.remove();
    }
  });

  await run('backgroundNavStandsDown takes a keydown aimed at the document itself', () => {
    // With nothing focused, or a key dispatched at document, the target is the
    // Document: no tagName and no closest(). It is background navigation, and
    // asking must not throw out of the listener that asked.
    for (const target of [document, null]) {
      let verdict;
      try {
        verdict = keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target }));
      } catch (e) {
        throw new Error(`threw for a ${target ? 'Document' : 'null'} target: ${e instanceof Error ? e.message : e}`, { cause: e });
      }
      assert(verdict === false, `a ${target ? 'Document' : 'null'} target is not a field, got ${verdict}`);
    }
  });

  await run('backgroundNavStandsDown defers to suppressedByOverlay', () => {
    const mgr = /** @type {any} */ (keyShortcutManager);
    const own = Object.prototype.hasOwnProperty.call(mgr, 'suppressedByOverlay');
    const was = mgr.suppressedByOverlay;
    mgr.suppressedByOverlay = () => true;
    try {
      assert(keyShortcutManager.backgroundNavStandsDown(/** @type {any} */ ({ target: document.body })),
        'an open overlay owns the keyboard, so navigation behind it stands down');
    } finally {
      if (own) mgr.suppressedByOverlay = was; else delete mgr.suppressedByOverlay;
    }
  });

  // ── Scope: which open surfaces a command fires over ─────────────────
  /**
   * Stand counting handlers in for real commands, putting the page's own back
   * afterwards.
   * @param {string[]} ids - The commands.
   * @param {(fired: Set<string>, setResult: (id: string, acted: boolean) => void) => (void|Promise<void>)} fn
   */
  const withStubs = async (ids, fn) => {
    const handlers = /** @type {any} */ (keyShortcutManager)._handlers;
    const saved = new Map(ids.map((id) => [id, handlers.get(id)]));
    /** @type {Set<string>} */
    const fired = new Set();
    /** @type {Map<string, boolean>} */
    const results = new Map();
    const unregister = ids.map((id) => keyShortcutManager.register(id, () => {
      fired.add(id);
      return results.get(id) ?? true;
    }));
    try {
      await fn(fired, (id, acted) => { results.set(id, acted); });
    } finally {
      for (const undo of unregister) undo();
      for (const [id, handler] of saved) if (handler) handlers.set(id, handler);
    }
  };
  /**
   * Press a chord at the page.
   * @param {object} props - Key and modifiers.
   * @returns {KeyboardEvent} The dispatched event.
   */
  const pressKey = (props) => {
    const e = new KeyboardEvent('keydown', { ...props, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e;
  };
  // One command of each scope (key-shortcut-manager.js ShortcutScope) pressed
  // with each kind of surface open (popup-manager.js PopupKind). Workspace keys
  // stand down for anything in front; window keys only for a modal waiting on
  // the user, closing a menu once they have acted; app keys for nothing.
  await run('each scope fires over exactly the surfaces its contract names', async () => {
    const ids = { workspace: 'jump-to-attention', window: 'jump-to-attention-anywhere', app: 'zoom-in' };
    const chords = {
      workspace: { ...modProp, key: 'j' },
      window: { ...modProp, shiftKey: true, key: 'J' },
      app: { ...modProp, key: '=' },
    };
    /** @type {Record<string, Record<string, boolean>>} */
    const want = {
      none: { workspace: true, window: true, app: true },
      transient: { workspace: false, window: true, app: true },
      panel: { workspace: false, window: true, app: true },
      modal: { workspace: false, window: false, app: true },
    };
    await withStubs(Object.values(ids), (fired) => {
      for (const [kind, row] of Object.entries(want)) {
        for (const scope of /** @type {Array<keyof typeof ids>} */ (['workspace', 'window', 'app'])) {
          let closed = 0;
          /** @type {(() => void)|null} */
          let release = null;
          if (kind !== 'none') {
            release = markPopupOpen(() => { closed += 1; release?.(); }, { kind: /** @type {any} */ (kind) });
          }
          try {
            fired.clear();
            const e = pressKey(chords[scope]);
            const did = fired.has(ids[scope]);
            assert(did === row[scope], `a ${scope} command over ${kind}: fired ${did}, want ${row[scope]}`);
            assert(e.defaultPrevented === did, `a ${scope} command over ${kind} took the key without acting, or the reverse`);
            const wantClosed = kind === 'transient' && scope === 'window' ? 1 : 0;
            assert(closed === wantClosed, `a ${scope} command over ${kind} closed it ${closed} times, want ${wantClosed}`);
          } finally {
            release?.();
          }
        }
      }
    });
  });

  await run('a window command closes only the menus it left, and only once it acts', async () => {
    await withStubs(['jump-to-attention-anywhere'], (_fired, setResult) => {
      let closed = 0;
      /** @type {(() => void)|null} */
      let release = markPopupOpen(() => { closed += 1; release?.(); release = null; }, { kind: 'transient' });
      try {
        setResult('jump-to-attention-anywhere', false);
        pressKey({ ...modProp, shiftKey: true, key: 'J' });
        assert(closed === 0, 'a press with nothing to do must leave the menu open');
      } finally {
        release?.();
      }
      // What the command itself opens is not left behind.
      /** @type {(() => void)|null} */
      let opened = null;
      let openedClosed = 0;
      const handlers = /** @type {any} */ (keyShortcutManager)._handlers;
      handlers.set('jump-to-attention-anywhere', () => {
        opened = markPopupOpen(() => { openedClosed += 1; }, { kind: 'transient' });
        return true;
      });
      try {
        pressKey({ ...modProp, shiftKey: true, key: 'J' });
        assert(opened !== null && openedClosed === 0, 'the menu the command opened must stay open');
      } finally {
        /** @type {any} */ (opened)?.();
        handlers.delete('jump-to-attention-anywhere');
      }
    });
  });

  // The cyclers and ⌘K dispatch their own chords; their gate is the same rule.
  await run('a gesture gate follows the same scope rule', () => {
    const windowGate = popupAwareShouldHandle(['own-hud'], 'window');
    const workspaceGate = popupAwareShouldHandle(['own-hud']);
    for (const [kind, wantWindow] of /** @type {Array<[any, boolean]>} */ ([['transient', true], ['panel', true], ['modal', false]])) {
      const release = markPopupOpen(() => {}, { kind });
      try {
        assert(windowGate(null) === wantWindow, `a window gesture over ${kind}: want ${wantWindow}`);
        assert(workspaceGate(null) === false, `a workspace gesture over ${kind} must stand down`);
      } finally {
        release();
      }
    }
    const own = markPopupOpen(() => {}, { id: 'own-hud', kind: 'modal' });
    try {
      assert(windowGate(null) && workspaceGate(null), 'a gesture\'s own HUD is never in its way');
    } finally {
      own();
    }
  });

  await run('a surface in front claims its command, whatever the command\'s scope', async () => {
    await withStubs(['jump-to-attention'], (fired) => {
      let claimed = 0;
      let take = true;
      const unclaim = keyShortcutManager.claim('jump-to-attention', 'probe-surface', () => {
        claimed += 1;
        return take;
      });
      const chord = { ...modProp, key: 'j' };
      try {
        const panel = markPopupOpen(() => {}, { id: 'probe-surface', kind: 'panel' });
        try {
          const e = pressKey(chord);
          assert(claimed === 1 && !fired.size && e.defaultPrevented,
            'the panel in front takes the workspace command its own token stands down');
          const modal = markPopupOpen(() => {});
          try {
            pressKey(chord);
            assert(claimed === 1 && !fired.size, 'a modal over the surface is in front: the claim is not asked');
          } finally {
            modal();
          }
        } finally {
          panel();
        }
        // A surface holding no token is in front only while nothing is open.
        take = false;
        pressKey(chord);
        assert(claimed === 2 && fired.has('jump-to-attention'), 'a claim that passes leaves the key to the command');
        fired.clear();
        take = true;
        const menu = markPopupOpen(() => {}, { id: 'other', kind: 'transient' });
        try {
          pressKey(chord);
          assert(claimed === 2 && !fired.size, 'a menu open elsewhere is in front of a tokenless surface');
        } finally {
          menu();
        }
      } finally {
        unclaim();
      }
    });
  });

  // ── Per-project "edits on by default" preference ────────────────────
  await run('default-file-editing preference round-trips through session metadata', () => {
    const meta = {};
    const session = {
      getMetadata(key) { return meta[key]; },
      patchMetadata(patch) { Object.assign(meta, patch); },
    };
    assert(isDefaultFileEditingOn(session) === false, 'off when unset');
    setDefaultFileEditingOn(session, true);
    assert(meta[DEFAULT_FILE_EDITING_META_KEY] === true, 'preference persisted under the metadata key');
    assert(isDefaultFileEditingOn(session) === true, 'reads back on');
    setDefaultFileEditingOn(session, false);
    assert(isDefaultFileEditingOn(session) === false, 'reads back off');
    // Null-safe: no session, or one without patchMetadata, must not throw.
    assert(isDefaultFileEditingOn(null) === false, 'null session reads off');
    setDefaultFileEditingOn(null, true);
    setDefaultFileEditingOn({}, true);
  });

  // The definitions feed two readers. The settings page and tooltips show them
  // translated, so every label, description and category has a catalogue entry.
  // The AboutJuggler corpus reads the fields themselves for the model, so those
  // stay English whatever the UI language is.
  await run('under en-XA the definitions translate, and the fields stay English', async () => {
    const body = await fetchJson(apiUrl(`/i18n/catalog?locale=${PSEUDO_LOCALE}`));
    assert(body && Object.keys(body.messages || {}).length > 0, 'the en-XA catalogue is empty');
    registerCatalog('key-shortcut-manager-test', PSEUDO_LOCALE, body.messages);
    const previous = setLocale(PSEUDO_LOCALE);
    try {
      /** @type {string[]} */
      const untranslated = [];
      /** @type {string[]} */
      const notEnglish = [];
      for (const group of keyShortcutManager.byCategory()) {
        for (const text of [group.category, ...group.shortcuts.flatMap((d) => [d.label, d.description])]) {
          if (!isPseudoLocalized(t(text))) untranslated.push(text);
          if (isPseudoLocalized(text)) notEnglish.push(text);
        }
      }
      assert(untranslated.length === 0, `no catalogue entry: ${JSON.stringify([...new Set(untranslated)])}`);
      assert(notEnglish.length === 0, `fields the corpus reads are not English: ${JSON.stringify(notEnglish)}`);
      assert(!isPseudoLocalized(keyShortcutManager.label('find')), 'label(id) is the English source');
    } finally {
      setLocale(previous);
      unregisterCatalog('key-shortcut-manager-test');
    }
  });

  // Key caps have the same two readers. The UI names keys in the user's
  // language (a German keyboard says "Strg"); the corpus formatter keeps the
  // English names the model is told.
  await run('under en-XA key caps translate in the UI and stay English for the corpus', async () => {
    const formatBindingLabel = /** @type {any} */ (shortcutModule).formatBindingLabel;
    assert(typeof formatBindingLabel === 'function', 'no formatBindingLabel export');
    const body = await fetchJson(apiUrl(`/i18n/catalog?locale=${PSEUDO_LOCALE}`));
    registerCatalog('key-shortcut-manager-test', PSEUDO_LOCALE, body.messages);
    const previous = setLocale(PSEUDO_LOCALE);
    try {
      const named = [
        { mod: true, shift: true, key: 'PageDown' },
        { alt: true, key: 'ArrowUp' },
        { key: 'ArrowDown' }, { key: 'ArrowLeft' }, { key: 'ArrowRight' }, { key: 'PageUp' }, { key: ' ' },
        { key: 'Enter' }, { key: 'Escape' }, { key: 'Backspace' }, { key: 'Delete' }, { shift: true, key: 'Tab' },
      ];
      for (const binding of named) {
        const parts = formatBindingLabel(binding, false).split('+');
        const raw = parts.filter((/** @type {string} */ p) => !isPseudoLocalized(p));
        assert(raw.length === 0, `plain English key cap ${JSON.stringify(binding)}: ${JSON.stringify(raw)}`);
      }
      assert(isPseudoLocalized(formatBindingLabel({ key: 'Space' }, true)), 'Space on macOS is plain English');
      assert(formatBindingLabel({ mod: true, shift: true, key: 'z' }, true) === '⇧⌘Z', 'macOS glyphs changed');
      assert(formatBindingLabel({ mod: true, key: 'k' }, false).endsWith('+K'), 'a letter key changed');
      assert(formatBindingForPlatform(named[0], false) === 'Ctrl+Shift+Page Down',
        `corpus label is not English: ${formatBindingForPlatform(named[0], false)}`);
      assert(formatBindingForPlatform(named[1], false) === 'Alt+Up', 'corpus label is not English');
      assert(formatBindingForPlatform({ key: 'Escape' }, false) === 'Escape', 'corpus label is not English');
      assert(keyShortcutManager.formatKeyBinding(named[0]) === formatBindingLabel(named[0], mac),
        'the manager does not format through the UI formatter');
    } finally {
      setLocale(previous);
      unregisterCatalog('key-shortcut-manager-test');
    }
  });

  return { passed, failed, errors };
}
