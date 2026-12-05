//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Slash-command completions on the composer.
 *
 * Typing `/` at the START of a message activates the shared caret-anchored
 * completion menu (the same one `@` file-mentions use), populated from the
 * registered slash commands. This suite pins:
 *   1. the slash provider triggers only at message start (a bare `/`, `/cl`),
 *      never mid-message and never for an `@` mention,
 *   2. its fetch is filtered by the typed prefix and offers /clear,
 *   3. accepting a command splices `/name ` and, for an argument-less command,
 *      runs it on that same keystroke (submitAfterAccept → menu.onSubmit) so the
 *      popup never asks for a second Enter; a command taking arguments splices
 *      the text and waits for the user to type them,
 *   4. Tab is a completion key: it splices the command and leaves sending to
 *      the user, even for a command Enter would have run outright,
 *   5. the composer wires slash + file-mention providers into one menu, with
 *      slash taking precedence at the message start,
 *   6. the `@` provider and the send-time existence check both ask about the
 *      tree the composer's conversation works in — the one its mentions are
 *      read from — and ask about the project only when it works there.
 *
 * Assertions read SYNCHRONOUS, deterministic state: `handleInput()` selects the
 * active provider and anchor before it kicks off the (debounced) fetch, the
 * provider's `fetch`/`insert` are awaited/called directly, and `accept()` is
 * driven from explicit menu state exactly as the `@`-mention test driver does.
 * The debounced fetch and the layout-dependent popup surface are deliberately
 * NOT exercised here — background-window timer throttling makes them racy, and
 * the provider contract above is what actually matters.
 * @module unit-tests/slash-completion-test
 */

import { initializeRegistries, assert } from '../utilities/test-helpers.js';
import slashCommandHandler from '../../js/services/slash-command-handler.js';
import { slashCommandProvider } from '../../js/components/slash-command-provider.js';
import { extractFileMentionsAsync } from '../../js/components/file-mention-provider.js';
import commandRegistry from '../../js/registries/command-registry.js';
import { registerUiPort, uiPort } from '../../js/services/ui-port.js';
import { registerSettingsOpener } from '../../js/services/settings-launcher.js';
import { menuOrderedCommands, buildCommandRow } from '../../js/services/command-manager-entry.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale, assertPseudoLocalized } from '../utilities/pseudo-locale.js';
import '../../js/components/composer.js';

/**
 * Mount an <composer-box> and bind its listeners synchronously (render() defers
 * setupListeners() to rAF, which never pumps in the hidden test window).
 * @returns {{box: any, textarea: HTMLTextAreaElement, container: HTMLElement}} The mounted composer-box, its textarea and container.
 */
function mountComposer() {
  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:480px;height:600px;';
  const box = document.createElement('composer-box');
  container.appendChild(box); // connectedCallback → render() writes the DOM now
  document.body.appendChild(container);

  /** @type {any} */ (box).setupListeners();
  /** @type {any} */ (box).setupListeners = () => {};

  const textarea = /** @type {HTMLTextAreaElement} */ (box.querySelector('textarea'));
  assert(!!textarea, 'composer-box must render a textarea');
  return { box, textarea, container };
}

/**
 * Run the slash-command completion suite.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts and any error messages.
 */
export async function runTests() {
  await initializeRegistries();
  await slashCommandHandler.init();

  let passed = 0;
  let failed = 0;
  const errors = [];

  // ── Test 1: provider triggers only at message start; fetch filters ────────
  {
    try {
      // detect() is the trigger gate — synchronous and pure.
      const bare = slashCommandProvider.detect('/');
      assert(!!bare && bare.anchorPos === 0 && bare.query === '',
        `"/" must trigger at anchor 0 with empty query, got ${JSON.stringify(bare)}`);

      const partial = slashCommandProvider.detect('/cl');
      assert(!!partial && partial.anchorPos === 0 && partial.query === 'cl',
        `"/cl" must trigger with query "cl", got ${JSON.stringify(partial)}`);

      assert(slashCommandProvider.detect('run /cl') === null,
        'a "/" that is not at the message start must NOT trigger');
      assert(slashCommandProvider.detect('@src/main.go') === null,
        'an @-mention must NOT trigger the slash provider');
      assert(slashCommandProvider.detect('/two words') === null,
        'once a space is typed the command name is settled — no trigger');

      // fetch() is registry-backed; await it directly (no debounce). The list is
      // bracketed by synthetic rows (no `name`) — the pinned settings button and
      // the "New command…" row; real commands are isolated by dropping them all.
      const realNames = (/** @type {any[]} */ items) => items.filter((c) => typeof c.name === 'string').map((c) => c.name);
      const bareItems = await slashCommandProvider.fetch('');
      const all = realNames(bareItems);
      assert(all.includes('clear'), `fetch("") must offer /clear, got ${JSON.stringify(all)}`);

      // A bare "/" leads with one button — the Slash commands settings page,
      // standing in for the /commands row it replaces (one action, one row) —
      // and goes straight on to the commands.
      assert(bareItems[0]?.action === 'commands-settings',
        `fetch("") must lead with the commands-settings row, got ${JSON.stringify(bareItems[0])}`);
      assert(typeof bareItems[1]?.name === 'string',
        `fetch("") must follow it with a real command, got ${JSON.stringify(bareItems[1])}`);
      assert(!all.includes('commands'),
        `fetch("") must drop the plain /commands row, got ${JSON.stringify(all)}`);

      // Typing brings it back: the buttons are a discovery affordance, not
      // permanent rows competing with what the user is filtering for.
      const typed = await slashCommandProvider.fetch('comm');
      assert(typed.every((c) => c.action !== 'commands-settings'),
        'a typed query must NOT pin the commands-settings row');
      assert(realNames(typed).includes('commands'),
        `fetch("comm") must offer /commands itself, got ${JSON.stringify(realNames(typed))}`);

      // Name-prefix matches lead; matches inside a name or description follow.
      const filtered = realNames(await slashCommandProvider.fetch('cl'));
      const leading = filtered.findIndex((n) => !n.startsWith('cl'));
      assert(filtered.length > 0 && filtered.slice(leading === -1 ? filtered.length : leading).every((n) => !n.startsWith('cl')),
        `fetch("cl") must list every cl* command before any other match, got ${JSON.stringify(filtered)}`);
      assert(filtered.includes('clear'), `fetch("cl") must still offer /clear, got ${JSON.stringify(filtered)}`);

      // The pinned "New command…" row is last, carrying the typed query.
      const withRow = await slashCommandProvider.fetch('standup');
      const pinned = withRow[withRow.length - 1];
      assert(pinned && pinned.action === 'new-command' && pinned.query === 'standup',
        `fetch must pin a New command row carrying the query, got ${JSON.stringify(pinned)}`);

      // …but it is suppressed when the query exactly names an existing command —
      // creating a duplicate /clear is impossible, so no dead-end create row.
      const exact = await slashCommandProvider.fetch('clear');
      assert(exact.every((c) => c.action !== 'new-command'),
        `fetch("clear") must not offer a New command row for an existing name, got ${JSON.stringify(exact.map((c) => c.action || c.name))}`);
      assert(realNames(exact).includes('clear'), 'fetch("clear") must still offer /clear itself');

      // insert() splices text only — "/name " with a trailing space, no send.
      assert(slashCommandProvider.insert({ name: 'clear' }) === '/clear ',
        'insert must produce "/clear " (text only)');

      // submitAfterAccept() decides whether accepting the item runs it on the
      // same keystroke. An argument-less command is runnable as-is, so it
      // submits; one declaring an argsHint expects arguments next, so it does
      // not; the synthetic "New command…" row opens a dialog, never submits.
      assert(slashCommandProvider.submitAfterAccept({ name: 'clear' }) === true,
        'an argument-less command must submit on accept');
      assert(slashCommandProvider.submitAfterAccept({ name: 'review', argsHint: '<pr>' }) === false,
        'a command declaring an argsHint must NOT submit on accept');
      assert(slashCommandProvider.submitAfterAccept({ action: 'new-command', query: 'x' }) === false,
        'the New command row must NOT submit on accept');
      assert(slashCommandProvider.submitAfterAccept({ action: 'commands-settings' }) === false,
        'the commands-settings row must NOT submit on accept');

      // Both synthetic rows open the Slash commands settings page: the button on
      // its list, "New command…" on a draft carrying the typed name.
      /** @type {any[]} */
      const opened = [];
      const restoreOpener = registerSettingsOpener((tab, options) => { opened.push({ tab, options }); });
      try {
        assert(slashCommandProvider.insert({ action: 'commands-settings' }) === '',
          'accepting the settings row must clear the typed text');
        assert(slashCommandProvider.insert({ action: 'new-command', query: 'standup' }) === '',
          'accepting the New command row must clear the typed text');
      } finally {
        restoreOpener();
      }
      assert(JSON.stringify(opened) === JSON.stringify([
        { tab: 'commands' },
        { tab: 'commands', options: { newCommand: { name: 'standup' } } },
      ]), `the rows must open the Slash commands page, got ${JSON.stringify(opened)}`);
      passed++;
    } catch (e) {
      failed++;
      errors.push('slash-provider-detect-and-fetch: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // ── Test 2: the composer wires both providers; slash wins at msg start ────
  {
    const { box, textarea, container } = mountComposer();
    try {
      const menu = box._completions;
      assert(!!menu, 'composer-box must construct a CompletionMenu');
      assert(menu._providers.some((/** @type {any} */ p) => p === slashCommandProvider),
        'the menu must include the slash-command provider');
      assert(menu._providers.some((/** @type {any} */ p) => p.id === 'file-mention'),
        'the menu must include the file-mention provider');

      // handleInput() selects the active provider + anchor SYNCHRONOUSLY, before
      // the debounced fetch — so this is deterministic in a throttled window.
      textarea.value = '/cl';
      textarea.selectionStart = textarea.selectionEnd = 3;
      menu.handleInput();
      assert(menu._provider === slashCommandProvider,
        'typing "/cl" at message start must select the slash-command provider');
      assert(menu._anchorPos === 0, 'the slash anchor must be the message start');

      // A "/" mid-message selects no provider and closes the menu.
      textarea.value = 'run /cl';
      textarea.selectionStart = textarea.selectionEnd = 7;
      menu.handleInput();
      assert(!menu.isActive() && menu._provider === null,
        'a "/" mid-message must not activate any completion provider');
      passed++;
    } catch (e) {
      failed++;
      errors.push('composer-box-wires-providers: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      box._completions.close();
      container.remove();
    }
  }

  // ── Test 3: accepting a command splices "/name " and runs it in one step ──
  // Driven from explicit menu state, exactly as the @-mention test driver does
  // (bypasses the debounced fetch + popup surface, which are timer/layout bound).
  // An argument-less command submits on the accepting keystroke (menu.onSubmit),
  // so the popup never demands a second Enter; a command taking arguments splices
  // the text and waits, leaving the caret after "/name " for the user to type.
  {
    const { box, textarea, container } = mountComposer();
    try {
      const menu = box._completions;

      // Spy on the composer submit the menu was wired to fire.
      let submits = 0;
      menu._onSubmit = () => { submits++; };

      // (a) Argument-less command: splices "/clear " AND submits once.
      textarea.value = '/cl';
      textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      menu._provider = slashCommandProvider;
      menu._anchorPos = 0;
      menu._items = [{ name: 'clear', label: 'Clear', description: 'Clear the conversation' }];
      menu._index = 0;
      menu._active = true;

      menu.accept();

      assert(textarea.value === '/clear ',
        `accepting /clear must splice "/clear ", got ${JSON.stringify(textarea.value)}`);
      assert(submits === 1, `accepting an argument-less command must submit once, got ${submits}`);
      assert(!menu.isActive(), 'accepting a command must close the menu');

      // (b) Command taking arguments: splices text, does NOT submit.
      submits = 0;
      textarea.value = '/rev';
      textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      menu._provider = slashCommandProvider;
      menu._anchorPos = 0;
      menu._items = [{ name: 'review', description: 'Review a PR', argsHint: '<pr>' }];
      menu._index = 0;
      menu._active = true;

      menu.accept();

      assert(textarea.value === '/review ',
        `accepting /review must splice "/review ", got ${JSON.stringify(textarea.value)}`);
      assert(submits === 0, `accepting a command with arguments must NOT submit, got ${submits}`);
      passed++;
    } catch (e) {
      failed++;
      errors.push('slash-accept-runs-or-waits: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      box._completions.close();
      container.remove();
    }
  }

  // ── Test 4: Tab completes the command but never sends it ─────────────────
  // Enter on an argument-less command runs it on that keystroke (Test 3a), but
  // Tab is a completion key: it splices "/name " and stops, leaving the send to
  // the user's own Enter. Both Tab paths are pinned — a highlighted row, and the
  // sole-match path through tabComplete().
  {
    const { box, textarea, container } = mountComposer();
    try {
      const menu = box._completions;
      let submits = 0;
      menu._onSubmit = () => { submits++; };

      /** @returns {KeyboardEvent} A Tab keydown the menu can consume. */
      const tabKey = () => new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });

      // (a) Tab on the highlighted argument-less command: completes, no send.
      textarea.value = '/cl';
      textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      menu._provider = slashCommandProvider;
      menu._anchorPos = 0;
      menu._items = [{ name: 'clear', description: 'Clear the conversation' }, { name: 'clone', description: 'Clone it' }];
      menu._index = 0;
      menu._active = true;

      assert(menu.handleKeydown(tabKey()) === true, 'the menu must consume Tab while open');
      assert(textarea.value === '/clear ',
        `Tab must complete to "/clear ", got ${JSON.stringify(textarea.value)}`);
      assert(submits === 0, `Tab must NOT send the command, got ${submits} submit(s)`);

      // (b) Sole match, nothing highlighted: same completion, still no send.
      submits = 0;
      textarea.value = '/cle';
      textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      menu._provider = slashCommandProvider;
      menu._anchorPos = 0;
      menu._items = [{ name: 'clear', description: 'Clear the conversation' }];
      menu._index = -1;
      menu._active = true;

      menu.handleKeydown(tabKey());
      assert(textarea.value === '/clear ',
        `Tab on a sole match must complete to "/clear ", got ${JSON.stringify(textarea.value)}`);
      assert(submits === 0, `Tab on a sole match must NOT send, got ${submits} submit(s)`);
      passed++;
    } catch (e) {
      failed++;
      errors.push('slash-tab-completes-without-sending: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      box._completions.close();
      container.remove();
    }
  }

  // ── Test 5: "@" asks about the conversation's own tree ────────────────────
  // A mention is read from the conversation's working workspace, so the menu
  // that offers it and the check that admits a bare "@word" must ask about that
  // tree. Only the id travels; the server resolves it. Read per fetch, so a
  // binding acquired after the composer was built is followed.
  {
    const { box, container } = mountComposer();
    const realFetch = window.fetch;
    /** @type {string[]} */
    const asked = [];
    window.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
      asked.push(String(url));
      return { ok: true, status: 200, json: async () => ({ results: [], existing: [] }) };
    });
    try {
      const provider = box._completions._providers.find((/** @type {any} */ p) => p.id === 'file-mention');

      await provider.fetch('main');
      assert(asked.length === 1 && !asked[0].includes('workspace='),
        `a composer with no conversation must ask about the project, asked ${JSON.stringify(asked)}`);

      box._messageThread = { conversation: { workingWorkspaceId: 'ws_tree' } };
      asked.length = 0;
      await provider.fetch('main');
      await provider.fetch('./sr');
      assert(asked.length === 2 && asked.every((u) => u.includes('workspace=ws_tree')),
        `both completers must name the conversation's workspace, asked ${JSON.stringify(asked)}`);

      asked.length = 0;
      await extractFileMentionsAsync('look at @Makefile', 'ws_tree');
      assert(asked.length === 1 && asked[0].includes('/completions/exists') && asked[0].includes('workspace=ws_tree'),
        `the bare-word check must ask the workspace, asked ${JSON.stringify(asked)}`);
      passed++;
    } catch (e) {
      failed++;
      errors.push('file-mention-asks-the-conversations-tree: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      window.fetch = realFetch;
      box._messageThread = null;
      box._completions.close();
      container.remove();
    }
  }

  // The send's existence check waits for as long as the link lives, however
  // slow the answer: an answer that comes is used, and only the link dropping
  // ends the wait. A check that gave up on a clock kept "@scope/pkg" mentions of
  // paths that do not exist whenever the server was merely slow.
  {
    const realFetch = window.fetch;
    /** @type {Array<{resolve: (r: any) => void, signal?: AbortSignal}>} */
    const held = [];
    window.fetch = /** @type {any} */ ((/** @type {any} */ _url, /** @type {any} */ init) => new Promise((resolve, reject) => {
      held.push({ resolve, signal: init?.signal });
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }));
    try {
      /** @type {(() => void)|null} */
      let dropLink = null;
      const whenLinkDrops = (/** @type {() => void} */ cb) => { dropLink = cb; return () => { dropLink = null; }; };

      const answered = extractFileMentionsAsync('see @src/main.go and @types/node', '', { whenLinkDrops });
      assert(held.length === 1, `the check must ask the server once, asked ${held.length}`);
      held[0].resolve({ ok: true, status: 200, json: async () => ({ existing: ['src/main.go'] }) });
      const kept = await answered;
      assert(JSON.stringify(kept) === '["src/main.go"]', `an answer must decide which mentions stay, kept ${JSON.stringify(kept)}`);
      assert(dropLink === null, 'the check must stop watching the link once answered');

      held.length = 0;
      let settled = false;
      const dropped = extractFileMentionsAsync('see @src/main.go and @types/node', '', { whenLinkDrops })
        .then((/** @type {string[]} */ v) => { settled = true; return v; });
      assert(held.length === 1 && typeof dropLink === 'function', 'the second check must be asked and watching the link');
      /** @type {() => void} */ (/** @type {unknown} */ (dropLink))();
      const keptOnDrop = await dropped;
      assert(settled, 'the check must end when the link drops');
      assert(held[0].signal?.aborted === true, 'the request must be abandoned when the link drops');
      assert(JSON.stringify(keptOnDrop) === '["src/main.go","types/node"]',
        `a check the link dropped under keeps the slashed candidates, kept ${JSON.stringify(keptOnDrop)}`);
      passed++;
    } catch (e) {
      failed++;
      errors.push('file-mention-check-follows-the-link: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      window.fetch = realFetch;
    }
  }

  // ── Test 6: en-XA — the menus and the handler's own messages ─────────────
  // Every row the `/` menu and the button-opened lists draw, the pinned
  // buttons, the "New command" row, a user command's scope badge, and the three
  // messages the handler itself returns or asks. A built-in command's name and
  // description are its extension's text, so they stand in under the id that
  // owns each command. `/name` glyphs are identifiers, not text.
  {
    /** @type {() => void} */
    let restorePort = () => {};
    try {
      /** @type {Record<string, string[]>} */
      const extensionText = {};
      for (const { id, class: Cmd } of commandRegistry.getAll()) {
        const m = /** @type {any} */ (Cmd).MANIFEST;
        const ext = commandRegistry.getExtensionId(id);
        if (m.userDefined || !ext) continue;
        (extensionText[ext] ??= []).push(...[m.name, m.description].filter(Boolean));
      }
      assert(Object.keys(extensionText).length > 0, 'no built-in command has an owning extension');

      await underPseudoLocale('slash-completion-test', async () => {
        const builtIn = (/** @type {any[]} */ items) => items.filter((c) => !c.userDefined);
        const glyphs = 'li:not(.slash-command-new) > code';

        const menu = document.createElement('ul');
        for (const item of builtIn(await slashCommandProvider.fetch(''))) menu.appendChild(slashCommandProvider.renderItem(item));
        menu.appendChild(slashCommandProvider.renderItem((await slashCommandProvider.fetch('9')).at(-1)));
        assert(!!menu.querySelector('.slash-command-new') && !!menu.querySelector('.slash-command-pinned'),
          'the menu drew no "New command" row or pinned buttons');
        assertPseudoLocalized(menu, { skip: glyphs, atLeast: 6, where: 'slash menu' });

        // A user command's description is the user's own; its badge is ours.
        const user = slashCommandProvider.renderItem({ name: '1', userDefined: true, scope: 'project', description: '2' });
        const badge = user.querySelector('.slash-command-scope-badge')?.textContent ?? '';
        assert(isPseudoLocalized(badge), `the scope badge reads ${JSON.stringify(badge)}`);

        const list = document.createElement('ul');
        for (const cmd of menuOrderedCommands(builtIn(slashCommandHandler.getCommands()))) list.appendChild(buildCommandRow(cmd));
        assertPseudoLocalized(list, { skip: glyphs, atLeast: 3, where: 'button-opened list' });

        /** @type {string[]} */
        const shown = [];
        const unknown = await slashCommandHandler.execute('/q');
        shown.push(String(unknown.message).replace('/q', ''));
        const busy = { conversation: { isTurnActive: () => true, cancelAndSettle: async () => {} } };
        const rejected = await slashCommandHandler.execute('/thread', /** @type {any} */ (busy));
        shown.push(String(rejected.message));
        /** @type {any[]} */
        let asked = [];
        restorePort = registerUiPort({
          ...(uiPort() || /** @type {any} */ ({})),
          confirm: async (/** @type {any[]} */ ...args) => { asked = args; return false; },
        });
        await slashCommandHandler.execute('/clear', /** @type {any} */ (busy));
        assert(asked.length === 3, 'stopping a turn asked nothing');
        shown.push(String(asked[0]).replace('/clear', ''), asked[1], asked[2].confirmText, asked[2].cancelText);
        // The menu's "no matches" row, for each provider the composer wires.
        const { box, container } = mountComposer();
        try {
          const completions = box._completions;
          for (const provider of completions._providers) {
            completions._provider = provider;
            completions._open([]);
            const empty = document.querySelector('.completions-menu .menu-item-empty');
            assert(!!empty, `${provider.id}: no empty row was drawn`);
            shown.push(String(empty?.textContent));
            completions.close();
          }
        } finally {
          container.remove();
        }

        const raw = shown.filter((s) => !isPseudoLocalized(s));
        assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
      }, extensionText);
      passed++;
    } catch (e) {
      failed++;
      errors.push('en-XA: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      restorePort();
    }
  }

  // ── Test 7: en-XA — the completion menu's own text ────────────────────────
  // The listbox's accessible name in every state it opens in (empty, and with
  // a row), and the "no matches" row a provider without an emptyLabel gets.
  // The rows themselves are the provider's.
  try {
    await underPseudoLocale('slash-completion-test', async () => {
      /** @type {string[]} */
      const shown = [];
      const { box, container } = mountComposer();
      const completions = box._completions;
      const realProvider = completions._provider;
      try {
        const bare = { ...slashCommandProvider, id: 'bare', emptyLabel: undefined };
        for (const provider of [...completions._providers, bare]) {
          completions._provider = provider;
          completions._open([]);
          const menu = document.querySelector('.completions-menu');
          assert(!!menu, `${provider.id}: no menu was drawn`);
          shown.push(String(menu?.getAttribute('aria-label')),
            String(menu?.querySelector('.menu-item-empty')?.textContent));
          completions.close();
        }
        completions._provider = slashCommandProvider;
        completions._open([{ name: '1', userDefined: true, scope: 'project', description: '2' }]);
        const menu = document.querySelector('.completions-menu');
        assert(!!menu?.querySelector('.menu-item:not(.menu-item-empty)'), 'no row was drawn');
        shown.push(String(menu?.getAttribute('aria-label')));
        completions.close();
      } finally {
        completions._provider = realProvider;
        container.remove();
      }
      const raw = shown.filter((s) => !isPseudoLocalized(s));
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    });
    passed++;
  } catch (e) {
    failed++;
    errors.push('completion menu en-XA: ' + (e instanceof Error ? e.message : String(e)));
  }

  return { passed, failed, errors };
}
