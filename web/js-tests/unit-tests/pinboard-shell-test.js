//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Pinboard shell tests — the attached surface: the edge button, the overlay, the
 * tab strip, and the pin body an item type fills.
 *
 * The board is rendered against a **probe item type** registered only here. A
 * placeholder provider shipped in product UI would be a promise the app cannot
 * keep, and a test that renders nothing proves nothing about mounting, so the
 * probe lives in the test and nowhere else.
 *
 * `window.fetch` is stubbed for the whole suite against a fake server board that
 * really applies the operations it is sent, so add/remove/move are exercised end
 * to end rather than asserted as request shapes (pinboard-test already pins
 * those). Websocket pushes stand in for another viewer, as in pinboard-test.
 * @module unit-tests/pinboard-shell-test
 */

import { assert, waitFor, styledProbeFrame, nextTask } from '../utilities/test-helpers.js';
import { assertMenuShape } from '../utilities/menu-assertions.js';
import pinboardStore from '../../js/services/pinboard-store.js';
import pinboardView from '../../js/services/pinboard-view.js';
import pinboardItemRegistry from '../../js/registries/pinboard-item-registry.js';
import wsService from '../../js/services/websocket.js';
import keyShortcutManager, { isMac } from '../../js/services/key-shortcut-manager.js';
import { REGISTRIES_RELOADED } from '../../js/registries/reload-registries.js';
import { listUnsavedWork } from '../../js/services/unsaved-work.js';
import { taskInventory } from '../../js/services/extension-services.js';
import { __resetPopupManagerForTests, isAnyPopupOpen } from '../../js/utils/popup-manager.js';
import PinboardItemType from 'juggler/pinboard-item-type';
import '../../js/components/pinboard-shell.js';
import { splitName } from '../../js/components/pinboard-tabbar.js';
import '../../js/components/conversation-bar.js';
import tooltipManager from '../../js/services/tooltip-manager.js';
import { composeForThread } from '../../js/components/pinboard-content.js';
import { CONVERSATION_TAB_SHOWN } from '../../js/components/conversation-tab.js';
import { budgetFor } from '../utilities/test-deadline.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';
import { t, isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { setWindowPref } from '../../js/services/prefs.js';
import { getCurrentZoom, setZoomLevel } from '../../js/utils/zoom-manager.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/** Mount/teardown tallies, so lifecycle can be asserted rather than inferred. */
const probeCalls = { mounts: 0, teardowns: 0, updates: 0 };

/** An ordinary item type: multiple instances, a describable config, a body. */
class ProbePin extends PinboardItemType {
  static MANIFEST = {
    id: 'probe',
    name: 'Probe',
    version: '1.0.0',
    description: 'A pin that exists only in this test',
    instances: 'multiple',
  };

  describe(config) {
    return { title: config.label || 'Probe', subtitle: 'probe item', badge: config.badge, icon: config.icon };
  }

  mount(container, pinContext) {
    probeCalls.mounts++;
    container.textContent = `probe:${pinContext.pin.config.label || ''}`;
    return {
      update: () => { probeCalls.updates++; },
      teardown: () => { probeCalls.teardowns++; },
    };
  }

  static canPinSource(source) {
    return source.kind === 'probe';
  }

  static configFromSource(source) {
    return { label: source.label };
  }
}

/** A type that declares its own glyph and colour, as the built-in types do. */
class TintedPin extends PinboardItemType {
  static MANIFEST = {
    id: 'tinted',
    name: 'Tinted',
    version: '1.0.0',
    description: 'A pin with an icon and a colour of its own',
    icon: 'icon-list',
    color: 'rgb(1, 2, 3)',
  };

  mount(container) {
    container.textContent = 'tinted body';
    return () => {};
  }
}

/** A type whose pins are documents, listed below the rest as file pins are. */
class DocPin extends PinboardItemType {
  static MANIFEST = {
    id: 'doc',
    name: 'Doc',
    version: '1.0.0',
    description: 'A pin listed with the files',
    instances: 'multiple',
    section: 'files',
  };

  describe(config) {
    return { title: config.label || 'Doc' };
  }

  mount(container, pinContext) {
    container.textContent = `doc:${pinContext.pin.config.label || ''}`;
    return () => {};
  }
}

/** What the ActionsPin's toolbar controls did, and what they should offer next. */
const actionCalls = { open: 0, refresh: 0, thrown: 0 };

/** Swapped by a test to make `getActions` itself misbehave. */
let actionsBehaviour = 'normal';

/** A type with toolbar actions: one primary, two in the overflow, one that fails. */
/** What the ActionsPin says of itself as it runs, and the context it was handed. */
const actionsLive = { subtitle: '', context: /** @type {any} */ (null) };

class ActionsPin extends PinboardItemType {
  static MANIFEST = {
    id: 'actions',
    name: 'Actions',
    version: '1.0.0',
    description: 'A pin that offers the toolbar something',
    instances: 'multiple',
  };

  mount(container, pinContext) {
    container.textContent = 'actions body';
    actionsLive.context = pinContext;
    return {
      teardown: () => {},
      describe: () => (actionsLive.subtitle ? { subtitle: actionsLive.subtitle } : null),
      getActions: () => {
        if (actionsBehaviour === 'throws') throw new Error('actions failure');
        if (actionsBehaviour === 'none') return [];
        if (actionsBehaviour === 'menu') {
          return [
            {
              id: 'open', label: 'Open', primary: true, run: () => { actionCalls.open++; },
              menu: [{ id: 'open-with', label: 'Open with…', run: () => { actionCalls.open += 10; } }],
            },
            {
              id: 'new', label: 'New', primary: true,
              menu: [
                { id: 'new-a', label: 'New A', run: () => { actionCalls.refresh++; } },
                { id: 'new-b', label: 'New B', shortcut: '⌘B', run: () => { actionCalls.thrown++; } },
              ],
            },
            { id: 'size', label: 'Size', menu: [{ id: 'bigger', label: 'Bigger', shortcut: '⌘+', run: () => {} }], run: () => {} },
            { id: 'empty', label: 'Nothing to choose', primary: true, menu: [] },
          ];
        }
        if (actionsBehaviour === 'rubbish') {
          return /** @type {any} */ ([null, { label: 'no run' }, { run: () => {} }]);
        }
        return [
          { id: 'open', label: 'Open', primary: true, run: () => { actionCalls.open++; } },
          { id: 'refresh', label: 'Refresh', run: () => { actionCalls.refresh++; } },
          {
            id: 'copy-path',
            label: 'Copy path',
            run: () => { actionCalls.thrown++; throw new Error('clipboard said no'); },
          },
        ];
      },
    };
  }
}

/**
 * The PathPin's refresh, and the hook the test settles it by. The refresh is
 * deliberately left in flight, because what happens while it is in flight is the
 * thing being pinned.
 */
const pathCalls = { refreshes: 0, finish: /** @type {null|(() => void)} */ (null) };

/** A type that names a file: the toolbar is then a path and the host's controls. */
class PathPin extends PinboardItemType {
  static MANIFEST = {
    id: 'path',
    name: 'Path',
    version: '1.0.0',
    description: 'A pin that shows a file',
    instances: 'multiple',
  };

  describe(config) {
    // A subtitle as well, to pin that a path supersedes it rather than joining it.
    return { title: 'main.go', subtitle: 'never shown', path: config.path || '' };
  }

  mount(container) {
    container.textContent = 'path body';
    return {
      teardown: () => {},
      getActions: () => [
        {
          id: 'refresh',
          label: 'Refresh',
          icon: 'refresh',
          primary: true,
          run: () => {
            pathCalls.refreshes++;
            return new Promise((resolve) => { pathCalls.finish = () => resolve(undefined); });
          },
        },
        { id: 'later', label: 'Later', run: () => {} },
      ],
    };
  }
}

/** What the WatcherPin was told about files changing, and how it was mounted. */
const watcherCalls = { changes: /** @type {any[]} */ ([]), watched: /** @type {any[]} */ ([]), unsubscribes: 0 };

/** The one file the WatcherPin watches by itself, outside any project. */
const WATCHED_FILE = '/elsewhere/server.log';

/** A type that subscribes to file changes, for the host's half of that service. */
class WatcherPin extends PinboardItemType {
  static MANIFEST = {
    id: 'watcher',
    name: 'Watcher',
    version: '1.0.0',
    description: 'A pin that watches files',
    // Registered third, and asks to be offered first — the two rules the add
    // picker's order has to keep apart.
    order: -1,
    addLabel: 'Watch something…',
  };

  mount(container, pinContext) {
    container.textContent = 'watching';
    const stop = pinContext.services.files.onChange((changes) => {
      watcherCalls.changes.push(...changes);
    });
    const stopFile = pinContext.services.files.watch?.(WATCHED_FILE, (change) => {
      watcherCalls.watched.push(change);
    });
    return {
      teardown: () => {
        watcherCalls.unsubscribes++;
        stop();
        stopFile?.();
      },
    };
  }
}

/** What the KeysPin was asked for: its entry point, and the key it claims. */
const keysCalls = { focuses: 0, claimed: 0 };

/**
 * A type with content of its own to defend: a control that claims ArrowLeft, an
 * ordinary button that claims nothing, a text field, and an entry point that
 * lands in the text field — the arrangement that would strand a reader if the
 * board took focus into a pin every time it stepped onto one.
 */
class KeysPin extends PinboardItemType {
  static MANIFEST = {
    id: 'keys',
    name: 'Keys',
    version: '1.0.0',
    description: 'A pin that has opinions about the keyboard',
    instances: 'multiple',
  };

  describe(config) {
    return { title: config.label || 'Keys' };
  }

  mount(container) {
    container.innerHTML = '<div class="keys-claimer" tabindex="0"></div>'
      + '<button type="button" class="keys-button">Do</button>'
      + '<input class="keys-input" type="text">';
    const claimer = /** @type {HTMLElement} */ (container.querySelector('.keys-claimer'));
    claimer.addEventListener('keydown', (e) => {
      if (/** @type {KeyboardEvent} */ (e).key !== 'ArrowLeft') return;
      keysCalls.claimed++;
      e.preventDefault();
    });
    return {
      teardown: () => {},
      focus: () => {
        keysCalls.focuses++;
        /** @type {HTMLElement} */ (container.querySelector('.keys-input')).focus();
      },
    };
  }
}

/**
 * The view state each StatefulPin mount was handed, in order, and what its live
 * mount will say it holds when asked.
 */
const statefulCalls = { handed: /** @type {any[]} */ ([]), holds: /** @type {any} */ (undefined) };

/** A type that keeps view state between mounts, as the File pin keeps an edit. */
class StatefulPin extends PinboardItemType {
  static MANIFEST = {
    id: 'stateful',
    name: 'Stateful',
    version: '1.0.0',
    description: 'A pin with something to hand its next mount',
    instances: 'multiple',
  };

  describe(config) {
    return { title: config.label || 'Stateful' };
  }

  mount(container, pinContext) {
    statefulCalls.handed.push(pinContext.viewState);
    container.textContent = 'stateful body';
    const own = pinContext.pin.id;
    return {
      teardown: () => {},
      saveViewState: () => (typeof statefulCalls.holds === 'function' ? statefulCalls.holds(own) : statefulCalls.holds),
    };
  }

  hasUnsavedChanges(viewState) {
    return viewState?.unsaved === true;
  }

  removalWarning(config, viewState) {
    return viewState?.warning || null;
  }
}

/** A type taller than any panel, for the keys that scroll one. */
class TallPin extends PinboardItemType {
  static MANIFEST = {
    id: 'tall',
    name: 'Tall',
    version: '1.0.0',
    description: 'A pin with more in it than fits',
    instances: 'multiple',
  };

  mount(container) {
    const long = document.createElement('div');
    long.style.height = '2000px';
    container.appendChild(long);
    return { teardown: () => {} };
  }
}

/** A singleton type that refuses to mount, for the host's error shell. */
class BrokenPin extends PinboardItemType {
  static MANIFEST = {
    id: 'broken',
    name: 'Broken',
    version: '1.0.0',
    description: 'A pin that fails on purpose',
  };

  mount() {
    throw new Error('probe failure');
  }
}

/** The stand-in extension the en-XA case's item types are registered under. */
const I18N_EXT = 'test-i18n-pins';

/**
 * A type left on the SDK's default describe(), so the tab and toolbar show its
 * English manifest name; it cannot be added, and its one action fails.
 */
class PlainNamePin extends PinboardItemType {
  static MANIFEST = {
    id: 'i18n-plain',
    name: 'Plain probe',
    version: '1.0.0',
    description: 'A pin titled by its manifest name',
  };

  canAdd() {
    return false;
  }

  mount(container) {
    container.textContent = '1';
    return {
      teardown: () => {},
      getActions: () => [
        // The pin's own label, translated by the pin, as juggler-core's are.
        { id: 'shine', label: t('Shine', undefined, { namespace: I18N_EXT }), primary: true, run: () => { throw new Error('42'); } },
      ],
    };
  }
}

/**
 * A type that describes itself in its own (already translated) words, and says
 * why it cannot be added, in a reason it translated itself.
 */
class SelfNamedPin extends PinboardItemType {
  static MANIFEST = {
    id: 'i18n-self',
    name: 'Self probe',
    version: '1.0.0',
    description: 'A pin that names itself',
    addLabel: 'Add a self probe…',
    instances: 'multiple',
  };

  describe() {
    return { title: t(this.name, undefined, { namespace: I18N_EXT }) };
  }

  canAdd() {
    return t('Needs 7', undefined, { namespace: I18N_EXT });
  }

  mount(container) {
    container.textContent = '2';
    return { teardown: () => {} };
  }
}

/** A type whose canAdd throws, for the picker's own refusal. */
class ThrowingAddPin extends PinboardItemType {
  static MANIFEST = {
    id: 'i18n-throws',
    name: 'Throwing probe',
    version: '1.0.0',
    description: 'A pin that cannot answer canAdd',
  };

  canAdd() {
    throw new Error('3');
  }

  mount(container) {
    container.textContent = '3';
    return { teardown: () => {} };
  }
}

/** The context the ActingPin was last mounted with, for the review service. */
let actingContext = /** @type {any} */ (null);

/** A type with an icon action and two behind the overflow, labelled by the pin. */
class ActingPin extends PinboardItemType {
  static MANIFEST = {
    id: 'i18n-acting',
    name: 'Acting probe',
    version: '1.0.0',
    description: 'A pin with toolbar actions',
  };

  mount(container, pinContext) {
    actingContext = pinContext;
    container.textContent = '4';
    const label = (/** @type {string} */ s) => t(s, undefined, { namespace: I18N_EXT });
    return {
      teardown: () => {},
      getActions: () => [
        { id: 'spin', label: label('Spin'), icon: 'refresh', primary: true, run: () => {} },
        { id: 'later', label: label('Later on'), run: () => {} },
        { id: 'elsewhere', label: label('Elsewhere'), run: () => {} },
      ],
    };
  }
}

/** A type that throws on mount, for the host's error state. */
class FailingPin extends PinboardItemType {
  static MANIFEST = {
    id: 'i18n-failing',
    name: 'Failing probe',
    version: '1.0.0',
    description: 'A pin that fails to mount',
  };

  mount() {
    throw new Error('42');
  }
}

/**
 * A fake server board that applies the operations it is sent, so a test can act
 * on the board the way a user does and read the result.
 * @param {any[]} pins - The board the server starts with.
 * @returns {{board: any[], restore: () => void, requests: number}} The fake and its restore.
 */
function stubServer(pins) {
  const state = { board: pins.map((p) => ({ ...p })), requests: 0, restore: () => {} };
  const original = window.fetch;
  state.restore = () => { window.fetch = original; };
  window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ opts) => {
    state.requests++;
    if (String(url).includes('/operations')) {
      for (const op of JSON.parse(opts.body).operations) applyOp(state.board, op);
    }
    return { ok: true, json: async () => ({ pins: state.board }) };
  });
  return state;
}

/**
 * The server's merge semantics, small enough to restate: every op names its pin
 * and is idempotent.
 * @param {any[]} board - The board to edit in place.
 * @param {any} op - One operation.
 * @returns {void}
 */
function applyOp(board, op) {
  const at = board.findIndex((p) => p.id === op.id);
  switch (op.op) {
    case 'add':
      if (at >= 0) return;
      board.splice(typeof op.index === 'number' ? op.index : board.length, 0,
        { id: op.id, type: op.type, config: op.config || {} });
      break;
    case 'remove':
      if (at >= 0) board.splice(at, 1);
      break;
    case 'move': {
      if (at < 0) return;
      const [pin] = board.splice(at, 1);
      board.splice(Math.max(0, Math.min(board.length, op.index)), 0, pin);
      break;
    }
    case 'update':
      if (at >= 0) board[at].config = op.config || {};
      break;
    default:
      break;
  }
}

/**
 * The listeners the fake session is holding, so a case can move the session the
 * way the app does. The shell drops its own on the way out of the document.
 * @type {Set<(event: any) => void>}
 */
const sessionListeners = new Set();

/** Whether the fake conversation's composer currently holds a draft. */
let composerHasText = false;

/** A session with just enough of one for the active-context snapshot and reveal guard. */
const fakeSession = {
  projectPath: '/tmp/probe-project',
  visibleConversationId: 'conversation-one',
  subscribe: (/** @type {(event: any) => void} */ fn) => {
    sessionListeners.add(fn);
    return () => sessionListeners.delete(fn);
  },
  emit: (/** @type {string} */ type) => {
    for (const fn of [...sessionListeners]) fn({ type });
  },
  getVisibleConversation: () => null,
  getConversation: (/** @type {string} */ id) => (id === 'conversation-one' ? { id } : null),
  shouldFollowRequest(from) {
    if (!from || this.visibleConversationId !== from) return false;
    return !composerHasText;
  },
};

/** The window preference the board keeps its active tab under. */
const ACTIVE_PREF = 'juggler-pinboard-active';

/**
 * Put a shell in the document showing this board.
 *
 * The toggle is the header bar's, not the shell's, so the fixture supplies the
 * one the shell adopts — the same id and markup index.html carries.
 *
 * Whether the board can dock is the room its row has, and a lane's width is the
 * platform's to choose; `rowPx` puts the shell in a row of that width, as
 * .app-main is, so the answer is the test's.
 * @param {any[]} pins - The board the fake server holds.
 * @param {{rowPx?: number}} [options] - The width of the row to put it in.
 * @returns {Promise<{shell: any, toggle: any, server: any, teardown: () => void}>} The mounted shell.
 */
async function mountShell(pins, { rowPx } = {}) {
  // The window remembers its active tab, so a case would otherwise open on
  // whichever tab the one before it left.
  void setWindowPref(ACTIVE_PREF, null);
  pinboardStore.reset();
  pinboardView.reset();
  const server = stubServer(pins);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'pinboard-header-button';
  toggle.className = 'btn-ghost btn-icon-header pinboard-header-button';
  toggle.title = 'Toggle Pinboard';
  toggle.setAttribute('aria-label', 'Toggle Pinboard');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.hidden = true;
  document.body.appendChild(toggle);
  const shell = /** @type {any} */ (document.createElement('pinboard-shell'));
  let row = null;
  if (rowPx) {
    row = document.createElement('div');
    row.style.cssText = `display: flex; position: relative; width: ${rowPx}px; height: 30rem;`;
    row.appendChild(shell);
    document.body.appendChild(row);
  } else {
    document.body.appendChild(shell);
  }
  shell.setSession(fakeSession);
  await nextTask();
  return {
    shell,
    toggle,
    server,
    teardown: () => {
      shell.remove();
      row?.remove();
      toggle.remove();
      server.restore();
      pinboardStore.reset();
      pinboardView.reset();
      void setWindowPref(ACTIVE_PREF, null);
    },
  };
}

/**
 * The board's chord, as this platform delivers it.
 * @returns {KeyboardEvent} A ⌘P / Ctrl+P keydown.
 */
function chord() {
  return new KeyboardEvent('keydown', {
    key: 'p',
    metaKey: isMac(),
    ctrlKey: !isMac(),
    bubbles: true,
    cancelable: true,
  });
}

/**
 * The chord that steps along the tabs, as this platform delivers it: ⌥⌘←/→ on
 * the Mac, Ctrl+Page Up/Down everywhere else.
 * @param {number} direction - -1 for the tab to the left, 1 for the right.
 * @returns {KeyboardEvent} The keydown.
 */
function pinChord(direction) {
  const mac = isMac();
  const key = mac
    ? (direction < 0 ? 'ArrowLeft' : 'ArrowRight')
    : (direction < 0 ? 'PageUp' : 'PageDown');
  return new KeyboardEvent('keydown', {
    key,
    altKey: mac,
    metaKey: mac,
    ctrlKey: !mac,
    bubbles: true,
    cancelable: true,
  });
}

/**
 * A plain keypress, as one arrives from whatever holds focus.
 * @param {string} key - The `key` value.
 * @returns {KeyboardEvent} The keydown.
 */
function press(key) {
  return new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
}

/**
 * The region the board puts focus in: the tab panel itself, short of the pin.
 * @param {any} shell - The mounted shell.
 * @returns {any} The `<pinboard-content>` element.
 */
function region(shell) {
  return shell.querySelector('pinboard-content');
}

/**
 * Drag horizontally across an element with a finger, and let go. Positive is
 * rightward, the way the board leaves.
 * @param {HTMLElement} target - Element the drag starts on.
 * @param {number} dx - How far to travel, in px.
 */
function swipe(target, dx) {
  const start = { x: 200, y: 200 };
  const step = (/** @type {string} */ type, /** @type {number} */ at) => {
    target.dispatchEvent(new PointerEvent(type, {
      pointerId: 1,
      pointerType: 'touch',
      buttons: 1,
      clientX: start.x + at,
      clientY: start.y,
      bubbles: true,
      cancelable: true,
    }));
  };
  step('pointerdown', 0);
  step('pointermove', Math.sign(dx) * 15);
  step('pointermove', dx);
  step('pointerup', dx);
}

/**
 * @param {any} shell - The mounted shell.
 * @returns {string[]} The tab labels, in strip order.
 */
function tabLabels(shell) {
  return [...shell.querySelectorAll('.pinboard-tab__label')].map((el) => el.textContent);
}

/**
 * @param {any} shell - The mounted shell.
 * @returns {string} The active pin's body text.
 */
function bodyText(shell) {
  return shell.querySelector('.pinboard-content__body')?.textContent || '';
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

  // A lane reuses one JS realm across the suites it runs, so start from a known
  // popup registry and hand back a registry with no probe types in it.
  __resetPopupManagerForTests();
  pinboardItemRegistry.reset();
  pinboardItemRegistry.registerClass(ProbePin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(BrokenPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(ActionsPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(PathPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(WatcherPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(KeysPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(TallPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(TintedPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(DocPin, { extensionId: 'test' });
  pinboardItemRegistry.registerClass(StatefulPin, { extensionId: 'test' });

  try {
    await run('a rail tab\'s tooltip follows the rail opening under the pointer, and a file always names its path', async () => {
      const tabbar = /** @type {any} */ (document.createElement('pinboard-tabbar'));
      tabbar.setAttribute('orientation', 'vertical');
      document.body.appendChild(tabbar);
      try {
        tabbar.setTabs([
          { id: 'tool', title: 'Git', icon: 'icon-git', colour: '', section: '' },
          { id: 'doc', title: 'main.go', icon: 'icon-file', colour: '', section: 'files', path: '/proj/src/main.go' },
        ], 'tool');
        const button = (/** @type {string} */ id) => /** @type {HTMLElement} */ (
          tabbar.querySelector(`.pinboard-tab[data-pin-id="${id}"] .pinboard-tab__button`));
        const hover = (/** @type {HTMLElement} */ el) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        const leave = (/** @type {HTMLElement} */ el) => el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));

        tabbar.setLabelsShown(false);
        assert(tooltipManager.textFor(button('tool')) === 'Git', 'a bare glyph is named by its tooltip');
        assert(tooltipManager.textFor(button('doc')) === '/proj/src/main.go', 'a file is given its whole path');
        tabbar.setLabelsShown(true);
        assert(tooltipManager.textFor(button('doc')) === '/proj/src/main.go',
          `and keeps it with the names showing, which say only the file's name, got "${tooltipManager.textFor(button('doc'))}"`);

        // The rail opens while the pointer rests on a tab, as hovering it does.
        // The tooltip took that tab's title when the pointer arrived, and must
        // not put back a name the open rail is already showing.
        for (const id of ['tool', 'doc']) {
          tabbar.setLabelsShown(false);
          hover(button(id));
          tabbar.setLabelsShown(true);
          leave(button(id));
        }
        assert(tooltipManager.textFor(button('tool')) === null,
          `a named tab needs no tooltip saying its name again, got "${tooltipManager.textFor(button('tool'))}"`);
        assert(tooltipManager.textFor(button('doc')) === '/proj/src/main.go',
          `a file's path is not on the tab however wide the rail is, so its tooltip stays, got "${tooltipManager.textFor(button('doc'))}"`);
      } finally {
        tabbar.remove();
      }
    });

    await run('the header toggle opens and closes the board', async () => {
      const { shell, toggle, teardown } = await mountShell([]);
      try {
        assert(!toggle.hidden,
          'a usable board must show the header toggle, which starts hidden in the markup');
        assert(toggle.getAttribute('aria-label') === 'Toggle Pinboard',
          `the toggle's label stays literal, got "${toggle.getAttribute('aria-label')}"`);
        toggle.click();
        assert(shell.classList.contains('is-open'), 'a click must latch the board open');
        assert(toggle.getAttribute('aria-expanded') === 'true', 'the button must report the board open');
        assert(isAnyPopupOpen(), 'an open board holds a popup token, so Escape and Back reach it');
        toggle.click();
        assert(!shell.classList.contains('is-open'), 'a second click must close it');
        assert(toggle.getAttribute('aria-expanded') === 'false', 'and report it closed again');
        assert(!isAnyPopupOpen(), 'a closed board must release its popup token');
      } finally {
        teardown();
      }
    });

    await run('a board still carrying the withdrawn pin loses it when it loads', async () => {
      // The board arriving is the only trigger there could be: the type is never
      // coming back, so nothing later could prompt the shell to ask. Without
      // this, a board made before the Git pin became the review surface keeps a
      // tab nothing can draw and nothing explains.
      const { server, teardown } = await mountShell([
        { id: 'pin_dead', type: 'changed-files' },
        { id: 'pin_kept', type: 'probe', config: { label: 'kept' } },
      ]);
      try {
        await waitFor(() => server.board.length === 1, {
          timeoutMs: budgetFor(2000),
          description: 'the retired pin to be pruned from the board',
        }).catch(() => {});
        assert(server.board.map((/** @type {any} */ p) => p.id).join(',') === 'pin_kept',
          `the shared board should have lost that one pin: ${JSON.stringify(server.board)}`);
        assert(pinboardStore.get().map((p) => p.id).join(',') === 'pin_kept',
          `and this viewer should be showing what is left: ${JSON.stringify(pinboardStore.get())}`);
      } finally {
        teardown();
      }
    });

    // The desktop window claims Ctrl+Tab and re-raises it as `juggler:recent-tab`;
    // the Control key's own keydown and keyup reach the page as usual. The bar
    // is there to prove the board takes the key from it only while open.
    await run('Ctrl+Tab walks the open board\u2019s pins, and the conversations once it is closed', async () => {
      const { shell, toggle, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta', badge: '3' } },
        { id: 'pin_c', type: 'probe', config: { label: 'gamma' } },
      ]);
      const tabs = document.createElement('conversation-tabs-container');
      const bar = /** @type {any} */ (document.createElement('conversation-bar'));
      /** @type {string[]} */
      const switches = [];
      const session = {
        workspaces: [],
        conversations: new Map(['x', 'y'].map((id) => [id, { id, name: `Name ${id}` }])),
        bin: { count: 0, sizeBytes: 0 },
        selection: null,
        loadedConversationId: 'x',
        visibleConversationId: 'x',
        recentlyUsedConversationIds: ['x', 'y'],
        switchConversation(/** @type {string} */ id) {
          switches.push(id);
          session.loadedConversationId = id;
          session.visibleConversationId = id;
          return true;
        },
      };
      const ctrl = (/** @type {'keydown'|'keyup'} */ type) =>
        document.dispatchEvent(new KeyboardEvent(type, { key: 'Control', bubbles: true, cancelable: true }));
      const tap = () => {
        ctrl('keydown');
        window.dispatchEvent(new CustomEvent('juggler:recent-tab', { detail: { direction: 'next' } }));
        ctrl('keyup');
      };
      const huds = () => /** @type {HTMLElement[]} */ ([...document.querySelectorAll('.recent-tabs-hud')]);
      try {
        document.body.append(tabs, bar);
        bar._session = session;
        bar.render();
        await waitFor(() => pinboardStore.get().length === 3, 'the board to load');

        toggle.click();
        assert(shell.classList.contains('is-open'), 'the board is open');
        pinboardView.setActivePin('pin_c');
        pinboardView.setActivePin('pin_b');

        tap();
        assert(pinboardView.getActivePinId() === 'pin_c',
          `over the open board a tap goes back to the pin read before — got ${pinboardView.getActivePinId()}`);
        assert(switches.length === 0, `and leaves the conversation alone — got [${switches.join()}]`);

        ctrl('keydown');
        window.dispatchEvent(new CustomEvent('juggler:recent-tab', { detail: { direction: 'next' } }));
        const [hud, ...more] = huds();
        assert(!!hud && more.length === 0, `holding Ctrl opens one list — got ${huds().length}`);
        const rows = /** @type {HTMLElement[]} */ ([...hud.querySelectorAll('.recent-tabs-row')]);
        const ids = rows.map((row) => row.dataset.itemId).join();
        assert(ids === 'pin_c,pin_b,pin_a', `the pins in order of use — got ${ids}`);
        const beta = rows[1]?.textContent;
        assert(beta === 'beta3', `a row is named and badged as its tab is — got ${beta}`);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', ctrlKey: true, bubbles: true, cancelable: true }));
        ctrl('keyup');
        assert(huds().length === 0, 'Escape closes the list');
        assert(shell.classList.contains('is-open'), 'and only the list: the board stays open');
        assert(pinboardView.getActivePinId() === 'pin_c', 'having changed nothing');

        toggle.click();
        assert(!shell.classList.contains('is-open'), 'the board is closed');
        tap();
        assert(switches.join() === 'y', `with the board closed the key is the conversations' — got [${switches.join()}]`);
        assert(pinboardView.getActivePinId() === 'pin_c', 'and the pins are left alone');
      } finally {
        ctrl('keyup');
        for (const hud of huds()) hud.remove();
        bar.remove();
        tabs.remove();
        teardown();
      }
    });

    await run('the shortcut opens the board and closes it again from inside', async () => {
      // The chord is window-scoped, so it fires over the board's own panel token.
      const { shell, teardown } = await mountShell([]);
      try {
        document.body.dispatchEvent(chord());
        assert(shell.classList.contains('is-open'), 'the chord must open the board');
        document.body.dispatchEvent(chord());
        assert(!shell.classList.contains('is-open'),
          'the chord must close the board it opened, not stand down behind it');
      } finally {
        teardown();
      }
    });

    // The floating board is a panel the user works beside: keys aimed at the
    // window (⌘K, the session numbers, ⇧⌘J) go on past it, while keys aimed at
    // the conversation it covers stand down.
    await run('window keys go on past the floating board, and the conversation\'s stand down', async () => {
      const { teardown } = await mountShell([]);
      const handlers = /** @type {any} */ (keyShortcutManager)._handlers;
      const saved = new Map(['jump-to-attention', 'jump-to-attention-anywhere'].map((id) => [id, handlers.get(id)]));
      /** @type {string[]} */
      const fired = [];
      const undo = [...saved.keys()].map((id) => keyShortcutManager.register(id, () => { fired.push(id); return true; }));
      const mod = isMac() ? { metaKey: true } : { ctrlKey: true };
      try {
        pinboardView.open();
        assert(isAnyPopupOpen(), 'the floating board holds its token');
        document.body.dispatchEvent(new KeyboardEvent('keydown', { ...mod, shiftKey: true, key: 'J', bubbles: true, cancelable: true }));
        assert(fired.join() === 'jump-to-attention-anywhere', `a window key must fire over the board, got [${fired.join()}]`);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { ...mod, key: 'j', bubbles: true, cancelable: true }));
        assert(fired.length === 1, `a conversation key must stand down behind it, got [${fired.join()}]`);
      } finally {
        for (const off of undo) off();
        for (const [id, handler] of saved) if (handler) handlers.set(id, handler);
        teardown();
      }
    });

    await run('Escape and the scrim both close the board', async () => {
      const { shell, teardown } = await mountShell([]);
      try {
        pinboardView.open();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert(!shell.classList.contains('is-open'), 'Escape must dismiss the board through popup-manager');

        pinboardView.open();
        shell.querySelector('.pinboard-scrim').click();
        assert(!shell.classList.contains('is-open'), 'a click on the scrim must close the board');
      } finally {
        teardown();
      }
    });

    await run('the board can be swiped back off the edge it came in from', async () => {
      // The gesture itself is pinned by swipe-dismiss-test; what this pins is
      // the board's wiring of it — which way it goes, and what it concedes.
      // Two tabs, because a lone tab has nowhere to be reordered to and never lifts.
      const { shell, teardown } = await mountShell([
        { id: 'pin_s', type: 'probe', config: { label: 'A' } },
        { id: 'pin_t', type: 'probe', config: { label: 'B' } },
      ]);
      try {
        const panel = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-panel'));
        const tab = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-tab__button'));

        pinboardView.open();
        swipe(panel, 20);
        assert(pinboardView.isOpen(), 'a short drag is not a dismissal');

        swipe(panel, 120);
        assert(!pinboardView.isOpen(), 'a rightward drag past the threshold pushes the board away');

        pinboardView.open();
        swipe(panel, -120);
        assert(pinboardView.isOpen(), 'dragging the other way is dragging it further onto the screen');

        pinboardView.open();
        swipe(tab, 120);
        assert(!pinboardView.isOpen(),
          'a finger that moves off a tab at once never held it, so the swipe is the board\'s');

        // A hold of nothing lifts the tab at the press.
        for (const bar of Array.from(shell.querySelectorAll('pinboard-tabbar'))) {
          /** @type {any} */ (bar)._touchHoldMs = 0;
        }
        pinboardView.open();
        swipe(tab, 120);
        assert(pinboardView.isOpen(), 'a tab a finger has lifted is being reordered, not swiping the board away');
      } finally {
        teardown();
      }
    });

    await run('the edge can be grabbed right across the handle, over the pin as well', async () => {
      // The strip straddles the panel's left edge, so half of it lies over the
      // pin. `pinboard-content` is positioned — the find bar hangs off it — and
      // comes later in the DOM, so unless the handle is raised above it the
      // inner half is painted over and all that is left to grab is the sliver
      // outside the panel: a handle that still looks its full width and isn't.
      const { shell, toggle, teardown } = await mountShell([{ id: 'pin_r', type: 'probe', config: { label: 'A' } }]);
      try {
        // A default-width board is wider than a lane's window, and
        // `elementFromPoint` only answers for points inside it. Narrow the panel
        // until the whole of it is on screen: that moves the edge, and changes
        // nothing about what is stacked over it.
        shell.style.setProperty('--pinboard-width', '20rem');
        const panel = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-panel'));
        const handle = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-resize-handle'));
        const content = /** @type {HTMLElement} */ (shell.querySelector('pinboard-content'));
        assert(!!panel && !!handle && !!content,
          'the fixture needs the panel, its handle, and a mounted pin beneath it');

        // The board slides in, and a lane's page never paints, so the transition
        // would sit at its first frame forever and the edge would be measured
        // somewhere off to the right. Put the panel where an open board holds
        // it, in one step.
        panel.style.transition = 'none';
        if (!shell.classList.contains('is-open')) toggle.click();
        assert(shell.classList.contains('is-open'), 'the fixture needs the board open to hit-test it');
        assert(Math.abs(panel.getBoundingClientRect().right - shell.getBoundingClientRect().right) < 1,
          'the open panel must sit against the shell edge before anything is hit-tested');

        const rect = handle.getBoundingClientRect();
        assert(rect.width >= 4, `the handle must stay wide enough to aim at, got ${rect.width}px`);
        const band = content.getBoundingClientRect();
        const y = Math.round(band.top + band.height / 2);
        for (const x of [rect.left + 0.5, rect.left + rect.width / 2, rect.right - 0.5]) {
          const hit = document.elementFromPoint(x, y);
          const at = (x - rect.left).toFixed(1);
          assert(hit === handle,
            `the pointer must reach the handle ${at}px across it, and landed on `
            + `<${hit ? hit.tagName.toLowerCase() : 'nothing'} class="${hit?.getAttribute('class') || ''}">`);
        }
      } finally {
        teardown();
      }
    });

    await run('opening moves focus into the board and closing gives it back', async () => {
      const { shell, toggle, teardown } = await mountShell([]);
      try {
        toggle.focus();
        toggle.click();
        // The panel, not merely the shell: the scrim is in the shell too, so
        // `shell.contains` would pass without focus having moved at all.
        assert(shell.querySelector('.pinboard-panel').contains(document.activeElement),
          `focus must enter the board, went to ${/** @type {any} */ (document.activeElement)?.className}`);
        // And onto the body rather than a tab: WebKit rings a programmatically
        // focused control, so a tab would wear a focus ring on every open.
        assert(!(/** @type {any} */ (document.activeElement)?.closest?.('.pinboard-tab')),
          'opening the board must not select a tab, it must only put the keyboard in the board');
        toggle.click();
        assert(document.activeElement === toggle,
          'closing must return focus to what opened the board');
      } finally {
        teardown();
      }
    });

    await run('nothing between the board and the workspace can be scrolled to reveal it', async () => {
      // Closed and mid-slide, the panel is translated past the workspace's right
      // edge. Any box around it that can scroll is one a plain focus() inside a
      // pin will scroll to reveal the focused element — dragging the columns and
      // the sliding panel left, until the transform settles and it all snaps
      // back. Every pin's focus() is a chance to forget `preventScroll`, so the
      // guarantee is that there is nothing to scroll: each box from the panel up
      // to the workspace must refuse a scroll outright.
      const { shell, teardown } = await mountShell([]);
      const main = document.createElement('main');
      main.className = 'app-main';
      main.style.cssText = 'position:relative;width:600px;height:400px;flex:none';
      document.body.appendChild(main);
      main.appendChild(shell);
      try {
        const panel = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-panel'));
        assert(panel.getBoundingClientRect().left >= main.getBoundingClientRect().right - 1,
          'the closed board must be parked past the workspace edge, or there is no overflow to scroll');
        /** @type {string[]} */
        const scrolled = [];
        for (let box = panel.parentElement; box; box = box.parentElement) {
          box.scrollLeft = 200;
          if (box.scrollLeft !== 0) scrolled.push(`${box.localName}.${box.className} to ${box.scrollLeft}`);
          box.scrollLeft = 0;
          if (box === main) break;
        }
        assert(scrolled.length === 0,
          `a box around the board scrolled sideways, so focus inside a pin can throw the workspace left: ${scrolled.join(', ')}`);
      } finally {
        teardown();
        main.remove();
      }
    });

    await run('an empty board draws the picker\'s cards in place, and a card adds its pin', async () => {
      const { shell, server, teardown } = await mountShell([]);
      try {
        pinboardView.open();
        const card = /** @type {any} */ (shell.querySelector('.pinboard-empty .pinboard-add-picker__item[data-type-id="probe"]'));
        assert(!!card, 'the empty board is the add picker\'s cards');
        assert(!!shell.querySelector('.pinboard-rail__add'),
          'the + stays where it is, so its position never depends on the board');
        card.click();
        await nextTask();
        assert(server.board.length === 1 && server.board[0].type === 'probe',
          'a card on the empty board adds a pin of its type, as the same card in the + does');
      } finally {
        teardown();
      }
    });

    await run('pins render as tabs, and the active one mounts its item type', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta', badge: '2' } },
      ]);
      try {
        pinboardView.open();
        assert(tabLabels(shell).join(',') === 'alpha,beta',
          `tabs take their labels from describe(), got ${tabLabels(shell).join(',')}`);
        assert(shell.querySelector('.pinboard-tab__badge:not([hidden])')?.textContent === '2',
          'a badge is shown when the item type supplies one');
        assert(bodyText(shell) === 'probe:alpha',
          `the first pin must be the one mounted, got "${bodyText(shell)}"`);

        const tabs = shell.querySelectorAll('.pinboard-tab__button');
        assert(tabs[0].getAttribute('aria-selected') === 'true' && tabs[0].tabIndex === 0,
          'the active tab is selected and holds the strip\'s only tab stop');
        assert(tabs[1].getAttribute('aria-selected') === 'false' && tabs[1].tabIndex === -1,
          'an inactive tab is out of the tab order (roving tabindex)');

        tabs[1].click();
        assert(bodyText(shell) === 'probe:beta', 'selecting a tab mounts its pin');
        assert(probeCalls.teardowns > 0, 'the pin being left must be torn down');
      } finally {
        teardown();
      }
    });

    // A third-party type is free to declare neither an icon nor a colour, and the
    // board must still draw it as a pin rather than as a gap: a generic glyph, and
    // the neutral selection a file pin gets.
    await run('a tab takes its type\'s icon and colour, with a fallback for a type that has neither', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_t', type: 'tinted', config: {} },
        { id: 'pin_p', type: 'probe', config: { label: 'plain' } },
        { id: 'pin_o', type: 'probe', config: { label: 'own', icon: 'icon-folder' } },
      ]);
      try {
        pinboardView.open();
        /**
         * @param {string} pinId - The pin whose tab to read.
         * @returns {{icon: string[], colour: string}} Its glyph's classes and its colour.
         */
        const look = (pinId) => {
          const tab = /** @type {HTMLElement|null} */ (shell.querySelector(`.pinboard-tab[data-pin-id="${pinId}"]`));
          const icon = tab?.querySelector('.pinboard-tab__icon');
          return {
            icon: icon ? [...icon.classList] : [],
            colour: tab?.style.getPropertyValue('--pin-colour') || '',
          };
        };
        const tinted = look('pin_t');
        assert(tinted.icon.includes('icon-list'), `a type's own icon is drawn, got ${tinted.icon.join(' ')}`);
        assert(tinted.colour === 'rgb(1, 2, 3)', `a type's colour reaches its tab, got "${tinted.colour}"`);
        const plain = look('pin_p');
        assert(plain.icon.includes('icon-pushpin'),
          `a type with no icon gets the generic one, got ${plain.icon.join(' ')}`);
        assert(plain.colour === '', `a type with no colour sets none, got "${plain.colour}"`);
        const own = look('pin_o');
        assert(own.icon.includes('icon-folder') && !own.icon.includes('icon-pushpin'),
          `a pin's own icon beats its type's, got ${own.icon.join(' ')}`);
      } finally {
        teardown();
      }
    });

    // Keeping the rail open is a choice about how the board is laid out, like
    // its width, and a choice the board forgot on the next launch would be one
    // made again every morning.
    await run('the rail stays open once asked to, and is still open when the board comes back', async () => {
      const first = await mountShell([{ id: 'pin_a', type: 'probe', config: { label: 'alpha' } }]);
      try {
        pinboardView.open();
        const rail = first.shell.querySelector('pinboard-rail');
        assert(!rail.classList.contains('is-pinned'), 'the rail starts as glyphs');
        rail.querySelector('.pinboard-rail__keep').click();
        assert(rail.classList.contains('is-pinned') && rail.classList.contains('is-expanded'),
          'the chevron keeps the rail open');
        assert(rail.querySelector('.pinboard-rail__keep').getAttribute('aria-pressed') === 'true',
          'and says so to anything that cannot see the width');
      } finally {
        first.teardown();
      }
      const again = await mountShell([{ id: 'pin_a', type: 'probe', config: { label: 'alpha' } }]);
      try {
        await nextTask();
        const rail = again.shell.querySelector('pinboard-rail');
        assert(rail.classList.contains('is-pinned'), 'a board mounted afresh opens with the rail kept open');
        rail.querySelector('.pinboard-rail__keep').click();
        assert(!rail.classList.contains('is-pinned'), 'and the chevron lets it go again');
      } finally {
        again.teardown();
      }
      const last = await mountShell([]);
      try {
        await nextTask();
        assert(!last.shell.querySelector('pinboard-rail').classList.contains('is-pinned'),
          'letting it go is remembered too');
      } finally {
        last.teardown();
      }
    });

    // The rail's width is the stylesheet's sum of the names' measured width and
    // shares of the board. Wrong, it either cuts names short on a board with
    // room to spare or takes a narrow board's pin away, and both look like
    // nothing more than a rail drawn a little off.
    await run('the open rail fits its names within shares of the board', async () => {
      // Sized frames: a lane may be under the phone breakpoint, where there is
      // no rail at all. Plain elements wearing the classes, since a child
      // document never upgrades the custom elements.
      const { doc, frame } = await styledProbeFrame(1600, 600, budgetFor(4000));
      try {
        const rem = parseFloat(doc.defaultView?.getComputedStyle(doc.documentElement).fontSize || '16') || 16;
        /**
         * Lay out a rail on a board of this width, measured.
         * @param {number} boardRem - The board's width in rem.
         * @param {number} namesRem - The longest name's width in rem.
         * @param {string} state - The rail's classes.
         * @param {number} [draggedRem] - A dragged width, in rem.
         * @returns {{rail: number, inner: number}} Their widths in rem.
         */
        const lay = (boardRem, namesRem, state, draggedRem) => {
          const panel = doc.createElement('div');
          panel.className = 'pinboard-panel';
          panel.style.cssText = `position:relative;transform:none;visibility:visible;height:20rem;width:${boardRem}rem`;
          panel.innerHTML = '<pinboard-rail><div class="pinboard-rail__inner" style="transition:none"></div></pinboard-rail>';
          const rail = /** @type {HTMLElement} */ (panel.querySelector('pinboard-rail'));
          rail.className = state;
          rail.style.setProperty('--pinboard-rail-names', `${namesRem * rem}px`);
          if (draggedRem !== undefined) rail.style.setProperty('--pinboard-rail-width', `${draggedRem}rem`);
          doc.body.appendChild(panel);
          const widths = {
            rail: rail.getBoundingClientRect().width / rem,
            inner: /** @type {HTMLElement} */ (rail.firstElementChild).getBoundingClientRect().width / rem,
          };
          panel.remove();
          return widths;
        };
        const near = (/** @type {number} */ got, /** @type {number} */ want) => Math.abs(got - want) < 0.05;

        // Opened for a moment: over the pin, so it takes what the names need.
        assert(near(lay(34, 1, 'is-open is-expanded').inner, 12), 'short names open the rail to its 12rem floor');
        const fitted = lay(60, 15, 'is-open is-expanded').inner;
        assert(fitted > 15 && fitted < 26, `a 15rem name on a wide board gets its width and the tab round it, got ${fitted}rem`);
        assert(near(lay(34, 40, 'is-open is-expanded').inner, 34 * 0.6), 'a long name takes no more than 60% of a default board');
        assert(near(lay(80, 40, 'is-open is-expanded').inner, 26), 'nor more than 26rem of a wide one');
        assert(near(lay(34, 40, 'is-open is-expanded').rail, 2.6), 'and the slot it opens over stays a glyph wide');

        // Kept open: the pin pays for it all the time, so it takes less.
        assert(near(lay(60, 40, 'is-pinned is-expanded').rail, 20), 'kept open, a long name gets at most 20rem');
        assert(near(lay(50, 40, 'is-pinned is-expanded').rail, 50 * 0.35), 'and at most 35% of the board');
        assert(near(lay(60, 1, 'is-pinned is-expanded').rail, 12), 'short names keep it at 12rem');
        const narrow = lay(20, 40, 'is-pinned is-expanded').rail;
        assert(near(narrow, 8), `a board too narrow to spare 12rem keeps 60% for the pin, got a ${narrow}rem rail`);

        // Dragged: the width chosen, within its own bounds.
        assert(near(lay(60, 1, 'is-pinned is-expanded has-width', 17).rail, 17), 'a dragged width is the width');
        assert(near(lay(60, 1, 'is-pinned is-expanded has-width', 50).rail, 36), 'up to 60% of the board');
        assert(near(lay(60, 1, 'is-pinned is-expanded has-width', 3).rail, 7), 'and down to 7rem');
      } finally {
        frame.remove();
      }
    });

    // The rail opens over the pin and closes when the pointer leaves it, so
    // anything in the pin that rises above it — the git pin's split handles
    // sit at --z-raised — closes it under a pointer still crossing its names,
    // short of the close buttons. Hit-testing reads layout, not paint.
    await run('nothing a pin raises comes up through the open rail', async () => {
      const { doc, frame } = await styledProbeFrame(1600, 600, budgetFor(4000));
      try {
        const panel = doc.createElement('div');
        panel.className = 'pinboard-panel';
        panel.style.cssText = 'position:relative;transform:none;visibility:visible;height:20rem;width:60rem';
        panel.innerHTML = '<pinboard-rail class="is-open is-expanded"><div class="pinboard-rail__inner" style="transition:none"></div></pinboard-rail>'
          + '<div class="pinboard-panel__main"><pinboard-content style="display:flex;flex:1">'
          + '<div class="raised" style="position:absolute;left:5rem;top:0;bottom:0;width:1rem;z-index:var(--z-raised)"></div>'
          + '</pinboard-content></div>';
        doc.body.appendChild(panel);
        const inner = /** @type {HTMLElement} */ (panel.querySelector('.pinboard-rail__inner'));
        const raised = /** @type {HTMLElement} */ (panel.querySelector('.raised')).getBoundingClientRect();
        assert(inner.getBoundingClientRect().right > raised.right, 'the open rail lies across the raised element');
        const hit = doc.elementFromPoint(raised.left + raised.width / 2, raised.top + raised.height / 2);
        assert(hit === inner || inner.contains(hit),
          `the pointer there is over the rail, got ${hit?.className || hit?.tagName}`);
      } finally {
        frame.remove();
      }
    });

    await run('the rail measures its longest name, and lets a dragged width stand in for it', async () => {
      // A rail of its own in a row, displayed whatever the lane's width: the
      // measuring and the drag are under test, not the phone breakpoint.
      const host = document.createElement('div');
      host.style.cssText = 'position:relative;display:flex;width:60rem;height:30rem;container-type:inline-size';
      const rail = /** @type {any} */ (document.createElement('pinboard-rail'));
      rail.style.display = 'block';
      host.appendChild(rail);
      document.body.appendChild(host);
      try {
        rail._setPinned(true, false);
        const names = () => parseFloat(rail.style.getPropertyValue('--pinboard-rail-names')) || 0;
        const tabs = (/** @type {string} */ title) => [
          { id: 'tool', title: 'Git', icon: 'icon-git', colour: '', section: '' },
          { id: 'doc', title, icon: 'icon-file', colour: '', section: 'files' },
        ];
        rail.tabbar.setTabs(tabs('a.md'), 'tool');
        const short = names();
        assert(short > 0, 'kept open, the rail measures its names');
        rail.tabbar.setTabs(tabs('a-very-long-name-for-a-mock-up-of-the-git-refs-panel.html'), 'tool');
        const long = names();
        const head = rail.querySelector('.pinboard-tab__name-head');
        const tail = rail.querySelector('.pinboard-tab__name-tail');
        assert(!!head && !!tail && long >= head.scrollWidth + tail.scrollWidth,
          `the whole of a long file name is measured, cut or not, got ${long}px`);
        rail.tabbar.setTabs(tabs('a.md'), 'tool');
        assert(names() === short, `closing the long one gives the room back, got ${names()}px after ${short}px`);

        // The handle: drag the edge, and the rail keeps the width it ended on.
        const handle = rail.querySelector('.pinboard-rail__resize');
        const remSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        const left = rail.getBoundingClientRect().left;
        const drag = (/** @type {number} */ toRem) => {
          const at = { pointerId: 41, button: 0, bubbles: true };
          handle.dispatchEvent(new PointerEvent('pointerdown', { ...at, clientX: rail.getBoundingClientRect().right }));
          window.dispatchEvent(new PointerEvent('pointermove', { ...at, clientX: left + toRem * remSize }));
          window.dispatchEvent(new PointerEvent('pointerup', { ...at, clientX: left + toRem * remSize }));
        };
        drag(16);
        assert(Math.abs(rail.getBoundingClientRect().width / remSize - 16) < 0.05,
          `the rail is as wide as it was dragged, got ${rail.getBoundingClientRect().width / remSize}rem`);
        assert(rail._widthRem === 16, `and keeps that width, got ${rail._widthRem}`);
        rail.tabbar.setTabs(tabs('a-very-long-name-for-a-mock-up-of-the-git-refs-panel.html'), 'tool');
        assert(Math.abs(rail.getBoundingClientRect().width / remSize - 16) < 0.05, 'a dragged width does not follow the names');

        drag(2);
        assert(!rail.pinned && !rail.classList.contains('is-expanded'), 'a drag far past the narrowest lets the names go');
        assert(rail._widthRem === 16, 'and keeps the width they had for when they come back');
        rail._setPinned(true, false);
        assert(Math.abs(rail.getBoundingClientRect().width / remSize - 16) < 0.05, 'which they come back to');

        handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        assert(rail._widthRem === null && !rail.classList.contains('has-width'), 'a double-click goes back to fitting the names');
      } finally {
        host.remove();
        void setWindowPref('juggler-pinboard-rail-width', null);
        void setWindowPref('juggler-pinboard-rail-pinned', false);
      }
    });

    await run('a file name cut short keeps its end', async () => {
      assert(JSON.stringify(splitName('git-refs-panel-mockup.html')) === JSON.stringify(['git-refs-panel-mo', 'ckup.html']),
        `the extension and four characters before it are kept, got ${JSON.stringify(splitName('git-refs-panel-mockup.html'))}`);
      assert(JSON.stringify(splitName('session-load-failures/')) === JSON.stringify(['session-load-fail', 'ures/']),
        'a folder keeps its slash and the end of its name');
      assert(JSON.stringify(splitName('MakefileTemplate')) === JSON.stringify(['MakefileTemp', 'late']), 'a name with no extension keeps its last four');
      assert(splitName('Makefile')[1] === '', 'but not when that would leave a head no longer than the tail');
      assert(splitName('a.md')[1] === '', 'a name too short to be worth cutting is not cut');
      assert(splitName('.gitignore')[1] === 'nore', 'a leading dot is no extension');
    });

    // A docked board sits beside the conversation rather than in front of it.
    // The popup token an overlay holds makes the shortcut manager stand every
    // command down, so a docked board that took one would switch the app's keys
    // off for as long as it was kept open — with nothing on screen to say so.
    await run('a docked board is beside the conversation: no popup token, and no focus it was not asked for', async () => {
      const pins = [{ id: 'pin_a', type: 'probe', config: { label: 'alpha' } }];
      const mounted = await mountShell(pins, { rowPx: 1600 });
      const composer = document.createElement('textarea');
      document.body.appendChild(composer);
      try {
        const dock = mounted.shell.querySelector('.pinboard-rail__dock');
        assert(!!dock && !dock.hidden, 'a row with room for the board offers to dock it');
        assert(dock.getAttribute('aria-pressed') === 'false', 'and the board starts floating');
        dock.click();
        assert(mounted.shell.isDocked(), 'the toggle docks the board');
        assert(dock.getAttribute('aria-pressed') === 'true', 'and says so to anything that cannot see the layout');

        composer.focus();
        pinboardView.open();
        assert(mounted.shell.classList.contains('is-open'), 'the docked board opens');
        assert(!isAnyPopupOpen(), 'a docked board holds no popup token, so no command stands down behind it');
        assert(document.activeElement === composer,
          'opened by anything but its toggle, it leaves focus in the message box');

        dock.click();
        assert(!mounted.shell.isDocked(), 'the toggle floats the board again');
        assert(isAnyPopupOpen(), 'and the open board, now in front, holds the token Escape and Back dismiss through');
        dock.click();
        assert(!isAnyPopupOpen(), 'docked again while open, it gives the token back');
        pinboardView.close();
      } finally {
        composer.remove();
        mounted.teardown();
        void setWindowPref('juggler-pinboard-docked', false);
      }
    });

    // Docking is how the board is laid out, kept like the width and the rail's
    // chevron; and a board kept beside the conversation is one meant to be
    // there, so it comes back open if it was left open.
    await run('a docked board stays docked, and comes back open where there is room for it', async () => {
      const pins = [{ id: 'pin_a', type: 'probe', config: { label: 'alpha' } }];
      try {
        const first = await mountShell(pins, { rowPx: 1600 });
        try {
          first.shell.querySelector('.pinboard-rail__dock').click();
          pinboardView.open();
        } finally {
          first.teardown();
        }

        const again = await mountShell(pins, { rowPx: 1600 });
        try {
          await waitFor(() => pinboardView.isOpen(), 'the docked board to come back open');
          assert(again.shell.isDocked(), 'a board mounted afresh is still docked');
          assert(!isAnyPopupOpen(), 'and holds no token for having come back open');
        } finally {
          again.teardown();
        }

        const narrow = await mountShell(pins, { rowPx: 600 });
        try {
          await nextTask();
          await nextTask();
          assert(!narrow.shell.isDocked(), 'a row without room floats the board, docked or not');
          assert(narrow.shell.querySelector('.pinboard-rail__dock').hidden,
            'and offers no toggle that would change nothing');
          assert(!pinboardView.isOpen(), 'a floating board never comes back open over the conversation');
        } finally {
          narrow.teardown();
        }
      } finally {
        void setWindowPref('juggler-pinboard-docked', false);
      }
    });

    // The board's width is in rem and its bounds are the window's, so zooming
    // moves one against the other with no resize event to say so.
    await run('zooming keeps the board within the room it has, and gives its width back', async () => {
      const zoom = getCurrentZoom();
      const { shell, teardown } = await mountShell([], { rowPx: 1600 });
      const widthRem = () => parseFloat(shell.style.getPropertyValue('--pinboard-width'));
      const rowRem = () => 1600 / parseFloat(getComputedStyle(document.documentElement).fontSize);
      try {
        setZoomLevel(60);
        shell._setDocked(true, false);
        shell._applyWidth(100);
        assert(widthRem() === 100, `zoomed out, the row has room for the width asked for, got ${widthRem()}rem`);

        setZoomLevel(150);
        assert(shell.isDocked(), 'the row still has room to dock the board');
        assert(widthRem() <= rowRem() - 40 + 0.01,
          `zoomed in, the board leaves the conversation its room, got ${widthRem()}rem of ${rowRem()}rem`);

        setZoomLevel(60);
        assert(widthRem() === 100, `zoomed out again, the board has its width back, got ${widthRem()}rem`);
      } finally {
        setZoomLevel(zoom);
        teardown();
      }
    });

    // macOS sends a secondary click as button 0 with ctrl held, and the menu it
    // opens swallows the release. A reorder gesture started there has nothing
    // left to end it: the tab is armed, and the next movement of an empty hand
    // drags it.
    await run('ctrl-click on a tab opens a menu rather than arming a drag', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const tabs = shell.querySelectorAll('.pinboard-tab__button');
        tabs[1].dispatchEvent(new PointerEvent('pointerdown', {
          pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, ctrlKey: true, bubbles: true,
        }));
        document.dispatchEvent(new PointerEvent('pointermove', {
          pointerId: 1, buttons: 1, clientX: 400, clientY: 400, bubbles: true,
        }));
        const ghost = shell.querySelector('.drag-ghost');
        const placeholder = shell.querySelector('.drag-source');
        // Put away whatever did start, so its document listeners don't outlive
        // the test.
        document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
        assert(!ghost, 'a ctrl-click must not lift a tab off the strip');
        assert(!placeholder, 'a ctrl-click must not leave a tab standing as a placeholder');
      } finally {
        teardown();
      }
    });

    // A click goes to the common ancestor of the press and the release, and
    // pointer capture is what the release retargets to. So the element that
    // captures has to be the one listening for the click, or the click is
    // delivered somewhere above it and tabs stop selecting after a gesture.
    // Here that element is the wrapper. Synthetic pointers cannot really be
    // captured, so what is asserted is where the strip asks.
    await run('a tab drag captures the pointer where the click will land', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const wrapper = shell.querySelector('.pinboard-tab');
        const button = wrapper.querySelector('.pinboard-tab__button');
        /** @type {string[]} */
        const captured = [];
        for (const [name, el] of [['wrapper', wrapper], ['button', button]]) {
          el.setPointerCapture = () => captured.push(name);
          el.releasePointerCapture = () => {};
        }

        const rest = button.getBoundingClientRect();
        const grabX = rest.left + rest.width / 2;
        const grabY = rest.top + rest.height / 2;
        button.dispatchEvent(new PointerEvent('pointerdown', {
          pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: grabX, clientY: grabY, bubbles: true,
        }));
        document.dispatchEvent(new PointerEvent('pointermove', {
          pointerId: 1, buttons: 1, clientX: grabX, clientY: grabY + 40, bubbles: true,
        }));
        document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
        assert(captured.join(',') === 'wrapper',
          `the strip must capture where the click lands, captured on ${captured.join(', ') || 'nothing'}`);
      } finally {
        teardown();
      }
    });

    // A finger arrives already meaning "scroll", so a tab lifts for it only
    // once it has been held still, as a conversation tab does — which is also
    // what stops a tap that drifted five pixels from reordering the board.
    await run('a finger lifts a tab by holding it, and a long-press selects it', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();

        /**
         * Press with a finger and move far enough to pass the drag threshold,
         * reporting whether the tab came off the strip. Always cancels, so no
         * document listener outlives the case.
         * @param {any} from - The element the finger lands on.
         * @returns {boolean} Whether a drag started.
         */
        const swipe = (from) => {
          const rest = from.getBoundingClientRect();
          const x = rest.left + rest.width / 2;
          const y = rest.top + rest.height / 2;
          from.dispatchEvent(new PointerEvent('pointerdown', {
            pointerId: 1, pointerType: 'touch', button: 0, buttons: 1, clientX: x, clientY: y, bubbles: true,
          }));
          document.dispatchEvent(new PointerEvent('pointermove', {
            pointerId: 1, buttons: 1, clientX: x, clientY: y + 60, bubbles: true,
          }));
          const lifted = !!shell.querySelector('.drag-ghost');
          document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
          return lifted;
        };

        const tabbars = /** @type {any[]} */ (Array.from(shell.querySelectorAll('pinboard-tabbar')));
        const tabs = shell.querySelectorAll('.pinboard-tab__button');
        assert(!swipe(tabs[0]),
          'a finger that moves at once is a tap or a scroll; taking it for a reorder would move the board on every drifting tap');

        // A hold of nothing lifts at the press: what is left to see is that it does.
        for (const bar of tabbars) bar._touchHoldMs = 0;
        assert(swipe(tabs[0]), 'a finger that held the tab has lifted it for a reorder');

        // Let go where it was lifted: a long-press, after which the browser
        // sends no click, so the tab is selected by the gesture itself.
        assert(bodyText(shell) === 'probe:alpha', 'the board starts on the first pin');
        const rest = tabs[1].getBoundingClientRect();
        const at = { clientX: rest.left + rest.width / 2, clientY: rest.top + rest.height / 2 };
        tabs[1].dispatchEvent(new PointerEvent('pointerdown', {
          pointerId: 1, pointerType: 'touch', button: 0, buttons: 1, ...at, bubbles: true,
        }));
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, ...at, bubbles: true }));
        assert(bodyText(shell) === 'probe:beta',
          `a long-press on a tab must select it, still showing "${bodyText(shell)}"`);
      } finally {
        teardown();
      }
    });

    await run('arrow keys in the strip move focus and show the tab they land on', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const tabs = shell.querySelectorAll('.pinboard-tab__button');
        tabs[0].focus();
        tabs[0].dispatchEvent(press('ArrowDown'));
        assert(document.activeElement === tabs[1], 'ArrowDown moves focus down the rail');
        assert(bodyText(shell) === 'probe:beta',
          `and shows what it lands on, as the same key does in the body, got "${bodyText(shell)}"`);
        tabs[1].dispatchEvent(press('Enter'));
        assert(bodyText(shell) === 'probe:beta',
          'Enter on the tab already showing says the same thing again');
        tabs[1].dispatchEvent(press('Home'));
        assert(document.activeElement === tabs[0] && bodyText(shell) === 'probe:alpha',
          'Home goes to the first tab and shows it too');
      } finally {
        teardown();
      }
    });

    await run('the arrow keys step along the tabs from the board itself', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
        { id: 'pin_c', type: 'probe', config: { label: 'gamma' } },
      ]);
      try {
        pinboardView.open();
        const content = region(shell);
        assert(document.activeElement === content,
          'opening must leave the keyboard on the region, which is what these keys are for');

        content.dispatchEvent(press('ArrowRight'));
        assert(bodyText(shell) === 'probe:beta', `→ shows the next pin, got "${bodyText(shell)}"`);
        assert(document.activeElement === content,
          'and leaves focus on the region, or the press after it would reach nothing');

        content.dispatchEvent(press('ArrowRight'));
        content.dispatchEvent(press('ArrowRight'));
        assert(pinboardView.getActivePinId() === 'pin_c',
          'the far end is the far end: a held key stops there rather than wrapping round');

        content.dispatchEvent(press('ArrowLeft'));
        content.dispatchEvent(press('ArrowLeft'));
        assert(bodyText(shell) === 'probe:alpha', `← walks back, got "${bodyText(shell)}"`);
      } finally {
        teardown();
      }
    });

    await run('a pin that wants a key keeps it, and the chord works anyway', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'keys', config: { label: 'keys' } },
      ]);
      try {
        keysCalls.claimed = 0;
        pinboardView.open();
        pinboardView.setActivePin('pin_b');
        const claimer = /** @type {HTMLElement} */ (shell.querySelector('.keys-claimer'));
        claimer.focus();
        claimer.dispatchEvent(press('ArrowLeft'));
        assert(keysCalls.claimed === 1, 'the pin must be the one that saw the key');
        assert(pinboardView.getActivePinId() === 'pin_b',
          'a key the pin handled is not the board\'s to act on as well');
        assert(document.activeElement === claimer, 'and focus stays where the reader put it');

        // The same press, from a text field it would otherwise move a caret in.
        const input = /** @type {HTMLElement} */ (shell.querySelector('.keys-input'));
        input.focus();
        input.dispatchEvent(press('ArrowLeft'));
        assert(pinboardView.getActivePinId() === 'pin_b',
          'an arrow in a text field is a caret moving, whatever else it might mean');

        input.dispatchEvent(pinChord(-1));
        assert(pinboardView.getActivePinId() === 'pin_a',
          'the chord is the one that always works — that is what it is for');
      } finally {
        teardown();
      }
    });

    await run('an ordinary control inside a pin still lets the arrows through', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'keys', config: { label: 'keys' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const button = /** @type {HTMLElement} */ (shell.querySelector('.keys-button'));
        button.focus();
        button.dispatchEvent(press('ArrowRight'));
        assert(bodyText(shell) === 'probe:beta',
          `a button that does nothing with → must not strand the reader on it, got "${bodyText(shell)}"`);
        assert(document.activeElement === region(shell),
          'focus follows the content it was in, which has just been unmounted');
      } finally {
        teardown();
      }
    });

    await run('stepping onto a pin does not walk into it, Return does', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'keys', config: { label: 'keys' } },
      ]);
      try {
        keysCalls.focuses = 0;
        pinboardView.open();
        const content = region(shell);
        content.dispatchEvent(press('ArrowRight'));
        assert(pinboardView.getActivePinId() === 'pin_b', 'the fixture needs to have arrived');
        assert(keysCalls.focuses === 0,
          'a pin stepped onto must not be handed the keyboard: its entry point is a text field, '
          + 'and the next arrow would go into that instead of on to the next tab');
        assert(document.activeElement === content, 'focus waits on the region');

        content.dispatchEvent(press('Enter'));
        assert(keysCalls.focuses === 1, 'Return is the reader saying they have arrived');
        assert(document.activeElement === shell.querySelector('.keys-input'),
          'and the pin decides where that puts them');
      } finally {
        teardown();
      }
    });

    await run('Escape leaves the pin before it closes the board', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'keys', config: { label: 'keys' } },
      ]);
      try {
        pinboardView.open();
        const input = /** @type {HTMLElement} */ (shell.querySelector('.keys-input'));
        input.focus();
        input.dispatchEvent(press('Escape'));
        assert(pinboardView.isOpen(), 'the first Escape is the way out of the pin, not out of the board');
        assert(document.activeElement === region(shell), 'which leaves the keyboard on the region');

        region(shell).dispatchEvent(press('Escape'));
        assert(!pinboardView.isOpen(), 'and the next one dismisses the board, as Escape does everywhere');
      } finally {
        teardown();
      }
    });

    await run('the up/down and page keys scroll the pin without leaving it', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'tall', config: {} },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const content = region(shell);
        const body = /** @type {HTMLElement} */ (shell.querySelector('.pinboard-content__body'));
        // The panel is laid out by the window it is in, and a lane's is any
        // height at all; the keys are being asked about, not the CSS. The flex
        // rule is what would otherwise stretch this straight back.
        body.style.flex = '0 0 auto';
        body.style.height = '100px';

        content.dispatchEvent(press('ArrowDown'));
        const line = body.scrollTop;
        assert(line > 0, `↓ must scroll the pin, got scrollTop ${line}`);

        content.dispatchEvent(press('PageDown'));
        assert(body.scrollTop > line, `⇟ must move further than ↓ did, got ${body.scrollTop} after ${line}`);

        content.dispatchEvent(press('End'));
        assert(body.scrollTop >= body.scrollHeight - body.clientHeight - 1,
          `End must reach the bottom of the pin, got ${body.scrollTop} of ${body.scrollHeight}`);

        content.dispatchEvent(press('Home'));
        assert(body.scrollTop === 0, `Home must come back to the top, got ${body.scrollTop}`);
        assert(pinboardView.getActivePinId() === 'pin_a',
          'and none of it changes which pin is being read — the strip has its own Home');
      } finally {
        teardown();
      }
    });

    await run('Alt+Arrow reorders the shared board', async () => {
      const { shell, server, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        const first = shell.querySelector('.pinboard-tab__button');
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
        await nextTask();
        assert(server.board.map((p) => p.id).join(',') === 'pin_b,pin_a',
          `the move must reach the shared board, got ${server.board.map((p) => p.id).join(',')}`);
        assert(tabLabels(shell).join(',') === 'beta,alpha', 'the strip must follow the board');
        assert(bodyText(shell) === 'probe:alpha', 'reordering must not change which pin is being read');
      } finally {
        teardown();
      }
    });

    // The board is one shared list, and nothing stops it interleaving documents
    // with tools — a board from before the rail grouped them, or one another
    // viewer reordered. The rail always lists the tools first, so every way of
    // stepping has to follow the rail rather than the stored order, or the
    // selection jumps about on screen. And a reorder moves a pin among its own
    // section: it can never land in the other one.
    await run('the rail lists files below the rest, and stepping and reordering follow it', async () => {
      const { shell, server, teardown } = await mountShell([
        { id: 'pin_d1', type: 'doc', config: { label: 'd1' } },
        { id: 'pin_b1', type: 'probe', config: { label: 'b1' } },
        { id: 'pin_d2', type: 'doc', config: { label: 'd2' } },
        { id: 'pin_b2', type: 'probe', config: { label: 'b2' } },
      ]);
      try {
        pinboardView.open();
        assert(tabLabels(shell).join(',') === 'b1,b2,d1,d2',
          `the rail puts the files section last, got ${tabLabels(shell).join(',')}`);
        assert(!!shell.querySelector('.pinboard-tabbar__group--files .pinboard-tab[data-pin-id="pin_d1"]'),
          'the files have a group of their own, below the divider');

        const button = (/** @type {string} */ id) =>
          /** @type {HTMLElement} */ (shell.querySelector(`.pinboard-tab[data-pin-id="${id}"] .pinboard-tab__button`));
        pinboardView.setActivePin('pin_b2');
        button('pin_b2').focus();
        button('pin_b2').dispatchEvent(press('ArrowDown'));
        assert(pinboardView.getActivePinId() === 'pin_d1',
          `ArrowDown from the last tool goes to the first file, got ${pinboardView.getActivePinId()}`);
        assert(pinboardView.selectRelative(1) === 'pin_d2', 'the next-pin step follows the rail too');
        assert(pinboardView.selectRelative(-1) === 'pin_d1', 'and so does the previous-pin step');
        assert(pinboardView.selectRelative(-1) === 'pin_b2',
          'stepping back from the first file reaches the last tool, not whatever is stored before it');

        button('pin_b2').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
        await nextTask();
        assert(server.board.map((p) => p.id).join(',') === 'pin_d1,pin_b1,pin_d2,pin_b2',
          `the last tool cannot be moved down into the files, got ${server.board.map((p) => p.id).join(',')}`);

        button('pin_d1').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
        await nextTask();
        assert(tabLabels(shell).join(',') === 'b1,b2,d2,d1',
          `Alt+ArrowDown moves a file past the next file, got ${tabLabels(shell).join(',')}`);
        const order = server.board.map((p) => p.id);
        assert(order.indexOf('pin_d1') > order.indexOf('pin_d2'),
          `and the shared board agrees, got ${order.join(',')}`);
      } finally {
        teardown();
      }
    });

    await run('closing a tab removes the pin and lands on its neighbour', async () => {
      const { shell, server, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        shell.querySelector('.pinboard-tab__close').click();
        await nextTask();
        assert(server.board.length === 1 && server.board[0].id === 'pin_b',
          'a tab close removes the pin from the shared board, not just this viewer');
        assert(pinboardView.getActivePinId() === 'pin_b',
          'the tab to the right takes over from the one that went');
        assert(bodyText(shell) === 'probe:beta', 'and its body is what is now mounted');
      } finally {
        teardown();
      }
    });

    await run('another viewer removing the active pin lands on the survivor', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.open();
        pinboardView.setActivePin('pin_b');
        wsService._emit('pinboard-changed',
          { board: 'main', pins: [{ id: 'pin_a', type: 'probe', config: { label: 'alpha' } }] });
        assert(pinboardView.getActivePinId() === 'pin_a',
          'a remote removal must select the nearest surviving tab, not the empty state');
        assert(bodyText(shell) === 'probe:alpha', 'and mount it');
      } finally {
        teardown();
      }
    });

    await run('an agent reveal opens the requested pin for a viewer following its conversation', async () => {
      const { teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        composerHasText = false;
        pinboardView.close();
        wsService._emit('pinboard-reveal',
          { board: 'main', pin: 'pin_b', from: 'conversation-one' });
        assert(pinboardView.isOpen(), 'the reveal should open the docked board');
        assert(pinboardView.getActivePinId() === 'pin_b', 'the reveal should select its pin');
      } finally {
        composerHasText = false;
        teardown();
      }
    });

    await run('an agent reveal does not interrupt another conversation or a draft', async () => {
      const { teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'probe', config: { label: 'beta' } },
      ]);
      try {
        pinboardView.close();
        wsService._emit('pinboard-reveal',
          { board: 'main', pin: 'pin_b', from: 'conversation-two' });
        assert(!pinboardView.isOpen(), 'a different conversation must keep the board closed');

        composerHasText = true;
        wsService._emit('pinboard-reveal',
          { board: 'main', pin: 'pin_b', from: 'conversation-one' });
        assert(!pinboardView.isOpen(), 'a half-written message must keep the board closed');
      } finally {
        composerHasText = false;
        teardown();
      }
    });

    await run('a pin whose provider is gone keeps a closable placeholder', async () => {
      const { shell, server, teardown } = await mountShell([
        { id: 'pin_x', type: 'nobody/owns-this', config: { keep: 'me' } },
      ]);
      try {
        pinboardView.open();
        const text = bodyText(shell);
        assert(text.includes('Nothing provides "nobody/owns-this".'),
          `the placeholder must name what is missing, got "${text}"`);
        assert(text.includes('until you remove it'),
          'and say the config is kept — re-enabling the extension must lose nothing');
        assert(tabLabels(shell).join(',') === 'nobody/owns-this',
          'the tab stays, labelled with the type nothing provides');
        shell.querySelector('.pinboard-tab__close').click();
        await nextTask();
        assert(server.board.length === 0, 'the placeholder tab is closable');
      } finally {
        teardown();
      }
    });

    await run('an item type that throws is shown in its own place, with its error', async () => {
      const { shell, teardown } = await mountShell([{ id: 'pin_e', type: 'broken', config: {} }]);
      try {
        pinboardView.open();
        const text = bodyText(shell);
        assert(text.includes("Couldn't show this pin."), `expected the host's lead, got "${text}"`);
        assert(text.includes('probe failure'),
          'the underlying error text is never dropped, only led into');
      } finally {
        teardown();
      }
    });

    await run('the add picker lists what can be added, and adding pins it', async () => {
      const { shell, server, teardown } = await mountShell([]);
      try {
        pinboardView.open();
        shell.querySelector('.pinboard-rail__add').click();
        const picker = document.querySelector('.pinboard-add-picker');
        assert(!!picker, 'the + must open the picker');
        assertMenuShape(picker, 'add picker');
        const rows = [...picker.querySelectorAll('.pinboard-add-picker__item')];
        assert(rows.some((r) => r.dataset.typeId === 'probe'),
          `the picker must offer the enabled types, got ${rows.map((r) => r.dataset.typeId).join(',')}`);
        /** @type {any} */ (rows.find((r) => r.dataset.typeId === 'probe')).click();
        await nextTask();
        assert(server.board.length === 1 && server.board[0].type === 'probe',
          'picking a type adds a pin of it');
        assert(pinboardView.getActivePinId() === server.board[0].id,
          'and the new pin is the one revealed');
        assert(!document.querySelector('.pinboard-add-picker'), 'the picker closes behind the pick');
      } finally {
        document.querySelector('.pinboard-add-picker')?.remove();
        teardown();
      }
    });

    await run('the add picker is one list, in the order the types asked for', async () => {
      const { shell, teardown } = await mountShell([]);
      try {
        pinboardView.open();
        shell.querySelector('.pinboard-rail__add').click();
        const picker = /** @type {any} */ (document.querySelector('.pinboard-add-picker'));
        const headings = [...picker.querySelectorAll('.menu-header')];
        assert(headings.length === 0,
          `nothing is written over the list: it is short, it hangs from the + that opened it, and a heading there is furniture, got ${headings.length}`);

        const rows = [...picker.querySelectorAll('.pinboard-add-picker__item')];
        assert(rows[0]?.dataset.typeId === 'watcher',
          `the type that asked for the top of the list gets it, whatever order the registry loaded them in, got ${rows.map((/** @type {any} */ r) => r.dataset.typeId).join(',')}`);
        assert(rows[0]?.querySelector('.menu-item-name')?.textContent === 'Watch something…',
          'and is named for what choosing it does, since choosing it asks a question rather than adding a pin');
        assert(rows[1]?.dataset.typeId === 'probe',
          `the rest keep registration order, got ${rows.map((/** @type {any} */ r) => r.dataset.typeId).join(',')}`);
      } finally {
        document.querySelector('.pinboard-add-picker')?.remove();
        teardown();
      }
    });

    // A board in a window of its own goes when the conversation it is a view of
    // goes. The docked panel is not that: it is a guest in the main window and
    // follows whatever conversation is up, so the same event must leave it alone
    // — asking that window to close would take the whole app with it.
    await run('the docked panel outlives the conversation it was showing', async () => {
      const { teardown } = await mountShell([]);
      const originalClose = window.close;
      let closes = 0;
      window.close = () => { closes += 1; };
      try {
        fakeSession.emit('conversation:deleted');
        assert(closes === 0, 'the window the docked panel is in is the app, and it stays');
      } finally {
        window.close = originalClose;
        teardown();
      }
    });

    // A singleton already on the board is not a type that cannot be had: it is
    // one that is already there. Its card says so and takes you to it — greyed
    // out, it read as unavailable, which is the one thing it is not.
    await run('a type already on the board offers to show it, and showing it adds nothing', async () => {
      // 'broken' is a singleton, so one on the board is all there can be.
      const { shell, server, teardown } = await mountShell([
        { id: 'pin_p', type: 'probe', config: { label: 'alpha' } },
        { id: 'pin_b', type: 'broken', config: {} },
      ]);
      try {
        pinboardView.open();
        assert(pinboardView.getActivePinId() === 'pin_p', 'the board starts on the probe');
        shell.querySelector('.pinboard-rail__add').click();
        const picker = /** @type {any} */ (document.querySelector('.pinboard-add-picker'));
        const row = /** @type {any} */ (picker.querySelector('[data-type-id="broken"]'));
        assert(!!row, 'the row stays, so the list is the same list every time it opens');
        assert(row.getAttribute('aria-disabled') !== 'true' && !row.classList.contains('menu-item-unavailable'),
          'and is live: there is something to do with it');
        assert(!!row.querySelector('.pinboard-add-picker__on-board'),
          'and it says the pin is already on the board, and that choosing it shows it');

        row.click();
        await nextTask();
        assert(server.board.length === 2, `choosing it adds nothing, got ${server.board.length} pins`);
        assert(pinboardView.getActivePinId() === 'pin_b',
          `choosing it shows the pin that is there, got ${pinboardView.getActivePinId()}`);
        assert(!document.querySelector('.pinboard-add-picker'), 'and the picker closes behind it');
      } finally {
        document.querySelector('.pinboard-add-picker')?.remove();
        teardown();
      }
    });

    // Every type the picker offers has a command of its own, which adds the
    // type's pin as the picker would, or shows the one there — even of a type
    // that may have several, since a key is for getting back to it.
    await run('a pin type\u2019s key adds its pin, and shows the one there on the next press', async () => {
      const { shell, server, teardown } = await mountShell([{ id: 'pin_b', type: 'broken', config: {} }]);
      const mac = isMac();
      const key = { mod: true, alt: true, shift: false, key: 'F9' };
      const press = () => {
        const e = new KeyboardEvent('keydown', {
          key: 'F9', altKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
        });
        document.body.dispatchEvent(e);
        return e;
      };
      try {
        const def = keyShortcutManager.all().find((d) => d.id === 'pin:probe');
        assert(!!def && def.scope === 'window', `the probe type has a window command: ${JSON.stringify(def)}`);
        assert(typeof def.localizedLabel === 'function' && def.localizedLabel().includes('Probe'),
          `it is named for the type: ${def.localizedLabel?.()}`);
        keyShortcutManager.setBindings('pin:probe', [key], mac);
        assert(press().defaultPrevented, 'the key is the board\u2019s');
        await waitFor(() => server.board.some((p) => p.type === 'probe'), 'the probe pin to be added');
        assert(shell.classList.contains('is-open'), 'the board opens on it');
        const added = server.board.find((p) => p.type === 'probe');
        pinboardView.setActivePin('pin_b');
        press();
        await nextTask();
        assert(server.board.filter((p) => p.type === 'probe').length === 1,
          `the second press adds nothing, got ${JSON.stringify(server.board.map((p) => p.type))}`);
        assert(pinboardView.getActivePinId() === added.id, 'it shows the pin that is there');
      } finally {
        keyShortcutManager.setBindings('pin:probe', null, mac);
        teardown();
      }
    });

    await run('a source is pinned once, and asking again reveals it', async () => {
      const { shell, server, teardown } = await mountShell([]);
      try {
        const first = await pinboardView.addSource({ kind: 'probe', label: 'alpha' });
        assert(!!first && first.type === 'probe',
          'the registry resolves a source to whichever type accepts it');
        pinboardView.setActivePin(null);
        const second = await pinboardView.addSource({ kind: 'probe', label: 'alpha' });
        assert(server.board.length === 1, 'pinning the same thing twice must not add a second pin');
        assert(second?.id === first?.id && pinboardView.getActivePinId() === first?.id,
          'the second attempt reveals the pin that already says it');
        assert(bodyText(shell) === 'probe:alpha', 'and the revealed pin is mounted');
      } finally {
        teardown();
      }
    });

    await run("a reveal waits for the conversation's tab to be shown, and no longer", async () => {
      const Panel = /** @type {any} */ (customElements.get('pinboard-panel'));
      assert(!!Panel, 'pinboard-panel is not defined');
      const tab = /** @type {any} */ (document.createElement('div'));
      tab.id = 'conversation-tab-board-wait';
      document.body.appendChild(tab);
      let switched = false;
      const stand = {
        _session: {
          getConversation: () => ({}),
          getVisibleConversation: () => ({ id: 'somewhere-else' }),
          ensureConversationLoaded: async () => {},
          switchConversation: () => { switched = true; return true; },
        },
      };
      try {
        let settled = false;
        const shown = Panel.prototype._showConversationForBoard.call(stand, 'board-wait')
          .then(() => { settled = true; });
        // The switch is the last step before the wait for the tab: a reveal that
        // skipped that wait would settle in the microtasks after it.
        await waitFor(() => switched, 'the reveal to switch to the conversation');
        await new Promise((r) => setTimeout(r, 0));
        assert(!settled, 'before the tab is shown there are no columns to point into');
        tab.dispatchEvent(new CustomEvent(CONVERSATION_TAB_SHOWN, {
          bubbles: true, detail: { conversationId: 'board-wait' },
        }));
        await new Promise((r) => setTimeout(r, 0));
        assert(settled, 'the tab saying it is shown is the moment to point, not a deadline later');
        await shown;

        // Already shown when asked: nothing to wait for.
        tab.shown = true;
        let again = false;
        const second = Panel.prototype._showConversationForBoard.call(stand, 'board-wait')
          .then(() => { again = true; });
        await new Promise((r) => setTimeout(r, 0));
        assert(again, 'a tab already shown is not waited on');
        await second;
      } finally {
        tab.remove();
      }
    });

    await run('a reveal whose switch is overtaken settles then, saying it landed nowhere', async () => {
      const Panel = /** @type {any} */ (customElements.get('pinboard-panel'));
      assert(!!Panel, 'pinboard-panel is not defined');
      /** @type {((event: any) => void)[]} */
      const listeners = [];
      const stand = {
        _session: {
          getConversation: () => ({}),
          getVisibleConversation: () => ({ id: 'somewhere-else' }),
          ensureConversationLoaded: async () => {},
          switchConversation: () => true,
          events: {
            subscribe: (/** @type {(event: any) => void} */ cb) => {
              listeners.push(cb);
              return () => listeners.splice(listeners.indexOf(cb), 1);
            },
          },
        },
      };
      /** @type {boolean|undefined} */
      let landed;
      const shown = Panel.prototype._showConversationForBoard.call(stand, 'board-overtaken')
        .then((/** @type {boolean} */ ok) => { landed = ok; });
      await waitFor(() => listeners.length === 1, 'the reveal to wait on its tab');
      listeners[0]({ type: 'conversation:switched', data: { id: 'another' } });
      await new Promise((r) => setTimeout(r, 0));
      assert(landed === false, `a reveal overtaken by another switch settles at once, false; got ${landed}`);
      assert(listeners.length === 0, 'and stops listening');
      await shown;
    });

    await run("a board's text that could not be sent says so on the board", async () => {
      const Panel = /** @type {any} */ (customElements.get('pinboard-panel'));
      assert(!!Panel, 'pinboard-panel is not defined');
      const thread = {
        threadItemId: null,
        conversation: { id: 'no-tab-here', sendMessage: async () => '42' },
      };
      const stand = {
        _showConversationForBoard: async () => true,
        _session: { getConversation: () => ({ resolveMessageThread: () => thread, rootMessageThread: thread }) },
      };
      const realError = console.error;
      console.error = () => {};
      try {
        pinboardView.setStatus('');
        await Panel.prototype._composeForBoard.call(stand, { text: '7', conversation: 'c', thread: null });
        const status = pinboardView.getStatus();
        assert(status.includes('42'), `the failed send left the board saying ${JSON.stringify(status)}`);
      } finally {
        console.error = realError;
        pinboardView.setStatus('');
      }
    });

    await run("a failed edit says so and leaves the board alone", async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_a', type: 'probe', config: { label: 'alpha' } },
      ]);
      try {
        pinboardView.open();
        const original = window.fetch;
        window.fetch = /** @type {any} */ (async () => ({ ok: false, status: 500, json: async () => ({ error: 'server said no' }) }));
        try {
          await pinboardView.remove('pin_a');
        } finally {
          window.fetch = original;
        }
        const status = shell.querySelector('.pinboard-panel__status');
        assert(!status.hidden && status.textContent.startsWith("Couldn't remove that pin."),
          `expected a lead above the error, got "${status.textContent}"`);
        assert(status.textContent.length > "Couldn't remove that pin.".length,
          'the underlying error must survive the lead');
        assert(tabLabels(shell).join(',') === 'alpha', 'a failed remove must not remove anything');
      } finally {
        teardown();
      }
    });

    await run('the item toolbar offers what the pin says, and nothing when it says nothing', async () => {
      actionsBehaviour = 'normal';
      const { shell, teardown } = await mountShell([
        { id: 'pin_act', type: 'actions', config: {} },
        { id: 'pin_p', type: 'probe', config: { label: 'alpha' } },
      ]);
      try {
        pinboardView.open();
        const buttons = () => [...shell.querySelectorAll('.pinboard-item-toolbar__action')]
          .map((b) => b.textContent);
        assert(buttons().join(',') === 'Open',
          `only the primary action gets a button of its own, got "${buttons().join(',')}"`);
        assert(!!shell.querySelector('.pinboard-item-toolbar__more'),
          'the rest wait behind the overflow');

        // The probe offers no actions at all: the region must not merely be empty,
        // it must not be there — an empty control strip reads as a broken one.
        pinboardView.setActivePin('pin_p');
        await nextTask();
        assert(buttons().length === 0 && !shell.querySelector('.pinboard-item-toolbar__more'),
          'a type with no actions gets no controls');
        assert(shell.querySelector('.pinboard-item-toolbar__actions').hidden,
          'and the actions region is hidden rather than left as an empty gap');
      } finally {
        teardown();
      }
    });

    await run('a toolbar action runs, and a failing one is reported without the error being lost', async () => {
      actionsBehaviour = 'normal';
      actionCalls.open = 0;
      actionCalls.refresh = 0;
      actionCalls.thrown = 0;
      const { shell, teardown } = await mountShell([{ id: 'pin_act', type: 'actions', config: {} }]);
      try {
        pinboardView.open();
        shell.querySelector('.pinboard-item-toolbar__action').click();
        assert(actionCalls.open === 1, 'the primary button runs its action');

        const more = shell.querySelector('.pinboard-item-toolbar__more');
        assert(more.getAttribute('aria-expanded') === 'false', 'the overflow button starts collapsed');
        more.click();
        const menu = document.querySelector('.pinboard-item-toolbar-menu');
        assert(!!menu, 'the overflow opens a button menu');
        assertMenuShape(menu, 'toolbar overflow');
        assert(more.getAttribute('aria-expanded') === 'true', 'the overflow button says its menu is open');
        const rows = [...menu.querySelectorAll('.menu-item')]
          .map((r) => r.textContent);
        assert(rows.join(',') === 'Refresh,Copy path',
          `the overflow holds the non-primary actions in order, got "${rows.join(',')}"`);
        more.click();
        assert(!document.querySelector('.pinboard-item-toolbar-menu') && more.getAttribute('aria-expanded') === 'false',
          'a second press on the overflow button closes its menu');
        more.click();

        /** @type {any} */ ([...document.querySelectorAll('.pinboard-item-toolbar-menu .menu-item')]
          .find((r) => r.textContent === 'Copy path')).click();
        assert(!document.querySelector('.pinboard-item-toolbar-menu') && more.getAttribute('aria-expanded') === 'false',
          'choosing a row closes the menu');
        assert(actionCalls.thrown === 1, 'an overflow row runs its action');
        const status = shell.querySelector('.pinboard-panel__status');
        assert(!status.hidden && status.textContent.startsWith('“Copy path” didn\'t work.'),
          `an action that throws is led into, got "${status.textContent}"`);
        assert(status.textContent.includes('clipboard said no'),
          'and the underlying error survives the lead');
      } finally {
        document.querySelector('.pinboard-item-toolbar-menu')?.remove();
        teardown();
      }
    });

    await run('an action with choices and no run of its own is a menu button; with a run, a split button', async () => {
      actionsBehaviour = 'menu';
      actionCalls.open = 0;
      actionCalls.refresh = 0;
      actionCalls.thrown = 0;
      const { shell, teardown } = await mountShell([{ id: 'pin_act', type: 'actions', config: {} }]);
      try {
        pinboardView.open();
        const split = shell.querySelector('.pinboard-item-toolbar__split');
        assert(!!split, 'a primary action with choices and a run is drawn as a split button');
        split.querySelector('.pinboard-item-toolbar__action').click();
        assert(actionCalls.open === 1, 'its button runs the action itself');
        split.querySelector('.pinboard-item-toolbar__caret').click();
        const splitRows = [...document.querySelectorAll('.pinboard-item-toolbar-menu .menu-item')];
        assert(splitRows.map((r) => r.textContent).join(',') === 'Open with…', 'its caret lists its choices');
        /** @type {any} */ (splitRows[0]).click();
        assert(actionCalls.open === 11, 'and a choice runs');

        const buttons = [...shell.querySelectorAll('.pinboard-item-toolbar__action')];
        const menuButton = /** @type {HTMLButtonElement|undefined} */ (buttons.find((b) => b.textContent === 'New'));
        assert(!!menuButton && !menuButton.closest('.pinboard-item-toolbar__split'),
          `a run-less action with choices is one button, not a split: ${buttons.map((b) => b.textContent)}`);
        assert(!buttons.some((b) => b.textContent === 'Nothing to choose'),
          'a run-less action with no choices is dropped, like any action with nothing to do');
        assert(menuButton.getAttribute('aria-haspopup') === 'menu' && menuButton.getAttribute('aria-expanded') === 'false',
          'it says it opens a menu');
        assert(!!menuButton.querySelector('.icon-chevron-down'), 'and shows a chevron beside its label');
        menuButton.click();
        const menu = document.querySelector('.pinboard-item-toolbar-menu');
        assert(!!menu && menuButton.getAttribute('aria-expanded') === 'true', 'clicking it opens its menu');
        assert(actionCalls.refresh === 0 && actionCalls.thrown === 0, 'and runs nothing on its own');
        const rows = [...menu.querySelectorAll('.menu-item')];
        assert(rows.map((r) => r.querySelector('.menu-item-name')?.textContent).join(',') === 'New A,New B',
          `the menu lists the choices, got "${rows.map((r) => r.textContent).join(',')}"`);
        assert(rows[1].querySelector('.menu-item-shortcut')?.textContent === '⌘B', 'with the keys that do the same');
        menuButton.click();
        assert(!document.querySelector('.pinboard-item-toolbar-menu') && menuButton.getAttribute('aria-expanded') === 'false',
          'a second click closes it');
        menuButton.click();
        /** @type {any} */ ([...document.querySelectorAll('.pinboard-item-toolbar-menu .menu-item')][1]).click();
        assert(actionCalls.thrown === 1 && !document.querySelector('.pinboard-item-toolbar-menu'), 'a choice runs, and the menu closes');

        shell.querySelector('.pinboard-item-toolbar__more').click();
        const overflow = [...document.querySelectorAll('.pinboard-item-toolbar-menu .menu-item')];
        assert(overflow.map((r) => r.querySelector('.menu-item-name')?.textContent).join(',') === 'Size,Bigger',
          `an overflow action's choices follow it, got "${overflow.map((r) => r.textContent).join(',')}"`);
        assert(overflow[1].classList.contains('pinboard-item-toolbar-menu__choice'), 'set in under it');
      } finally {
        document.querySelector('.pinboard-item-toolbar-menu')?.remove();
        actionsBehaviour = 'normal';
        teardown();
      }
    });

    await run('a pin says what it is doing under its title as it runs, and the board says what it has running', async () => {
      actionsBehaviour = 'normal';
      actionsLive.subtitle = '';
      const unwatch = taskInventory.watch(() => {});
      const { shell, teardown } = await mountShell([
        { id: 'pin_act', type: 'actions', config: {} },
        { id: 'pin_other', type: 'probe', config: { label: 'Other' } },
      ]);
      const subtitle = () => shell.querySelector('.pinboard-item-toolbar__subtitle');
      const dot = (/** @type {string} */ id) => /** @type {HTMLElement|null} */ (
        shell.querySelector(`#pinboard-tab-${id}`)?.closest('.pinboard-tab')?.querySelector('.pinboard-tab__running') ?? null);
      const stop = () => [...shell.querySelectorAll('.pinboard-item-toolbar__action')].find((b) => b.textContent === t('Stop'));
      try {
        pinboardView.open();
        pinboardView.setActivePin('pin_act');
        await nextTask();
        assert(subtitle().hidden, 'nothing said, nothing shown');
        actionsLive.subtitle = '/srv/app';
        actionsLive.context.descriptionChanged();
        assert(subtitle().textContent === '/srv/app' && !subtitle().hidden, `the pin's own words, got "${subtitle().textContent}"`);

        wsService._emit('processes-changed', { processes: [
          { id: 'job', kind: 'terminal', command: 'npm run dev', pinId: 'pin_act', lifetime: 'held', startedAt: 1 },
        ] });
        await nextTask();
        assert(subtitle().textContent === t('Running {command}', { command: 'npm run dev' }),
          `a held task says itself over the pin's words, got "${subtitle().textContent}"`);
        assert(!!stop(), 'with a Stop in the toolbar');
        assert(dot('pin_act')?.hidden === false && dot('pin_other')?.hidden === true,
          `the tab of the pin with it running has the dot, and no other: ${dot('pin_act')?.hidden}/${dot('pin_other')?.hidden}`);

        wsService._emit('processes-changed', { processes: [] });
        await nextTask();
        assert(subtitle().textContent === '/srv/app' && !stop() && dot('pin_act')?.hidden === true,
          'once it ends, the pin speaks again, and the Stop and the dot go');
      } finally {
        actionsLive.subtitle = '';
        unwatch();
        teardown();
      }
    });

    await run('a pin that names a file is titled by the path, with the file controls beside it', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_path', type: 'path', config: { path: '/proj/src/main.go' } },
      ]);
      try {
        pinboardView.open();
        const title = shell.querySelector('.pinboard-item-toolbar__title');
        assert(title.textContent === '/proj/src/main.go',
          `the toolbar says the file, not a name above it, got "${title.textContent}"`);
        assert(title.classList.contains('pinboard-item-toolbar__title--path'),
          'and says it in the treatment a path gets');
        assert(title.querySelector('.pinboard-item-toolbar__name').textContent === 'main.go',
          'the name is its own element, so a narrow board ellipses the directories and not it');
        assert(title.querySelector('.pinboard-item-toolbar__dir').textContent === '/proj/src/',
          'and the directories are the part that may go');
        assert(title.dataset.filePath === '/proj/src/main.go',
          'the path is exposed for the app-wide right-click Open/Reveal/Copy menu');
        assert(shell.querySelector('.pinboard-item-toolbar__subtitle').hidden,
          'a described subtitle gives way to the path rather than sitting under it');

        // The same three controls, in the same order, as any path row elsewhere:
        // a pin that names a file should not have its own way of opening one.
        const group = shell.querySelector('.pinboard-item-toolbar__actions .properties-panel-filepath-actions');
        assert(!!group, 'the shared file controls are offered for a pin that names a path');
        const hasThree = group.querySelectorAll('.properties-panel-filepath-btn').length === 2
          && !!group.querySelector('reveal-button');
        assert(hasThree, `expected open, copy and reveal, got "${group.innerHTML}"`);
        assert(group.firstElementChild.getAttribute('aria-label') === 'Open file',
          `opening the file comes first, got "${group.firstElementChild.getAttribute('aria-label')}"`);
      } finally {
        teardown();
      }
    });

    // The whole failure mode the file buttons had: opening a file that nothing
    // can open changes nothing on screen, so a button that silently swallowed
    // the error was indistinguishable from a dead one. On Linux with no
    // xdg-open, that was every press.
    await run('a file action that the OS refuses says so, in its own words', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_path', type: 'path', config: { path: '/proj/src/main.go' } },
      ]);
      const realFetch = window.fetch;
      try {
        pinboardView.open();
        window.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ opts) => {
          if (String(url).includes('/api/ops/call')) {
            return { ok: false, status: 500, text: async () => 'xdg-open: executable file not found' };
          }
          return realFetch(url, opts);
        });

        const openButton = shell.querySelector(
          '.pinboard-item-toolbar__actions .properties-panel-filepath-actions .properties-panel-filepath-btn'
        );
        assert(openButton.getAttribute('aria-label') === 'Open file', 'the first control opens the file');
        openButton.click();
        // The press hands the path to the op, hears the refusal and only then
        // raises the notice, so there is no single tick to wait for. A timeout
        // is swallowed so the assertion below reports the absent notice, which
        // says what was actually wanted.
        await waitFor(() => !!document.querySelector('modal-dialog'), {
          description: 'the refused open to be reported',
        }).catch(() => {});

        const notice = document.querySelector('modal-dialog');
        assert(!!notice, 'a refused open must be reported, not swallowed');
        const text = notice.textContent || '';
        assert(text.includes("Couldn't open that file."),
          `with a plain-English lead, got "${text}"`);
        // Never in place of it: the lead says what failed, and only the OS knows
        // why. Dropping its words leaves nobody able to act on the message.
        assert(text.includes('xdg-open'),
          `and the underlying error kept beneath it, got "${text}"`);
      } finally {
        window.fetch = realFetch;
        document.querySelector('modal-dialog')?.remove();
        teardown();
      }
    });

    await run('removing the last pin takes its name away with it', async () => {
      const { shell, teardown } = await mountShell([
        { id: 'pin_only', type: 'probe', config: { label: 'Only tab' } },
      ]);
      try {
        pinboardView.open();
        const toolbar = shell.querySelector('.pinboard-item-toolbar');
        const title = shell.querySelector('.pinboard-item-toolbar__title');
        const subtitle = shell.querySelector('.pinboard-item-toolbar__subtitle');
        assert(title.textContent === 'Only tab',
          `the toolbar should start out naming the pin, got "${title.textContent}"`);

        await pinboardView.remove('pin_only');
        await nextTask();

        assert(!!shell.querySelector('.pinboard-empty .pinboard-add-picker__cards'),
          'an empty board shows the empty state');
        // Both halves matter. The toolbar carries an author `display: flex`, so
        // `hidden` alone leaves it on screen — name, divider and all — sitting
        // above the cards of an empty board it contradicts.
        assert(toolbar.hidden, 'the item toolbar is hidden once nothing is pinned');
        assert(getComputedStyle(toolbar).display === 'none',
          `and is actually off the screen, got display: ${getComputedStyle(toolbar).display}`);
        assert(toolbar.getBoundingClientRect().height === 0,
          `so it takes no room above the empty state, got ${toolbar.getBoundingClientRect().height}`);
        assert(title.textContent === '',
          `the removed pin's name must not be left behind, got "${title.textContent}"`);
        assert(subtitle.textContent === '',
          `nor its subtitle, got "${subtitle.textContent}"`);
        assert(!('filePath' in title.dataset),
          'nor its path, which would arm the right-click menu for a pin that has gone');
      } finally {
        teardown();
      }
    });

    await run('an icon action is a button of its own, and turns while it works', async () => {
      pathCalls.refreshes = 0;
      pathCalls.finish = null;
      const { shell, teardown } = await mountShell([
        { id: 'pin_path', type: 'path', config: { path: '/proj/src/main.go' } },
      ]);
      try {
        pinboardView.open();
        const button = shell.querySelector('.pinboard-item-toolbar__action--icon');
        assert(!!button, 'an action naming an icon is drawn as one');
        assert(button.textContent === '' && !!button.querySelector('svg'),
          `a glyph replaces the words rather than joining them, got "${button.textContent}"`);
        assert(button.getAttribute('aria-label') === 'Refresh' && button.title === 'Refresh',
          'the label stays, as the tooltip and to a screen reader');

        button.click();
        assert(pathCalls.refreshes === 1, 'the icon button runs its action');
        assert(button.classList.contains('is-spinning'),
          'and turns while it is running, since a card that has not changed yet looks identical');
        button.click();
        assert(pathCalls.refreshes === 1,
          'a second press while it is still working is ignored rather than queued');

        pathCalls.finish();
        await nextTask();
        assert(!button.classList.contains('is-spinning'), 'and it stops when the work does');

        // A picture in a menu of words says nothing, so an icon action is never
        // put behind the overflow — whatever it says about `primary`.
        shell.querySelector('.pinboard-item-toolbar__more').click();
        const rows = [...document.querySelectorAll('.pinboard-item-toolbar-menu .menu-item')].map((r) => r.textContent);
        assert(rows.join(',') === 'Later',
          `the overflow holds only what has no picture, got "${rows.join(',')}"`);
      } finally {
        if (document.querySelector('.pinboard-item-toolbar-menu')) shell.querySelector('.pinboard-item-toolbar__more')?.click();
        teardown();
      }
    });

    await run('a pin that cannot list its actions still shows its body', async () => {
      actionsBehaviour = 'throws';
      const { shell, teardown } = await mountShell([{ id: 'pin_act', type: 'actions', config: {} }]);
      try {
        pinboardView.open();
        assert(bodyText(shell) === 'actions body',
          `a broken toolbar must not cost the user the pin, got "${bodyText(shell)}"`);
        assert(shell.querySelectorAll('.pinboard-item-toolbar__action').length === 0,
          'and it simply offers no controls');

        // Half-built actions are dropped one at a time rather than taken as a set:
        // an action with no label or no behaviour is not a control.
        actionsBehaviour = 'rubbish';
        pinboardView.setActivePin(null);
        pinboardView.setActivePin('pin_act');
        await nextTask();
        const drawn = shell.querySelectorAll('.pinboard-item-toolbar__action').length;
        assert(drawn === 0 && !shell.querySelector('.pinboard-item-toolbar__more'),
          'an action missing a label or a run is not drawn');
      } finally {
        actionsBehaviour = 'normal';
        teardown();
      }
    });

    await run('the host tells a watching pin about file changes, in absolute paths', async () => {
      watcherCalls.changes.length = 0;
      watcherCalls.unsubscribes = 0;
      const { shell, teardown } = await mountShell([{ id: 'pin_w', type: 'watcher', config: {} }]);
      try {
        pinboardView.open();
        assert(bodyText(shell) === 'watching', 'the watching pin is mounted');

        // The watcher reports paths relative to the project it is rooted at.
        // Resolving that is the host's job: a pin holds a path and wants to know
        // whether it is the one that moved.
        wsService._emit('file-change', [
          { path: 'src/main.go', event: 'write' },
          { path: '/elsewhere/absolute.txt', event: 'remove' },
        ]);
        assert(watcherCalls.changes.length === 2,
          `the pin hears the batch, got ${watcherCalls.changes.length}`);
        assert(watcherCalls.changes[0].path === '/tmp/probe-project/src/main.go',
          `a project-relative path arrives absolute, got "${watcherCalls.changes[0].path}"`);
        assert(watcherCalls.changes[1].path === '/elsewhere/absolute.txt',
          'and one that was already absolute is left alone');
        assert(watcherCalls.changes[0].event === 'write', 'the event survives the resolution');

        // A pin that goes away stops hearing about files, whether or not it
        // remembered to unsubscribe.
        pinboardView.setActivePin(null);
        await nextTask();
        watcherCalls.changes.length = 0;
        wsService._emit('file-change', [{ path: 'src/main.go', event: 'write' }]);
        assert(watcherCalls.changes.length === 0,
          'a torn-down pin is not still listening');
      } finally {
        teardown();
      }
    });

    await run('the host watches one file for a pin through the file topic, and stops with the pin', async () => {
      watcherCalls.watched.length = 0;
      /** @type {{topic: string, keys: string[]}[]} */
      const frames = [];
      const originalSend = wsService.sendSubscriptions;
      wsService.sendSubscriptions = /** @type {any} */ ((/** @type {string} */ topic, /** @type {string[]} */ keys) => {
        frames.push({ topic, keys: [...keys] });
      });
      const fileFrames = () => frames.filter((f) => f.topic === 'file');
      const { teardown } = await mountShell([{ id: 'pin_fw', type: 'watcher', config: {} }]);
      try {
        pinboardView.open();
        await nextTask();
        const asked = fileFrames().at(-1);
        assert(asked?.keys.includes(WATCHED_FILE),
          `the server is asked for the file by its path, got ${JSON.stringify(fileFrames())}`);

        wsService._emit('topic-event', {
          type: 'topic-event', topic: 'file', key: WATCHED_FILE,
          event: { type: 'file-change', path: WATCHED_FILE, event: 'rename' },
        });
        assert(watcherCalls.watched.length === 1 && watcherCalls.watched[0].path === WATCHED_FILE
          && watcherCalls.watched[0].event === 'rename',
        `the pin hears the change, as a FileChange, got ${JSON.stringify(watcherCalls.watched)}`);

        pinboardView.setActivePin(null);
        await nextTask();
        assert(!(fileFrames().at(-1)?.keys || []).includes(WATCHED_FILE),
          `a torn-down pin's file is no longer asked for, got ${JSON.stringify(fileFrames().at(-1))}`);
      } finally {
        wsService.sendSubscriptions = originalSend;
        teardown();
      }
    });

    await run('an extension reload rebuilds each pin with the state it left, on screen or put away', async () => {
      // A reload replaces the class behind every pin, so each is torn down and
      // built again — but what a pin hands its next mount is the user's (an
      // unsaved edit, among others), and a reload is not the user leaving it.
      statefulCalls.handed.length = 0;
      const { shell, teardown } = await mountShell([
        { id: 'pin_on', type: 'stateful', config: {} },
        { id: 'pin_away', type: 'stateful', config: {} },
      ]);
      try {
        pinboardView.open();
        pinboardView.setActivePin('pin_away');
        await nextTask();
        statefulCalls.holds = { edit: 'away' };
        pinboardView.setActivePin('pin_on');
        await nextTask();
        statefulCalls.holds = { edit: 'on' };
        statefulCalls.handed.length = 0;

        document.dispatchEvent(new CustomEvent(REGISTRIES_RELOADED));
        await nextTask();
        assert(bodyText(shell) === 'stateful body', 'the pin on screen is mounted again');
        assert(statefulCalls.handed.at(-1)?.edit === 'on',
          `the pin on screen gets back what it held, got ${JSON.stringify(statefulCalls.handed)}`);

        statefulCalls.handed.length = 0;
        pinboardView.setActivePin('pin_away');
        await nextTask();
        assert(statefulCalls.handed.at(-1)?.edit === 'away',
          `a pin put away before the reload gets back what it left, got ${JSON.stringify(statefulCalls.handed)}`);
      } finally {
        statefulCalls.holds = undefined;
        teardown();
      }
    });

    await run('a close is told which pins hold unsaved work, on screen or put away', async () => {
      // What the close handshake and a browser tab's beforeunload ask: each pin
      // whose type says its state holds unsaved work, named as its tab is.
      const { teardown } = await mountShell([
        { id: 'pin_clean', type: 'stateful', config: { label: 'clean.txt' } },
        { id: 'pin_away', type: 'stateful', config: { label: 'away.txt' } },
        { id: 'pin_on', type: 'stateful', config: { label: 'on.txt' } },
      ]);
      try {
        statefulCalls.holds = (/** @type {string} */ id) => ({ unsaved: id !== 'pin_clean' });
        pinboardView.open();
        for (const id of ['pin_clean', 'pin_away', 'pin_on']) {
          pinboardView.setActivePin(id);
          await nextTask();
        }
        assert(JSON.stringify(listUnsavedWork()) === '["away.txt","on.txt"]',
          `the dirty pins are named in board order, got ${JSON.stringify(listUnsavedWork())}`);
        statefulCalls.holds = { unsaved: false };
        assert(JSON.stringify(listUnsavedWork()) === '["away.txt"]',
          `the pin on screen is asked now, got ${JSON.stringify(listUnsavedWork())}`);
      } finally {
        statefulCalls.holds = undefined;
        teardown();
      }
      assert(listUnsavedWork().length === 0, 'a board out of the document holds nothing a close must ask about');
    });

    await run('closing a pin asks about what it would stop: its held tasks, then what its type says', async () => {
      // The same inventory a quit asks about: a held task that belongs to the
      // pin is named, whatever its kind; a viewed one, or another pin's, is not.
      const { shell, teardown } = await mountShell([
        { id: 'pin_busy', type: 'stateful', config: { label: 'Terminal' } },
        { id: 'pin_idle', type: 'stateful', config: { label: 'Other' } },
      ]);
      // Something on screen watches the inventory, so the frame below is heard.
      const unwatch = taskInventory.watch(() => {});
      const realModal = /** @type {any} */ (window).showModal;
      /** @type {any[]} */
      const asked = [];
      let answer = false;
      /** @type {any} */ (window).showModal = async (/** @type {any} */ opts) => { asked.push(opts); return answer; };
      const close = async (/** @type {string} */ pinId) => {
        shell.querySelector('pinboard-content')?.dispatchEvent(new CustomEvent('pinboard-remove', { detail: { pinId }, bubbles: true }));
        await waitFor(() => asked.length > 0 || !pinboardStore.getPin(pinId), 'the close to ask or go');
        await nextTask();
      };
      try {
        pinboardView.open();
        pinboardView.setActivePin('pin_busy');
        await nextTask();
        wsService._emit('processes-changed', { processes: [
          { id: 'termbusy', kind: 'terminal', command: 'npm run dev', pinId: 'pin_busy', lifetime: 'held', startedAt: 1 },
          { id: 'srv', kind: 'background', command: 'viewed-srv', pinId: 'pin_busy', lifetime: 'viewed', startedAt: 2 },
          { id: 'elsewhere', kind: 'background', command: 'other-pins-make', pinId: 'pin_idle', lifetime: 'held', startedAt: 3 },
        ] });
        statefulCalls.holds = { warning: 'Its patch server will stop too.', unsaved: true };

        await close('pin_busy');
        assert(asked.length === 1, `one question, got ${asked.length}`);
        const { title, message } = asked[0];
        assert(title === t('Close {name}?', { name: 'Terminal' }), `titled by the pin, got "${title}"`);
        assert(message.includes('• npm run dev') && !message.includes('viewed-srv') && !message.includes('other-pins-make'),
          `names its held task alone, got "${message}"`);
        assert(message.includes('Its patch server will stop too.'), `says what its type adds, got "${message}"`);
        assert(message.includes(t('It also has unsaved changes, which closing it will lose.')),
          `and its unsaved changes, in the same question, got "${message}"`);
        assert(!!pinboardStore.getPin('pin_busy'), 'a declined close keeps the pin');

        asked.length = 0;
        answer = true;
        await close('pin_busy');
        assert(asked.length === 1 && !pinboardStore.getPin('pin_busy'), 'an agreed close removes it');

        // A pin with nothing held behind it goes unasked.
        asked.length = 0;
        statefulCalls.holds = undefined;
        wsService._emit('processes-changed', { processes: [] });
        await close('pin_idle');
        assert(asked.length === 0 && !pinboardStore.getPin('pin_idle'), `a pin holding nothing is closed unasked, asked ${asked.length}`);
      } finally {
        /** @type {any} */ (window).showModal = realModal;
        statefulCalls.holds = undefined;
        unwatch();
        teardown();
      }
    });

    await run('the surface stays away until something can fill it', async () => {
      // Nothing provides a pin and nothing is pinned: a toggle that opens an
      // empty board offering nothing to put in it is worse than no toggle.
      pinboardItemRegistry.reset();
      const bare = await mountShell([]);
      try {
        assert(bare.shell.hidden, 'with no item type and no pins, the board offers no way in');
        assert(bare.toggle.hidden,
          'and the header toggle goes with it — it lives outside the shell, so it is told');
        const pinCommands = () => keyShortcutManager.all().map((d) => d.id).filter((id) => id.startsWith('pin:'));
        assert(pinCommands().length === 0, `with no item type there is no pin to open by key: ${pinCommands()}`);
        pinboardItemRegistry.registerClass(ProbePin, { extensionId: 'test' });
        document.dispatchEvent(new CustomEvent(REGISTRIES_RELOADED));
        assert(!bare.shell.hidden, 'enabling an item type brings the surface back');
        assert(!bare.toggle.hidden, 'and the toggle with it');
        assert(pinCommands().join() === 'pin:probe', `and a command to open its pin: ${pinCommands()}`);
      } finally {
        bare.teardown();
      }

      // A pin whose extension is gone still counts: the board is the only way
      // back to it.
      pinboardItemRegistry.reset();
      const orphaned = await mountShell([{ id: 'pin_x', type: 'gone', config: {} }]);
      try {
        assert(!orphaned.shell.hidden,
          'a board holding pins nothing can render must still be reachable');
      } finally {
        orphaned.teardown();
        pinboardItemRegistry.registerClass(ProbePin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(BrokenPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(ActionsPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(WatcherPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(KeysPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(TallPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(TintedPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(DocPin, { extensionId: 'test' });
        pinboardItemRegistry.registerClass(StatefulPin, { extensionId: 'test' });
      }
    });

    await run('the phone breakpoint gives the board the whole width', async () => {
      // A lane is wider than 36rem, so the phone rules never render in the test
      // page itself. The probe wears every sheet, not just the one the panel's
      // own rules live in: the drawer's scrim and the z-index tokens ordering
      // the layers are filed elsewhere again.
      const { doc, frame } = await styledProbeFrame(360, 480, budgetFor(4000));
      try {
        // Plain elements wearing the classes, not the custom elements: a child
        // document has its own registry and would never upgrade them.
        const host = doc.createElement('div');
        host.style.cssText = 'position:relative;width:360px;height:480px';
        host.innerHTML = '<div class="pinboard-panel"><pinboard-rail></pinboard-rail>'
          + '<div class="pinboard-panel__main"><pinboard-mobile-bar></pinboard-mobile-bar></div></div>'
          + '<button class="btn-icon-header pinboard-header-button"></button>'
          + '<button class="btn-icon-header pinboard-header-button" hidden></button>';
        doc.body.appendChild(host);

        const panel = /** @type {HTMLElement} */ (host.querySelector('.pinboard-panel'));
        const buttons = host.querySelectorAll('.pinboard-header-button');
        assert(Math.round(panel.getBoundingClientRect().width) === 360,
          `the phone board is full width, got ${panel.getBoundingClientRect().width}px`);
        // A rail is a column a finger has to hit and the board has no width to
        // spare it, so on a phone the pins are one bar across the top instead.
        const shownHere = (/** @type {string} */ sel) =>
          doc.defaultView?.getComputedStyle(/** @type {Element} */ (host.querySelector(sel))).display;
        assert(shownHere('pinboard-rail') === 'none', `the rail gives way on a phone, got ${shownHere('pinboard-rail')}`);
        assert(shownHere('pinboard-mobile-bar') === 'flex',
          `to the chooser bar, got ${shownHere('pinboard-mobile-bar')}`);
        assert(doc.defaultView?.getComputedStyle(buttons[0]).display !== 'none',
          'the toggle is the way in at every width, phone included');
        assert(doc.defaultView?.getComputedStyle(buttons[1]).display === 'none',
          'and [hidden] still puts it away, over .btn-icon-header’s own display');

        // The open drawer's scrim must cover the board. On a phone the board is
        // the full width of .app-main, so a scrim beneath it is a scrim nobody
        // can reach — and tapping "outside" the drawer lands on the board, which
        // has no way to dismiss it.
        const layers = doc.createElement('div');
        layers.className = 'app-main';
        layers.style.cssText = 'position:relative;width:360px;height:480px';
        layers.innerHTML = '<div class="sidebar-backdrop"></div><div class="pinboard-shell-stub"></div>';
        doc.body.classList.add('sidebar-open');
        doc.body.appendChild(layers);
        // A stand-in for <pinboard-shell>, which a child document never upgrades:
        // the same layer, declared after the scrim exactly as index.html does.
        const stub = /** @type {HTMLElement} */ (layers.querySelector('.pinboard-shell-stub'));
        stub.style.cssText = 'position:absolute;inset:0;z-index:var(--z-controls)';
        const backdrop = /** @type {HTMLElement} */ (layers.querySelector('.sidebar-backdrop'));
        const view = /** @type {Window} */ (doc.defaultView);
        const scrimZ = Number(view.getComputedStyle(backdrop).zIndex);
        const boardZ = Number(view.getComputedStyle(stub).zIndex);
        assert(scrimZ > boardZ,
          `an open drawer's scrim must sit above the board, got ${scrimZ} against ${boardZ}`);
      } finally {
        frame.remove();
      }
    });

    await run('under en-XA the picker, the tabs, the title and a failed action speak the owner\'s language', async () => {
      pinboardItemRegistry.registerClass(PlainNamePin, { extensionId: I18N_EXT });
      pinboardItemRegistry.registerClass(SelfNamedPin, { extensionId: I18N_EXT });
      pinboardItemRegistry.registerClass(ThrowingAddPin, { extensionId: I18N_EXT });
      /** @type {string[]} */
      const raw = [];
      const check = (/** @type {string} */ where, /** @type {string[]} */ shown, atLeast = 1) => {
        if (shown.length < atLeast) raw.push(`${where}: expected ${atLeast} strings, found ${shown.length}`);
        for (const s of shown) if (!isPseudoLocalized(s)) raw.push(`${where}: ${s}`);
      };
      await underPseudoLocale('pinboard-shell-test', async () => {
        const { shell, teardown } = await mountShell([
          { id: 'pin_plain', type: 'i18n-plain', config: {} },
          { id: 'pin_self', type: 'i18n-self', config: {} },
        ]);
        try {
          pinboardView.open();
          await nextTask();
          // Tab labels: the default describe() is the manifest name in English.
          const labels = tabLabels(shell);
          check('tab labels', labels, 2);
          // The toolbar title of the active (plain) pin.
          const title = shell.querySelector('.pinboard-item-toolbar__title');
          check('toolbar title', [title?.textContent || ''], 1);

          // The picker: names, addLabel, reasons (own and given), filter.
          shell.querySelector('.pinboard-rail__add').click();
          const picker = /** @type {any} */ (document.querySelector('.pinboard-add-picker'));
          assert(!!picker, 'the + opens the picker');
          const ids = [...picker.querySelectorAll('.pinboard-add-picker__item')].map((/** @type {any} */ r) => r.dataset.typeId);
          assert(ids.includes('i18n-plain') && ids.includes('i18n-self') && ids.includes('i18n-throws'),
            `the stand-in types are offered, got ${ids.join(',')}`);
          const filter = /** @type {HTMLInputElement|null} */ (picker.querySelector('.pinboard-add-picker__filter'));
          assert(!!filter, 'nine types earn the filter box');
          // A key is a key in every language: the hints' keys are data.
          check('picker', shownStrings(picker, 'kbd'), 12);
          /** @type {HTMLInputElement} */ (filter).value = '9';
          /** @type {HTMLInputElement} */ (filter).dispatchEvent(new Event('input'));
          check('picker, nothing matched', shownStrings(picker, 'kbd'), 1);
          picker.remove();

          // A failed action: one message around the pin's translated label.
          shell.querySelector('.pinboard-item-toolbar__action').click();
          const status = shell.querySelector('.pinboard-panel__status')?.textContent || '';
          if (!status.endsWith(' 42')) raw.push(`status keeps the error: ${status}`);
          check('failed action status', [status.replace(/ 42$/, '')], 1);
        } finally {
          document.querySelector('.pinboard-add-picker')?.remove();
          teardown();
        }
      }, {
        [I18N_EXT]: [
          'Plain probe', 'Self probe', 'Add a self probe…', 'Throwing probe', 'Shine', 'Needs 7',
          'A pin titled by its manifest name', 'A pin that names itself', 'A pin that cannot answer canAdd',
        ],
        test: [
          'Probe', 'Broken', 'Actions', 'Watch something…', 'Keys', 'Tall', 'Tinted', 'Doc',
          'A pin that exists only in this test', 'A pin that fails on purpose', 'A pin that offers the toolbar something',
          'A pin that watches files', 'A pin that has opinions about the keyboard', 'A pin with more in it than fits',
          'A pin with an icon and a colour of its own', 'A pin listed with the files',
          'Stateful', 'A pin with something to hand its next mount',
        ],
      });
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    });

    await run('under en-XA the tab strip, the panel\'s name and a failed load speak the user\'s language', async () => {
      pinboardItemRegistry.registerClass(PlainNamePin, { extensionId: I18N_EXT });
      /** @type {string[]} */
      const raw = [];
      const check = (/** @type {string} */ where, /** @type {string[]} */ shown, atLeast = 1) => {
        if (shown.length < atLeast) raw.push(`${where}: expected ${atLeast} strings, found ${shown.length}`);
        for (const s of shown) if (!isPseudoLocalized(s)) raw.push(`${where}: ${s}`);
      };
      const realLoad = pinboardStore.load;
      await underPseudoLocale('pinboard-shell-test', async () => {
        const { shell, teardown } = await mountShell([
          { id: 'pin_a', type: 'i18n-plain', config: {} },
          { id: 'pin_b', type: 'i18n-plain', config: {} },
        ]);
        try {
          pinboardView.open();
          await nextTask();
          const attr = (/** @type {Element|null} */ el, /** @type {string} */ name) => el?.getAttribute(name) || '';
          check('panel name', [attr(shell.querySelector('#pinboard-panel'), 'aria-label')]);
          check('tab list name', [attr(shell.querySelector('.pinboard-tabbar__list'), 'aria-label')]);
          const add = shell.querySelector('.pinboard-rail__add');
          check('add button', [attr(add, 'title'), attr(add, 'aria-label')], 2);
          const removes = [...shell.querySelectorAll('.pinboard-tab__close')].map((el) => attr(el, 'aria-label'));
          check('remove buttons', removes, 2);

          // The detached board (its own window) names its panel through the
          // same seam; built on a stand-in host, since this page is not one.
          /** @type {any} */
          const host = { append(/** @type {any} */ el) { this.el = el; } };
          shell._buildDetached.call(host);
          check('detached panel name', [attr(host.el, 'aria-label')]);
        } finally {
          teardown();
        }

        // A board that fails to load says so in one message around the error.
        pinboardStore.load = () => Promise.reject(new Error('42'));
        const failed = await mountShell([]);
        try {
          pinboardView.open();
          await nextTask();
          const status = failed.shell.querySelector('.pinboard-panel__status')?.textContent
            || pinboardView.getStatus();
          if (!status.includes(' 42')) raw.push(`load failure keeps the error: ${status}`);
          check('load failure status', [status.replace(' 42', '')]);
        } finally {
          pinboardStore.load = realLoad;
          failed.teardown();
        }
      }, {
        [I18N_EXT]: ['Plain probe'],
        test: ['Probe', 'Broken', 'Actions', 'Watch something…', 'Keys', 'Tall'],
      });
      pinboardStore.load = realLoad;
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    });

    await run('under en-XA the body\'s placeholders, toolbar, overflow and review refusals speak the user\'s language', async () => {
      pinboardItemRegistry.registerClass(ActingPin, { extensionId: I18N_EXT });
      pinboardItemRegistry.registerClass(FailingPin, { extensionId: I18N_EXT });
      /** @type {string[]} */
      const raw = [];
      const check = (/** @type {string} */ where, /** @type {string[]} */ shown, atLeast = 1) => {
        if (shown.length < atLeast) raw.push(`${where}: expected ${atLeast} strings, found ${shown.length}`);
        for (const s of shown) if (!isPseudoLocalized(s)) raw.push(`${where}: ${s}`);
      };
      /**
       * @param {() => Promise<unknown>} fn - The call expected to refuse.
       * @returns {Promise<string>} What it threw.
       */
      const thrown = async (fn) => {
        try {
          await fn();
          return 'did not throw';
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      };
      await underPseudoLocale('pinboard-shell-test', async () => {
        // An empty board.
        const empty = await mountShell([]);
        try {
          pinboardView.open();
          await nextTask();
          const line = empty.shell.querySelector('.pinboard-empty');
          assert(!!line, 'an empty board draws its placeholder');
          // The board's own words: the heading and the hints. The cards are the
          // types' words, which the picker's own case reads; the keys are data.
          check('empty board', shownStrings(/** @type {Element} */ (line), '.pinboard-add-picker__cards, kbd'), 3);
          // The header's toggle, which the shell adopts, is named in the user's language.
          check('header toggle', [empty.toggle.title, String(empty.toggle.getAttribute('aria-label'))], 2);
        } finally {
          empty.teardown();
        }

        // A pin whose type nothing provides; the type id is data, in digits.
        const missing = await mountShell([{ id: 'pin_missing', type: '9', config: {} }]);
        try {
          pinboardView.open();
          await nextTask();
          const box = missing.shell.querySelector('.pinboard-placeholder');
          assert(!!box, 'a missing type draws its placeholder');
          const lines = shownStrings(/** @type {Element} */ (box));
          if (!lines.some((s) => s.includes('"9"'))) raw.push(`missing type keeps the id: ${lines.join(' | ')}`);
          check('missing type', lines, 2);
        } finally {
          missing.teardown();
        }

        // A pin whose mount throws: the lead is ours, the error is data.
        const broken = await mountShell([{ id: 'pin_failing', type: 'i18n-failing', config: {} }]);
        try {
          pinboardView.open();
          await nextTask();
          const box = broken.shell.querySelector('.pinboard-placeholder');
          assert(!!box, 'a failed mount draws the error state');
          assert(box?.querySelector('.pinboard-placeholder__error')?.textContent === '42',
            'the error is shown as given');
          check('error state', shownStrings(/** @type {Element} */ (box), '.pinboard-placeholder__error'), 1);
        } finally {
          broken.teardown();
        }

        // A pin with actions, and the overflow open.
        actingContext = null;
        const acting = await mountShell([{ id: 'pin_acting', type: 'i18n-acting', config: {} }]);
        try {
          pinboardView.open();
          await nextTask();
          const toolbar = acting.shell.querySelector('.pinboard-item-toolbar');
          assert(!!toolbar, 'the acting pin has a toolbar');
          check('toolbar', shownStrings(/** @type {Element} */ (toolbar), '.pinboard-item-toolbar__more'), 3);
          const more = acting.shell.querySelector('.pinboard-item-toolbar__more');
          assert(!!more, 'two unpictured actions earn the overflow');
          check('overflow button', [more?.getAttribute('aria-label') || ''], 1);
          more.click();
          const menu = document.querySelector('.pinboard-item-toolbar-menu');
          assert(!!menu, 'the overflow opens');
          check('overflow menu', shownStrings(/** @type {Element} */ (menu)), 3);
          more.click();

          // The review service's refusals, which the review panel shows.
          assert(!!actingContext, 'the acting pin was mounted');
          const review = actingContext.services.review;
          check('review save refusal', [await thrown(() => review.save({ comments: [] }))]);
          check('review compose refusal', [await thrown(() => review.compose())]);
          const content = region(acting.shell);
          // A conversation whose thread holds no comments yet. The services read
          // the board's session and snapshot when asked, so swapping both in
          // for the one call is all it takes.
          const { _session: realSession, _active: realActive } = content;
          content._session = { getConversation: () => ({ resolveMessageThread: () => ({ reviewDraft: { comments: [] } }) }) };
          content._active = { ...realActive, conversation: { id: 'conv_empty_review', title: '' }, thread: { id: null } };
          try {
            check('empty review refusal', [await thrown(() => review.compose())]);
          } finally {
            content._session = realSession;
            content._active = realActive;
          }
        } finally {
          if (document.querySelector('.pinboard-item-toolbar-menu')) acting.shell.querySelector('.pinboard-item-toolbar__more')?.click();
          acting.teardown();
        }

        // A review sent as a message that the conversation refused, with its reason.
        const refused = await thrown(() => composeForThread({
          threadItemId: null,
          conversation: { id: 'no-tab-here', sendMessage: async () => '42' },
        }, '7'));
        if (!refused.includes('42')) raw.push(`send failure keeps the reason: ${refused}`);
        check('send failure', [refused.replace('42', '')]);
      }, {
        [I18N_EXT]: ['Acting probe', 'Failing probe', 'Spin', 'Later on', 'Elsewhere'],
      });
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    });
  } finally {
    pinboardItemRegistry.reset();
    pinboardStore.reset();
    pinboardView.reset();
    __resetPopupManagerForTests();
  }

  return { passed, failed, errors };
}
