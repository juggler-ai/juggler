//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * `services.app` tests — it opens, shows and drafts, and never acts for the
 * user. Above all a draft is never sent: with no message box to put it in it
 * refuses, where `review.compose` would have sent the text. And it is never
 * mixed into a message the user is writing, or put on a thread whose turn is
 * running, where sending it would join that turn instead of starting one.
 *
 * The services are built over a stand-in session and view port, every way
 * to send recorded, so a fallback to sending fails here whichever way it goes.
 * @module unit-tests/app-services-test
 */

import { createExtensionServices, registerServicesView } from '../../js/services/extension-services.js';
import { registerSettingsOpener } from '../../js/services/settings-launcher.js';
import { dismissSpotlight } from '../../js/services/spotlight.js';
import pinboardView from '../../js/services/pinboard-view.js';
import { satelliteLink } from '../../js/services/pinboard-link.js';
import { __setViewModeForTests } from '../../js/utils/view-mode.js';
import { draftForThread } from '../../js/components/pinboard-content.js';
import { assert } from '../utilities/test-helpers.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>|void} fn
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  /**
   * Services over a stand-in session and view port, recording what they did.
   * @param {{conversationId?: string, box?: boolean, boxText?: string, busy?: boolean, saved?: string}} [opts] -
   *   The conversation being read ('' for none); whether its thread has a
   *   message box, and what is typed in it; whether a turn is running on that
   *   thread; and the draft the thread has saved, which is all a detached
   *   board can see of the box.
   * @returns {{app: any, log: string[], sent: string[], end: () => void}} The app service, and what happened.
   */
  function build({ conversationId = 'c1', box = true, boxText = '', busy = false, saved = '' } = {}) {
    /** @type {string[]} */
    const log = [];
    /** @type {string[]} */
    const sent = [];
    /** @type {Map<string, any>} */
    const conversations = new Map();
    const conversation = (/** @type {string} */ id) => {
      const conv = {
        id,
        sendMessage: async (/** @type {string} */ text) => { sent.push(`sendMessage ${text}`); },
        resolveMessageThread: () => thread,
        rootMessageThread: /** @type {any} */ (null),
      };
      // Only the conversation being read is running or has anything typed: a
      // new one is empty and idle.
      const mine = id === conversationId;
      const thread = {
        conversation: conv,
        threadItemId: null,
        sendWillQueue: mine && busy,
        draft: { text: mine ? saved : '', attachments: [], textFiles: [], pasteBlobs: [] },
      };
      conv.rootMessageThread = thread;
      conversations.set(id, conv);
      return conv;
    };
    if (conversationId) conversation(conversationId);
    const session = {
      getConversation: (/** @type {string} */ id) => conversations.get(id) ?? null,
      createConversation: async (/** @type {string} */ name, /** @type {any} */ o) => {
        log.push(`create activate=${o?.activate}`);
        return conversation('c-new').id;
      },
    };
    const restoreView = registerServicesView(/** @type {any} */ ({
      revealInConversation: () => {},
      resolveToolTarget: () => ({ kind: 'thread', id: null }),
      showConversation: async (/** @type {any} */ _s, /** @type {string} */ id) => { log.push(`show ${id}`); return true; },
      pasteIntoThreadComposer: (/** @type {any} */ thread, /** @type {string} */ text) => {
        log.push(`paste ${thread.conversation.id} ${text}`);
        return box;
      },
      composerFor: (/** @type {any} */ thread) => {
        if (!box) return null;
        const typed = thread.conversation.id === conversationId ? boxText : '';
        return {
          isEmpty: () => !typed.trim(),
          put: (/** @type {string} */ text) => { log.push(`paste ${thread.conversation.id} ${text}`); },
        };
      },
      composeForThread: async (/** @type {any} */ _thread, /** @type {string} */ text) => { sent.push(`composeForThread ${text}`); return 'sent'; },
      openWorkspaceCreate: async () => null,
      carryOutWorkspaceFinish: async () => null,
    }));
    const abort = new AbortController();
    const services = createExtensionServices({
      signal: abort.signal,
      session: () => session,
      view: () => ({ projectPath: '/p', conversationId, threadId: null }),
      onViewMove: () => () => {},
    });
    return { app: services.app, log, sent, end: () => { abort.abort(); restoreView(); } };
  }

  await test('draft puts the text in the box of the thread being read, and sends nothing', async () => {
    const s = build();
    try {
      const r = await s.app.draft('/compact ');
      assert(r?.drafted === true && r.newConversation === false && r.relayed === false,
        `a draft that landed in this thread's box reported ${JSON.stringify(r)}`);
      assert(JSON.stringify(s.log) === JSON.stringify(['paste c1 /compact ']), `expected one paste, got ${JSON.stringify(s.log)}`);
      assert(s.sent.length === 0, `a draft was sent: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('with no box to put it in, draft refuses as no-box and never sends', async () => {
    const s = build({ box: false });
    try {
      const r = await s.app.draft('Explain this project.');
      assert(r?.drafted === false && r.reason === 'no-box', `a draft that landed nowhere reported ${JSON.stringify(r)}`);
      assert(s.sent.length === 0, `a draft with no box was sent instead: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('a box the user has typed in is left alone: draft refuses as not-empty', async () => {
    const s = build({ boxText: 'half a tho' });
    try {
      const r = await s.app.draft('/compact ');
      assert(r?.drafted === false && r.reason === 'not-empty', `a draft into a box with text in it reported ${JSON.stringify(r)}`);
      assert(s.log.length === 0, `text was put into a message being written: ${JSON.stringify(s.log)}`);
      assert(s.sent.length === 0, `a refused draft was sent: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('a thread with a turn running is left alone: draft refuses as busy', async () => {
    const s = build({ busy: true });
    try {
      const r = await s.app.draft('/compact ');
      assert(r?.drafted === false && r.reason === 'busy', `a draft onto a running thread reported ${JSON.stringify(r)}`);
      assert(s.log.length === 0, `text was put where sending it would join the running turn: ${JSON.stringify(s.log)}`);
      assert(s.sent.length === 0, `a refused draft was sent: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('a refused draft can go to a new conversation instead, empty and idle', async () => {
    const s = build({ busy: true, boxText: 'mine' });
    try {
      const r = await s.app.draft('/compact ', { newConversation: true });
      assert(r?.drafted === true && r.newConversation === true, `the draft in a new conversation reported ${JSON.stringify(r)}`);
      assert(JSON.stringify(s.log) === JSON.stringify(['create activate=true', 'show c-new', 'paste c-new /compact ']),
        `got ${JSON.stringify(s.log)}`);
      assert(s.sent.length === 0, `the new conversation was sent a message: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('with no conversation, draft opens an empty one and drafts there, sending nothing', async () => {
    const s = build({ conversationId: '' });
    try {
      const r = await s.app.draft('Explain this project.');
      assert(r?.drafted === true && r.newConversation === true, `the draft in a new conversation reported ${JSON.stringify(r)}`);
      assert(JSON.stringify(s.log) === JSON.stringify(['create activate=true', 'show c-new', 'paste c-new Explain this project.']),
        `got ${JSON.stringify(s.log)}`);
      assert(s.sent.length === 0, `the new conversation was sent a message: ${JSON.stringify(s.sent)}`);
    } finally {
      s.end();
    }
  });

  await test('from a detached board, a thread that is running or has a saved draft is not relayed to', async () => {
    const realCompose = satelliteLink.compose;
    /** @type {string[]} */
    const relayed = [];
    satelliteLink.compose = /** @type {any} */ ((/** @type {string} */ text, /** @type {string} */ conv, /** @type {any} */ _thread, /** @type {any} */ o) => {
      relayed.push(`${conv} ${text} draft=${o?.draft === true} new=${o?.newConversation === true}`);
      return true;
    });
    __setViewModeForTests('?view=pinboard&owner=v_owner&conversation=c1');
    try {
      for (const [opts, reason] of /** @type {Array<[any, string]>} */ ([[{ busy: true }, 'busy'], [{ saved: 'half a tho' }, 'not-empty']])) {
        const s = build(opts);
        try {
          const r = await s.app.draft('/compact ');
          assert(r?.drafted === false && r.reason === reason, `${JSON.stringify(opts)}: reported ${JSON.stringify(r)}`);
        } finally {
          s.end();
        }
      }
      assert(relayed.length === 0, `relayed into a box that should be left alone: ${JSON.stringify(relayed)}`);

      const s = build();
      try {
        const r = await s.app.draft('/compact ');
        assert(r?.drafted === true && r.relayed === true, `a relayed draft reported ${JSON.stringify(r)}`);
        const fresh = await s.app.draft('/compact ', { newConversation: true });
        assert(fresh?.drafted === true && fresh.relayed === true && fresh.newConversation === true,
          `a relayed draft for a new conversation reported ${JSON.stringify(fresh)}`);
        assert(JSON.stringify(relayed) === JSON.stringify(['c1 /compact  draft=true new=false', 'c1 /compact  draft=true new=true']),
          `got ${JSON.stringify(relayed)}`);
        assert(s.sent.length === 0, `a board's draft was sent: ${JSON.stringify(s.sent)}`);
      } finally {
        s.end();
      }
    } finally {
      satelliteLink.compose = realCompose;
      __setViewModeForTests();
    }
  });

  await test('the view\'s own draft, with no box on screen, puts the text nowhere and sends nothing', async () => {
    /** @type {string[]} */
    const sent = [];
    const conv = { id: 'not-on-screen', sendMessage: async () => { sent.push('sent'); } };
    const reason = draftForThread({ conversation: conv, threadItemId: null }, 'hello');
    assert(reason === 'no-box', `a draft with no box reported ${JSON.stringify(reason)}`);
    assert(sent.length === 0, 'a draft with no box sent the text');
  });

  await test('openSettings opens the tab asked for, and says when there is no Settings', async () => {
    const s = build();
    /** @type {string[]} */
    const opened = [];
    const restore = registerSettingsOpener((tab) => { opened.push(String(tab)); });
    try {
      assert(s.app.openSettings('providers') === true, 'openSettings reported false with a panel registered');
      assert(JSON.stringify(opened) === '["providers"]', `got ${JSON.stringify(opened)}`);
    } finally {
      restore();
    }
    const none = registerSettingsOpener(/** @type {any} */ (null));
    try {
      assert(s.app.openSettings('providers') === false, 'openSettings reported true with no panel');
    } finally {
      none();
      s.end();
    }
  });

  await test('openPin adds or reveals the pin, and says when it could not', async () => {
    const s = build();
    const real = pinboardView.add;
    /** @type {string[]} */
    const asked = [];
    /** @type {any} */
    let answer = { id: 'pin_1' };
    pinboardView.add = /** @type {any} */ (async (/** @type {string} */ type, /** @type {any} */ config) => {
      asked.push(`${type} ${JSON.stringify(config)}`);
      return answer;
    });
    try {
      assert(await s.app.openPin('memory') === true, 'a pin that opened reported false');
      answer = null;
      assert(await s.app.openPin('tasks', { a: '1' }) === false, 'a pin that failed to open reported true');
      assert(JSON.stringify(asked) === JSON.stringify(['memory {}', 'tasks {"a":"1"}']), `got ${JSON.stringify(asked)}`);
    } finally {
      pinboardView.add = real;
      s.end();
    }
  });

  await test('spotlight rings a control on screen, and answers false for one that is not', () => {
    const s = build();
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:0;top:0;width:6rem;height:2rem';
    el.setAttribute('data-help-anchor', 'composer');
    document.body.appendChild(el);
    try {
      assert(s.app.spotlight('composer') === true, 'a control on screen was not ringed');
      assert(document.querySelectorAll('.help-spotlight').length === 1, 'no ring was drawn');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      assert(!document.querySelector('.help-spotlight'), 'Escape left the ring up');

      el.hidden = true;
      assert(s.app.spotlight('composer') === false, 'a hidden control was reported as ringed');
      assert(s.app.spotlight('stop-button') === false, 'a control not in the DOM was reported as ringed');
      assert(s.app.spotlight('no-such-anchor') === false, 'an unknown anchor was reported as ringed');
      assert(!document.querySelector('.help-spotlight'), 'a ring was drawn around nothing');
    } finally {
      dismissSpotlight();
      el.remove();
      s.end();
    }
  });

  return { passed, failed, errors };
}
