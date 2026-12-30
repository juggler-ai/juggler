//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * GitHub pin tests — the open issues and pull requests, and the recent
 * workflow runs, of the tree the visible conversation works in, and the
 * hand-off of one to a new conversation.
 *
 * Each case mounts the pin over services of its own: the github tool's answers
 * are canned (`ops.client`), and the workspaces service records the
 * conversations started, so nothing here runs gh or starts a turn. What gh
 * answers, and which arguments it is run with, is asserted in Go
 * (`github_ops_test.go`); what the hand-off says, in `unit:github-handoff`.
 * @module _tests/github-pin-test
 */

import GitHubPin from '../pins/github-pin.js';
import { handoffMessage } from '../lib/handoff.js';
import githubMeta from '../pins/github-pin.meta.js';
import { assert, waitFor } from '../../../js-tests/utilities/test-helpers.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passing tests.
 * @property {number} failed - Number of failing tests.
 * @property {string[]} errors - Collected error messages.
 */

/** A repository as the github tool reports it. */
const ACME = { nameWithOwner: 'acme/widgets', url: 'https://github.com/acme/widgets', target: 'acme/widgets' };

/** A title that would run script if it were ever drawn as markup. */
const MARKUP_TITLE = '<img src=x onerror="window.__githubPinPwned = 1">Crash on save';

/** The open issues every case's tree has. */
const ISSUES = [
  { number: 12, title: MARKUP_TITLE, url: 'https://github.com/acme/widgets/issues/12', author: 'ada', labels: [{ name: 'bug', color: 'd73a4a' }], updatedAt: '2026-12-01T10:00:00Z' },
  { number: 9, title: 'Docs typo', url: 'https://github.com/acme/widgets/issues/9', author: 'bob', labels: [], updatedAt: '2026-11-20T10:00:00Z' },
];

/** The open pull requests every case's tree has. */
const PRS = [
  { number: 7, title: 'Fix the crash', url: 'https://github.com/acme/widgets/pull/7', author: 'ada', labels: [], updatedAt: '2026-12-02T10:00:00Z', branch: 'fix-crash', checks: 'fail' },
];

/** The recent workflow runs every case's tree has: one failed, one passed. */
const RUNS = [
  { number: 50495514768, runNumber: 745, workflow: 'CI', title: 'Added a provider', url: 'https://github.com/acme/widgets/actions/runs/50495514768', labels: [], updatedAt: '2026-12-02T10:00:00Z', branch: 'develop', event: 'push', checks: 'fail' },
  { number: 50495308561, runNumber: 12, workflow: 'Release', title: 'Nightly', url: 'https://github.com/acme/widgets/actions/runs/50495308561', labels: [], updatedAt: '2026-12-01T10:00:00Z', branch: 'main', event: 'schedule', checks: 'pass' },
];

/**
 * @returns {Promise<TestResult>} Results.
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
   * Mount the pin over canned answers.
   * @param {{config?: Record<string, unknown>, followed?: string, problem?: string, repos?: string[], bodies?: Record<number, string>, runs?: any[], viewState?: unknown}} [opts] -
   *   The pin's config, the workspace being followed, a code every list fails
   *   with, the repositories the tree holds, items' bodies by number, the runs
   *   the tree has, and what an earlier mount's saveViewState() gave.
   * @returns {any} The body, what was asked, started and saved, and the levers a case needs.
   */
  function mount({ config = {}, followed = 'ws1', problem = '', repos = [''], bodies = {}, runs = RUNS, viewState = undefined } = {}) {
    const body = document.createElement('div');
    document.body.appendChild(body);
    const abort = new AbortController();
    /** @type {{tool: string, op: string, params: any, workspace: string}[]} */
    const calls = [];
    /** @type {any[]} */
    const started = [];
    /** @type {{config: any, options: any}[]} */
    const saved = [];
    /** @type {Set<() => void>} */
    const workspaceListeners = new Set();
    const state = { followed, deploy: 'pending', cancelled: /** @type {Set<number>} */ (new Set()) };
    /**
     * The runs as GitHub has them now: a cancelled one has finished.
     * @returns {any[]} The runs.
     */
    const runsNow = () => runs.map((r) => (state.cancelled.has(r.number) ? { ...r, checks: 'skipped' } : r));
    const pin = new GitHubPin();
    const controller = /** @type {any} */ (pin.mount(body, /** @type {any} */ ({
      pin: { id: 'pin_github', type: 'github', config: pin.normalizeConfig(config) },
      active: { project: { path: '/p', displayName: 'p' }, conversation: { id: 'c1', title: 'C' }, thread: null },
      signal: abort.signal,
      visibility: { isVisible: () => true, onChange: () => () => {} },
      viewState,
      updateConfig: async (/** @type {any} */ next, /** @type {any} */ options) => { saved.push({ config: next, options }); },
      services: {
        ops: {
          client: async (/** @type {string} */ tool, /** @type {string} */ op, /** @type {any} */ params, /** @type {any} */ options) => {
            calls.push({ tool, op, params: { ...params }, workspace: options?.workspace ?? '' });
            if (op === 'repos') return { repos };
            if (problem) {
              /** @type {any} */
              const err = new Error(`gh says ${problem}`);
              err.code = problem;
              throw err;
            }
            if (op === 'list') return { repo: ACME, items: params.kind === 'prs' ? PRS : params.kind === 'runs' ? runsNow() : ISSUES };
            if (op === 'delete') return { deleted: params.number };
            if (op === 'cancel') {
              state.cancelled.add(params.number);
              return { cancelled: params.number };
            }
            if (params.kind === 'runs') {
              const item = runsNow().find((i) => i.number === params.number);
              return { repo: ACME, item, body: '', state: 'completed', checks: [
                { name: 'unit tests', state: 'fail', url: 'https://github.com/acme/widgets/actions/runs/1/job/61', job: 61 },
                { name: 'lint', state: 'pass', url: 'https://github.com/acme/widgets/actions/runs/1/job/62', job: 62 },
                { name: 'deploy', state: state.deploy, url: 'https://github.com/acme/widgets/actions/runs/1/job/63', job: 63 },
              ] };
            }
            const item = [...ISSUES, ...PRS].find((i) => i.number === params.number);
            return { repo: ACME, item, body: bodies[params.number] ?? `Body of #${params.number}`, state: 'OPEN', checks: [] };
          },
        },
        workspaces: {
          followed: () => state.followed,
          list: () => [{ id: 'ws1', label: 'feature-x', root: '/p/wt', providerId: 'git-worktree', state: 'open', meta: {} }],
          onChange: (/** @type {() => void} */ listener) => {
            workspaceListeners.add(listener);
            return () => workspaceListeners.delete(listener);
          },
          startConversation: async (/** @type {any} */ request) => {
            started.push(request);
            return 'c_new';
          },
        },
      },
    })));
    return {
      body,
      calls,
      started,
      saved,
      pin,
      controller,
      follow(/** @type {string} */ id) {
        state.followed = id;
        for (const listener of [...workspaceListeners]) listener();
      },
      /** Every run's deploy job finishes, on GitHub: the pin learns of it only by reading again. */
      finishDeploy() {
        state.deploy = 'pass';
      },
      teardown() {
        abort.abort();
        if (typeof controller === 'function') controller();
        else controller?.teardown?.();
        body.remove();
      },
    };
  }

  /**
   * The row drawn for an item, once there is one.
   * @param {HTMLElement} body
   * @param {number} number
   * @returns {Promise<HTMLElement>} The row.
   */
  async function rowFor(body, number) {
    const row = await waitFor(() => body.querySelector(`.github-pin__row[data-number="${number}"]`), `the row for #${number}`);
    return /** @type {HTMLElement} */ (row);
  }

  /**
   * Open a row's Ask an agent menu.
   * @param {HTMLElement} body - The pin's body.
   * @param {number} number - The item.
   * @returns {Promise<HTMLElement>} The menu, presented on the page.
   */
  async function askMenu(body, number) {
    const row = await rowFor(body, number);
    const ask = /** @type {HTMLButtonElement|null} */ (row.querySelector('.github-pin__ask'));
    assert(!!ask, `no Ask an agent button on #${number}`);
    ask?.click();
    return /** @type {HTMLElement} */ (await waitFor(() => document.querySelector('.github-ask-menu'), 'the Ask an agent menu'));
  }

  /**
   * The verbs a menu offers, in order.
   * @param {HTMLElement} menu - The menu.
   * @returns {string[]} Their ids.
   */
  const verbsIn = (menu) => [...menu.querySelectorAll('[data-verb]')].map((el) => /** @type {HTMLElement} */ (el).dataset.verb ?? '');

  await test('lists the followed workspace\u2019s open issues, each title drawn as text', async () => {
    const m = mount();
    try {
      const row = await rowFor(m.body, 12);
      const list = m.calls.find((/** @type {any} */ c) => c.op === 'list');
      assert(list?.tool === 'github' && list.params.kind === 'issues' && list.workspace === 'ws1',
        `first list: ${JSON.stringify(m.calls)}`);
      assert(row.querySelector('.github-pin__title')?.textContent === MARKUP_TITLE, `title shown as ${row.querySelector('.github-pin__title')?.textContent}`);
      assert(!m.body.querySelector('img'), 'a title was drawn as markup');
      assert(!!m.body.querySelector('.github-pin__row[data-number="9"]'), 'the second issue is missing');
    } finally {
      m.teardown();
    }
  });

  await test('Investigate starts one conversation in the followed workspace, carrying the reference alone', async () => {
    const m = mount();
    try {
      const menu = await askMenu(m.body, 12);
      assert(JSON.stringify(verbsIn(menu)) === JSON.stringify(['investigate', 'fix']), `an issue offers ${verbsIn(menu)}`);
      /** @type {HTMLElement|null} */ (menu.querySelector('[data-verb="investigate"]'))?.click();
      await waitFor(() => m.started.length > 0, 'a conversation to be started');
      assert(m.started.length === 1, `${m.started.length} conversations started`);
      const request = m.started[0];
      const want = handoffMessage({ kind: 'issues', verb: 'investigate', repo: ACME, item: ISSUES[0] ?? { number: 0, title: '', url: '' } });
      assert(request.workspace === 'ws1', `started in workspace ${JSON.stringify(request.workspace)}`);
      assert(request.message === want, `message:\n${request.message}\nwant:\n${want}`);
      assert(!String(request.message).includes('Crash on save'), 'the title reached the message');
      assert(!document.querySelector('.github-ask-menu'), 'the menu stayed open after a choice');
    } finally {
      m.teardown();
    }
  });

  await test('the menu says where Fix will change files, and closes with the pin', async () => {
    const m = mount({ config: { repo: 'juggler' }, repos: ['', 'juggler'] });
    try {
      const menu = await askMenu(m.body, 12);
      const fix = /** @type {HTMLElement|null} */ (menu.querySelector('[data-verb="fix"]'));
      assert((fix?.textContent ?? '').includes('feature-x/juggler'), `Fix says: ${fix?.textContent}`);
      const investigate = /** @type {HTMLElement|null} */ (menu.querySelector('[data-verb="investigate"]'));
      assert(!(investigate?.textContent ?? '').includes('feature-x'), `Investigate names a place it changes nothing in: ${investigate?.textContent}`);
    } finally {
      m.teardown();
    }
    assert(!document.querySelector('.github-ask-menu'), 'the menu outlived its pin');
  });

  await test('the pull requests tab lists pull requests, with CI offered for a failing one', async () => {
    const m = mount();
    try {
      await rowFor(m.body, 12);
      const tab = /** @type {HTMLElement|null} */ (m.body.querySelector('.github-pin__tab[data-kind="prs"]'));
      assert(!!tab, 'no pull requests tab');
      tab?.click();
      const row = await rowFor(m.body, 7);
      assert(m.calls.some((/** @type {any} */ c) => c.op === 'list' && c.params.kind === 'prs'), `calls: ${JSON.stringify(m.calls)}`);
      assert(!!row.querySelector('.github-pin__checks[data-checks="fail"]'), 'the failing checks are not shown');
      const menu = await askMenu(m.body, 7);
      assert(JSON.stringify(verbsIn(menu)) === JSON.stringify(['review', 'ci']), `a failing pull request offers ${verbsIn(menu)}`);
    } finally {
      m.teardown();
    }
  });

  await test('the Actions tab lists recent runs, each handed to an agent by its id, and each finished job too', async () => {
    const m = mount();
    try {
      await rowFor(m.body, 12);
      const tab = /** @type {HTMLElement|null} */ (m.body.querySelector('.github-pin__tab[data-kind="runs"]'));
      assert(!!tab, 'no Actions tab');
      tab?.click();
      const failedRow = await rowFor(m.body, 50495514768);
      assert(m.calls.some((/** @type {any} */ c) => c.op === 'list' && c.params.kind === 'runs'), `calls: ${JSON.stringify(m.calls)}`);
      assert(failedRow.querySelector('.github-pin__number')?.textContent === '#745', `shown as ${failedRow.querySelector('.github-pin__number')?.textContent}`);
      assert(!!failedRow.querySelector('.github-pin__checks[data-checks="fail"]'), 'the failure is not shown');
      const passedRow = await rowFor(m.body, 50495308561);
      assert(!!passedRow.querySelector('.github-pin__ask'), 'a run that passed offers nothing to ask');
      const passedMenu = await askMenu(m.body, 50495308561);
      assert(JSON.stringify(verbsIn(passedMenu)) === JSON.stringify(['logs']), `a passed run offers ${verbsIn(passedMenu)}`);

      const menu = await askMenu(m.body, 50495514768);
      assert(JSON.stringify(verbsIn(menu)) === JSON.stringify(['ci', 'ci-fix']), `a failed run offers ${verbsIn(menu)}`);
      /** @type {HTMLElement|null} */ (menu.querySelector('[data-verb="ci"]'))?.click();
      await waitFor(() => m.started.length > 0, 'a conversation to be started');
      const want = handoffMessage({ kind: 'runs', verb: 'ci', repo: ACME, item: /** @type {any} */ (RUNS[0]) });
      assert(m.started[0].message === want, `message:\n${m.started[0].message}\nwant:\n${want}`);

      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495514768)).querySelector('.github-pin__toggle'))?.click();
      await waitFor(() => m.body.querySelector('.github-pin__detail[data-number="50495514768"]')?.textContent?.includes('unit tests'), 'the run opened on its jobs');
      assert(m.calls.some((/** @type {any} */ c) => c.op === 'item' && c.params.kind === 'runs' && c.params.number === 50495514768), `calls: ${JSON.stringify(m.calls)}`);
      assert(!m.body.querySelector('.github-pin__body'), 'a run was given a description');

      const detail = /** @type {HTMLElement} */ (m.body.querySelector('.github-pin__detail[data-number="50495514768"]'));
      assert(!detail.querySelector('.github-pin__job-ask[data-job="63"]'), 'a job still running offers to ask an agent');
      const jobAsk = /** @type {HTMLButtonElement|null} */ (detail.querySelector('.github-pin__job-ask[data-job="61"]'));
      assert(!!jobAsk, 'a failed job offers nothing to ask');
      jobAsk?.click();
      const jobMenu = /** @type {HTMLElement} */ (await waitFor(() => document.querySelector('.github-ask-menu'), 'the job\u2019s menu'));
      assert(JSON.stringify(verbsIn(jobMenu)) === JSON.stringify(['ci', 'ci-fix']), `a failed job offers ${verbsIn(jobMenu)}`);
      /** @type {HTMLElement|null} */ (jobMenu.querySelector('[data-verb="ci-fix"]'))?.click();
      await waitFor(() => m.started.length > 1, 'a conversation about the job to be started');
      const job = { job: 61, name: 'unit tests', state: 'fail' };
      const wantJob = handoffMessage({ kind: 'runs', verb: 'ci-fix', repo: ACME, item: /** @type {any} */ (RUNS[0]), job });
      assert(m.started[1].message === wantJob, `job message:\n${m.started[1].message}\nwant:\n${wantJob}`);
      assert(m.started[1].name === 'CI #745 unit tests', `job conversation named ${m.started[1].name}`);
    } finally {
      m.teardown();
    }
  });

  await test('Refresh reads the open run\u2019s jobs again, and forgets those of runs not open', async () => {
    const m = mount({ config: { kind: 'runs', number: 50495514768 } });
    try {
      const detailOf = (/** @type {number} */ n) => m.body.querySelector(`.github-pin__detail[data-number="${n}"]`);
      await waitFor(() => detailOf(50495514768)?.querySelector('.github-pin__checks[data-checks="pending"]'), 'the open run\u2019s deploy job, still running');
      // Another run read, then closed again: what was read of it goes stale too.
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495308561)).querySelector('.github-pin__toggle'))?.click();
      await waitFor(() => detailOf(50495308561)?.querySelector('.github-pin__job-ask'), 'the other run opened on its jobs');
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495308561)).querySelector('.github-pin__toggle'))?.click();
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495514768)).querySelector('.github-pin__toggle'))?.click();
      await waitFor(() => detailOf(50495514768)?.querySelector('.github-pin__job-ask[data-job="61"]'), 'the first run open again');

      m.finishDeploy();
      const itemReads = () => m.calls.filter((/** @type {any} */ c) => c.op === 'item').length;
      const before = itemReads();
      /** @type {HTMLButtonElement|null} */ (m.body.querySelector('.github-pin__refresh'))?.click();
      // Until the new answer lands, the jobs already read stay on screen.
      assert(!!detailOf(50495514768)?.querySelector('.github-pin__check-list'), 'Refresh blanked the open run while reading it again');
      await waitFor(() => detailOf(50495514768)?.querySelector('.github-pin__job-ask[data-job="63"]'),
        () => `the finished deploy job to offer an agent after Refresh; item reads ${before} → ${itemReads()}`);
      assert(!detailOf(50495514768)?.querySelector('.github-pin__checks[data-checks="pending"]'), 'a job still shows as running after Refresh');

      const readsOfOther = () => m.calls.filter((/** @type {any} */ c) => c.op === 'item' && c.params.number === 50495308561).length;
      const otherBefore = readsOfOther();
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495308561)).querySelector('.github-pin__toggle'))?.click();
      await waitFor(() => readsOfOther() > otherBefore, 'the other run to be read again once opened after Refresh');
    } finally {
      m.teardown();
    }
  });

  await test('each state gh can be in is explained, with what to do about it', async () => {
    for (const [code, says] of /** @type {[string, string][]} */ ([['GH_MISSING', 'cli.github.com'], ['GH_UNAUTHENTICATED', 'gh auth login'], ['GH_NO_REPOSITORY', 'GitHub']])) {
      const m = mount({ problem: code });
      try {
        const root = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector(`.github-pin[data-problem="${code}"]`), `the ${code} state`));
        const text = root.textContent ?? '';
        assert(text.includes(says), `${code} says: ${text}`);
        assert(!text.includes(`gh says ${code}`), `${code} is shown as a raw failure: ${text}`);
      } finally {
        m.teardown();
      }
    }
  });

  await test('moving to another workspace reads that tree', async () => {
    const m = mount();
    try {
      await rowFor(m.body, 12);
      m.follow('ws2');
      await waitFor(() => m.calls.some((/** @type {any} */ c) => c.op === 'list' && c.workspace === 'ws2'), () => `a list in ws2; calls: ${JSON.stringify(m.calls)}`);
    } finally {
      m.teardown();
    }
  });

  await test('a pin naming an item opens it', async () => {
    const m = mount({ config: { kind: 'prs', number: 7 } });
    try {
      const detail = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.github-pin__detail[data-number="7"]'), 'the item opened'));
      assert(m.calls.some((/** @type {any} */ c) => c.op === 'item' && c.params.kind === 'prs' && c.params.number === 7), `calls: ${JSON.stringify(m.calls)}`);
      await waitFor(() => (detail.textContent ?? '').includes('Body of #7'), 'the body shown');
    } finally {
      m.teardown();
    }
  });

  await test('a body is drawn as Markdown, its images as links and its script as nothing', async () => {
    const body = [
      'Steps **to** reproduce:',
      '<img width="400" alt="crash dialog" src="https://github.com/user-attachments/assets/abc">',
      '![](https://example.com/shot.png)',
      '<img src=x onerror="window.__githubPinPwned = 1"><script>window.__githubPinPwned = 1</script>',
      '<div id="app">shadow</div>',
      '<details><summary>Logs</summary>',
      '',
      'boom',
      '</details>',
    ].join('\n');
    const m = mount({ config: { kind: 'issues', number: 9 }, bodies: { 9: body } });
    try {
      const drawn = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.github-pin__detail[data-number="9"] .github-pin__body'), 'the body drawn'));
      assert(!!drawn.querySelector('strong'), `Markdown not rendered: ${drawn.innerHTML}`);
      assert(!drawn.querySelector('img, script, [onerror], [id]'), `markup survived: ${drawn.innerHTML}`);
      const images = [...drawn.querySelectorAll('.github-pin__image')];
      assert(images.length === 2, `${images.length} image links: ${drawn.innerHTML}`);
      assert((images[0]?.textContent ?? '').includes('crash dialog'), `first image says ${images[0]?.textContent}`);
      assert(!(drawn.textContent ?? '').includes('<details') && !(drawn.textContent ?? '').includes('<summary'), `details shown as text: ${drawn.textContent}`);
      assert((drawn.textContent ?? '').includes('boom'), 'the folded section is missing');
      assert(!(/** @type {any} */ (window)).__githubPinPwned, 'the body ran script');
    } finally {
      m.teardown();
    }
  });

  await test('every row opens its item on GitHub without being opened first', async () => {
    const m = mount();
    try {
      const row = await rowFor(m.body, 12);
      assert(!!row.querySelector('.github-pin__line .github-pin__open'), 'a closed row has no Open on GitHub button');
    } finally {
      m.teardown();
    }
  });

  await test('a run is deleted only once the user confirms, and leaves the list', async () => {
    const win = /** @type {any} */ (window);
    const realConfirm = win.showConfirm;
    let answer = false;
    let asked = 0;
    win.showConfirm = async () => { asked++; return answer; };
    const m = mount({ config: { kind: 'runs' } });
    try {
      const row = await rowFor(m.body, 50495308561);
      const remove = /** @type {HTMLButtonElement|null} */ (row.querySelector('.github-pin__delete'));
      assert(!!remove && !remove.disabled, 'no delete button on a finished run');
      remove?.click();
      await waitFor(() => asked === 1, 'the confirmation');
      await new Promise((r) => setTimeout(r, 0));
      assert(!m.calls.some((/** @type {any} */ c) => c.op === 'delete'), 'deleted without a yes');
      answer = true;
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495308561)).querySelector('.github-pin__delete'))?.click();
      await waitFor(() => !m.body.querySelector('.github-pin__row[data-number="50495308561"]'), 'the run to leave the list');
      const del = m.calls.filter((/** @type {any} */ c) => c.op === 'delete');
      assert(del.length === 1 && del[0].params.kind === 'runs' && del[0].params.number === 50495308561 && del[0].workspace === 'ws1',
        `deletes: ${JSON.stringify(del)}`);
      assert(!!m.body.querySelector('.github-pin__row[data-number="50495514768"]'), 'the other run went too');
    } finally {
      win.showConfirm = realConfirm;
      m.teardown();
    }
  });

  await test('a run in progress is cancelled only once the user confirms, and is read again', async () => {
    const win = /** @type {any} */ (window);
    const realConfirm = win.showConfirm;
    let answer = false;
    let asked = 0;
    win.showConfirm = async () => { asked++; return answer; };
    const running = { ...RUNS[0], number: 50495600001, runNumber: 746, checks: 'pending' };
    const m = mount({ config: { kind: 'runs' }, runs: [running, ...RUNS] });
    try {
      const finished = await rowFor(m.body, 50495308561);
      assert(!finished.querySelector('.github-pin__cancel'), 'a finished run offers to be cancelled');
      const row = await rowFor(m.body, 50495600001);
      assert(!row.querySelector('.github-pin__delete'), 'a run in progress offers to be deleted');
      const stop = /** @type {HTMLButtonElement|null} */ (row.querySelector('.github-pin__cancel'));
      assert(!!stop && !stop.disabled, 'no cancel button on a run in progress');
      stop?.click();
      await waitFor(() => asked === 1, 'the confirmation');
      await new Promise((r) => setTimeout(r, 0));
      assert(!m.calls.some((/** @type {any} */ c) => c.op === 'cancel'), 'cancelled without a yes');
      answer = true;
      const lists = m.calls.filter((/** @type {any} */ c) => c.op === 'list').length;
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495600001)).querySelector('.github-pin__cancel'))?.click();
      await waitFor(() => m.body.querySelector('.github-pin__row[data-number="50495600001"] .github-pin__delete'),
        () => `the cancelled run to be read again as finished; calls: ${JSON.stringify(m.calls)}`);
      const cancels = m.calls.filter((/** @type {any} */ c) => c.op === 'cancel');
      assert(cancels.length === 1 && cancels[0].params.kind === 'runs' && cancels[0].params.number === 50495600001 && cancels[0].workspace === 'ws1',
        `cancels: ${JSON.stringify(cancels)}`);
      assert(m.calls.filter((/** @type {any} */ c) => c.op === 'list').length > lists, 'the list was not read again');
    } finally {
      win.showConfirm = realConfirm;
      m.teardown();
    }
  });

  await test('switching to another pin and back finds it as it was left, without reading GitHub again', async () => {
    const m = mount();
    /** @type {unknown} */
    let kept;
    try {
      await rowFor(m.body, 12);
      /** @type {HTMLElement|null} */ (m.body.querySelector('.github-pin__tab[data-kind="runs"]'))?.click();
      /** @type {HTMLButtonElement|null} */ ((await rowFor(m.body, 50495514768)).querySelector('.github-pin__toggle'))?.click();
      await waitFor(() => m.body.querySelector('.github-pin__detail[data-number="50495514768"] .github-pin__check-list'), 'the run opened on its jobs');
      const search = /** @type {HTMLInputElement} */ (m.body.querySelector('.github-pin__search'));
      search.value = 'Added';
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await waitFor(() => m.calls.some((/** @type {any} */ c) => c.op === 'list' && c.params.search === 'Added'), 'the search read');
      await waitFor(() => m.body.querySelector('.github-pin')?.getAttribute('aria-busy') === 'false', 'the search answered');
      kept = m.controller.saveViewState();
    } finally {
      m.teardown();
    }
    const back = mount({ viewState: kept });
    try {
      // Drawn as it was in the mount itself: the board puts its scroll back
      // straight after, so a list read later would find it at the top.
      assert(back.body.querySelector('.github-pin__tab[data-kind="runs"]')?.getAttribute('aria-selected') === 'true', 'the tab was not kept');
      assert(/** @type {HTMLInputElement} */ (back.body.querySelector('.github-pin__search')).value === 'Added', 'the search was not kept');
      assert(!!back.body.querySelector('.github-pin__row[data-number="50495514768"]'), 'the runs were not drawn at once');
      assert(!!back.body.querySelector('.github-pin__detail[data-number="50495514768"] .github-pin__check-list'), 'the open run was not drawn at once');
      await new Promise((r) => setTimeout(r, 0));
      assert(!back.calls.some((/** @type {any} */ c) => c.op === 'list' || c.op === 'item'), `GitHub read again: ${JSON.stringify(back.calls)}`);
    } finally {
      back.teardown();
    }
    // Kept for another repository, it is nothing to this one.
    const other = mount({ config: { repo: 'juggler' }, repos: ['', 'juggler'], viewState: kept });
    try {
      assert(other.body.querySelector('.github-pin__tab[data-kind="issues"]')?.getAttribute('aria-selected') === 'true', 'another repository\u2019s tab was restored');
      await waitFor(() => other.calls.some((/** @type {any} */ c) => c.op === 'list' && c.params.kind === 'issues' && c.params.repo === 'juggler'), 'the list read');
    } finally {
      other.teardown();
    }
  });

  await test('a pin set to a repository in the tree reads that one, and its tab says which', async () => {
    const m = mount({ config: { repo: 'juggler' }, repos: ['', 'juggler'] });
    try {
      await rowFor(m.body, 12);
      const lists = m.calls.filter((/** @type {any} */ c) => c.op === 'list');
      assert(lists.length > 0 && lists.every((/** @type {any} */ c) => c.params.repo === 'juggler'), `lists: ${JSON.stringify(lists)}`);
      const title = m.pin.describe(m.pin.normalizeConfig({ repo: 'juggler' }), /** @type {any} */ ({})).title;
      assert(title.includes('juggler'), `tab says ${title}`);
    } finally {
      m.teardown();
    }
  });

  await test('choosing another repository reads it, and keeps the choice on the pin', async () => {
    const m = mount({ repos: ['', 'juggler', 'juggler-studio'] });
    try {
      await rowFor(m.body, 12);
      const picker = /** @type {HTMLSelectElement} */ (await waitFor(() => m.body.querySelector('select.github-pin__repo:not([hidden])'), 'the repository picker'));
      const values = [...picker.options].map((o) => o.value);
      assert(JSON.stringify(values) === JSON.stringify(['', 'juggler', 'juggler-studio']), `picker offers ${JSON.stringify(values)}`);
      picker.value = 'juggler';
      picker.dispatchEvent(new Event('change'));
      await waitFor(() => m.calls.some((/** @type {any} */ c) => c.op === 'list' && c.params.repo === 'juggler'), () => `a list of juggler; calls: ${JSON.stringify(m.calls)}`);
      const last = m.saved.at(-1);
      assert(last?.config?.repo === 'juggler', `saved ${JSON.stringify(m.saved)}`);
      assert(last?.options?.inPlace === true, 'the choice rebuilt the pin rather than being saved in place');
    } finally {
      m.teardown();
    }
  });

  await test('a tree of one repository offers no picker', async () => {
    const m = mount({ repos: [''] });
    try {
      await rowFor(m.body, 12);
      await waitFor(() => m.calls.some((/** @type {any} */ c) => c.op === 'repos'), 'the repositories read');
      assert(!m.body.querySelector('select.github-pin__repo:not([hidden])'), 'a picker of one repository was drawn');
    } finally {
      m.teardown();
    }
  });

  await test('a repository the tree does not hold is explained, with the picker to choose another', async () => {
    const m = mount({ config: { repo: 'gone' }, problem: 'GH_NO_SUCH_REPOSITORY', repos: ['', 'juggler'] });
    try {
      const root = /** @type {HTMLElement} */ (await waitFor(() => m.body.querySelector('.github-pin[data-problem="GH_NO_SUCH_REPOSITORY"]'), 'the missing-repository state'));
      assert((root.textContent ?? '').includes('gone'), `says: ${root.textContent}`);
      await waitFor(() => m.body.querySelector('select.github-pin__repo:not([hidden])'), 'the repository picker');
    } finally {
      m.teardown();
    }
  });

  await test('the board holds one pin per repository', () => {
    const pin = new GitHubPin();
    assert(GitHubPin.MANIFEST.instances === 'multiple', `instances: ${GitHubPin.MANIFEST.instances}`);
    const n = (/** @type {Record<string, unknown>} */ c) => pin.normalizeConfig(c);
    assert(pin.isSameConfig(n({ repo: 'juggler' }), n({ repo: 'juggler', kind: 'prs', number: 3 })), 'two pins of one repository');
    assert(!pin.isSameConfig(n({}), n({ repo: 'juggler' })), 'the root and juggler are the same pin');
    for (const bad of ['../x', '/etc', 'a\nb', '-R', 'a/../b', 7]) {
      assert(!('repo' in n({ repo: bad })), `repo ${JSON.stringify(bad)} was kept`);
    }
  });

  await test('the agent may open the pin on the list, or on one item of a kind it names, and nothing else', () => {
    const normalize = /** @type {(p: Record<string, unknown>) => Record<string, unknown>|null} */ (githubMeta.normalize);
    const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);
    assert(same(normalize({}), {}), `{} → ${JSON.stringify(normalize({}))}`);
    assert(same(normalize({ kind: 'prs' }), { kind: 'prs' }), `prs → ${JSON.stringify(normalize({ kind: 'prs' }))}`);
    assert(same(normalize({ kind: 'issues', number: 12 }), { kind: 'issues', number: 12 }), 'an issue by number was not kept');
    assert(same(normalize({ kind: 'runs', number: 50495514768 }), { kind: 'runs', number: 50495514768 }), 'a run by id was not kept');
    for (const bad of [{ number: 12 }, { kind: 'wikis' }, { kind: 'issues', number: 0 }, { kind: 'issues', number: 1.5 },
      { kind: 'issues', number: '12' }, { kind: 'issues', number: 12, repo: 'evil/x' }]) {
      assert(normalize(bad) === null, `${JSON.stringify(bad)} was accepted as ${JSON.stringify(normalize(bad))}`);
    }
    assert(githubMeta.identity?.({}) === githubMeta.identity?.({ kind: 'prs', number: 7 }), 'two requests named two pins');
    assert(same(normalize({ repository: 'juggler', kind: 'prs' }), { repo: 'juggler', kind: 'prs' }), `repository → ${JSON.stringify(normalize({ repository: 'juggler', kind: 'prs' }))}`);
    for (const bad of ['../x', '/etc', 'a\nb', 3]) {
      assert(normalize({ repository: bad }) === null, `repository ${JSON.stringify(bad)} was accepted`);
    }
    assert(githubMeta.identity?.({ repository: 'juggler' }) !== githubMeta.identity?.({}), 'two repositories named one pin');
    assert(!githubMeta.single, 'the agent is told the type is single');
    const revisit = /** @type {(e: Record<string, unknown>, r: Record<string, unknown>) => Record<string, unknown>|null} */ (githubMeta.revisit);
    assert(same(revisit({}, { kind: 'prs', number: 7 }), { kind: 'prs', number: 7 }), 'an open pin was not moved to the item asked for');
    assert(revisit({ kind: 'prs', number: 7 }, { kind: 'prs', number: 7 }) === null, 'a pin already there was reconfigured');
  });

  return { passed, failed, errors };
}
