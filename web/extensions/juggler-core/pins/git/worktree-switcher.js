//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The worktree switcher the Git pin's branch button opens: every tree of the
 * repository the pin can show — its name, its branch or detached commit, its
 * changes, the conversation working in it, and which one is in view — then
 * Switch branch here…, New worktree… and Follow the conversation's workspace.
 *
 * Picking a tree fixes the pin to it; Follow undoes that. It draws what it is
 * given and is drawn again (`update`) when a fresh worktree read arrives.
 * @module pins/git/worktree-switcher
 */

import { translator } from 'juggler/i18n';
import { createElement } from 'juggler/ui';
import { spinner } from './busy.js';
import { icon } from './icons.js';
import { closePopover, openPopover } from './popover.js';

const t = translator('@juggler/core');

/**
 * @typedef {import('./refs-model.js').TreeView} TreeView
 */

/**
 * @typedef {object} SwitcherHost
 * @property {() => TreeView[]} trees - The trees as last read, annotated.
 * @property {() => boolean} reading - Whether they are being read again: a
 *   spinner beside the title says so, while the last read's stay listed.
 * @property {() => boolean} following - Whether the pin follows the conversation's workspace.
 * @property {(tree: TreeView) => void} view - Fix the pin to this tree.
 * @property {() => void} switchBranch - Show the branches, to check one out here.
 * @property {() => void} newWorktree - Start a new git-worktree workspace.
 * @property {() => void} toggleFollow - Follow, or stop following.
 */

/**
 * A tree's changes: their count, beside a dot the stylesheet draws in the
 * colour of unsaved work; ? when unknown; nothing when clean — a mark only on
 * a tree that wants attention, as the head's count is.
 * @param {TreeView} v - A tree.
 * @returns {HTMLElement} The mark.
 */
function changesMark(v) {
  if (v.tree.dirty === null) return createElement('span', 'git-switcher__mark', '?');
  if (!v.tree.dirty) return createElement('span', 'git-switcher__mark');
  const mark = createElement('span', 'git-switcher__mark git-switcher__mark--dirty', String(v.tree.dirty));
  mark.title = t('Uncommitted changes');
  return mark;
}

/**
 * Open the switcher by its anchor.
 * @param {Element} anchor - The branch button.
 * @param {Element} fallback - Where to hang it if the anchor has gone.
 * @param {SwitcherHost} host - What it shows and does.
 * @returns {{update: () => void}} Redraw it, while it is open.
 */
export function openWorktreeSwitcher(anchor, fallback, host) {
  const surface = createElement('div', 'git-switcher');
  surface.setAttribute('role', 'menu');

  /**
   * @param {string} cls - Its class.
   * @param {string} [act] - Its `data-act`.
   * @returns {HTMLButtonElement} A row button.
   */
  const button = (cls, act) => {
    const b = /** @type {HTMLButtonElement} */ (createElement('button', cls));
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    if (act) b.dataset.act = act;
    return b;
  };

  const draw = () => {
    const title = createElement('div', 'menu-header menu-header-plain caps-label git-switcher__title', t('Worktrees'));
    if (host.reading()) title.append(spinner());
    /** @type {HTMLElement[]} */
    const children = [title];
    for (const v of host.trees()) {
      if (typeof v.viewId !== 'string') continue;
      const b = button('git-switcher__tree');
      b.dataset.path = v.tree.path;
      if (v.tree.current) b.setAttribute('aria-current', 'true');
      const line = createElement('span', 'git-switcher__line');
      line.append(icon(v.tree.main ? 'repo' : 'wt'), createElement('span', 'git-switcher__name text-truncate', v.name), changesMark(v));
      const sub = createElement('span', 'git-switcher__sub text-truncate');
      sub.append(createElement('span', 'git-switcher__head',
        v.tree.branch && !v.tree.detached ? v.tree.branch : t('{sha} detached', { sha: v.tree.head.slice(0, 7) })));
      const conversation = v.conversations[0];
      if (conversation) {
        const conv = createElement('span', 'git-switcher__conv');
        conv.append(icon('chat'), document.createTextNode(conversation.title));
        sub.append(conv);
      }
      b.append(line, sub);
      b.addEventListener('click', () => {
        closePopover();
        host.view(v);
      });
      children.push(b);
    }
    // The commands are set off from the trees by a gap, and Follow, a setting
    // rather than a command, sits in the menu's foot: the stylesheet's, with
    // no rules between them.
    const branch = button('git-switcher__act', 'branch');
    branch.append(icon('branch'), document.createTextNode(t('Switch branch here…')));
    branch.addEventListener('click', () => {
      closePopover();
      host.switchBranch();
    });
    const fresh = button('git-switcher__act', 'new');
    fresh.append(icon('wt'), document.createTextNode(t('New worktree…')));
    fresh.addEventListener('click', () => {
      closePopover();
      host.newWorktree();
    });
    const follow = button('git-switcher__act git-switcher__follow', 'follow');
    follow.setAttribute('role', 'menuitemcheckbox');
    follow.setAttribute('aria-checked', String(host.following()));
    // The tick stands where the other actions' icons stand; a fixed-width
    // gutter keeps the label in line with theirs while it is off.
    const check = createElement('span', 'git-switcher__check');
    if (host.following()) check.append(icon('check'));
    follow.append(check, document.createTextNode(t('Follow the conversation’s workspace')));
    follow.addEventListener('click', () => {
      closePopover();
      host.toggleFollow();
    });
    children.push(branch, fresh, follow);
    surface.replaceChildren(...children);
  };

  draw();
  openPopover(anchor, fallback, surface);
  /** @type {HTMLElement|null} */ (surface.querySelector('[aria-current="true"]') || surface.querySelector('button'))?.focus();
  return {
    // A redraw replaces every row, so focus is carried over to the row that
    // stands where the focused one stood: the same tree, or the same action.
    update: () => {
      if (!surface.isConnected) return;
      const active = document.activeElement;
      const focused = active instanceof HTMLElement && surface.contains(active) ? active : null;
      const path = focused?.dataset.path;
      const act = focused?.dataset.act;
      draw();
      if (!focused) return;
      const again = path !== undefined
        ? [...surface.querySelectorAll('.git-switcher__tree')].find((b) => /** @type {HTMLElement} */ (b).dataset.path === path)
        : act ? surface.querySelector(`[data-act="${act}"]`) : null;
      /** @type {HTMLElement|null} */ (again || surface.querySelector('[aria-current="true"]') || surface.querySelector('button'))?.focus();
    },
  };
}
