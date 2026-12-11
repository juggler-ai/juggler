//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The footer's guard against stray finger taps (utils/tap-guard.js), driven
 * through the footer's own buttons with synthetic touch events and a stepped
 * clock:
 *   1. A button that has just appeared ignores a tap, and so does one whose
 *      press landed before its row did — a slow phone's late delivery.
 *   2. Stop, Continue, Resume and Duplicate need a second tap; Pause does not.
 *   3. A press elsewhere, or the row going away, disarms.
 *   4. Mouse, keyboard and programmatic clicks act at once, as before.
 *   5. In the running row, only the status selects the busy item.
 * @module unit-tests/footer-tap-guard-test
 */

import '../../js/components/conversation-footer.js';
import { FRESH_TAP_MS, ARMED_CLASS } from '../../js/utils/tap-guard.js';
import { assert } from '../utilities/test-helpers.js';

/**
 * A finger's (or mouse's) press and release on `el`.
 * @param {Element} el
 * @param {string} [pointerType]
 */
function tap(el, pointerType = 'touch') {
  press(el, pointerType);
  release(el, pointerType);
}

/**
 * @param {Element} el
 * @param {string} [pointerType]
 */
function press(el, pointerType = 'touch') {
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType }));
}

/**
 * @param {Element} el
 * @param {string} [pointerType]
 */
function release(el, pointerType = 'touch') {
  el.dispatchEvent(new PointerEvent('click', { bubbles: true, cancelable: true, pointerType, detail: 1 }));
}

/**
 * Run the footer tap-guard suite.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts of passed/failed checks and any error messages.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  /**
   * @param {unknown} e - Whatever a check threw.
   * @returns {string} The error's message.
   */
  const msg = (e) => e instanceof Error ? e.message : String(e);

  let clock = 1000;
  const counts = { stop: 0, pause: 0, resume: 0, cont: 0, dup: 0, select: 0 };
  const footer = /** @type {any} */ (document.createElement('conversation-footer'));
  footer._tapGuard.now = () => clock;
  // The clock is stepped by hand, so the real milliseconds a loaded machine
  // spends between making a synthetic press and handling it must not reach it:
  // FRESH_TAP_MS + 1 leaves a press 1ms to spare.
  footer._tapGuard.pressLag = () => 0;
  footer._stopOwnColumn = () => { counts.stop++; };
  footer._pauseOwnColumn = () => { counts.pause++; };
  footer._resumeOwnColumn = () => { counts.resume++; };
  const onDup = () => { counts.dup++; };
  const onSelect = () => { counts.select++; };
  document.addEventListener('duplicate-conversation', onDup);
  document.addEventListener('select-item-requested', onSelect);
  document.body.appendChild(footer);
  footer._messageThread = {
    continue() { counts.cont++; },
    conversation: { observeMetadata() {}, unobserveMetadata() {} },
  };
  /**
   * @param {string} sel
   * @returns {HTMLButtonElement} The footer's button matching `sel`.
   */
  const btn = (sel) => /** @type {HTMLButtonElement} */ (footer.querySelector(sel));
  /**
   * @param {Element} el
   * @returns {boolean} True while it waits for its confirming tap.
   */
  const armed = (el) => el.classList.contains(ARMED_CLASS);
  const later = () => { clock += FRESH_TAP_MS + 1; };
  const idle = { isProcessing: false, canContinue: true, showDuplicateTab: true };
  const running = { isProcessing: true, statusMessage: 'Working', busyItemMessageId: 'm1' };

  try {
    // --- 1: fresh buttons ignore a tap -----------------------------------
    footer.update(idle);
    const cont = btn('.continue-btn');
    tap(cont);
    assert(counts.cont === 0 && !armed(cont),
      'a tap on a footer that has only just connected does nothing at all');
    later();
    footer.update(running);
    footer.update(idle);
    tap(cont);
    assert(counts.cont === 0 && !armed(cont),
      'nor does a tap on an idle row that has just replaced the running one');

    later();
    press(cont);
    clock += 50;
    footer.update(running);
    later();
    footer.update(idle);
    release(cont);
    assert(counts.cont === 0 && !armed(cont),
      'a press that landed before the row did is not a tap on it, however late it arrives');
    passed++;

    // --- 2: tap again to confirm ----------------------------------------
    later();
    tap(cont);
    assert(counts.cont === 0 && armed(cont), 'the first tap on Continue only arms it');
    tap(cont);
    assert(counts.cont === 1 && !armed(cont), 'the second runs it and disarms');

    const dup = btn('.duplicate-to-tab-btn');
    const dupName = dup.getAttribute('aria-label');
    tap(dup);
    assert(counts.dup === 0 && armed(dup), 'Duplicate needs a second tap too');
    assert(dup.getAttribute('aria-label') === dup.dataset.tapConfirm,
      `armed, Duplicate is named by its prompt, got ${JSON.stringify(dup.getAttribute('aria-label'))}`);
    footer.update(idle);
    assert(armed(dup) && dup.getAttribute('aria-label') === dup.dataset.tapConfirm,
      'a redraw at rest leaves the armed button and its name alone');
    tap(dup);
    assert(counts.dup === 1 && dup.getAttribute('aria-label') === dupName,
      'confirmed, it runs and takes its own name back');

    footer.update({ ...idle, politePaused: true });
    later();
    const resume = btn('.footer-resume-btn');
    tap(resume);
    tap(resume);
    assert(counts.resume === 1, `Resume runs on the second tap, ran ${counts.resume}`);

    footer.update(running);
    later();
    const stop = btn('.footer-stop-btn');
    tap(stop);
    assert(counts.stop === 0 && armed(stop), 'the first tap on Stop only arms it');
    tap(stop);
    assert(counts.stop === 1, 'the second stops');
    tap(btn('.footer-pause-btn'));
    assert(counts.pause === 1, 'Pause is undone by pressing it again, so it takes one tap');
    passed++;

    // --- 3: disarming -----------------------------------------------------
    tap(stop);
    assert(armed(stop), 'armed again');
    press(document.body);
    assert(!armed(stop), 'a press anywhere else (a scroll, a tap elsewhere) disarms');
    tap(stop);
    assert(counts.stop === 1 && armed(stop), 'so the next tap arms afresh rather than stopping');
    footer.update(idle);
    assert(!armed(stop), 'the row going away disarms its button');
    passed++;

    // --- 4: everything but a finger acts at once -------------------------
    footer.update(running);
    tap(stop, 'mouse');
    assert(counts.stop === 2, 'a mouse click on a just-shown Stop stops at once');
    stop.click();
    assert(counts.stop === 3, 'so does a keyboard or programmatic click');
    passed++;

    // --- 5: only the status selects the busy item ------------------------
    const row = /** @type {HTMLElement} */ (footer.querySelector('footer-processing'));
    row.click();
    assert(counts.select === 0, 'a press on the row around Pause and Stop selects nothing');
    /** @type {HTMLElement} */ (footer.querySelector('.llm-busy-text')).click();
    assert(counts.select === 1, 'a press on the status selects the busy item');
    passed++;
  } catch (e) {
    failed++;
    errors.push(`footer tap guard: ${msg(e)}`);
  } finally {
    footer.remove();
    document.removeEventListener('duplicate-conversation', onDup);
    document.removeEventListener('select-item-requested', onSelect);
  }

  return { passed, failed, errors };
}
