//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Answering an inline approval must hand the keyboard back to the message box.
 *
 * An action-confirmation holds focus on one of its own buttons while it is up,
 * then removes itself when answered — which drops focus to <body>. No other
 * focus rule fires at the end of a turn to reclaim it, so without the explicit
 * hand-back the user has to click the box before they can type again. The
 * widget signals with a bubbling `restore-input-focus` and conversation-tab
 * decides where focus lands (Rule 20). Regression guard for that.
 *
 * The answer is a refusal ("Discuss further" / "No"), the one after which the
 * user types next, and its callback detaches the widget synchronously as the
 * real owner's re-render does — the hand-back must be requested before that.
 *
 * Covers both halves of the rule: that focus comes back at all, and that it is
 * reclaimed when the answer's re-render bounces it to <body> a beat later — a
 * hand-back that fires once has already spent itself by then. And that the
 * user's next action, or another frame taking the keyboard, ends the hand-back,
 * so it never fights them.
 * @module unit-tests/approval-focus-return-test
 */

import {
  initializeRegistries,
  createTestSession,
  createApprovalTestConversation,
  waitFor,
  assert
} from '../utilities/test-helpers.js';
import '../../js/components/conversation-tab.js';
import '../../js/components/action-confirmation.js'; // registers <action-confirmation>

/**
 * Count the macrotask ticks of the tab's post-rebuild focus re-assertion
 * (`_reassertInputFocus`) that are scheduled and have not yet run. The chain
 * re-focuses the message box whenever focus is lost to <body>, so until it has
 * drained it would hand focus back on the hand-back's behalf. Installed on the
 * instance, so the chain's own recursive calls come through it; each call is
 * watched for the timer it schedules.
 * @param {any} tab - The conversation-tab, before its first rebuild.
 * @returns {() => number} Re-assertion ticks still pending.
 */
function trackFocusReassertion(tab) {
  let pending = 0;
  const realReassert = tab._reassertInputFocus;
  tab._reassertInputFocus = (/** @type {any[]} */ ...args) => {
    const realSetTimeout = window.setTimeout;
    /** @type {any} */ (window).setTimeout = (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      pending++;
      return realSetTimeout(() => { pending--; fn(); }, ms);
    };
    try {
      realReassert.apply(tab, args);
    } finally {
      window.setTimeout = realSetTimeout;
    }
  };
  return () => pending;
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated results.
 */
export async function runTests() {
  await initializeRegistries();

  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;left:0;top:0;width:1200px;height:800px;';
  document.body.appendChild(container);

  try {
    const session = await createTestSession();
    const conversation = await createApprovalTestConversation(session);

    const tab = /** @type {any} */ (document.createElement('conversation-tab'));
    const reassertTicksPending = trackFocusReassertion(tab);
    container.appendChild(tab);
    tab.setConversation(conversation);
    tab.setActive();

    await waitFor(
      () => !!tab.querySelector('composer-box textarea'),
      { description: "active tab's composer-box textarea to build" }
    );

    const textarea = /** @type {HTMLTextAreaElement} */ (
      tab.querySelector('composer-box textarea')
    );
    assert(!!textarea, 'active tab should have a composer-box textarea');

    // Let the post-rebuild focus re-assertion drain before touching focus.
    // _reassertInputFocus retries across a few ticks after a column build,
    // re-focusing the box whenever focus is lost to <body> — which would mask
    // the behaviour under test with a pass that has nothing to do with it.
    await waitFor(() => reassertTicksPending() === 0,
      () => `the post-rebuild focus re-assertion to drain (${reassertTicksPending()} tick(s) pending)`);

    // Mount the approval inside the message-list wrapper, where
    // tool-action-message puts one: the wrapper's capture-phase click handler
    // is what classifies a click as an approval action rather than navigation,
    // so mounting anywhere else exercises a different code path.
    const host = /** @type {HTMLElement} */ (
      tab.querySelector('conversation-area #message-list')
      || tab.querySelector('conversation-area conversation-message-list-wrapper')
    );
    assert(!!host, 'tab should have a conversation-area message list');

    // Wrapped in a stand-in for the tool item that owns it. The owner's answer
    // callback writes to Yjs, and the item's observer re-renders synchronously
    // inside that write (innerHTML = '') — so the widget is already detached
    // when the callback returns. The stand-in callback does the same, which is
    // what makes the hand-back's timing matter: requested after the callback,
    // it would bubble from a detached node and reach no tab at all.
    const owner = document.createElement('div');
    host.appendChild(owner);
    const approval = /** @type {any} */ (document.createElement('action-confirmation'));
    owner.appendChild(approval);

    /** @type {string|null} */
    let answered = null;
    approval.setOptions(
      {
        options: [
          { label: 'Approve', value: 'yes', style: 'primary' },
          { label: 'Discuss further', value: 'no', style: 'secondary' }
        ]
      },
      (/** @type {string} */ value) => { answered = value; owner.innerHTML = ''; }
    );

    // The widget takes the keyboard, as it does when engaged or clicked. The
    // refusal is the answer after which the user types next.
    const button = /** @type {HTMLButtonElement} */ (
      approval.querySelector('.action-confirmation-button[data-value="no"]')
    );
    assert(!!button, 'approval should render its refusal button');
    button.focus();
    assert(
      document.activeElement === button,
      'precondition: approval button holds focus while the approval is up'
    );

    // Answer it, as a click does.
    button.click();
    assert(answered === 'no', `approval should resolve with its value (got: ${answered})`);
    assert(!approval.isConnected, 'answered approval should remove itself');

    // The behaviour under test: focus comes back to the box, so the next
    // keystroke composes the next message. Deferred a frame by Rule 20.
    await waitFor(
      () => document.activeElement === textarea,
      { timeoutMs: 2000, description: 'focus to return to the message box' }
    ).catch(() => {});

    const active = /** @type {HTMLElement|null} */ (document.activeElement);
    const where = active === textarea
      ? 'textarea'
      : (active?.tagName || 'none') + (active === document.body ? '(body)' : '');
    assert(
      active === textarea,
      `message box must hold focus after answering an approval, but focus was on: ${where}`
    );

    // The hand-back has to survive the answer's re-render, not just fire once.
    // A rebuild around the resolved item can bounce focus back to <body> a beat
    // after it is placed, and a single attempt has already spent itself by then
    // — leaving the keyboard stranded for the rest of the turn. Rule 20 watches
    // until the user acts, so a bounce before then is reclaimed.
    // Simulated here by dropping focus shortly after the hand-back is requested.
    // The bounce is driven by the hand-back's OWN action rather than a timer:
    // the first time it places focus in the box, blur synchronously from the
    // focus handler, exactly as a re-render landing a beat later would. Tying
    // the bounce to the placement is what makes this deterministic — a
    // wall-clock delay would race the retry ticks and flake under load.
    let bounced = false;
    textarea.blur();
    textarea.addEventListener(
      'focus',
      () => { bounced = true; textarea.blur(); },
      { once: true }
    );

    host.dispatchEvent(new CustomEvent('restore-input-focus', { bubbles: true, composed: true }));

    // Fenced on `bounced` so this cannot pass on focus that was never bounced:
    // the assertion is about focus coming BACK after being knocked off.
    await waitFor(
      () => bounced && document.activeElement === textarea,
      { timeoutMs: 2000, description: 'focus to be reclaimed after a bounce to <body>' }
    ).catch(() => {});

    const afterBounce = /** @type {HTMLElement|null} */ (document.activeElement);
    assert(
      afterBounce === textarea,
      'message box must reclaim focus when a late re-render bounces it to <body>, '
      + `but focus was on: ${(afterBounce?.tagName || 'none')}`
      + `${afterBounce === document.body ? '(body)' : ''}`
    );

    // The hand-back watches until the user acts, not for a span of time, so
    // the user acting must end it: focus they drop afterwards is theirs to
    // drop, and taking it back would fight them.
    host.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    textarea.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert(
      document.activeElement !== textarea,
      'the hand-back must stand down once the user acts, but it took focus back after a pointerdown'
    );

    // Another frame taking the keyboard ends the hand-back too. It leaves this
    // document's focus on <body>, as a stranding re-render does, but the
    // keyboard is somewhere real: taking it back would fight that frame, and
    // two documents each watching to take it back (the lanes of one test
    // window, each after answering an approval) hand it to and fro in
    // microtasks forever, and the window's one event loop never runs a task
    // again. The parent window stands in for the other frame: every lane is a
    // same-origin frame of one.
    const other = window.parent;
    assert(other !== window, 'precondition: this suite runs in a frame, so another frame can take the keyboard');
    host.dispatchEvent(new CustomEvent('restore-input-focus', { bubbles: true, composed: true }));
    await waitFor(
      () => document.activeElement === textarea,
      { timeoutMs: 2000, description: 'the hand-back to place focus in the message box again' }
    );
    const elsewhere = other.document.createElement('button');
    elsewhere.textContent = 'another frame';
    other.document.body.appendChild(elsewhere);
    try {
      elsewhere.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(
        other.document.activeElement === elsewhere && document.activeElement !== textarea,
        'the hand-back must leave the keyboard with another frame that took it, but the message box took it back'
      );
    } finally {
      elsewhere.remove();
    }

    passed = 4;
  } catch (e) {
    failed = 1;
    errors.push(e instanceof Error ? e.message : String(e));
  } finally {
    container.remove();
  }

  return { passed, failed, errors };
}
