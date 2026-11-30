//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import PinboardItemType from 'juggler/pinboard-item-type';
// The memory file is the project's, never a worktree's (see
// memory-context-item.js), and a pin has no conversation to scope by: these ops
// run in the project, which is what they mean.
// eslint-disable-next-line no-restricted-imports
import { readFile, writeFile } from 'juggler/ops';
import { translator } from 'juggler/i18n';
import { createElement, injectStylesOnce } from 'juggler/ui';
import { parseMemory } from '../lib/memory-format.js';
import { renderMemoryList } from '../lib/memory-list.js';
import { pinEmpty } from '../lib/pin-empty.js';
import { pathPinController } from '../lib/path-pin.js';
import { createPinRefresh } from '../lib/pin-refresh.js';
import { statePath } from '../lib/project-state.js';

const t = translator('@juggler/core');

injectStylesOnce('memory-pin-styles', `
.memory-pin {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  height: 100%;
}

.memory-pin__error {
  color: var(--danger, var(--text-secondary));
  font-size: var(--font-size-sm);
}
`);

/**
 * Which file this pin reads. `config.path` overrides the project's own memory,
 * mirroring the memory context item's `data.path` and existing for the same
 * reason: a second pin over a different memory file — a global one, say — is
 * then a registration rather than a rewrite. The project's own is
 * `.juggler/MEMORY.md`, or MEMORY.md in its state folder by the absolute path
 * while that is kept outside the project (`lib/project-state.js`), as the
 * memory context item names it.
 * @param {Record<string, unknown>} config - The pin's config.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
 * @returns {string} The path to read.
 */
function memoryPath(config, active) {
  const path = typeof config?.path === 'string' ? config.path.trim() : '';
  return path || statePath(active?.project?.path, active?.project?.stateDir, 'MEMORY.md');
}

/**
 * MemoryPin — the project's durable facts, on the board.
 *
 * This shows the file as it is on disk now, which is the same thing the memory
 * item's properties panel shows and the same thing the next conversation will be
 * seeded with. It is deliberately not what the *current* conversation can see:
 * each conversation freezes its own copy when it starts, so the model's view is
 * older than this one by design, and reproducing that here would be showing the
 * same facts twice to explain a difference the user cannot act on. The file is
 * the thing to curate; this is a view of the file.
 *
 * Nothing tells it when that file changes. The project watcher never adds
 * `.juggler` — it skips dot-directories before they are ever watched — so no
 * `file-change` is emitted for anything inside it, and `services.files.onChange`
 * would wait forever. Instead the pin re-reads when it is mounted, when the
 * active context moves it to another file or another conversation, and when the
 * conversation's context items change — which is what a `remember` or `forget` in
 * this viewer looks like from here. Those changes arrive in bursts and are mostly
 * about something else entirely, so a read waits for the burst to settle and a
 * file that comes back unchanged redraws nothing. `Refresh` covers the rest — a
 * hand edit, or another window's write — and nothing polls.
 *
 * The entries can be deleted in place. Each deletion reads the file again before
 * writing, so it preserves changes made since the card was drawn.
 * @class
 * @augments PinboardItemType
 */
class MemoryPin extends PinboardItemType {
  /** @type {import('juggler/pinboard-item-type').PinboardItemManifest} */
  static MANIFEST = {
    id: 'memory',
    name: 'Memory',
    version: '1.0.0',
    description: 'The project facts the assistant keeps',
    // Last of the starting tabs: the one that changes least often.
    order: 60,
    icon: 'icon-bookmark',
    color: 'var(--pin-colour-memory)',
    defaultPin: true,
  };

  /**
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {true|string} True when there is a project to read memory from.
   */
  canAdd(active) {
    return active?.project?.path ? true : t('No project');
  }

  /**
   * The toolbar is the memory file's path, which the host draws along with the
   * controls that act on it; the tab stays the one word, because a tab strip is
   * no place for a path.
   * @param {Record<string, unknown>} config - The pin's config.
   * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
   * @returns {import('juggler/pinboard-item-type').PinDescription} The tab's word and the file.
   */
  describe(config, active) {
    return { title: t(this.name), path: absoluteMemoryPath(config, active) };
  }

  /**
   * @param {HTMLElement} container - The body to fill.
   * @param {import('juggler/pinboard-item-type').PinContext} pinContext - The pin and its context.
   * @returns {import('juggler/pinboard-item-type').PinController} The controller.
   */
  mount(container, pinContext) {
    let context = pinContext;
    const body = createElement('div', 'memory-pin');
    container.replaceChildren(body);

    /**
     * The read in flight and everything it owes, or null when the pin is idle.
     * One read at a time: a read superseded by the next trigger is a read whose
     * answer is thrown away, and when reads take longer than the gap between
     * triggers — a slow core — every answer is, and the pin never draws.
     * @type {Promise<void>|null}
     */
    let reading = null;

    /** A trigger arrived while a read was out, so one more read is owed after it. */
    let dirty = false;

    /** The file as it was last drawn, so an unchanged file redraws nothing. */
    let drawn = /** @type {string|null} */ (null);

    const readAndDraw = async () => {
      const path = memoryPath(context.pin.config, context.active);
      let content = '';
      try {
        const result = await readFile({ path }, context.signal);
        content = typeof result?.content === 'string' ? result.content : '';
      } catch {
        // No memory file yet is the ordinary case, not a failure: the file is
        // created by the first `remember`. Anything else that stops the read
        // leaves the same empty state, which the next refresh corrects.
        content = '';
      }
      if (context.signal.aborted) return;
      // Read for a path the pin has since moved off: the move marked the pin
      // dirty, so the read owed after this one draws the right file.
      if (path !== memoryPath(context.pin.config, context.active)) return;
      // A `remember` in this conversation is one line added to a file this pin
      // may not even be showing, and most context-item changes are not memory at
      // all. The same bytes on screen are the same entries on screen.
      if (content === drawn) return;
      drawn = content;

      const { entries } = parseMemory(content);
      if (!entries.length) {
        // An empty board is where most people meet memory for the first time, so
        // this says what the feature is rather than what the card would contain.
        body.replaceChildren(pinEmpty(t(
          'Facts the assistant keeps about this project, in {file}. Ask it to remember something — a build command, a convention, a decision you would rather not explain twice — and every conversation after this one starts with it already read.',
          { file: memoryPath({}, context.active) },
        )));
        return;
      }

      body.replaceChildren(renderMemoryList(entries, {
        read: async () => {
          const latest = await readFile({ path }, context.signal);
          return typeof latest?.content === 'string' ? latest.content : '';
        },
        write: async (next) => { await writeFile({ path, content: next, outOfRootApproved: true }); },
        // Redrawn whatever the bytes: a deletion that changed nothing on disk
        // still gets a fresh list, not one left with its control disabled.
        redraw: () => {
          drawn = null;
          return render();
        },
        showError: (message) => {
          body.querySelector('.memory-pin__error')?.remove();
          body.prepend(createElement('div', 'memory-pin__error', message));
        },
        isGone: () => context.signal.aborted,
      }));
    };

    /**
     * Read the file and draw it, or, with a read already out, owe one more after
     * it. Settles once the pin has drawn a read begun after this call.
     * @returns {Promise<void>}
     */
    const render = () => {
      if (reading) {
        dirty = true;
        return reading;
      }
      reading = (async () => {
        try {
          do {
            dirty = false;
            await readAndDraw();
          } while (dirty && !context.signal.aborted);
        } finally {
          reading = null;
        }
      })();
      return reading;
    };

    // Settles a burst of context-item changes into one read: a turn that
    // remembers three things in a row is one file to show, not three. The reads
    // serialise themselves, so the refresh's tokens go unused.
    const refresh = createPinRefresh(() => render());

    const stopWatching = context.services.contextItems.onChange(refresh.schedule);
    void render();

    return pathPinController({
      getContext: () => context,
      setContext: (next) => { context = next; },
      targetOf: (c) => absoluteMemoryPath(c.pin.config, c.active),
      render,
      teardown: () => {
        refresh.cancel();
        stopWatching();
      },
    });
  }
}

/**
 * The memory file's absolute path, for showing and for handing to something
 * outside the app.
 * @param {Record<string, unknown>} config - The pin's config.
 * @param {import('juggler/pinboard-item-type').PinActiveContext} active - The active context.
 * @returns {string} An absolute path, or the relative one when no project is open.
 */
function absoluteMemoryPath(config, active) {
  const path = memoryPath(config, active);
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) return path;
  const root = (active?.project?.path || '').replace(/\/+$/, '');
  return root ? `${root}/${path}` : path;
}

export default MemoryPin;
