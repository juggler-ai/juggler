//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Search pin tests — what a search asks the server for, and where its results
 * lead.
 *
 * Every call the pin makes goes to a scripted `services.ops.client`, so what
 * is asserted is the request: which tree, which files, which page. What grep
 * and the conversations tool do with it is asserted against the real code in
 * `search_listed_test.go` and `conversation_search_test.go`.
 * @module _tests/search-pin-test
 */

import SearchPin from '../pins/search-pin.js';
import {
  filePattern, highlighter, includePattern, revisitSearch, normalizeSearchConfig, draftQuestion, searchTreeId, searchTrees,
} from '../lib/search-model.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';
import { underPseudoLocale, assertPseudoLocalized } from '../../../js-tests/utilities/pseudo-locale.js';
import { isolateFocus } from '../../../js-tests/utilities/isolate-focus.js';

/** juggler-core's English for this pin, standing in for its catalogue. */
const CORE_TEXT = [
  'Files', 'Conversations', 'Search files', 'Search conversations', 'Match case', 'Regular expression',
  'Tree to search', 'All files', 'Uncommitted', 'Changed on branch', 'Edited in “{title}”',
  'Files to include, e.g. *.go', 'Files to include', '{count, plural, one {# match} other {# matches}}',
  '{count, plural, one {# match} other {# matches}} in {files, plural, one {# file} other {# files}}.',
  'Searching…', 'Untitled conversation', 'Project', 'Matches in the project’s files appear here.',
  'Search again', 'More',
];

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passing tests.
 * @property {number} failed - Number of failing tests.
 * @property {string[]} errors - Collected error messages.
 */

/**
 * Services scripted for one mount: each op answered by `answers`, every call
 * and every hand-off recorded.
 * @param {Record<string, (params: any, options: any) => any>} answers - `tool/op` → its answer.
 * @param {{workspaces?: any[], followed?: string}} [table] - The workspace table and the tree in view, when not
 *   the one worktree in view.
 * @returns {any} The services and what they recorded.
 */
function scriptedServices(answers, table = {}) {
  /** @type {{tool: string, op: string, params: any, workspace: string}[]} */
  const calls = [];
  /** @type {any[]} */
  const opened = [];
  /** @type {string[]} */
  const shown = [];
  /** @type {any[]} */
  const revealed = [];
  /** @type {string[]} */
  const drafted = [];
  /** @type {Set<() => void>} */
  const changeListeners = new Set();
  const rows = table.workspaces ?? [{ id: 'ws_wt', label: 'feature', root: '/wt', providerId: 'git-worktree', state: 'ready', meta: {} }];
  return {
    calls,
    opened,
    shown,
    revealed,
    drafted,
    /** Tell the pin the workspace table changed, as a conversation being renamed does. */
    tableChanged: () => { for (const listener of changeListeners) listener(); },
    services: {
      ops: {
        client: async (/** @type {string} */ tool, /** @type {string} */ op, /** @type {any} */ params, /** @type {any} */ options) => {
          calls.push({ tool, op, params, workspace: options?.workspace ?? '' });
          const answer = answers[`${tool}/${op}`];
          if (!answer) throw new Error(`unscripted ${tool}/${op}`);
          return answer(params, options);
        },
      },
      workspaces: {
        list: () => rows,
        followed: () => table.followed ?? 'ws_wt',
        onChange: (/** @type {() => void} */ listener) => {
          changeListeners.add(listener);
          return () => changeListeners.delete(listener);
        },
        showConversation: async (/** @type {string} */ id) => {
          shown.push(id);
          return true;
        },
      },
      contextItems: { reveal: (/** @type {any} */ thread, /** @type {any} */ item) => revealed.push([thread, item]) },
      app: {
        openPin: async (/** @type {string} */ type, /** @type {any} */ config) => {
          opened.push({ type, config });
          return true;
        },
        draft: async (/** @type {string} */ text) => {
          drafted.push(text);
          return { drafted: true };
        },
      },
    },
  };
}

/**
 * Run the Search pin tests.
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test label.
   * @param {() => Promise<void>|void} fn - Test body.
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

  const pin = new SearchPin();
  const active = {
    project: { path: '/proj', displayName: 'proj' },
    conversation: { id: 'conv_a', title: 'Alpha' },
    thread: null,
  };

  /**
   * Mount the pin.
   * @param {Record<string, unknown>} config - Its config.
   * @param {Record<string, (params: any, options: any) => any>} answers - The scripted ops.
   * @param {unknown} [viewState] - A previous mount's view state.
   * @param {{workspaces?: any[], followed?: string}} [table] - The workspace table, when not the one worktree.
   * @returns {any} The body, controller, recordings and the configs written.
   */
  function mount(config, answers, viewState = undefined, table = {}) {
    const script = scriptedServices(answers, table);
    const body = document.createElement('div');
    body.style.height = '30rem';
    document.body.appendChild(body);
    const abort = new AbortController();
    /** @type {any[]} */
    const written = [];
    const context = {
      pin: { id: 'pin_search', type: 'search', config: pin.normalizeConfig(config) },
      active,
      services: script.services,
      signal: abort.signal,
      visibility: { isVisible: () => true, onChange: () => () => {} },
      updateConfig: async (/** @type {any} */ next) => { written.push(next); },
      actionsChanged: () => {},
      viewState,
    };
    const controller = /** @type {any} */ (pin.mount(body, /** @type {any} */ (context)));
    return {
      ...script,
      body,
      controller,
      context,
      written,
      done: () => {
        controller.teardown();
        abort.abort();
        body.remove();
      },
    };
  }

  const grepOf = (/** @type {any} */ m) => m.calls.filter((/** @type {any} */ c) => c.tool === 'grep');

  await test('the trees offered are the project and the workspaces with a folder of their own that is there', () => {
    const rows = [
      { id: 'ws_group', label: 'ideas', root: '/proj/', state: 'ready', available: true },
      { id: 'ws_gone', label: 'deleted', root: '/gone', state: 'ready', available: false },
      { id: 'ws_new', label: 'making', root: '/new', state: 'provisioning', available: true },
      { id: 'ws_shut', label: 'shut', root: '/shut', state: 'closed', available: true },
      { id: 'ws_wt', label: 'feature', root: '/wt', state: 'ready', available: true },
      { id: 'ws_wt2', label: 'feature again', root: '/wt/', state: 'ready', available: true },
    ];
    const ids = searchTrees({ label: 'proj', root: '/proj' }, rows).map((tree) => tree.id);
    assert(JSON.stringify(ids) === JSON.stringify(['', 'ws_wt']), `trees = ${JSON.stringify(ids)}`);
    assert(searchTreeId('ws_group', '/proj', rows) === '', 'a search begun in a group was not of the project');
    assert(searchTreeId('ws_wt', '/proj', rows) === 'ws_wt', 'a search begun in a worktree left it');
  });

  await test('a pin first shown takes the tree and conversation in front of the user, and searches nothing yet', async () => {
    const m = mount({}, {});
    try {
      const seeded = m.written.find((/** @type {any} */ c) => c.root !== undefined);
      assert(seeded?.root === 'ws_wt' && seeded.conv === 'conv_a' && seeded.convTitle === 'Alpha',
        `seeded config = ${JSON.stringify(m.written)}`);
      assert(m.calls.length === 0, `an empty query asked ${JSON.stringify(m.calls)}`);
    } finally {
      m.done();
    }
  });

  await test('an uncommitted search greps the changed files alone, in the tree it was begun in, with the query literal', async () => {
    const m = mount({ query: 'a.b', root: 'ws_wt', scope: 'uncommitted' }, {
      'git/review': () => ({
        repos: [
          { path: '', files: [{ path: 'a.go', index: '.', worktree: 'M' }, { path: 'gone.go', index: '.', worktree: 'D' }] },
          { path: 'sub', files: [{ path: 'b.go', index: 'A', worktree: '.' }] },
        ],
      }),
      'grep/grep': () => ({ matches: [{ file: 'a.go', line: '3', content: 'x := a.b' }] }),
    });
    try {
      await waitFor(() => grepOf(m).length === 1, 'the grep');
      const review = m.calls.find((/** @type {any} */ c) => c.tool === 'git');
      assert(review?.params.scope === '@uncommitted' && review.workspace === 'ws_wt', `review = ${JSON.stringify(review)}`);
      const [grep] = grepOf(m);
      assert(grep.workspace === 'ws_wt', `grep ran in ${JSON.stringify(grep.workspace)}`);
      assert(JSON.stringify(grep.params.paths) === JSON.stringify(['a.go', 'sub/b.go']), `paths = ${JSON.stringify(grep.params.paths)}`);
      assert(grep.params.pattern === 'a\\.b' && grep.params.ignoreCase === true, `params = ${JSON.stringify(grep.params)}`);
      await waitFor(() => m.body.querySelector('.search-pin__row'), 'the match row');
    } finally {
      m.done();
    }
  });

  await test('a scope with no files searches none of them, not every file', async () => {
    const m = mount({ query: 'needle', root: '', scope: 'branch' }, {
      'git/review': () => ({ complete: true, repos: [{ path: '', files: [] }] }),
      'grep/grep': () => ({ matches: [] }),
    });
    try {
      await waitFor(() => grepOf(m).length === 1, 'the grep');
      const [grep] = grepOf(m);
      assert(Array.isArray(grep.params.paths) && grep.params.paths.length === 0, `paths = ${JSON.stringify(grep.params.paths)}`);
      assert(grep.workspace === '', `the project's search ran in ${JSON.stringify(grep.workspace)}`);
    } finally {
      m.done();
    }
  });

  await test('a conversation\u2019s edits are asked of the conversations tool, for the conversation the search names', async () => {
    const m = mount({ query: 'needle', root: 'ws_wt', scope: 'edits', conv: 'conv_z', convTitle: 'Zed' }, {
      'conversations/edited': () => ({ files: ['pkg/a.go'] }),
      'grep/grep': () => ({ matches: [] }),
    });
    try {
      await waitFor(() => grepOf(m).length === 1, 'the grep');
      const edited = m.calls.find((/** @type {any} */ c) => c.op === 'edited');
      assert(edited?.params.conv === 'conv_z' && edited.workspace === 'ws_wt', `edited = ${JSON.stringify(edited)}`);
      assert(JSON.stringify(grepOf(m)[0].params.paths) === JSON.stringify(['pkg/a.go']), `paths = ${JSON.stringify(grepOf(m)[0].params.paths)}`);
    } finally {
      m.done();
    }
  });

  await test('a match opens its file at its line, under the tree searched', async () => {
    const m = mount({ query: 'needle', root: 'ws_wt' }, {
      'grep/grep': () => ({ matches: [{ file: 'pkg/a.go', line: '12', content: 'needle here' }] }),
    });
    try {
      const row = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.search-pin__row'), 'the match row'));
      row.click();
      await waitFor(() => m.opened.length === 1, 'the file to open');
      assert(m.opened[0].type === 'file' && m.opened[0].config.path === '/wt/pkg/a.go' && m.opened[0].config.line === 12,
        `opened ${JSON.stringify(m.opened)}`);
    } finally {
      m.done();
    }
  });

  await test('conversation pages are read in turn, and a hit opens its conversation at the item', async () => {
    const m = mount({ mode: 'conversations', query: 'needle' }, {
      'conversations/search': (params) => (params.cursor === ''
        ? { conversations: [{ conv: 'conv_b', title: 'Beta', count: 1, hits: [{ item: 'i_1', kind: 'user', before: 'a ', match: 'needle', after: ' b' }] }], next: 'k1', scanned: 20, total: 21 }
        : { conversations: [], next: '', scanned: 21, total: 21 }),
    });
    try {
      await waitFor(() => m.calls.length === 2, 'both pages');
      assert(m.calls[1].params.cursor === 'k1', `second page asked ${JSON.stringify(m.calls[1].params)}`);
      assert(m.calls[0].params.conv === '', `an all-conversations search named ${JSON.stringify(m.calls[0].params.conv)}`);
      const hit = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.search-pin__row'), 'the hit row'));
      hit.click();
      await waitFor(() => m.revealed.length === 1, 'the reveal');
      assert(m.shown[0] === 'conv_b' && m.revealed[0][0] === null && m.revealed[0][1] === 'i_1',
        `shown ${JSON.stringify(m.shown)}, revealed ${JSON.stringify(m.revealed)}`);
    } finally {
      m.done();
    }
  });

  await test('results come back from the view state without a search, and moving conversations searches nothing', async () => {
    const answers = { 'grep/grep': () => ({ matches: [{ file: 'a.go', line: '1', content: 'needle' }] }) };
    const first = mount({ query: 'needle', root: '' }, answers);
    let kept;
    try {
      await waitFor(() => first.body.querySelector('.search-pin__row'), 'the first search');
      kept = first.controller.saveViewState();
    } finally {
      first.done();
    }
    const second = mount({ query: 'needle', root: '' }, answers, kept);
    try {
      assert(second.body.querySelector('.search-pin__row'), 'the kept results were not drawn');
      second.controller.update({ ...second.context, active: { ...active, conversation: { id: 'conv_other', title: 'Other' } } });
      assert(grepOf(second).length === 0, `searched again: ${JSON.stringify(second.calls)}`);
    } finally {
      second.done();
    }
  });

  await test('a search begun again takes its tree, conversation and query, and nothing else', () => {
    const existing = normalizeSearchConfig({ mode: 'conversations', query: 'old', root: 'ws_a', conv: 'c1', convTitle: 'One', regex: true });
    const next = revisitSearch(existing, { root: '', conv: 'c2', convTitle: 'Two', query: 'new' });
    assert(next?.root === '' && next.conv === 'c2' && next.convTitle === 'Two' && next.query === 'new'
      && next.mode === 'conversations' && next.regex === true, `revisited = ${JSON.stringify(next)}`);
    const kept = revisitSearch(existing, { root: 'ws_a', conv: 'c1', convTitle: 'One' });
    assert(kept === null, `a request that changes nothing gave ${JSON.stringify(kept)}`);
    const noSelection = revisitSearch(existing, { root: 'ws_a', conv: 'c1', convTitle: 'One', query: '  ' });
    assert(noSelection === null, `a blank query replaced the search: ${JSON.stringify(noSelection)}`);
  });

  await test('a literal query is escaped for grep and marked where it matches; a regex is sent as it is', () => {
    assert(filePattern({ query: 'f(x) [1]+$' }) === 'f\\(x\\) \\[1\\]\\+\\$', `literal = ${filePattern({ query: 'f(x) [1]+$' })}`);
    assert(filePattern({ query: 'a.+b', regex: true }) === 'a.+b', 'a regex was changed');
    const marks = highlighter({ query: 'Needle' })('a needle and a NEEDLE');
    assert(JSON.stringify(marks) === JSON.stringify([{ start: 2, end: 8 }, { start: 15, end: 21 }]), `marks = ${JSON.stringify(marks)}`);
    assert(highlighter({ query: '(?P<x>a)', regex: true })('a').length === 0, 'an RE2-only regex marked something');
    const draft = draftQuestion('Found:', Array.from({ length: 102 }, (_, i) => ({ file: 'a.go', line: i + 1, content: ' x ' })), (n) => `${n} more`);
    assert(draft.startsWith('Found:\n\n- `a.go:1` x\n') && draft.includes('\n2 more\n'), `draft = ${JSON.stringify(draft.slice(0, 80))}…`);
  });

  const statusOf = (/** @type {any} */ m) => m.body.querySelector('.search-pin__status-text')?.textContent || '';

  await test('a scoped search says when git could not list every change, and searches nothing it could not compare', async () => {
    const partial = mount({ query: 'needle', root: '', scope: 'uncommitted' }, {
      'git/review': () => ({
        complete: false, warnings: ['the project repository: more changes than could be read in one pass'],
        repos: [{ path: '', files: [{ path: 'a.go', index: '.', worktree: 'M' }] }],
      }),
      'grep/grep': () => ({ matches: [{ file: 'a.go', line: '1', content: 'needle' }] }),
    });
    try {
      await waitFor(() => partial.body.querySelector('.search-pin__row'), 'the partial results');
      assert(statusOf(partial).includes('more changes than could be read'), `status = ${JSON.stringify(statusOf(partial))}`);
    } finally {
      partial.done();
    }
    for (const [what, review, said] of /** @type {const} */ ([
      ['no git', { complete: false, gitMissing: { key: 'Install git to compare changes.' }, repos: [{ path: '', files: [] }] }, 'Install git'],
      ['no repository', { complete: true, repos: [] }, 'No git repository.'],
    ])) {
      const m = mount({ query: 'needle', root: '', scope: 'uncommitted' }, { 'git/review': () => review, 'grep/grep': () => ({ matches: [] }) });
      try {
        await waitFor(() => statusOf(m).includes(said), `${what}: the reason`);
        assert(grepOf(m).length === 0, `${what}: grepped ${JSON.stringify(grepOf(m))}`);
      } finally {
        m.done();
      }
    }
  });

  await test('a search of a workspace that has gone keeps the tree picker, to choose another', () => {
    const m = mount({ query: '', root: 'ws_gone' }, {}, undefined, { workspaces: [], followed: '' });
    try {
      const select = /** @type {HTMLSelectElement} */ (m.body.querySelector('.search-pin__root'));
      assert(!select.hidden && select.options.length === 2 && select.value === 'ws_gone',
        `picker hidden=${select.hidden}, options=${[...select.options].map((o) => o.value)}`);
    } finally {
      m.done();
    }
  });

  await test('the workspace table changing leaves focus where the user is typing or choosing', () => {
    const m = mount({ query: '' }, {});
    try {
      const include = /** @type {HTMLInputElement} */ (m.body.querySelector('.search-pin__include'));
      include.focus();
      m.tableChanged();
      assert(document.activeElement === include, `focus moved to ${document.activeElement?.className}`);
      const chip = /** @type {HTMLButtonElement} */ (m.body.querySelector('.search-pin__chip'));
      chip.focus();
      m.tableChanged();
      assert(document.activeElement === chip, `focus moved from the chip to ${document.activeElement?.className}`);
    } finally {
      m.done();
    }
  });

  await test('a page of conversations landing keeps the focused hit, and one read again replaces its first reading', async () => {
    /** @type {(page: any) => void} */
    let secondPage = () => {};
    const m = mount({ mode: 'conversations', query: 'needle' }, {
      'conversations/search': (params) => (params.cursor === ''
        ? { conversations: [{ conv: 'conv_b', title: 'Beta', count: 1, hits: [{ item: 'i_1', kind: 'user', match: 'needle' }] }], next: 'k1', scanned: 20, total: 40 }
        : new Promise((resolve) => { secondPage = resolve; })),
    });
    // Focus is lane-local: a sibling lane's focus() takes this frame's real
    // focus to <body> mid-case, and the list keeps a row by what
    // document.activeElement says (isolate-focus.js).
    const focus = isolateFocus();
    try {
      const hit = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.search-pin__row'), 'the first page'));
      await waitFor(() => m.calls.length === 2, 'the second page asked for');
      hit.focus();
      focus.steal();
      secondPage({
        conversations: [
          { conv: 'conv_c', title: 'Gamma', count: 1, hits: [{ item: 'i_2', kind: 'user', match: 'needle' }] },
          { conv: 'conv_b', title: 'Beta', count: 2, hits: [{ item: 'i_1', kind: 'user', match: 'needle' }, { item: 'i_3', kind: 'user', match: 'needle' }] },
        ],
        next: '', scanned: 40, total: 40,
      });
      await waitFor(() => m.body.querySelectorAll('.search-pin__header').length === 2, 'the second page drawn');
      assert(document.activeElement === hit && hit.isConnected, `focus moved to ${document.activeElement?.className}`);
      const titles = [...m.body.querySelectorAll('.search-pin__header .search-pin__label')].map((el) => el.textContent);
      assert(JSON.stringify(titles) === JSON.stringify(['Beta', 'Gamma']), `conversations = ${JSON.stringify(titles)}`);
      assert(m.body.querySelectorAll('.search-pin__row').length === 3, 'Beta was not replaced by its second reading');
    } finally {
      focus.restore();
      m.done();
    }
  });

  await test('a search that failed is not kept as its answer: shown again, it searches again', async () => {
    let failing = true;
    const answers = {
      'grep/grep': () => {
        if (failing) throw new Error('the tree is not ready');
        return { matches: [{ file: 'a.go', line: '1', content: 'needle' }] };
      },
    };
    const first = mount({ query: 'needle', root: '' }, answers);
    let kept;
    try {
      await waitFor(() => statusOf(first).includes('not ready'), 'the error');
      kept = first.controller.saveViewState();
    } finally {
      first.done();
    }
    failing = false;
    const second = mount({ query: 'needle', root: '' }, answers, kept);
    try {
      await waitFor(() => second.body.querySelector('.search-pin__row'), 'the search made again');
    } finally {
      second.done();
    }
  });

  await test('files to include may be a list, and a bare name is a file or folder of that name anywhere', async () => {
    const cases = /** @type {[string, string|null][]} */ ([
      ['*.go', '*.go'],
      ['!vendor/**', '!vendor/**'],
      ['*.go, *.ts', '{**/*.go,**/*.ts}'],
      ['src', '{**/src,**/src/**}'],
      ['./src/lib/', '{src/lib,src/lib/**}'],
      ['*.{go,ts}, Makefile', '{**/*.{go,ts},**/Makefile,**/Makefile/**}'],
      ['!*.md, !docs', '!{**/*.md,**/docs,**/docs/**}'],
      ['*.go, !vendor/**', null],
      [' , ', ''],
    ]);
    for (const [typed, want] of cases) {
      const got = includePattern(typed);
      assert(got === want, `${JSON.stringify(typed)} gave ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
    const m = mount({ query: 'needle', root: '', include: '*.go, *.ts' }, { 'grep/grep': () => ({ matches: [] }) });
    try {
      await waitFor(() => grepOf(m).length === 1, 'the grep');
      assert(grepOf(m)[0].params.include === '{**/*.go,**/*.ts}', `include sent = ${JSON.stringify(grepOf(m)[0].params.include)}`);
    } finally {
      m.done();
    }
    const mixed = mount({ query: 'needle', root: '', include: '*.go, !vendor/**' }, { 'grep/grep': () => ({ matches: [] }) });
    try {
      await waitFor(() => mixed.body.querySelector('.search-pin__status[data-error]'), 'the refusal');
      assert(grepOf(mixed).length === 0, 'a mixed list was searched');
    } finally {
      mixed.done();
    }
  });

  await test('matches drafted for a conversation in another tree are named by their full paths', async () => {
    for (const [followed, want] of [['ws_wt', '@pkg/a.go '], ['', '@/wt/pkg/a.go ']]) {
      const m = mount({ query: 'needle', root: 'ws_wt' }, {
        'grep/grep': () => ({ matches: [{ file: 'pkg/a.go', line: '1', content: 'needle' }] }),
      }, undefined, { followed });
      try {
        await waitFor(() => m.body.querySelector('.search-pin__row'), 'the results');
        /** @type {HTMLElement} */ (m.body.querySelector('.search-pin__action[aria-haspopup="menu"]')).click();
        const item = /** @type {HTMLElement} */ (await waitFor(() => [...document.querySelectorAll('.juggler-context-menu .menu-item')]
          .find((el) => el.textContent === 'Mention matched files in the message box'), 'the menu'));
        item.click();
        await waitFor(() => m.drafted.length === 1, 'the draft');
        assert(m.drafted[0] === want, `in view ${JSON.stringify(followed)}: drafted ${JSON.stringify(m.drafted[0])}, want ${JSON.stringify(want)}`);
      } finally {
        m.done();
      }
    }
  });

  await test('everything the pin says is translated', async () => {
    await underPseudoLocale('search-pin-test', async () => {
      // A title with no letters, since a chip quotes it inside its own words.
      const m = mount({ query: 'needle', root: 'ws_wt', conv: 'conv_a', convTitle: '42' }, {
        'grep/grep': () => ({ matches: [{ file: 'a.go', line: '1', content: 'needle' }] }),
      });
      try {
        await waitFor(() => m.body.querySelector('.search-pin__row'), 'the results');
        // Rows are the files' own paths and lines; the toggles' faces are the
        // glyphs every editor draws (their names are checked in the head).
        assertPseudoLocalized(m.body, { skip: '.search-pin__header, .search-pin__row, .search-pin__toggle, option', atLeast: 8, where: 'files' });
      } finally {
        m.done();
      }
    }, { '@juggler/core': CORE_TEXT });
  });

  return { passed, failed, errors };
}
