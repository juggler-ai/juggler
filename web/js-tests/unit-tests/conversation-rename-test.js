//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Renaming a conversation from its tab: what the tab says afterwards.
 *
 * A tab being renamed is left alone by every repaint — the editor lies over it
 * and `_renderOrUpdateTab` will not write a name under an open field — so the
 * name the tab shows is the old one for as long as the editor is open. The
 * paint that matters is therefore the one after it has gone, and these
 * assertions are about that paint happening on its own: no broadcast echo from
 * the server, no switch to another tab, nothing else touching the strip.
 * @module unit-tests/conversation-rename-test
 */

import { assert } from '../utilities/test-helpers.js';
import Session from '../../js/model/session.js';
import ConversationRegistry from '../../js/model/conversation-registry.js';
import { MAX_CONVERSATION_NAME_LENGTH } from '../../js/utils/constants.js';
import '../../js/components/conversation-bar.js';

/**
 * A real Session carrying only what the strip reads, with the one call that
 * leaves the browser — the rename itself — recorded instead of made, and
 * applied locally the way Session.renameConversation applies it.
 * @param {string} name - What the one conversation is called to begin with.
 * @returns {any} The session, with `renamed` holding `[id, name]` per call.
 */
function makeSession(name) {
  const session = /** @type {any} */ (Object.create(Session.prototype));
  session.workspaces = [
    { id: 'ws_a', root: '/tmp/ws_a', label: 'Tunnels', state: 'ready', available: true, providerId: '(none)' }
  ];
  session.projectPath = '/tmp/project';
  session.bin = { count: 0, sizeBytes: 0 };
  // The strip subscribes, but nothing it is shown here needs announcing.
  session.events = { subscribe: () => () => {}, notify: () => {}, clear: () => {} };
  session.registry = new ConversationRegistry();
  session.registry.insert('c1',
    { id: 'c1', name, workspaceId: 'ws_a', loadState: 'loaded', hasAutoNameSource: () => false }, 'test');
  session.save = () => {};
  session._requestConversationLoad = () => {};

  /** @type {[string, string][]} */
  session.renamed = [];
  /**
   * @param {string} id - Which conversation.
   * @param {string} newName - What to call it.
   * @returns {Promise<void>} When it is stored.
   */
  session.renameConversation = async (id, newName) => {
    session.renamed.push([id, newName]);
    session.conversations.get(id).name = newName;
  };
  return session;
}

/**
 * Whether this machine asks for reduced motion. The auto-naming shimmer is
 * dropped under the preference, and CI machines report it, so the shimmer case
 * asserts whichever behaviour this machine is entitled to.
 * @returns {boolean} True when the reduce preference is set.
 */
function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/**
 * Mount a bar over a session, without setSession()'s panel and worker per
 * conversation, which the strip needs none of — and, deliberately, without its
 * subscription, so nothing but the rename itself can repaint the tab.
 * @param {any} session - The session to draw.
 * @returns {{bar: any, teardown: () => void}} The bar and a teardown.
 */
function mountBar(session) {
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:0;top:0;width:360px;height:900px;';
  host.appendChild(document.createElement('conversation-tabs-container'));
  document.body.appendChild(host);

  const bar = /** @type {any} */ (document.createElement('conversation-bar'));
  bar.style.cssText = 'position:absolute;inset:0 auto 0 0;width:240px;';
  host.appendChild(bar);
  bar._session = session;
  bar.render();
  return { bar, teardown: () => host.remove() };
}

/**
 * The name the tab is showing, which is the whole question here.
 * @param {any} bar - The mounted bar.
 * @returns {string} The text on the tab.
 */
function shownName(bar) {
  return bar.querySelector('.conversation-bar-tab[data-conversation-id="c1"] .conversation-bar-tab-name')
    ?.textContent ?? '';
}

/**
 * The open rename editor's field, wherever in the document it is.
 * @returns {HTMLInputElement|null} The field, or null when nothing is being renamed.
 */
function field() {
  return /** @type {HTMLInputElement|null} */ (document.querySelector('.inline-rename-input'));
}

/**
 * Type into the open editor and press a key at it.
 * @param {HTMLInputElement} input - The editor's field.
 * @param {string} value - What to leave in it, before the key.
 * @param {string} key - The key to press.
 * @returns {Promise<void>} When the commit it may have started has settled.
 */
async function typeAnd(input, value, key) {
  input.value = value;
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  // The commit is a round trip, however short: let it run before asserting.
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Run the conversation rename tests.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - What is being checked.
   * @param {() => Promise<void>|void} body - The check.
   */
  const check = async (name, body) => {
    try {
      await body();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  await check('Enter leaves the tab showing the name that was typed', async () => {
    const session = makeSession('Old name');
    const { bar, teardown } = mountBar(session);
    try {
      // The entry point the context menu, F2 and a second click all reach.
      bar._enterRenameMode('c1');
      await typeAnd(/** @type {HTMLInputElement} */ (field()), '  Rendezvous  ', 'Enter');

      assert(JSON.stringify(session.renamed) === JSON.stringify([['c1', 'Rendezvous']]),
        `the name is stored once, trimmed, got ${JSON.stringify(session.renamed)}`);
      assert(!field(), 'and the editor has gone');
      assert(shownName(bar) === 'Rendezvous',
        `the tab shows the new name the moment the editor closes, with nothing else asked to `
        + `repaint it — no tab switch, no echo from the server. Got "${shownName(bar)}"`);
    } finally {
      teardown();
    }
  });

  await check('clicking away while an Enter is still being stored stores the name once', async () => {
    const session = makeSession('Old name');
    // The rename is a server round trip: hold it open, the way a slow server
    // does, so the blur lands while the commit Enter started is still awaited.
    /** @type {() => void} */
    let answer = () => {};
    const stored = new Promise((resolve) => { answer = () => resolve(undefined); });
    session.renameConversation = async (/** @type {string} */ id, /** @type {string} */ newName) => {
      session.renamed.push([id, newName]);
      await stored;
      session.conversations.get(id).name = newName;
    };
    const { bar, teardown } = mountBar(session);
    try {
      bar._enterRenameMode('c1');
      const input = /** @type {HTMLInputElement} */ (field());
      await typeAnd(input, 'Rendezvous', 'Enter');
      input.dispatchEvent(new Event('blur'));
      answer();
      await stored;
      await Promise.resolve();
      await Promise.resolve();

      assert(JSON.stringify(session.renamed) === JSON.stringify([['c1', 'Rendezvous']]),
        `an Enter followed by a blur before the server answered is one rename, not two, got `
        + `${JSON.stringify(session.renamed)}`);
      assert(!field(), 'and the editor has gone');
    } finally {
      teardown();
    }
  });

  await check('Escape leaves the tab showing the name that was there', async () => {
    const session = makeSession('Old name');
    const { bar, teardown } = mountBar(session);
    try {
      bar._enterRenameMode('c1');
      await typeAnd(/** @type {HTMLInputElement} */ (field()), 'Rendezvous', 'Escape');

      assert(session.renamed.length === 0,
        `nothing is stored by a rename that was abandoned, got ${JSON.stringify(session.renamed)}`);
      assert(!field(), 'and the editor has gone');
      assert(shownName(bar) === 'Old name',
        `the paint that follows the editor closing paints the name, not the typing, got `
        + `"${shownName(bar)}"`);
    } finally {
      teardown();
    }
  });

  await check('a click on the open tab renames only from its name, not the empty row beside it', async () => {
    const session = makeSession('Old name');
    session.registry.select({ kind: 'conversation', id: 'c1' });
    const { bar, teardown } = mountBar(session);
    try {
      const tab = /** @type {HTMLElement} */ (bar.querySelector('.conversation-bar-tab[data-conversation-id="c1"]'));
      const box = tab.getBoundingClientRect();
      // Well past the end of a short name, short of the bin at the row's end:
      // the stretch of row a click on the strip's "whitespace" lands in.
      const blank = document.elementFromPoint(box.left + box.width * 0.7, box.top + box.height / 2);
      assert(!!blank && tab.contains(blank), `the probe point is not on the tab, got ${blank?.className}`);
      /** @type {HTMLElement} */ (blank).click();
      assert(!field(), `a click on the empty row (${/** @type {HTMLElement} */ (blank).className}) opened the rename editor`);

      /** @type {HTMLElement} */ (tab.querySelector('.conversation-bar-tab-name')).click();
      assert(!!field(), 'a click on the open tab\'s name did not open the rename editor');
      await typeAnd(/** @type {HTMLInputElement} */ (field()), 'Old name', 'Escape');
    } finally {
      teardown();
    }
  });

  await check('a tab being auto-named says so, and says its name again afterwards', async () => {
    const session = makeSession('Untitled 3');
    const { bar, teardown } = mountBar(session);
    try {
      const nameEl = () => /** @type {HTMLElement} */ (
        bar.querySelector('.conversation-bar-tab[data-conversation-id="c1"] .conversation-bar-tab-name'));
      session.setAutoNaming('c1', true);
      bar.render();
      assert(shownName(bar) === 'Auto-naming…', `while being named the tab shows "${shownName(bar)}"`);
      assert(nameEl().classList.contains('is-auto-naming'), 'the "Auto-naming…" label does not shimmer');
      const shimmer = getComputedStyle(nameEl()).animationName;
      if (reducedMotion()) {
        assert(shimmer === 'none', `under reduced motion the "Auto-naming…" label holds still, got ${shimmer}`);
        const { color } = getComputedStyle(nameEl());
        assert(color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent',
          `under reduced motion the still label must be painted, got color ${color}`);
      } else {
        assert(shimmer === 'conversation-bar-tab-auto-naming-shimmer', `the is-auto-naming name runs the shimmer, got ${shimmer}`);
      }

      session.conversations.get('c1').name = 'Tunnel rendezvous';
      session.setAutoNaming('c1', false);
      bar.render();
      assert(shownName(bar) === 'Tunnel rendezvous', `once named the tab shows "${shownName(bar)}"`);
      assert(!nameEl().classList.contains('is-auto-naming'), 'the shimmer outlived the naming');
    } finally {
      teardown();
    }
  });

  await check('pressing Auto-name shows "Auto-naming…" at once, before the server answers', async () => {
    const session = makeSession('Untitled 3');
    session.registry.get('c1').hasAutoNameSource = () => true;
    /** @type {string[]} */
    const requested = [];
    session.requestAutoName = (/** @type {string} */ id) => { requested.push(id); };
    session.setNameIsProvisional = () => {};
    const { bar, teardown } = mountBar(session);
    try {
      bar._enterRenameMode('c1');
      const button = /** @type {HTMLElement|null} */ (document.querySelector('.conversation-bar-tab-auto-name'));
      assert(!!button, 'the rename editor offers no Auto-name button');
      /** @type {HTMLElement} */ (button).click();
      assert(requested.join() === 'c1', `auto-name requested for "${requested.join()}"`);
      assert(!field(), 'the editor stayed open');
      assert(shownName(bar) === 'Auto-naming…',
        `straight after the press the tab shows "${shownName(bar)}" — nothing says the click did anything`);
    } finally {
      session.setAutoNaming('c1', false);
      teardown();
    }
  });

  await check('the field caps a name in code points, so 48 emoji fit and a 49th does not', async () => {
    const session = makeSession('Old name');
    const { bar, teardown } = mountBar(session);
    try {
      bar._enterRenameMode('c1');
      const input = /** @type {HTMLInputElement} */ (field());
      // The browser's own maxlength counts UTF-16 units: at 48 it would stop
      // typing halfway through a name of 48 emoji the auto-namer may have written.
      assert(input.maxLength < 0 || input.maxLength >= 2 * MAX_CONVERSATION_NAME_LENGTH,
        `the field's maxlength ${input.maxLength} would stop a name of ${MAX_CONVERSATION_NAME_LENGTH} emoji`);

      const atCap = '🚀'.repeat(MAX_CONVERSATION_NAME_LENGTH);
      input.value = `${atCap}🚀`;
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      assert(input.value === atCap,
        `a paste one code point over the cap left ${[...input.value].length} code points`);

      await typeAnd(input, atCap, 'Enter');
      assert(JSON.stringify(session.renamed) === JSON.stringify([['c1', atCap]]),
        `the ${MAX_CONVERSATION_NAME_LENGTH}-emoji name was not stored whole, got ${JSON.stringify(session.renamed)}`);
    } finally {
      teardown();
    }
  });

  await check('a one-letter name is still a target a click can find', async () => {
    const session = makeSession('x');
    session.registry.select({ kind: 'conversation', id: 'c1' });
    const { bar, teardown } = mountBar(session);
    try {
      const tab = /** @type {HTMLElement} */ (bar.querySelector('.conversation-bar-tab[data-conversation-id="c1"]'));
      const name = /** @type {HTMLElement} */ (tab.querySelector('.conversation-bar-tab-name'));
      const box = name.getBoundingClientRect();
      // Two rem in from where the name starts: past the end of the letter, but
      // within reach of anyone aiming at it.
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const near = document.elementFromPoint(box.left + 2 * rem, box.top + box.height / 2);
      assert(!!near && tab.contains(near), `the probe point is not on the tab, got ${near?.className}`);
      /** @type {HTMLElement} */ (near).click();
      assert(!!field(),
        `a click just past a one-letter name (on ${/** @type {HTMLElement} */ (near).className}, `
        + `the name being ${Math.round(box.width)}px wide) did not open the rename editor`);
      await typeAnd(/** @type {HTMLInputElement} */ (field()), 'x', 'Escape');
    } finally {
      teardown();
    }
  });

  return { passed, failed, errors };
}
