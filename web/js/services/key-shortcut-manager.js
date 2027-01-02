//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * KeyShortcutManager — the single source of truth for every keyboard shortcut a
 * user could conceivably rebind.
 *
 * Design:
 *   - The definition table {@link SHORTCUT_DEFS} lists ALL command-level
 *     shortcuts centrally. Nothing else in the codebase should hard-code a key
 *     combo for a user-facing command; it should look the binding up here (for
 *     matching) or ask this manager to format it (for display).
 *   - Bindings are platform-agnostic: `mod` resolves to ⌘ on macOS and Ctrl on
 *     Windows/Linux, so one definition covers every platform. {@link formatBinding}
 *     renders the platform-correct label for settings and tooltips.
 *   - Definitions here describe WHAT keys exist. Behaviour is contributed
 *     separately by feature code via {@link KeyShortcutManager#register} — the
 *     same additive-registration pattern used elsewhere — so the edit extension,
 *     the conversation bar, etc. own their own handlers while the key table
 *     stays central.
 *   - The user's own keys are an overlay on the shipped ones
 *     ({@link KeyShortcutManager#setBindings}), keyed by command id and kept
 *     per platform family ({@link ShortcutOverrides}). The manager only holds
 *     it; services/shortcut-store.js loads and saves it. Everything downstream
 *     reads through {@link KeyShortcutManager#getBindings}, and hears a change
 *     through {@link KeyShortcutManager#onChange}.
 * @module services/key-shortcut-manager
 */

import {
  isAnyPopupOpen, isForeignPopupOpen, isForeignModalOpen, isSurfaceInFront, snapshotTransientPopups,
} from '../utils/popup-manager.js';
import { hasNativeHost } from '../../sdk/lib/window-control.js';
import { markForTranslation, t } from '../../sdk/lib/i18n.js';
import { recordUsage } from './guidance/usage-signals.js';

/**
 * A platform-agnostic key binding.
 * @typedef {object} KeyBinding
 * @property {boolean} [mod] - The primary command modifier: ⌘ on macOS, Ctrl elsewhere.
 * @property {boolean|undefined} [shift] - Require Shift (true), forbid it (false),
 *   or don't care (undefined). "Don't care" matters for keys like zoom whose
 *   glyph is reached with Shift on some layouts.
 * @property {boolean} [alt] - Require the Alt/Option modifier.
 * @property {boolean} [ctrl] - Require the Control key itself, on every
 *   platform: ⌃ on macOS (where `mod` is ⌘), and the same key as `mod` on
 *   Windows/Linux.
 * @property {string} key - The `KeyboardEvent.key` this binds to, normalized
 *   (single letters lower-case; named keys like 'Backspace'/'Tab' verbatim).
 * @property {string} [displayKey] - Overrides the glyph shown to the user
 *   (e.g. '+' for the '=' key).
 * @property {'mac'|'other'} [platform] - Restrict this KEY to a platform family
 *   ('other' is Windows and Linux). A
 *   command is bound where its keys are: on any other platform this binding is
 *   not dispatched, not listed and not advertised, so a key we deliberately
 *   left unbound there is never shown. A command whose every binding is
 *   restricted this way disappears from that platform's listings entirely.
 * @property {'mac'|'other'} [browserClaims] - A browser keeps this key for itself on
 *   that platform family and never delivers it to the page. In a browser tab
 *   there the binding is treated like one restricted by `platform` — not
 *   dispatched, listed or advertised; the desktop app still has it.
 */

/**
 * A shortcut definition — the central, customisable record for one command.
 * @typedef {object} ShortcutDef
 * @property {string} id - Stable identifier used by handlers and tooltips.
 * @property {string} label - Human-readable command name.
 * @property {string} description - One-line explanation for the settings page.
 * @property {string} category - Grouping label for the settings page.
 * @property {KeyBinding} [defaultBinding] - The shipped binding. Absent for a
 *   command that ships unbound, waiting for the user to give it a key.
 * @property {KeyBinding[]} [aliasBindings] - Additional shipped keys that trigger
 *   the same command. For a command whose primary chord is unreachable on some
 *   surfaces — a browser reserves ⌘N/Ctrl+N for its own New window and never
 *   delivers it to the page — an alias keeps the command operable there without
 *   giving up the chord that is right everywhere else. The primary binding is
 *   what tooltips advertise; {@link KeyShortcutManager#getBindings} returns the
 *   whole set for matching, and the settings page lists all of them.
 * @property {boolean|'empty'|'unscrolled'} [allowInInput] - Whether the command
 *   may fire while focus is in a text field. `false` (default): never — don't
 *   steal keys while the user is typing. `true`: always. `'empty'`: only when the
 *   field is empty, so a live edit still runs natively (e.g. ⌘⌫ deletes to line
 *   start in a non-empty composer, but bins the conversation when the composer is
 *   empty). An `'empty'` command also stands down for {@link EDIT_GESTURE_WINDOW_MS}
 *   after its chord was last used to edit text, so emptying a field with it
 *   doesn't hand the very next press to the command. `'unscrolled'`: only when
 *   the field's whole content is in view, for a chord whose native meaning is to
 *   page through text (⇧⇞ selects a page) — a field that doesn't scroll has
 *   nothing to page through.
 * @property {boolean} [external] - This shortcut's dispatch is owned by a
 *   dedicated controller (e.g. the strategy switcher's hold-to-cycle UX), or by
 *   the desktop app natively (⌘1–⌘9). The manager still lists it (settings,
 *   tooltips) but never dispatches it — a controller in the page reads
 *   {@link KeyShortcutManager#getBinding} and matches itself via
 *   {@link eventMatchesBinding}.
 * @property {ShortcutScope} [scope] - What the command acts on, which decides
 *   the open surfaces it still fires over ({@link scopeAllows}). Default
 *   `'workspace'`.
 * @property {boolean} [hold] - A hold-to-cycle gesture: the press opens a
 *   chooser and letting go of the modifier picks, so any key the user gives it
 *   must have a modifier to hold ({@link KeyShortcutManager#validateBinding}).
 * @property {boolean} [reverseWithShift] - Its key with Shift added runs the
 *   gesture backwards, so the key itself may not hold Shift.
 * @property {boolean} [native] - Dispatched by the desktop app itself, in every
 *   window whatever has focus in it (⌘1–9, ⌃Tab). A browser tab has no such
 *   command, custom key or not; in a desktop window the page hands the app its
 *   keys ({@link KeyShortcutManager#nativeBindings}).
 * @property {boolean} [nativeMenu] - Carried by an item of the macOS menu bar,
 *   whose accelerator takes the key before the page sees it there, so the page
 *   hands the app its keys too. Elsewhere the page dispatches it as usual.
 * @property {boolean} [fixed] - Its key is wired into code that reads no table
 *   (Shift+Escape, a rung of the Escape ladder), so it is listed but keeps its
 *   shipped key: the user's keys for it are ignored and the editor offers none.
 * @property {string} [group] - The family a command defined at run time belongs
 *   to ({@link KeyShortcutManager#setDynamicCommands}); absent for the table's.
 * @property {() => string} [localizedLabel] - The label in the UI language, for a
 *   command defined at run time, whose `label` names something the catalogue
 *   cannot know (an extension's pin type). Readers prefer it to `t(label)`.
 * @property {() => string} [localizedDescription] - The description, likewise.
 */

/**
 * The user's keys: for each platform family, command id → the keys that
 * replace the command's shipped ones there (an empty list leaves it unbound).
 * A command absent from a family's half has its shipped keys. Split by family
 * because one stored set can be read on both (a remote viewer starts from the
 * server machine's), and a chord that suits one keyboard need not suit the
 * other.
 * @typedef {{mac: Record<string, KeyBinding[]>, other: Record<string, KeyBinding[]>}} ShortcutOverrides
 */

/**
 * Why a key cannot be given to a command:
 * - `'os-reserved'` — the operating system takes it before any app (⌘Q, Alt+F4).
 * - `'bare-key'` — it is typing: a printable key, Enter, or Tab/Escape/Backspace
 *   with no modifier.
 * - `'needs-held-modifier'` — a hold-to-cycle command needs a modifier to hold.
 * - `'shift-reverses'` — the command's key with Shift added goes backwards, so
 *   its key may not hold Shift itself.
 * @typedef {'os-reserved'|'bare-key'|'needs-held-modifier'|'shift-reverses'} BindingRefusal
 */

/**
 * What {@link KeyShortcutManager#validateBinding} found.
 * @typedef {object} BindingVerdict
 * @property {BindingRefusal|null} refusal - Why the key cannot be used; null when it can.
 * @property {string[]} conflicts - The other commands the key already belongs to.
 * @property {boolean} browserClaimed - A browser keeps this key for itself, so
 *   in a browser tab it never reaches the page.
 */

/**
 * What a command acts on, and so which open surfaces (popup-manager.js
 * `PopupKind`) it fires over:
 *
 * - `'workspace'` — the conversations and tabs behind whatever is in front. Any
 *   open surface stands it down: a key aimed at the page must not land on what
 *   the user cannot see.
 * - `'window'` — the window as a whole: going to another session or project,
 *   opening a window, Settings, the pinboard. It fires over menus and panels,
 *   closing the menus once it has acted; only a modal waiting on the user stands
 *   it down.
 * - `'app'` — nothing on screen: quit, zoom, whose native menu-bar counterparts
 *   no page overlay blocks. It fires over everything.
 * @typedef {'workspace'|'window'|'app'} ShortcutScope
 */

/**
 * Whether a command of this scope may fire with the surfaces now open. The one
 * gate every shortcut path asks — the dispatcher below, and the hold-to-cycle
 * controllers that dispatch their own (hold-to-cycle.js
 * `popupAwareShouldHandle`) — so a key cannot fire over a surface from one path
 * and stand down for it on another.
 * @param {ShortcutScope} [scope] - The command's scope.
 * @param {string[]} [ownIds] - Popup ids that are the command's own surfaces
 *   (a gesture's HUD), never in its way.
 * @returns {boolean} True when nothing open stands it down.
 */
export function scopeAllows(scope = 'workspace', ownIds = []) {
  if (scope === 'app') return true;
  if (scope === 'window') return !isForeignModalOpen(ownIds);
  return !isForeignPopupOpen(ownIds);
}

/** @returns {boolean} True on macOS-family platforms (⌘ is the command modifier). */
export function isMac() {
  return typeof navigator !== 'undefined'
    && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
}

/**
 * Normalize a `KeyboardEvent.key` for binding comparison: letters lower-case,
 * and the shifted twins of the zoom keys folded onto their base glyph so a
 * binding matches regardless of Shift/layout ('+' → '=', '_' → '-').
 * @param {string} key
 * @returns {string} The normalized key for comparison.
 */
function normalizeKey(key) {
  if (!key) return '';
  if (key === '+') return '=';
  if (key === '_') return '-';
  return key.length === 1 ? key.toLowerCase() : key;
}

/**
 * Does a keyboard event satisfy a binding, accounting for the platform meaning
 * of `mod`? Exported so external controllers (strategy switcher) match against
 * the same central bindings instead of re-hard-coding keys.
 * @param {KeyBinding} binding
 * @param {KeyboardEvent} e
 * @returns {boolean} True when the event satisfies the binding on this platform.
 */
export function eventMatchesBinding(binding, e) {
  const mac = isMac();
  const primary = mac ? e.metaKey : e.ctrlKey; // the command modifier (⌘ / Ctrl)
  const secondary = mac ? e.ctrlKey : e.metaKey; // the other one (⌃ / Meta)
  // Off macOS the Control key IS the command modifier, so `ctrl` asks for it.
  const wantsPrimary = !!binding.mod || (!mac && !!binding.ctrl);
  // On macOS `ctrl` asks for ⌃ itself, with ⌘ only if the binding names it too.
  const wantsControl = mac && !!binding.ctrl;
  if (wantsControl && (!secondary || (!binding.mod && primary))) return false;
  if (wantsPrimary) {
    // A command-modifier binding just needs its modifier down; the other one
    // being held too is tolerated (⌘Z and ⌘⌃Z both undo).
    if (!primary) return false;
  } else if (!wantsControl && (primary || secondary)) {
    // A modifier-less binding (e.g. Shift+Tab) must have BOTH command
    // modifiers idle, so ⌃Shift+Tab never triggers a plain-Shift+Tab command.
    return false;
  }
  if (binding.shift !== undefined && !!binding.shift !== e.shiftKey) return false;
  if (!!binding.alt !== e.altKey) return false;
  if (normalizeKey(e.key) === normalizeKey(binding.key)) return true;
  // Physical-key fallback for Tab. On Linux the desktop app's WebKit2GTK webview
  // receives Shift+Tab as the X11 `ISO_Left_Tab` keysym, so `e.key` is not the
  // plain 'Tab' this binding names and the comparison above misses — leaving the
  // strategy-switch chord to fall through to native focus traversal. `e.code`
  // reports the physical key independent of Shift and layout, so it is 'Tab' for
  // the hardware Tab key regardless of the keysym; match on it. The Shift/mod
  // gates above already ran, so this never widens the match beyond the intended
  // modifier combination.
  if (binding.key === 'Tab' && e.code === 'Tab') return true;
  // macOS reports the Option-MODIFIED glyph in `key` (⌥M → 'µ', ⌥T → '†'), so
  // an Alt binding on a plain letter/digit would never match there by `key`
  // alone. Fall back to the physical `code` ('KeyM'/'Digit5') for those
  // bindings. Fallback only — the `key` comparison above stays authoritative,
  // so non-macOS layouts (which report the base letter) are unaffected, and
  // the physical-position assumption in `code` only kicks in where `key` has
  // already been remapped away from anything a binding could name.
  if (binding.alt && typeof e.code === 'string') {
    const k = normalizeKey(binding.key);
    if (/^[a-z]$/.test(k) && e.code === `Key${k.toUpperCase()}`) return true;
    if (/^[0-9]$/.test(k) && e.code === `Digit${k}`) return true;
  }
  return false;
}

/**
 * macOS modifier/named-key glyphs, in Apple's canonical display order.
 * @type {Record<string, string>}
 */
const MAC_KEY_GLYPHS = {
  Backspace: '⌫', Delete: '⌦', Tab: '⇥', Enter: '↵', Return: '↵',
  Escape: '⎋', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  PageUp: '⇞', PageDown: '⇟',
  ' ': 'Space', Space: 'Space',
};

/**
 * Verbose key names for the Windows/Linux "Ctrl+…" style, in English: the
 * names the AboutJuggler corpus tells the model. The UI shows them through
 * {@link uiKeyName} instead.
 * @type {Record<string, string>}
 */
const NAMED_KEY_LABELS = {
  ' ': 'Space', Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down',
  ArrowLeft: 'Left', ArrowRight: 'Right',
  PageUp: 'Page Up', PageDown: 'Page Down',
};

/**
 * Does a binding ship on the given platform, on this surface? A binding without
 * a `platform` is every platform's; one with `browserClaims` for that platform
 * is the desktop app's only.
 * @param {KeyBinding} binding
 * @param {boolean} mac - True to ask about macOS, false about Windows/Linux.
 * @param {boolean} nativeHost - True for a desktop-app window, false for a browser tab.
 * @returns {boolean} True when the binding is bound there.
 */
function bindingShipsOn(binding, mac, nativeHost) {
  if (binding.platform && (binding.platform === 'mac') !== mac) return false;
  return !(binding.browserClaims && (binding.browserClaims === 'mac') === mac && !nativeHost);
}

/**
 * The glyph/label for a binding's key on an explicit platform. Pure.
 * @param {KeyBinding} binding
 * @param {boolean} mac - True for macOS glyphs, false for Windows/Linux labels.
 * @param {(name: string) => string} name - Words a key name in the reader's language.
 * @returns {string} The glyph/label for the binding's key.
 */
function keyGlyphFor(binding, mac, name) {
  if (binding.displayKey) return binding.displayKey;
  const key = binding.key;
  if (mac && MAC_KEY_GLYPHS[key]) return name(MAC_KEY_GLYPHS[key]);
  if (!mac && NAMED_KEY_LABELS[key]) return name(NAMED_KEY_LABELS[key]);
  return key.length === 1 ? key.toUpperCase() : name(key);
}

/**
 * A modifier or named key as the UI shows it: the English name, translated.
 * Glyphs and anything else pass through unchanged. Each name is a literal
 * `t()` with an inline context (`scripts/i18n` reads only a literal) so the
 * catalogue holds it; the context keeps "Up" or "Left" on a key
 * cap apart from the same words elsewhere.
 * @param {string} word - An English key name: from {@link NAMED_KEY_LABELS} or
 *   {@link MAC_KEY_GLYPHS}, a modifier, or a binding's own multi-letter key.
 * @returns {string} The name in the UI's language.
 */
function uiKeyName(word) {
  switch (word) {
    case 'Ctrl': return t('Ctrl', undefined, { context: 'keyboard key' });
    case 'Alt': return t('Alt', undefined, { context: 'keyboard key' });
    case 'Shift': return t('Shift', undefined, { context: 'keyboard key' });
    case 'Space': return t('Space', undefined, { context: 'keyboard key' });
    case 'Up': return t('Up', undefined, { context: 'keyboard key' });
    case 'Down': return t('Down', undefined, { context: 'keyboard key' });
    case 'Left': return t('Left', undefined, { context: 'keyboard key' });
    case 'Right': return t('Right', undefined, { context: 'keyboard key' });
    case 'Page Up': return t('Page Up', undefined, { context: 'keyboard key' });
    case 'Page Down': return t('Page Down', undefined, { context: 'keyboard key' });
    case 'Enter': return t('Enter', undefined, { context: 'keyboard key' });
    case 'Escape': return t('Escape', undefined, { context: 'keyboard key' });
    case 'Backspace': return t('Backspace', undefined, { context: 'keyboard key' });
    case 'Delete': return t('Delete', undefined, { context: 'keyboard key' });
    case 'Tab': return t('Tab', undefined, { context: 'keyboard key' });
    default: return word;
  }
}

/**
 * Render a binding for a platform, naming keys through `name`.
 * @param {KeyBinding} binding
 * @param {boolean} mac - True to render for macOS, false for Windows/Linux.
 * @param {(name: string) => string} name - Words a key name in the reader's language.
 * @returns {string} The platform-correct key label.
 */
function composeBinding(binding, mac, name) {
  const keyGlyph = keyGlyphFor(binding, mac, name);
  if (mac) {
    // Apple order: ⌃ ⌥ ⇧ ⌘.
    let out = '';
    if (binding.ctrl) out += '⌃';
    if (binding.alt) out += '⌥';
    if (binding.shift) out += '⇧';
    if (binding.mod) out += '⌘';
    return out + keyGlyph;
  }
  const parts = [];
  // One key off macOS, however the binding asks for it.
  if (binding.mod || binding.ctrl) parts.push(name('Ctrl'));
  if (binding.alt) parts.push(name('Alt'));
  if (binding.shift) parts.push(name('Shift'));
  parts.push(keyGlyph);
  return parts.join('+');
}

/**
 * Render a binding for an EXPLICIT platform (⌘⇧Z on macOS, "Ctrl+Shift+Z" on
 * Windows/Linux), independent of the running client's navigator, with English
 * key names whatever the UI language. Use when the target platform is known
 * from data rather than the live client and the reader is the model — e.g.
 * building a platform-specific help corpus from `session.platform`. Pure. The
 * UI shows {@link formatBindingLabel} instead.
 * @param {KeyBinding} binding
 * @param {boolean} mac - True to render for macOS, false for Windows/Linux.
 * @returns {string} The platform-correct key label.
 */
export function formatBindingForPlatform(binding, mac) {
  return composeBinding(binding, mac, (word) => word);
}

/**
 * Render a binding for an explicit platform as the UI shows it: as
 * {@link formatBindingForPlatform}, with modifier and key names in the UI's
 * language. Pure; the instance {@link KeyShortcutManager#formatKeyBinding}
 * delegates here with `isMac()`.
 * @param {KeyBinding} binding
 * @param {boolean} mac - True to render for macOS, false for Windows/Linux.
 * @returns {string} The platform-correct key label.
 */
export function formatBindingLabel(binding, mac) {
  return composeBinding(binding, mac, uiKeyName);
}

/**
 * Would one key press satisfy both bindings, on a platform? The modifiers are
 * compared as the platform has them (off macOS `ctrl` and `mod` are one key),
 * and an omitted `shift` is tolerant, as in {@link eventMatchesBinding}: it
 * overlaps both its Shift-ed and plain twins.
 * @param {KeyBinding} a
 * @param {KeyBinding} b
 * @param {boolean} mac - True to compare for macOS, false for Windows/Linux.
 * @returns {boolean} True when some press fires both.
 */
export function bindingsOverlap(a, b, mac) {
  if (normalizeKey(a.key) !== normalizeKey(b.key)) return false;
  if (!!a.alt !== !!b.alt) return false;
  if (mac) {
    if (!!a.mod !== !!b.mod || !!a.ctrl !== !!b.ctrl) return false;
  } else if (!!(a.mod || a.ctrl) !== !!(b.mod || b.ctrl)) {
    return false;
  }
  return a.shift === undefined || b.shift === undefined || !!a.shift === !!b.shift;
}

/**
 * Keys the operating system takes before any app sees them, so no command
 * may have them. An omitted `shift` covers both twins (⌘⇧Q is Log Out).
 * @type {{mac: KeyBinding[], other: KeyBinding[]}}
 */
const OS_RESERVED = {
  mac: [
    { mod: true, key: 'q' }, // Quit (⇧: Log Out)
    { mod: true, key: 'w' }, // Close (⇧: close all)
    { mod: true, key: 'h' }, // Hide
    { mod: true, alt: true, key: 'h' }, // Hide Others
    { mod: true, shift: false, key: 'm' }, // Minimize
    { mod: true, key: 'Tab' }, // App switcher
    { mod: true, key: '`' }, // Next window of the app
    { mod: true, key: ' ' }, // Spotlight
    { ctrl: true, key: ' ' }, // Input source
    { mod: true, ctrl: true, key: 'f' }, // Full screen
    { mod: true, ctrl: true, key: 'q' }, // Lock screen
    { mod: true, alt: true, key: 'Escape' }, // Force Quit
    { mod: true, shift: true, key: '3' }, // Screenshots
    { mod: true, shift: true, key: '4' },
    { mod: true, shift: true, key: '5' },
  ],
  other: [
    { alt: true, key: 'F4' }, // Close window
    { alt: true, key: 'Tab' }, // App switcher
    { alt: true, key: ' ' }, // Window menu
    { mod: true, alt: true, key: 'Delete' }, // Security screen
    { mod: true, key: 'Escape' }, // Start menu (⇧: Task Manager)
  ],
};

/**
 * Keys a browser keeps for itself and never delivers to a page, so in a
 * browser tab a command bound to one never fires. The desktop app has them.
 * @type {{mac: KeyBinding[], other: KeyBinding[]}}
 */
const BROWSER_CLAIMED = (() => {
  /** @type {KeyBinding[]} */
  const both = [
    { mod: true, key: 'w' }, // Close tab (⇧: close window)
    { mod: true, key: 't' }, // New tab (⇧: reopen closed tab)
    { mod: true, key: 'n' }, // New window (⇧: private window)
    ...['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((key) => ({ mod: true, shift: false, key })), // Nth tab
  ];
  return {
    mac: [...both, { ctrl: true, key: 'Tab' }, { mod: true, key: ',' }],
    other: [...both, { mod: true, key: 'Tab' }, { mod: true, shift: true, key: 'q' }],
  };
})();

/**
 * Is a binding typing rather than a command — a printable key or Enter, or
 * Tab, Escape or Backspace without Shift, with no command, Control or Option
 * modifier? Shift alone does not make a printable key a command: it types the
 * capital.
 * @param {KeyBinding} binding
 * @returns {boolean} True when the key belongs to whatever is being typed into.
 */
function isTypingKey(binding) {
  if (binding.mod || binding.ctrl || binding.alt) return false;
  const key = binding.key;
  if (key.length === 1 || key === 'Enter') return true;
  return !binding.shift && (key === 'Tab' || key === 'Escape' || key === 'Backspace');
}

/** Keys that are modifiers themselves, never the key of a chord. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'Hyper', 'Super', 'CapsLock', 'Fn', 'FnLock']);

/**
 * The binding a keydown would be recorded as: the chord a user pressed in a
 * shortcut editor. `shift` is always stated, so a chord recorded without it
 * leaves its Shift-ed twin free. On macOS ⌃ is recorded as `ctrl` and ⌘ as
 * `mod`; off macOS Ctrl is `mod`, and a press with the Windows/Super key is
 * not recorded at all, since the system owns that key. The macOS Option glyph
 * (⌥M → 'µ') is recorded as the letter or digit under it, as
 * {@link eventMatchesBinding} matches it; the Linux Shift+Tab keysym as Tab.
 * @param {KeyboardEvent} e
 * @returns {KeyBinding|null} The chord, or null for a press that is no chord
 *   (a modifier on its own, a dead or unidentified key, the Windows key).
 */
export function bindingFromEvent(e) {
  if (!e || !e.key || MODIFIER_KEYS.has(e.key)) return null;
  const mac = isMac();
  if (!mac && e.metaKey) return null;
  let key = e.key;
  if (key === 'ISO_Left_Tab' || e.code === 'Tab') key = 'Tab';
  // Option (or AltGr) can turn the key into another glyph — ⌥M is 'µ' on a Mac,
  // AltGr+A 'ą' on a Polish layout. Such a press is recorded as the letter or
  // digit under it, which is what the match falls back to; a press that still
  // reports a plain letter or digit keeps it, so an AZERTY Alt+A stays A.
  if (e.altKey && !/^[a-z0-9]$/i.test(key) && typeof e.code === 'string') {
    const physical = /^Key([A-Z])$/.exec(e.code) ?? /^Digit([0-9])$/.exec(e.code);
    if (physical?.[1]) key = physical[1];
  }
  if (key === 'Dead' || key === 'Unidentified' || key === 'Process') return null;
  /** @type {KeyBinding} */
  const binding = { key: key.length === 1 ? key.toLowerCase() : key, shift: e.shiftKey };
  if (mac ? e.metaKey : e.ctrlKey) binding.mod = true;
  if (mac && e.ctrlKey) binding.ctrl = true;
  if (e.altKey) binding.alt = true;
  return binding;
}

/**
 * A binding read from storage, kept to the fields a user's key may carry, or
 * null when it is not one. Stored data is outside data: anything else in it
 * (a `platform`, a `displayKey`) is the table's to say, never a stored key's.
 * @param {unknown} raw
 * @returns {KeyBinding|null} The binding, or null.
 */
function sanitizeBinding(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const b = /** @type {Record<string, unknown>} */ (raw);
  if (typeof b.key !== 'string' || b.key.length === 0 || b.key.length > 32) return null;
  /** @type {KeyBinding} */
  const out = { key: b.key };
  for (const flag of /** @type {const} */ (['mod', 'ctrl', 'alt'])) {
    if (b[flag] === true) out[flag] = true;
  }
  if (typeof b.shift === 'boolean') out.shift = b.shift;
  return out;
}

/**
 * The half of a {@link ShortcutOverrides} a platform reads.
 * @param {boolean} mac
 * @returns {'mac'|'other'} Its family.
 */
function familyOf(mac) {
  return mac ? 'mac' : 'other';
}

/** The shape of a command id a stored key may name (`pin:@scope/ext/type` included). */
const COMMAND_ID = /^[\w@:./-]{1,128}$/;

/** The most keys one command may be given. */
const MAX_KEYS_PER_COMMAND = 4;

/**
 * One family's half of a stored {@link ShortcutOverrides}, with every
 * malformed entry dropped. Ids the table does not know are kept: they are the
 * keys of commands this page lacks (a pin type not installed here), which a
 * reinstall should find again.
 * @param {unknown} raw
 * @returns {Record<string, KeyBinding[]>} The well-formed entries.
 */
function sanitizeHalf(raw) {
  /** @type {Record<string, KeyBinding[]>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, list] of Object.entries(raw)) {
    if (!COMMAND_ID.test(id) || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (!Array.isArray(list) || list.length > MAX_KEYS_PER_COMMAND) continue;
    const bindings = list.map(sanitizeBinding);
    if (bindings.every(Boolean)) out[id] = /** @type {KeyBinding[]} */ (bindings);
  }
  return out;
}

/** What each ⌘1–⌘9 does, said once for the nine. */
const WINDOW_KEY_DESCRIPTION = markForTranslation('Bring that window to the front, counting in the order '
  + 'the windows were opened, whichever server each shows. Desktop app only.');

/**
 * The central shortcut table. Add a customisable command here and nowhere else.
 * @type {ShortcutDef[]}
 */
const SHORTCUT_DEFS = [
  {
    id: 'jump-to-attention',
    label: markForTranslation('Jump to conversation needing attention'),
    description: markForTranslation('Switch to the next conversation waiting on you; select its first '
      + 'pending approval, or scroll to the end if it just needs a look.'),
    category: markForTranslation('Conversations'),
    // shift:false is load-bearing: an omitted shift is *tolerant* (see
    // eventMatchesBinding), and ⇧⌘J is jump-to-attention-anywhere.
    defaultBinding: { mod: true, shift: false, key: 'j' },
    allowInInput: true,
  },
  {
    id: 'jump-to-attention-anywhere',
    label: markForTranslation('Jump to conversation needing attention, any project'),
    description: markForTranslation('Go to the next conversation waiting on you in any project on this '
      + 'computer, opening its project if it is not this one.'),
    category: markForTranslation('Projects'),
    // ⌘J's Shift-ed twin: the same jump, across every project.
    defaultBinding: { mod: true, shift: true, key: 'j' },
    allowInInput: true,
    scope: 'window',
  },
  {
    id: 'switch-session',
    label: markForTranslation('Switch session'),
    description: markForTranslation('Open the list of sessions at this one, to pick with the arrow keys and Return. '
      + 'Keep the modifier held and press K again to walk on through the open sessions, then the recent projects; '
      + 'let go to switch, or press Escape to stay.'),
    category: markForTranslation('Projects'),
    // shift:false, so ⇧⌘K stays free (an omitted shift is tolerant).
    defaultBinding: { mod: true, shift: false, key: 'k' },
    allowInInput: true,
    scope: 'window',
    // Dispatched by the session popover's hold-to-cycle controller
    // (components/session-popover.js), which reads this binding live.
    external: true,
    hold: true,
  },
  // ⌘1–⌘9: the app's Nth window, in the order they were opened. Every browser
  // keeps these for its own tabs, on every platform, so only the desktop app has
  // them — the browserClaims pair, one binding per platform family, says exactly
  // that. The app dispatches them natively (raiseWindowNumber in
  // cmd/juggler-app), so they reach every window whatever has focus in it.
  {
    id: 'switch-window-1',
    label: markForTranslation('Go to window 1'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '1', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '1', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-2',
    label: markForTranslation('Go to window 2'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '2', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '2', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-3',
    label: markForTranslation('Go to window 3'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '3', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '3', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-4',
    label: markForTranslation('Go to window 4'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '4', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '4', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-5',
    label: markForTranslation('Go to window 5'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '5', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '5', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-6',
    label: markForTranslation('Go to window 6'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '6', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '6', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-7',
    label: markForTranslation('Go to window 7'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '7', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '7', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-8',
    label: markForTranslation('Go to window 8'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '8', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '8', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'switch-window-9',
    label: markForTranslation('Go to window 9'),
    description: WINDOW_KEY_DESCRIPTION,
    native: true,
    category: markForTranslation('Projects'),
    defaultBinding: { mod: true, shift: false, key: '9', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, shift: false, key: '9', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
  },
  {
    id: 'new-conversation',
    label: markForTranslation('New conversation'),
    description: markForTranslation('Create a new conversation and switch to it.'),
    category: markForTranslation('Conversations'),
    // shift:false is load-bearing: an omitted shift is *tolerant* (see
    // eventMatchesBinding), so ⌘N and ⇧⌘N would both match — and ⇧⌘N is the New
    // window chord. Pinning shift off keeps this to bare ⌘N so New window opens a
    // window instead of a tab.
    defaultBinding: { mod: true, shift: false, key: 'n' },
    // ⌥N/Alt+N is the alias that works on every surface. Browsers reserve
    // ⌘N/Ctrl+N for their own New window and never deliver it to the page, so in
    // a browser tab the binding above cannot fire at all — only the desktop app
    // reaches this command by that chord, via its native Session ▸ New Tab
    // accelerator. No browser claims ⌥N, and it is free of native text-editing
    // meaning, so it is safe to bind app-wide rather than per-surface.
    aliasBindings: [{ alt: true, key: 'n' }],
    allowInInput: true,
    // Session ▸ New Conversation on macOS.
    nativeMenu: true,
  },
  {
    id: 'new-window',
    label: markForTranslation('New window'),
    description: markForTranslation('Open a new app window. Desktop app only — in a plain browser tab '
      + 'the key is left to the browser.'),
    category: markForTranslation('Conversations'),
    defaultBinding: { mod: true, shift: true, key: 'n' },
    allowInInput: true,
    scope: 'window',
    // Session ▸ New Window on macOS.
    nativeMenu: true,
  },
  {
    id: 'open-session',
    label: markForTranslation('Open or connect to a session'),
    description: markForTranslation('Open a project folder, or connect to a server on another computer.'),
    category: markForTranslation('Projects'),
    // ⌘O / Ctrl+O, every platform's Open. shift:false leaves ⇧⌘O free (an
    // omitted shift is tolerant, see eventMatchesBinding).
    defaultBinding: { mod: true, shift: false, key: 'o' },
    allowInInput: true,
    scope: 'window',
    // Session ▸ Open… on macOS.
    nativeMenu: true,
  },
  {
    id: 'quit',
    label: markForTranslation('Quit Juggler'),
    description: markForTranslation('Close every window and quit, so the next launch reopens them all. '
      + 'Windows and Linux desktop app only.'),
    category: markForTranslation('Conversations'),
    // Ctrl+Shift+Q, Firefox's Exit there: a Windows or Linux window has no menu
    // bar to carry Exit, so this and the "…" menu are how it is reached. Never on
    // macOS, where ⌘Q is the menu bar's and ⌘⇧Q is Log Out; and a browser tab off
    // macOS leaves the chord to the browser, which may quit on it.
    defaultBinding: { mod: true, shift: true, key: 'q', platform: 'other', browserClaims: 'other' },
    allowInInput: true,
    // The quit itself asks first when work would be lost, so no overlay needs
    // to stand in its way.
    scope: 'app',
  },
  {
    id: 'prev-tab',
    label: markForTranslation('Previous conversation'),
    description: markForTranslation('Switch to the conversation above in the tab list (wraps around).'),
    category: markForTranslation('Conversations'),
    // ⌥⌘↑/↓ is the established "move between tabs" gesture on the Mac (Discord,
    // others), and macOS is the only place it ships: the Windows/Linux twin,
    // Ctrl+Alt+Up/Down, collides with Intel's screen-rotation hotkeys (and some
    // Linux workspace switching). The binding's `platform` keeps that chord out
    // of the dispatcher and the listings elsewhere, so it is never advertised
    // where it does nothing.
    defaultBinding: { mod: true, alt: true, key: 'ArrowUp', platform: 'mac' },
    // Page Up/Down is the cross-platform key, and off macOS the only one — which
    // is why the command is bound everywhere while that chord is not. Nothing
    // else in the app uses the Page keys: the transcript scroller isn't
    // focusable, so outside a text field they do nothing at all.
    //
    // shift:false is load-bearing (an omitted shift is *tolerant*, see
    // eventMatchesBinding): ⇧⇞ belongs to move-tab-up, which gives it back to a
    // composer with a page of text to select. Plain ⇞ there does not — see
    // allowInInput below.
    aliasBindings: [{ shift: false, key: 'PageUp' }],
    // Works while typing. ⌥⌘↑ has no native text-editing meaning (plain ⌘↑ jumps
    // to document start, but the Option makes it distinct), so it never steals a
    // cursor movement; the Page key does take paging away from a long draft, and
    // that trade is deliberate — the composer holds focus almost all the time, so
    // a tab-switch key that stood down there would be a key that never fires.
    allowInInput: true,
  },
  {
    id: 'next-tab',
    label: markForTranslation('Next conversation'),
    description: markForTranslation('Switch to the conversation below in the tab list (wraps around).'),
    category: markForTranslation('Conversations'),
    defaultBinding: { mod: true, alt: true, key: 'ArrowDown', platform: 'mac' },
    aliasBindings: [{ shift: false, key: 'PageDown' }],
    allowInInput: true,
  },
  {
    id: 'recent-tab',
    label: markForTranslation('Switch to recent conversation'),
    description: markForTranslation('Go back to the conversation you used before this one; tap again to '
      + 'return. Hold Ctrl and press Tab to pick from the list of recent ones (Shift moves back). '
      + 'Desktop app only.'),
    category: markForTranslation('Conversations'),
    // Listed, never matched. The desktop app's native window claims Ctrl+Tab
    // before the page sees it and re-raises it as `juggler:recent-tab` for the
    // switcher (recent-tab-switcher.js), which ends the gesture on the Control
    // key's own keyup; a browser keeps the key for its own tabs, hence
    // `browserClaims` on both. On macOS the key is the Control key itself.
    defaultBinding: { ctrl: true, key: 'Tab', platform: 'mac', browserClaims: 'mac' },
    aliasBindings: [{ mod: true, key: 'Tab', platform: 'other', browserClaims: 'other' }],
    allowInInput: true,
    external: true,
    hold: true,
    reverseWithShift: true,
    native: true,
  },
  {
    id: 'move-tab-up',
    label: markForTranslation('Move conversation up'),
    description: markForTranslation('Move the current conversation one place up the tab list, within its '
      + 'own workspace box.'),
    category: markForTranslation('Conversations'),
    // The Shift-ed twin of the Page key that steps to the tab above: the same key
    // moves the tab instead of the selection.
    defaultBinding: { shift: true, key: 'PageUp' },
    // ⇧⇞ selects a page of text in a field, which only matters when the field
    // has more than a page to select: a draft that fits without scrolling has
    // nowhere to page to, so the key moves the tab from there too.
    allowInInput: 'unscrolled',
  },
  {
    id: 'move-tab-down',
    label: markForTranslation('Move conversation down'),
    description: markForTranslation('Move the current conversation one place down the tab list, within its '
      + 'own workspace box.'),
    category: markForTranslation('Conversations'),
    defaultBinding: { shift: true, key: 'PageDown' },
    allowInInput: 'unscrolled',
  },
  {
    id: 'select-prev-item',
    label: markForTranslation('Select previous item'),
    description: markForTranslation('Move the selection to the item above in the conversation, without '
      + 'leaving the message box.'),
    category: markForTranslation('Conversations'),
    // ⌥↑/Alt+Up, the chat-app "move in the sidebar while typing" key (Slack,
    // Discord). Its native meaning in a text field is macOS's paragraph jump —
    // rarely used in a message box, and ⌘↑ still reaches the start — and it has
    // none at all in a Windows/Linux textarea. shift:false is load-bearing: ⇧⌥↑
    // selects by paragraph, which people do use, so that chord stays the field's.
    defaultBinding: { alt: true, shift: false, key: 'ArrowUp' },
    // Works while typing, and leaves focus and caret in the field: the composer
    // has focus almost all the time, so a selection key that stood down there
    // would be one that never fires.
    allowInInput: true,
  },
  {
    id: 'select-next-item',
    label: markForTranslation('Select next item'),
    description: markForTranslation('Move the selection to the item below in the conversation, without '
      + 'leaving the message box.'),
    category: markForTranslation('Conversations'),
    defaultBinding: { alt: true, shift: false, key: 'ArrowDown' },
    allowInInput: true,
  },
  {
    id: 'bin-conversation',
    label: markForTranslation('Move conversation to bin'),
    description: markForTranslation('Move the current conversation to the bin.'),
    category: markForTranslation('Conversations'),
    // Fires from the composer only when it's empty, so it works when you'd press
    // it (the composer is focused most of the time) without hijacking ⌘⌫ /
    // Ctrl+Backspace "delete to line start" while there's text to delete — and,
    // via the same policy, not for a moment after that chord last deleted text,
    // so clearing a draft with it can't overrun into the bin.
    defaultBinding: { mod: true, key: 'Backspace' },
    allowInInput: 'empty',
  },
  {
    id: 'toggle-file-editing',
    label: markForTranslation('Toggle file edit permission'),
    description: markForTranslation('Allow or ask-before file edits for the current conversation.'),
    category: markForTranslation('Conversations'),
    // shift:false leaves ⇧⌘E to the Project files pin (an omitted shift is
    // tolerant, see eventMatchesBinding).
    defaultBinding: { mod: true, shift: false, key: 'e' },
    allowInInput: true,
  },
  {
    id: 'rename-conversation',
    label: markForTranslation('Rename conversation'),
    description: markForTranslation('Rename the current conversation (opens the tab\u2019s inline name '
      + 'editor). Also on Return when the tab bar itself is focused.'),
    category: markForTranslation('Conversations'),
    // F2 is the cross-platform rename key (Explorer/most tree views on
    // Windows/Linux; unclaimed on macOS, so it's safe to bind app-wide). It has
    // no native meaning in a text field, so allowInInput lets it fire straight
    // from the composer. The Return alias is dispatched by the conversation bar
    // itself, scoped to tab-list focus (see conversation-bar.js keydown).
    defaultBinding: { key: 'F2' },
    allowInInput: true,
  },
  {
    id: 'pause-conversation',
    label: markForTranslation('Pause conversation'),
    description: markForTranslation('Stops as soon as possible without interrupting any tool'
      + ' uses or in-flight LLM responses. Trades places with plain Escape under'
      + ' some Escape-key behaviours (see below).'),
    category: markForTranslation('Conversations'),
    // Dispatched externally: both Escape keydown handlers (conversation-tab.js and
    // composer.js) delegate to escape-behaviour.js, which routes Shift+Escape to
    // whichever stop the plain key isn't bound to — a polite pause under the
    // default. The manager lists it (Settings, tooltips, onboarding tip) but never
    // dispatches it.
    defaultBinding: { shift: true, key: 'Escape' },
    allowInInput: true,
    external: true,
    fixed: true,
  },
  {
    // The id is the persistence key for a rebinding, so it stays as it is even
    // though Find long ago stopped being about conversations alone.
    id: 'find-in-conversation',
    label: markForTranslation('Find'),
    description: markForTranslation('Open the find bar to search for text in the panel you are in.'),
    category: markForTranslation('Search'),
    // Works while typing in the composer — the find bar is a search overlay, so
    // it must be reachable without first leaving the text field. shift:false
    // leaves ⇧⌘F to project search (an omitted shift is tolerant, see
    // eventMatchesBinding).
    defaultBinding: { mod: true, shift: false, key: 'f' },
    allowInInput: true,
  },
  {
    id: 'search-project',
    label: markForTranslation('Search project'),
    description: markForTranslation('Open the Search pin, to find text in the project’s files or in its conversations. '
      + 'Text you have selected becomes the search.'),
    category: markForTranslation('Search'),
    // The editors' search-in-files chord. Works while typing, like Find.
    defaultBinding: { mod: true, shift: true, key: 'f' },
    allowInInput: true,
  },
  {
    id: 'save-and-clear-prompt',
    label: markForTranslation('Save and clear prompt'),
    description: markForTranslation('Put the prompt you are writing, images and all, into the prompt history '
      + 'and empty the message box. Get it back from the history button or with the Up arrow.'),
    category: markForTranslation('Editing'),
    // ⌘S has no meaning in a message box and is never the browser's to keep
    // here: the handler claims it whatever holds focus, so a reflexive save
    // never opens the browser's Save Page dialog. shift:false leaves ⇧⌘S free
    // (an omitted shift is tolerant, see eventMatchesBinding).
    defaultBinding: { mod: true, shift: false, key: 's' },
    allowInInput: true,
  },
  {
    id: 'enrich-prompt',
    label: markForTranslation('Enrich prompt'),
    description: markForTranslation('Rewrite the prompt you are writing with more detail and context, as the '
      + 'Enrich button does. Press it again to stop a rewrite, or to switch between the rewrite and your original.'),
    category: markForTranslation('Editing'),
    // ⌘I / Ctrl+I: "improve". The message box is plain text, so there is no
    // italic for it to take. shift:false leaves ⇧⌘I to the browser's developer
    // tools on other platforms.
    defaultBinding: { mod: true, shift: false, key: 'i' },
    allowInInput: true,
  },
  {
    id: 'undo',
    label: markForTranslation('Undo'),
    description: markForTranslation('Undo the last change in the current conversation.'),
    category: markForTranslation('Editing'),
    // Not in text fields — the composer has its own native undo.
    defaultBinding: { mod: true, shift: false, key: 'z' },
    allowInInput: false,
  },
  {
    id: 'redo',
    label: markForTranslation('Redo'),
    description: markForTranslation('Redo the last undone change in the current conversation.'),
    category: markForTranslation('Editing'),
    defaultBinding: { mod: true, shift: true, key: 'z' },
    allowInInput: false,
  },
  {
    id: 'file-toggle-preview',
    label: markForTranslation('Edit or preview a pinned file'),
    description: markForTranslation('In a File pin, open the file for editing, or switch between the editor '
      + 'and the preview of a Markdown or HTML file. Works while focus is in the pin.'),
    category: markForTranslation('Editing'),
    // ⇧⌘V / Ctrl+Shift+V is the Markdown preview key of the editors people
    // know it from. In a text field it is the browser's paste-as-plain-text,
    // which a code editor's paste already is, and the native Edit menu's
    // Paste and Match Style is ⌥⇧⌘V, so nothing is lost by taking it there.
    defaultBinding: { mod: true, shift: true, key: 'v' },
    allowInInput: true,
    // Dispatched by the File pin, which owns the key while focus is inside it
    // and only then: anywhere else it is the field's paste.
    external: true,
  },
  {
    id: 'file-toggle-wrap',
    label: markForTranslation('Wrap long lines'),
    description: markForTranslation('In a File pin\u2019s editor, wrap long lines at the edge of the pin, '
      + 'or let them run on and scroll sideways. Works while focus is in the editor.'),
    category: markForTranslation('Editing'),
    // ⌥Z / Alt+Z, the word-wrap toggle of the editors people know it from. On
    // macOS it would type Ω, which nobody means in a code editor; the Option
    // binding matches by physical key there (eventMatchesBinding).
    defaultBinding: { alt: true, shift: false, key: 'z' },
    allowInInput: true,
    // Dispatched by the File pin's editor, and only while focus is in it.
    external: true,
  },
  {
    id: 'zoom-in',
    label: markForTranslation('Zoom in'),
    description: markForTranslation('Increase the interface zoom level.'),
    category: markForTranslation('View'),
    defaultBinding: { mod: true, key: '=', displayKey: '+' },
    allowInInput: true,
    scope: 'app',
    // View ▸ Zoom In on macOS.
    nativeMenu: true,
  },
  {
    id: 'zoom-out',
    label: markForTranslation('Zoom out'),
    description: markForTranslation('Decrease the interface zoom level.'),
    category: markForTranslation('View'),
    defaultBinding: { mod: true, key: '-', displayKey: '−' },
    allowInInput: true,
    scope: 'app',
    // View ▸ Zoom Out on macOS.
    nativeMenu: true,
  },
  {
    id: 'toggle-tool-grouping',
    label: markForTranslation('Cycle transcript detail'),
    description: markForTranslation('Switch the transcript between Detailed, Grouped (runs of tool uses '
      + 'folded) and Quiet (each turn’s work folded).'),
    category: markForTranslation('View'),
    // ⌥⌘G / Ctrl+Alt+G — G for "group"; bare ⌘G is find-next everywhere, so the
    // Option is load-bearing. Fires from the composer (allowInInput) since it is
    // a display-only toggle you reach for while typing, and the command modifier
    // means it never lands as typed text.
    defaultBinding: { mod: true, alt: true, key: 'g' },
    allowInInput: true,
  },
  {
    id: 'toggle-pinboard',
    label: markForTranslation('Toggle Pinboard'),
    description: markForTranslation('Open or close the pinboard \u2014 the tabbed panel of pinned items '
      + 'behind the right edge of the window.'),
    category: markForTranslation('View'),
    // ⌘P / Ctrl+P — P for pinboard. It is Print in every browser, but unlike ⌘N
    // or ⌘T a browser delivers it to the page and honours preventDefault, so the
    // board takes it whenever it acts; Juggler prints nothing of its own.
    // shift:false is load-bearing (an omitted shift is *tolerant*, see
    // eventMatchesBinding): ⇧⌘P is Firefox's private window and the editors'
    // command palette, and stays free. Fires from the composer: the command
    // modifier means it never lands as typed text.
    defaultBinding: { mod: true, shift: false, key: 'p' },
    allowInInput: true,
    // The board is the window's, not the conversation's: the key fires over the
    // floating board's own panel token to close it, and over a menu.
    scope: 'window',
  },
  {
    id: 'prev-pin',
    label: markForTranslation('Previous pin'),
    description: markForTranslation('Show the pinboard tab to the left. Plain \u2190 does the same when the '
      + 'board has focus and nothing inside the pin wants the key; this chord works '
      + 'wherever focus is.'),
    category: markForTranslation('View'),
    // The pinboard's ⌥⌘←/→ answers the conversation list's ⌥⌘↑/↓, and ships where
    // that one does and for the same reason: Ctrl+Alt+arrow is Intel's screen
    // rotation on Windows and workspace switching on Linux.
    defaultBinding: { mod: true, alt: true, key: 'ArrowLeft', platform: 'mac' },
    // Ctrl/⌘ + Page Up is the tab-switching chord everywhere else. The command
    // modifier keeps it clear of the bare Page keys that switch conversations —
    // a modifier-less binding matches only with both command modifiers idle.
    aliasBindings: [{ mod: true, key: 'PageUp' }],
    allowInInput: true,
    // Window scope, like the toggle above and for the same reason: a floating
    // board is a panel in front, and these keys are for use over it.
    scope: 'window',
  },
  {
    id: 'next-pin',
    label: markForTranslation('Next pin'),
    description: markForTranslation('Show the pinboard tab to the right. Plain \u2192 does the same when the '
      + 'board has focus and nothing inside the pin wants the key; this chord works '
      + 'wherever focus is.'),
    category: markForTranslation('View'),
    defaultBinding: { mod: true, alt: true, key: 'ArrowRight', platform: 'mac' },
    aliasBindings: [{ mod: true, key: 'PageDown' }],
    allowInInput: true,
    scope: 'window',
  },
  {
    id: 'show-shortcuts',
    label: markForTranslation('Show keyboard shortcuts'),
    description: markForTranslation('Open Help on the keyboard shortcuts.'),
    category: markForTranslation('View'),
    // ⌘/ (Ctrl+/) is the near-universal "show shortcuts" chord (Slack, GitHub,
    // Gmail). It fires from the composer (allowInInput) since it is invoked with
    // the command modifier rather than as ordinary typed text.
    defaultBinding: { mod: true, key: '/' },
    allowInInput: true,
    scope: 'window',
  },
  {
    id: 'open-settings',
    label: markForTranslation('Open Settings'),
    description: markForTranslation('Open the Settings panel. On macOS, desktop app only — in a browser '
      + 'tab \u2318, is left to the browser\u2019s own settings.'),
    category: markForTranslation('View'),
    // ⌘, / Ctrl+, is the platform Settings key: macOS's standard, and the one
    // cross-platform apps use on Windows and Linux, where no OS key exists. Every
    // macOS browser claims ⌘, for its own settings, so in a browser tab there the
    // key is not ours; no browser claims Ctrl+, elsewhere. Fires from the
    // composer: the command modifier means it never lands as typed text.
    defaultBinding: { mod: true, key: ',', browserClaims: 'mac' },
    allowInInput: true,
    scope: 'window',
  },
  {
    id: 'strategy-switch',
    label: markForTranslation('Switch strategy'),
    description: markForTranslation('Open the strategy menu; press again while holding to step to the next strategy, and let go to switch.'),
    category: markForTranslation('Conversations'),
    defaultBinding: { shift: true, key: 'Tab' },
    external: true,
    hold: true,
  },
  {
    id: 'cycle-model',
    label: markForTranslation('Switch model'),
    description: markForTranslation('Open the model menu; press again while holding to step through recent models, and let go to switch.'),
    category: markForTranslation('Conversations'),
    // ⌥⌘M / Ctrl+Alt+M — bare ⌘M is macOS minimize, so the Option is load-bearing.
    // Dispatched externally by the hold-to-cycle model controller.
    // shift:false is load-bearing too: an omitted shift is *tolerant* (see
    // eventMatchesBinding), so ⇧⌥⌘M would match this as well as open-model-picker
    // — and the cycler matches on its own capture listener, ahead of the command
    // table. Pinning shift off keeps the two chords apart.
    defaultBinding: { mod: true, alt: true, shift: false, key: 'm' },
    allowInInput: true,
    external: true,
    hold: true,
  },
  {
    id: 'cycle-thinking',
    label: markForTranslation('Switch thinking level'),
    description: markForTranslation('Open the thinking-level popover; press again while holding to step to the next level, and let go to switch.'),
    category: markForTranslation('Conversations'),
    // ⌥⌘T / Ctrl+Alt+T — bare ⌘T is the browser new-tab key, deliberately avoided.
    // Dispatched externally by the hold-to-cycle thinking controller.
    defaultBinding: { mod: true, alt: true, key: 't' },
    allowInInput: true,
    external: true,
    hold: true,
  },
  {
    id: 'open-model-picker',
    label: markForTranslation('Open model picker'),
    description: markForTranslation('Open the model picker and leave it open, so the list can be read '
      + 'rather than cycled. Type to filter, arrows to move, Enter to pick, Escape to close.'),
    category: markForTranslation('Conversations'),
    // ⇧⌥⌘M / Ctrl+Alt+Shift+M — the Shift-ed twin of the model cycler's chord,
    // which pins shift:false so exactly one of the two fires. The Option is
    // inherited from that pairing and is load-bearing anyway: bare ⌘M is macOS
    // minimize.
    defaultBinding: { mod: true, alt: true, shift: true, key: 'm' },
    // Pressed from the composer, which is where the model being picked is about
    // to be used.
    allowInInput: true,
  },
  {
    id: 'git-refresh',
    label: markForTranslation('Refresh Git'),
    description: markForTranslation('Read the Git pin\u2019s repository again: its changes, branches and '
      + 'history. Works while focus is in the Git pin.'),
    category: markForTranslation('Git'),
    // ⌘R on macOS and F5 elsewhere: each platform's own refresh key, which a
    // page showing a repository means as "read it again" rather than "reload
    // me". shift:false is load-bearing: the Shift-ed twin is git-fetch.
    defaultBinding: { mod: true, shift: false, key: 'r', platform: 'mac' },
    aliasBindings: [{ shift: false, key: 'F5', platform: 'other' }],
    // The commit message box is in the pin, and the command modifier (or a
    // function key) never lands as typed text.
    allowInInput: true,
    // Dispatched by the Git pin, which owns the keys while focus is inside it
    // and only then: anywhere else they are the page's or the browser's.
    external: true,
  },
  {
    id: 'git-fetch',
    label: markForTranslation('Fetch from the remotes'),
    description: markForTranslation('Fetch the Git pin\u2019s repository from its remotes, as its Fetch '
      + 'button does. Works while focus is in the Git pin.'),
    category: markForTranslation('Git'),
    // The Shift-ed twin of git-refresh, as a hard reload is of a reload.
    defaultBinding: { mod: true, shift: true, key: 'r', platform: 'mac' },
    aliasBindings: [{ shift: true, key: 'F5', platform: 'other' }],
    allowInInput: true,
    external: true,
  },
];

/**
 * The keys the board's pin types ship with, by item-type id. Every type the
 * board can add has a command `pin:<type id>` (its pinboard defines them,
 * components/pinboard-shell.js); these are the few that ship bound, and the
 * rest — an extension's types included — wait for the user to give them a key.
 * Kept here with the rest of the shipped keys, so the table's rules see them.
 * @type {Record<string, KeyBinding>}
 */
export const PIN_COMMAND_KEYS = {
  // ⇧⌘G / Ctrl+Shift+G, the editors' source-control key. ⌘G is find next, and
  // the find bar keeps ⇧⌘G for find previous while it has focus.
  git: { mod: true, shift: true, key: 'g' },
  // ⇧⌘E / Ctrl+Shift+E, the editors' file explorer key.
  'project-files': { mod: true, shift: true, key: 'e' },
  // ⌃` on every platform, the editors' terminal key. ⌘` is the Mac's next
  // window of the app, so it is the Control key there too.
  terminal: { ctrl: true, key: '`' },
};

/**
 * The command id that opens a pin type's pin.
 * @param {string} typeId - The item-type id.
 * @returns {string} Its command id.
 */
export function pinCommandId(typeId) {
  return `pin:${typeId}`;
}

/**
 * How long an `allowInInput: 'empty'` command stays out of the way after its own
 * chord was last used to edit text.
 *
 * Such a command shares its keys with an editing keystroke: ⌘⌫ / Ctrl+⌫ deletes
 * the previous word (Linux/Windows) or back to the line start (macOS), and bins
 * the conversation once the field is empty. Clearing a draft with it therefore
 * ends one keystroke away from the bin, and the press that goes one too far is
 * the easiest mistake in the app to make and the hardest to explain. Two seconds
 * covers the momentum press that follows a deletion run without making a
 * deliberate press feel broken: press it again and it bins.
 */
export const EDIT_GESTURE_WINDOW_MS = 2000;

/**
 * Whether the keyboard currently belongs to something being typed into.
 *
 * Exported so that surfaces which run their own keys — the pinboard's arrows —
 * ask the same question this table's dispatcher asks, rather than each keeping
 * its own idea of what a text field is.
 * @param {EventTarget|null} target
 * @returns {boolean} True when the target is a text field / editable element.
 */
export function isEditableTarget(target) {
  const el = /** @type {HTMLElement|null} */ (target);
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

/**
 * @param {EventTarget|null} target
 * @returns {boolean} True when the editable target holds no text (nothing to edit).
 */
function isEditableEmpty(target) {
  const el = /** @type {any} */ (target);
  if (!el) return true;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return (el.value ?? '').length === 0;
  if (el.isContentEditable) return (el.textContent ?? '').length === 0;
  return true;
}

/**
 * @param {EventTarget|null} target
 * @returns {boolean} True when the editable target holds more than it shows, so
 *   there is somewhere for a paging key to go.
 */
function isEditableScrollable(target) {
  const el = /** @type {HTMLElement|null} */ (target);
  if (!el || typeof el.scrollHeight !== 'number') return false;
  // A pixel of slack: sub-pixel line heights leave scrollHeight rounding one
  // over clientHeight in a field that is showing everything it holds.
  return el.scrollHeight > el.clientHeight + 1;
}

class KeyShortcutManager {
  constructor() {
    /** @type {Map<string, ShortcutDef>} @private */
    this._defs = new Map(SHORTCUT_DEFS.map((d) => [d.id, d]));
    /**
     * The user's keys, per platform family. See {@link ShortcutOverrides}.
     * @type {ShortcutOverrides} @private
     */
    this._overlay = { mac: {}, other: {} };
    /** @type {Set<function(): void>} @private */
    this._changeListeners = new Set();
    /** @type {Map<string, function(KeyboardEvent): (boolean|undefined)>} @private */
    this._handlers = new Map();
    /**
     * Command id → the surfaces claiming it while they are in front, newest
     * last. See {@link claim}.
     * @type {Map<string, Array<{surface: string, handler: function(KeyboardEvent): boolean}>>} @private
     */
    this._claims = new Map();
    /**
     * Command id → when its chord was last pressed into a text field that had
     * something to edit. Drives the {@link EDIT_GESTURE_WINDOW_MS} stand-down.
     * @type {Map<string, number>} @private
     */
    this._lastEditingUseAt = new Map();
    /** @type {boolean} @private */
    this._installed = false;
    this._onKeyDown = this._onKeyDown.bind(this);
  }

  /** Install the single global keydown dispatcher. Idempotent. */
  install() {
    if (this._installed || typeof document === 'undefined') return;
    this._installed = true;
    document.addEventListener('keydown', this._onKeyDown);
  }

  /**
   * Whether keys aimed at the workspace must stand down right now because some
   * surface (modal, menu, floating board) is in front of it — the
   * `'workspace'` rule of {@link scopeAllows}, for the document-level navigation
   * handlers that act on the app BEHIND focus (conversation arrow-nav, tab-list
   * nav), so each asks this rather than re-deriving the answer, or forgetting
   * to. Element-scoped handlers (a focused input, a menu's own keys) don't need
   * it: they only fire when their own surface is focused, which by definition
   * IS the active layer.
   *
   * Escape/Back are deliberately NOT gated here — they're the dismissal gesture,
   * owned by popup-manager, which stops Escape at document before background
   * handlers see it.
   * @returns {boolean} True when an overlay is open and workspace keys should not fire.
   */
  suppressedByOverlay() {
    return isAnyPopupOpen();
  }

  /**
   * The scope a command is declared with.
   * @param {string} id
   * @returns {ShortcutScope} Its scope; `'workspace'` when it declares none or is unknown.
   */
  scopeOf(id) {
    return this._defs.get(id)?.scope ?? 'workspace';
  }

  /**
   * Let a surface take a command while it is the one in front — the open
   * surface most recently taken a popup token for, or, for a surface holding
   * none (a docked board, a board's own window), the page with nothing open
   * over it (popup-manager.js `isSurfaceInFront`). A claim is asked before the
   * command's own handler and whatever its scope: the surface in front is where
   * the key is aimed, so the board's ⌘F searches the board it covers the
   * conversation with. A handler returning false passes the key on to the
   * command as if unclaimed.
   * @param {string} id - The command.
   * @param {string} surface - The claiming surface's popup id.
   * @param {function(KeyboardEvent): boolean} handler - Acts, and says whether it did.
   * @returns {function(): void} Withdraws the claim.
   */
  claim(id, surface, handler) {
    if (!this._defs.has(id)) {
      console.warn(`[KeyShortcutManager] claim(): unknown shortcut "${id}"`);
      return () => {};
    }
    const entry = { surface, handler };
    const claims = this._claims.get(id) ?? [];
    claims.push(entry);
    this._claims.set(id, claims);
    this.install();
    return () => {
      const list = this._claims.get(id);
      const at = list?.indexOf(entry) ?? -1;
      if (at >= 0) list?.splice(at, 1);
    };
  }

  /**
   * Offer a keydown to the surfaces claiming its command, newest claim first.
   * @param {string} id
   * @param {KeyboardEvent} e
   * @returns {boolean} True when one in front took it.
   * @private
   */
  _runClaims(id, e) {
    const claims = this._claims.get(id);
    if (!claims) return false;
    for (const { surface, handler } of [...claims].reverse()) {
      if (isSurfaceInFront(surface) && handler(e)) return true;
    }
    return false;
  }

  /**
   * Whether a document-level navigation handler — one that moves something
   * BEHIND focus, like the conversation's arrow-nav or the tab strip's — must
   * leave this keydown alone. It must when an overlay owns the keyboard
   * ({@link suppressedByOverlay}), when the key is going into something being
   * typed into ({@link isEditableTarget}: a field, a select, a contenteditable),
   * or when focus is inside an `action-confirmation`, which runs its own
   * arrow/Enter/Escape keys.
   *
   * The target may be the Document itself (nothing focused, or a key
   * dispatched at document), which has no `closest()`; that is background
   * navigation and answers false.
   * @param {KeyboardEvent} e
   * @returns {boolean} True when the handler should return without acting.
   */
  backgroundNavStandsDown(e) {
    if (this.suppressedByOverlay()) return true;
    if (isEditableTarget(e.target)) return true;
    return e.target instanceof Element && e.target.closest('action-confirmation') !== null;
  }

  /** @returns {ShortcutDef[]} All definitions in declared order. */
  all() {
    return [...this._defs.values()];
  }

  /**
   * Definitions grouped by category, preserving declaration order within and
   * across groups. Handy for the settings page. Includes every command,
   * regardless of platform — use {@link byCategoryForPlatform} to hide commands
   * that aren't bound on the target platform.
   * @returns {Array<{category: string, shortcuts: ShortcutDef[]}>} Groups in declaration order.
   */
  byCategory() {
    return this._groupByCategory([...this._defs.values()]);
  }

  /**
   * Like {@link byCategory}, but drops commands that have no key at all on the
   * target platform, so a listing never shows a command with a binding it doesn't
   * actually have there. Derived from the bindings rather than declared: a
   * command keeps its row as long as one of its keys ships on that platform (the
   * tab-nav pair keeps Page Up/Down off macOS, having given up ⌥⌘↑/↓). Used by
   * the settings tab and the About-Juggler help corpus.
   * @param {boolean} mac - True to build the macOS listing, false for Windows/Linux.
   * @param {boolean} [nativeHost] - True for a desktop-app window, false for a
   *   browser tab; defaults to this page.
   * @returns {Array<{category: string, shortcuts: ShortcutDef[]}>} Groups in declaration order.
   */
  byCategoryForPlatform(mac, nativeHost = hasNativeHost()) {
    const defs = [...this._defs.values()].filter((d) => this.getBindings(d.id, mac, nativeHost).length > 0);
    return this._groupByCategory(defs);
  }

  /**
   * The commands the shortcut editor lists, grouped like {@link byCategory}:
   * every one that ships a key on the target platform and surface, every one the
   * user has given keys or unbound there, and every command defined at run time
   * (which may ship unbound). A command only the desktop app dispatches is left
   * out of a browser tab's listing.
   * @param {boolean} [mac] - Which platform; defaults to the running one.
   * @param {boolean} [nativeHost] - True for a desktop-app window, false for a
   *   browser tab; defaults to this page.
   * @returns {Array<{category: string, shortcuts: ShortcutDef[]}>} Groups in declaration order.
   */
  byCategoryForEditor(mac = isMac(), nativeHost = hasNativeHost()) {
    const defs = [...this._defs.values()].filter((d) => !(d.native && !nativeHost)
      && (d.group !== undefined || this.isCustomised(d.id, mac)
        || this.defaultBindings(d.id, mac, nativeHost).length > 0));
    return this._groupByCategory(defs);
  }

  /**
   * Group a definition list by category, preserving declaration order.
   * @param {ShortcutDef[]} defs
   * @returns {Array<{category: string, shortcuts: ShortcutDef[]}>} Groups in order.
   * @private
   */
  _groupByCategory(defs) {
    /** @type {Array<{category: string, shortcuts: ShortcutDef[]}>} */
    const groups = [];
    for (const def of defs) {
      let group = groups.find((g) => g.category === def.category);
      if (!group) { group = { category: def.category, shortcuts: [] }; groups.push(group); }
      group.shortcuts.push(def);
    }
    return groups;
  }

  /**
   * The binding a command is *advertised* by — the one tooltips, tips and the
   * lead keycap show. The user's first key if they chose their own, else the
   * first shipped key that exists on this platform, so a command whose primary
   * chord is macOS-only advertises its cross-platform key elsewhere instead of a
   * chord that does nothing.
   * @param {string} id
   * @returns {KeyBinding|null} The advertised binding, or null when the command has no key here.
   */
  getBinding(id) {
    return this.getBindings(id)[0] ?? null;
  }

  /**
   * Every key that triggers a command on a platform: its default binding followed
   * by any shipped aliases, minus those bound on the other platform only. This is
   * what the dispatcher matches against — {@link getBinding} stays the single
   * binding a command is advertised by. The user's keys for this platform
   * family replace the command's outright, so a customised command has no
   * aliases and no platform filtering: the keys the user chose are the keys the
   * command answers to.
   * @param {string} id
   * @param {boolean} [mac] - Which platform to ask about; defaults to the running one.
   * @param {boolean} [nativeHost] - True to ask about a desktop-app window, false
   *   about a browser tab; defaults to this page.
   * @returns {KeyBinding[]} All triggering bindings, or [] if the id is unknown.
   */
  getBindings(id, mac = isMac(), nativeHost = hasNativeHost()) {
    const def = this._defs.get(id);
    if (!def) return [];
    // Only the desktop app dispatches it; a browser tab has nothing to bind.
    if (def.native && !nativeHost) return [];
    const own = def.fixed ? undefined : this._overlay[familyOf(mac)][id];
    if (own) return own.map((b) => ({ ...b }));
    return this.defaultBindings(id, mac, nativeHost);
  }

  /**
   * The keys a command ships with on a platform — what {@link getBindings}
   * answers when the user has not chosen their own, and what a reset restores.
   * @param {string} id
   * @param {boolean} [mac] - Which platform to ask about; defaults to the running one.
   * @param {boolean} [nativeHost] - True to ask about a desktop-app window, false
   *   about a browser tab; defaults to this page.
   * @returns {KeyBinding[]} The shipped keys there; [] for an unknown id or one shipped unbound.
   */
  defaultBindings(id, mac = isMac(), nativeHost = hasNativeHost()) {
    const def = this._defs.get(id);
    if (!def) return [];
    const shipped = def.defaultBinding ? [def.defaultBinding, ...(def.aliasBindings ?? [])] : [...(def.aliasBindings ?? [])];
    return shipped.filter((b) => bindingShipsOn(b, mac, nativeHost));
  }

  /**
   * Give a command the user's own keys on a platform family, or take them away.
   * @param {string} id
   * @param {KeyBinding[]|null} bindings - The keys; an empty list leaves the
   *   command unbound, and null restores its shipped keys.
   * @param {boolean} [mac] - Which family; defaults to the running platform's.
   */
  setBindings(id, bindings, mac = isMac()) {
    const half = this._overlay[familyOf(mac)];
    if (bindings === null) {
      delete half[id];
    } else {
      const clean = bindings.slice(0, MAX_KEYS_PER_COMMAND).map(sanitizeBinding).filter(Boolean);
      half[id] = /** @type {KeyBinding[]} */ (clean);
    }
    this._notifyChange();
  }

  /**
   * Define a family of commands at run time, replacing whatever that family
   * defined before: the pinboard's "Open <pin type>" commands, which follow the
   * item types the enabled extensions provide. A definition whose id is the
   * table's, or another family's, is ignored, so a family cannot take a command
   * over. The user's keys for a command that goes are kept, and are in force
   * again if it comes back. An empty list removes the family.
   * @param {string} group - The family.
   * @param {ShortcutDef[]} defs - Its commands.
   */
  setDynamicCommands(group, defs) {
    for (const [id, def] of [...this._defs]) {
      if (def.group !== group) continue;
      this._defs.delete(id);
      this._handlers.delete(id);
    }
    for (const def of defs) {
      if (this._defs.has(def.id)) continue;
      this._defs.set(def.id, { ...def, group });
    }
    this._notifyChange();
  }

  /**
   * A command's label in the UI language.
   * @param {string} id
   * @returns {string} Its label, or the id if unknown.
   */
  labelText(id) {
    const def = this._defs.get(id);
    if (!def) return id;
    return def.localizedLabel ? def.localizedLabel() : t(def.label);
  }

  /**
   * A command's description in the UI language.
   * @param {string} id
   * @returns {string} Its description, or '' if unknown.
   */
  descriptionText(id) {
    const def = this._defs.get(id);
    if (!def) return '';
    return def.localizedDescription ? def.localizedDescription() : t(def.description);
  }

  /**
   * The keys in force, in a desktop window, for every command the desktop app
   * applies itself: the ones it dispatches natively and the ones its macOS menu
   * carries. What a page hands the app, so moving or freeing one of those keys
   * here moves or frees it there. A menu command is handed its first key only:
   * a menu item has one accelerator, and the rest are the page's (Alt+N, which
   * stands in for a browser's withheld ⌘N, is never the menu's).
   * @param {boolean} [mac] - Which platform; defaults to the running one.
   * @returns {Record<string, KeyBinding[]>} Command id → its keys there.
   */
  nativeBindings(mac = isMac()) {
    /** @type {Record<string, KeyBinding[]>} */
    const table = {};
    for (const def of this._defs.values()) {
      if (!def.native && !def.nativeMenu) continue;
      const keys = this.getBindings(def.id, mac, true);
      table[def.id] = def.native ? keys : keys.slice(0, 1);
    }
    return table;
  }

  /**
   * Whether the user chose a command's keys on a platform family (an unbound
   * command included).
   * @param {string} id
   * @param {boolean} [mac] - Which family; defaults to the running platform's.
   * @returns {boolean} True when the command's keys there are the user's.
   */
  isCustomised(id, mac = isMac()) {
    return Object.hasOwn(this._overlay[familyOf(mac)], id);
  }

  /**
   * The user's keys as plain data, for storage: a copy, never the live overlay.
   * @returns {ShortcutOverrides} Both families' halves.
   */
  overrides() {
    return JSON.parse(JSON.stringify(this._overlay));
  }

  /**
   * Adopt a stored set of the user's keys, replacing whatever was in force.
   * Malformed entries are dropped; anything not an object is read as none.
   * @param {unknown} stored - A {@link ShortcutOverrides}, as stored.
   */
  replaceOverrides(stored) {
    const raw = stored && typeof stored === 'object' ? /** @type {Record<string, unknown>} */ (stored) : {};
    this._overlay = { mac: sanitizeHalf(raw.mac), other: sanitizeHalf(raw.other) };
    this._notifyChange();
  }

  /**
   * Hear every change to the keys in force, to redraw what shows them.
   * @param {function(): void} listener
   * @returns {function(): void} Unsubscribes.
   */
  onChange(listener) {
    this._changeListeners.add(listener);
    return () => { this._changeListeners.delete(listener); };
  }

  /**
   * Tell every listener the keys changed. One throwing listener does not keep
   * the change from the rest.
   * @private
   */
  _notifyChange() {
    for (const listener of [...this._changeListeners]) {
      try {
        listener();
      } catch (err) {
        console.error('[KeyShortcutManager] change listener threw', err);
      }
    }
  }

  /**
   * Whether a key may be given to a command, and what it would collide with:
   * the shortcut editor's one question. A conflict is any other command that
   * one press would also fire, by the keys in force on that platform and
   * surface; scope is not consulted, so two commands never share a key.
   * @param {string} id - The command the key is for.
   * @param {KeyBinding} binding - The key.
   * @param {{mac?: boolean, nativeHost?: boolean}} [where] - The platform and
   *   surface to judge for; the running ones by default.
   * @returns {BindingVerdict} The verdict.
   */
  validateBinding(id, binding, { mac = isMac(), nativeHost = hasNativeHost() } = {}) {
    const family = familyOf(mac);
    /** @type {BindingRefusal|null} */
    let refusal = null;
    if (OS_RESERVED[family].some((reserved) => bindingsOverlap(reserved, binding, mac))) {
      refusal = 'os-reserved';
    } else if (isTypingKey(binding)) {
      refusal = 'bare-key';
    } else if (this._defs.get(id)?.hold && !(binding.mod || binding.ctrl || binding.alt || binding.shift)) {
      refusal = 'needs-held-modifier';
    } else if (this._defs.get(id)?.reverseWithShift && binding.shift) {
      refusal = 'shift-reverses';
    }
    const conflicts = [...this._defs.keys()].filter((other) => other !== id
      && this.getBindings(other, mac, nativeHost).some((b) => bindingsOverlap(b, binding, mac)));
    const browserClaimed = !nativeHost && BROWSER_CLAIMED[family].some((claimed) => bindingsOverlap(claimed, binding, mac));
    return { refusal, conflicts, browserClaimed };
  }

  /**
   * @param {string} id
   * @returns {string} The command's label, or the id if unknown.
   */
  label(id) {
    return this._defs.get(id)?.label ?? id;
  }

  /**
   * Render a command's current binding for the running platform (⌘⇧Z on macOS,
   * "Ctrl+Shift+Z" on Windows/Linux). Empty string if the command is unknown.
   * @param {string} id
   * @returns {string} The platform-correct key label, or '' if the id is unknown.
   */
  formatBinding(id) {
    const binding = this.getBinding(id);
    return binding ? this.formatKeyBinding(binding) : '';
  }

  /**
   * Render every key that triggers a command (primary first, then aliases) for
   * the running platform. For listings that show a command's full key set, where
   * {@link formatBinding}'s single advertised combo would hide an alias.
   * @param {string} id
   * @returns {string[]} One platform-correct label per binding; [] if unknown.
   */
  formatBindings(id) {
    return this.getBindings(id).map((binding) => this.formatKeyBinding(binding));
  }

  /**
   * Render an arbitrary binding for the running platform.
   * @param {KeyBinding} binding
   * @returns {string} The platform-correct key label.
   */
  formatKeyBinding(binding) {
    return formatBindingLabel(binding, isMac());
  }

  /**
   * Register the behaviour for a command. The handler returns truthy when it
   * acted on the event, in which case the manager calls preventDefault/
   * stopPropagation; a falsy return leaves the event to propagate (so an
   * inapplicable command — nothing to undo, no flagged conversation — is a
   * transparent no-op). Registering an unknown or `external` id is ignored.
   * @param {string} id
   * @param {function(KeyboardEvent): (boolean|undefined)} handler
   * @returns {function(): void} An unregister function.
   */
  register(id, handler) {
    const def = this._defs.get(id);
    if (!def) {
      console.warn(`[KeyShortcutManager] register(): unknown shortcut "${id}"`);
      return () => {};
    }
    if (def.external) {
      console.warn(`[KeyShortcutManager] register(): "${id}" is externally dispatched`);
      return () => {};
    }
    this._handlers.set(id, handler);
    // A registered command is only reachable once the global dispatcher is
    // listening; install lazily so any registrar (header controls, zoom, the
    // conversation commands) activates it without a separate wiring step.
    this.install();
    return () => {
      if (this._handlers.get(id) === handler) this._handlers.delete(id);
    };
  }

  /**
   * Is this press still part of the deletion run that the command's chord was
   * just performing in a text field? An auto-repeat is the same physical gesture
   * continuing, so it extends the window: holding the chord down to eat a draft
   * empties the field in well under a second, and the key is still down after
   * it. A discrete press is not extended — press it again and the command fires.
   * @param {string} id
   * @param {KeyboardEvent} e
   * @returns {boolean} True when the command should stand down.
   * @private
   */
  _withinEditingGesture(id, e) {
    const last = this._lastEditingUseAt.get(id);
    if (last === undefined) return false;
    const now = Date.now();
    if (now - last >= EDIT_GESTURE_WINDOW_MS) return false;
    if (e.repeat) this._lastEditingUseAt.set(id, now);
    return true;
  }

  /**
   * @param {KeyboardEvent} e
   * @private
   */
  _onKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return; // IME in progress
    // What is open decides which commands may fire, by each command's scope
    // (scopeAllows); a surface in front may claim a command whatever its scope.
    // (Escape is not in the command table — popup-manager owns dismissal.)
    const editable = isEditableTarget(e.target);
    for (const def of this._defs.values()) {
      if (def.external) continue;
      const handler = this._handlers.get(def.id);
      const claimed = (this._claims.get(def.id)?.length ?? 0) > 0;
      const allowed = !!handler && scopeAllows(def.scope);
      if (!allowed && !claimed) continue;
      // In a text field, only fire if the command opts in.
      if (editable && !def.allowInInput) continue;
      // Any of the command's keys fires it — the advertised binding or a shipped
      // alias for surfaces where that binding never arrives. getBindings() is
      // scoped to the running platform, so a chord we left unbound here (⌥⌘↑ off
      // macOS) is not among them.
      if (!this.getBindings(def.id).some((binding) => eventMatchesBinding(binding, e))) continue;
      if (def.allowInInput === 'empty') {
        // The chord doubles as an editing keystroke. In a field with text in it,
        // that is what this press is: leave it to the field and note the time,
        // so the press that lands on the newly emptied field is read as the tail
        // of the same deletion rather than as the command.
        if (editable && !isEditableEmpty(e.target)) {
          this._lastEditingUseAt.set(def.id, Date.now());
          continue;
        }
        if (this._withinEditingGesture(def.id, e)) continue;
      }
      // A field with more than it shows keeps its paging key.
      if (def.allowInInput === 'unscrolled' && editable && isEditableScrollable(e.target)) continue;
      if (claimed && this._runClaims(def.id, e)) {
        this._acted(def.id, e);
        return;
      }
      if (!allowed || !handler) continue;
      // A window command goes somewhere else; the menus open where it was are
      // closed behind it, but only once it has, so a press with nothing to do
      // leaves them be.
      const closeLeftBehind = def.scope === 'window' ? snapshotTransientPopups() : null;
      if (handler(e)) {
        closeLeftBehind?.();
        this._acted(def.id, e);
      }
      return;
    }
  }

  /**
   * Take a keydown a command acted on.
   * @param {string} id - The command.
   * @param {KeyboardEvent} e
   * @private
   */
  _acted(id, e) {
    e.preventDefault();
    e.stopPropagation();
    // The one place a shortcut's use is reported: guidance retires what it
    // teaches from this, so no handler reports its own.
    recordUsage(`shortcut:${id}`);
  }
}

/** The shared singleton. */
const keyShortcutManager = new KeyShortcutManager();
export default keyShortcutManager;

/**
 * Does a keydown press any key of a command, on this platform and surface? For
 * a surface that dispatches an `external` command of its own — exposed to
 * extensions as `juggler/ui`'s `shortcutMatches`, so a pin matches the central
 * table rather than hard-coding a key.
 * @param {string} id - The command.
 * @param {KeyboardEvent} e - The keydown.
 * @returns {boolean} True when it is one of the command's keys; false for an unknown id.
 */
export function shortcutMatches(id, e) {
  return keyShortcutManager.getBindings(id).some((binding) => eventMatchesBinding(binding, e));
}

/**
 * The live key map as plain data for one platform: each category in declaration
 * order, each command with every key it answers to there, already formatted for
 * that platform — the user's own keys where they chose them. Only commands bound
 * on that platform are listed (see
 * {@link KeyShortcutManager#byCategoryForPlatform}). `label` and `description`
 * are English source text; `labelText` and `descriptionText` are the same in
 * the UI language, for a reader to draw. This is the read-only view the
 * extension SDK exposes as `juggler/ui`'s `shortcutTableForPlatform`.
 * @param {boolean} mac - True for macOS glyphs, false for Ctrl+ style
 * @returns {Array<{category: string, shortcuts: Array<{id: string, label: string, description: string, labelText: string, descriptionText: string, keys: string[], customised: boolean}>}>} The table
 */
export function shortcutTableForPlatform(mac) {
  return keyShortcutManager.byCategoryForPlatform(mac).map((group) => ({
    category: group.category,
    shortcuts: group.shortcuts.map((def) => ({
      id: def.id,
      label: def.label,
      description: def.description,
      labelText: keyShortcutManager.labelText(def.id),
      descriptionText: keyShortcutManager.descriptionText(def.id),
      keys: keyShortcutManager.getBindings(def.id, mac).map((binding) => formatBindingForPlatform(binding, mac)),
      customised: keyShortcutManager.isCustomised(def.id, mac) && !def.fixed,
    })),
  }));
}

/**
 * Hear every change to the keys in force — the user's own, or the commands
 * listed — to redraw what shows them. Exposed to extensions as `juggler/ui`'s
 * `onShortcutsChanged`.
 * @param {function(): void} listener
 * @returns {function(): void} Unsubscribes.
 */
export function onShortcutsChanged(listener) {
  return keyShortcutManager.onChange(listener);
}
