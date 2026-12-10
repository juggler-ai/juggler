//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The Git pin's five modes, as its places' keys and clicks need to know them.
 * The CSS decides the stack and the split with container queries on the pin
 * (pins/git/styles); what Enter, `c` or a click on a Refs row does depends on
 * it too, so the pin reads its size synchronously (`clientWidth` and
 * `clientHeight`, layout reads that need no paint) and gets the same answer.
 *
 * Height is the exception: the pin is an inline-size container only, and what
 * the stylesheet needs of its height — the chip, the column, and how tall the
 * commit message may grow — is written onto the root (`data-mode`, and
 * {@link markHeight}). A pin that is a height container, sized by the board's
 * scrolling body, stops Chromium (WebView2) wheel-scrolling every list and pane
 * inside it wherever scrollbars take room, as they do on Windows. The modes
 * with the Refs sidebar key off `data-mode` too, so that the column and full,
 * which share it, share one rule.
 *
 * - **chip**, under 5.5rem tall: the head line alone. It is height that makes
 *   one, so a narrow pin in a tall sidebar is a stack, not a chip.
 * - **stack**, under 34rem wide: one pane at a time.
 * - **split**, from 34rem: list and detail side by side.
 * - **column**, from 34rem and at least 36rem tall: the Refs list as a sidebar,
 *   and beside it the list above the detail. The Refs list is worth more than
 *   a second column, which at this width leaves both panes cramped.
 * - **full**, once the room beside the sidebar holds two panes of 24rem — 62rem
 *   with the sidebar as it starts: the Refs list as a sidebar beside list and
 *   detail side by side. It goes by the sidebar's width as dragged, so a wider
 *   sidebar makes a column sooner rather than squeezing the two panes.
 * @module pins/git/layout
 */

import { remPx } from 'juggler/ui';

/** The height, in rem, below which the pin is a chip. */
const CHIP_BELOW_REM = 5.5;
/** The width, in rem, below which the pin is a stack rather than a split. */
const STACK_BELOW_REM = 34;
/**
 * The room, in rem, beside the sidebar from which the pin is full: two panes
 * wide enough to read — a commit list's subject beside its author and date,
 * and a diff with its gutter. History's own floor (18rem and 14rem, in
 * pins/git/styles) only keeps a split from breaking.
 */
const FULL_ROOM_REM = 48;
/** The sidebar's width, in rem, until it is dragged (pins/git/splitter). */
const SIDEBAR_REM = 14;
/** The height, in rem, from which a pin too narrow to be full is a column rather than a split. */
const COLUMN_FROM_REM = 36;
/** The height, in rem, from which a focused commit message opens up. */
const TALL_FROM_REM = 24;

/** @typedef {'chip'|'stack'|'split'|'column'|'full'} PinMode */

/**
 * @param {HTMLElement} pinRoot - The pin's root.
 * @returns {PinMode} The mode its size puts it in; a split while it has no size.
 */
export function measureMode(pinRoot) {
  const rem = remPx();
  const width = pinRoot.clientWidth;
  const height = pinRoot.clientHeight;
  if (width <= 0) return 'split';
  if (height > 0 && height < CHIP_BELOW_REM * rem) return 'chip';
  if (width < STACK_BELOW_REM * rem) return 'stack';
  if (width - sidebarWidth(pinRoot, width, rem) >= FULL_ROOM_REM * rem) return 'full';
  return height >= COLUMN_FROM_REM * rem ? 'column' : 'split';
}

/**
 * How wide the sidebar would be: the width the splitter put on the root,
 * clamped as the stylesheet clamps it (10rem to 40% of the pin).
 * @param {HTMLElement} pinRoot - The pin's root.
 * @param {number} width - The pin's width, in pixels.
 * @param {number} rem - Pixels per rem.
 * @returns {number} Its width, in pixels.
 */
function sidebarWidth(pinRoot, width, rem) {
  const set = parseFloat(pinRoot.style.getPropertyValue('--git-split-sidebar'));
  const wanted = (Number.isFinite(set) ? set : SIDEBAR_REM) * rem;
  return Math.max(10 * rem, Math.min(wanted, 0.4 * width));
}

/**
 * @param {PinMode} mode - A mode.
 * @returns {boolean} Whether it shows the Refs list as a sidebar.
 */
export function hasSidebar(mode) {
  return mode === 'full' || mode === 'column';
}

/**
 * Write what the stylesheet needs of the pin's height onto its root: the
 * height itself as `--git-pin-height`, and `data-tall` from
 * {@link TALL_FROM_REM}. The chip is `data-mode`, which {@link measureMode}
 * gives.
 * @param {HTMLElement} pinRoot - The pin's root.
 */
export function markHeight(pinRoot) {
  const rem = remPx();
  const height = pinRoot.clientHeight;
  const px = `${height}px`;
  if (pinRoot.style.getPropertyValue('--git-pin-height') !== px) pinRoot.style.setProperty('--git-pin-height', px);
  pinRoot.toggleAttribute('data-tall', height >= TALL_FROM_REM * rem);
}
