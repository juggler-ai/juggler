//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * batch_read and batch_grep treat a path outside the project the way read and
 * search do: the call needs approval (silent under an approve-everything
 * strategy), offers to grant the folder, and once approved tells the backend so
 * with `outOfRootApproved`. Without that flag the backend refuses the path with
 * advice to grant a folder that a strategy hiding the permission controls gives
 * the user no way to grant.
 * @module unit-tests/batch-approval-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import BatchContextItem from '../context-items/batch-context-item.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * A batch item rooted at /proj, with /granted already granted, whose ops record
 * the params each call reaches the backend with.
 * @returns {{item: BatchContextItem, calls: Array<{op: string, params: any}>}} The item and its call log
 */
function makeItem() {
  /** @type {Array<{op: string, params: any}>} */
  const calls = [];
  const item = new BatchContextItem({
    id: 'test-batch',
    session: /** @type {any} */ ({ projectPath: '/proj', home: '/home/u', platform: 'darwin' }),
    conversation: /** @type {any} */ ({}),
    messageThread: /** @type {any} */ ({
      getReadablePaths: () => ['/proj', '/granted'],
      getAllowedPaths: () => ['/proj', '/granted'],
      getExplicitAllowedPaths: () => ['/granted']
    })
  });
  /** @type {any} */ (item)._ops = {
    readFile: async (/** @type {any} */ params) => { calls.push({ op: 'readFile', params }); return { content: 'x' }; },
    grep: async (/** @type {any} */ params) => { calls.push({ op: 'grep', params }); return { matches: [] }; }
  };
  return { item, calls };
}

/**
 * @param {object} _ctx
 * @returns {Promise<TestResult>} Aggregated test results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => (void | Promise<void>)} fn
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  await run('batch tools are approval-gated', () => {
    assert(BatchContextItem.MANIFEST.requiresApproval === true, 'MANIFEST.requiresApproval should be true');
  });

  await run('reads inside the project or a grant are permitted', () => {
    const { item } = makeItem();
    assert(item.isPermitted({ files: [{ file_path: '/proj/a.js' }, { file_path: 'src/b.js' }, { file_path: '/granted/c.md' }] }),
      'in-root batch_read should be permitted');
  });

  await run('one read outside the roots makes the batch need approval', () => {
    const { item } = makeItem();
    assert(!item.isPermitted({ files: [{ file_path: '/proj/a.js' }, { file_path: '/home/u/.config/x/SKILL.md' }] }),
      'out-of-root batch_read should not be permitted');
  });

  await run('a double-encoded files array is judged too', () => {
    const { item } = makeItem();
    assert(!item.isPermitted({ files: JSON.stringify([{ file_path: '/elsewhere/a' }]) }),
      'stringified out-of-root files should not be permitted');
  });

  await run('searches with no path, a glob path, or an in-root path are permitted', () => {
    const { item } = makeItem();
    assert(item.isPermitted({ searches: [{ pattern: 'a' }, { pattern: 'b', path: '**/*.js' }, { pattern: 'c', path: '/proj/src' }] }),
      'in-root batch_grep should be permitted');
  });

  await run('a search outside the roots makes the batch need approval', () => {
    const { item } = makeItem();
    assert(!item.isPermitted({ searches: [{ pattern: 'a', path: '/elsewhere' }] }),
      'out-of-root batch_grep should not be permitted');
  });

  await run('the approval offers to grant every out-of-root folder', () => {
    const { item } = makeItem();
    const suggestions = item.getApprovalSuggestions({ files: [
      { file_path: '/proj/a.js' },
      { file_path: '/home/u/.config/s/SKILL.md' },
      { file_path: '/home/u/.config/s/REPORT.md' },
      { file_path: '/srv/data/x.txt' }
    ] });
    assert(suggestions.length === 1, `want one suggestion, got ${JSON.stringify(suggestions)}`);
    const paths = suggestions[0]?.allowedPaths || [];
    assert(JSON.stringify(paths) === JSON.stringify(['/home/u/.config/s', '/srv/data']),
      `want both folders once each, got ${JSON.stringify(paths)}`);
  });

  await run('an in-root batch offers no grant', () => {
    const { item } = makeItem();
    assert(item.getApprovalSuggestions({ files: [{ file_path: '/proj/a.js' }] }).length === 0, 'want no suggestion');
  });

  await run('an executed out-of-root read carries outOfRootApproved; an in-root one does not', async () => {
    const { item, calls } = makeItem();
    const v = await item.validate({ files: [{ file_path: '/proj/a.js' }, { file_path: '/elsewhere/b.md' }] });
    assert(v.valid, 'validate should pass');
    await item.execute(/** @type {any} */ (v).params);
    const byPath = Object.fromEntries(calls.map(c => [c.params.path, c.params]));
    assert(byPath['/elsewhere/b.md']?.outOfRootApproved === true, `out-of-root read: ${JSON.stringify(byPath['/elsewhere/b.md'])}`);
    assert(!('outOfRootApproved' in byPath['/proj/a.js']), `in-root read: ${JSON.stringify(byPath['/proj/a.js'])}`);
  });

  await run('an executed out-of-root search carries outOfRootApproved; a glob path does not', async () => {
    const { item, calls } = makeItem();
    const v = await item.validate({ searches: [{ pattern: 'a', path: '/elsewhere' }, { pattern: 'b', path: '**/*.go' }] });
    await item.execute(/** @type {any} */ (v).params);
    const byPath = Object.fromEntries(calls.map(c => [c.params.path, c.params]));
    assert(byPath['/elsewhere']?.outOfRootApproved === true, `out-of-root search: ${JSON.stringify(byPath['/elsewhere'])}`);
    assert(!('outOfRootApproved' in byPath['**/*.go']), `glob search: ${JSON.stringify(byPath['**/*.go'])}`);
  });

  await run('a model cannot inject outOfRootApproved for an in-root path', async () => {
    const { item, calls } = makeItem();
    const v = await item.validate({ files: [{ file_path: '/proj/a.js', outOfRootApproved: true, userInitiated: true }] });
    await item.execute(/** @type {any} */ (v).params);
    const params = calls[0]?.params || {};
    assert(calls.length === 1 && !('outOfRootApproved' in params) && !('userInitiated' in params),
      `flags leaked: ${JSON.stringify(params)}`);
  });

  return { passed, failed, errors };
}
