//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the DuckDuckGo backend.
 *
 * The scraper is pure (`lib/ddg-parser.js`) and is exercised directly; the
 * backend's retry ladder runs against scripted pages, so no request leaves
 * the machine.
 */

import DuckDuckGoSearchBackend from '../search-backends/duckduckgo-backend.js';
import { SearchBlockedError } from 'juggler/search-backend';
import { parseDuckDuckGoResponse, looksLikeNoResults } from '../lib/ddg-parser.js';

/**
 * Fixture: DuckDuckGo HTML response
 */
const DUCKDUCKGO_HTML_RESPONSE = `
<!DOCTYPE html>
<html>
<body>
	<div class="results">
	<div class="result results_links results_links_deep web-result ">
		<h2 class="result__title">
			<a rel="nofollow" class="result__a" href="https://example.com/duck1">Duck Result 1</a>
		</h2>
		<a class="result__snippet" href="https://example.com/duck1">Duck description 1</a>
	</div>
	<div class="result results_links results_links_deep web-result ">
		<h2 class="result__title">
			<a rel="nofollow" class="result__a" href="https://test.org/duck2">Tom &amp; Jerry &lt;2&gt;</a>
		</h2>
		<a class="result__snippet" href="https://test.org/duck2">Duck description 2</a>
	</div>
	<div class="result results_links results_links_deep web-result ">
		<h2 class="result__title">
			<a rel="nofollow" class="result__a" href="https://sub.example.com/duck3">Duck Result 3</a>
		</h2>
		<a class="result__snippet" href="https://sub.example.com/duck3">Duck <b>description</b> 3</a>
	</div>
	</div>
</body>
</html>
`;

/**
 * Test DuckDuckGo HTML parsing
 * @returns {{passed: boolean, error?: string}} Test result
 */
function testDuckDuckGoParsing() {
  try {
    const results = parseDuckDuckGoResponse(DUCKDUCKGO_HTML_RESPONSE);

    // Check count
    if (results.length !== 3) {
      throw new Error(`Expected 3 results, got ${results.length}`);
    }

    // Check first result
    const [first, second, third] = results;
    if (!first || !second || !third) {
      throw new Error(`Expected 3 results, got ${results.length}`);
    }
    if (first.title !== 'Duck Result 1') {
      throw new Error(`Expected title "Duck Result 1", got "${first.title}"`);
    }
    if (first.url !== 'https://example.com/duck1') {
      throw new Error(`Expected url "https://example.com/duck1", got "${first.url}"`);
    }
    if (first.description !== 'Duck description 1') {
      throw new Error(`Expected description "Duck description 1", got "${first.description}"`);
    }

    // Second result: HTML entities in the title must be decoded.
    if (second.title !== 'Tom & Jerry <2>') {
      throw new Error(`Expected decoded title "Tom & Jerry <2>", got "${second.title}"`);
    }
    if (second.url !== 'https://test.org/duck2') {
      throw new Error(`Expected url "https://test.org/duck2", got "${second.url}"`);
    }

    // Third result: inline tags in the snippet must be stripped.
    if (third.description !== 'Duck description 3') {
      throw new Error(`Expected stripped description "Duck description 3", got "${third.description}"`);
    }

    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * Test DuckDuckGo params building
 * @returns {{passed: boolean, error?: string}} Test result
 */
function testDuckDuckGoParamsBuilding() {
  try {
    /** @type {any} */
    const params = new DuckDuckGoSearchBackend().buildDuckDuckGoParams('test query');

    if (params.url !== 'https://html.duckduckgo.com/html/') {
      throw new Error(`Expected DDG URL, got ${params.url}`);
    }

    if (params.method !== 'POST') {
      throw new Error(`Expected POST method, got ${params.method}`);
    }

    if (!params.form_data || params.form_data.q !== 'test query') {
      throw new Error('form_data should contain query');
    }

    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * Test empty results handling and blocked-vs-genuine classification.
 *
 * `parseDuckDuckGoResponse` does not throw on an empty parse — it returns an
 * empty array — and `looksLikeNoResults` distinguishes DuckDuckGo's genuine
 * "no results" page (retained as an empty success) from a rate-limit/captcha
 * page (retried, then reported as a block by the backend).
 * @returns {{passed: boolean, error?: string}} Test result
 */
function testEmptyResultsHandling() {
  try {
    // No result blocks -> empty array, not a throw.
    const blocked = parseDuckDuckGoResponse('<html><body></body></html>');
    if (!Array.isArray(blocked) || blocked.length !== 0) {
      throw new Error(`Expected empty array for no result blocks, got ${JSON.stringify(blocked)}`);
    }

    // An empty/anomalous page has no "no results" marker -> treated as blocked.
    if (looksLikeNoResults('<html><body></body></html>')) {
      throw new Error('Empty body should not be classified as a genuine no-results page');
    }

    // DuckDuckGo's genuine empty result set carries a no-results marker.
    if (!looksLikeNoResults('<div class="no-results">No results.</div>')) {
      throw new Error('no-results marker should be classified as a genuine empty result set');
    }

    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * Build a DuckDuckGo backend whose page fetches are answered from `pages` in
 * order, with no real backoff wait, recording each request it makes and each
 * wait it asked for.
 * @param {Array<{content: string, status: number, blocked?: boolean}>} pages
 * @returns {{backend: DuckDuckGoSearchBackend, calls: unknown[], waits: number[]}} Backend, its request log and its backoff waits
 */
function scriptedDuckDuckGo(pages) {
  const backend = new DuckDuckGoSearchBackend();
  /** @type {unknown[]} */
  const calls = [];
  /** @type {number[]} */
  const waits = [];
  const queue = [...pages];
  /** @type {any} */ (backend).fetchSearchPage = async (/** @type {unknown} */ params) => {
    calls.push(params);
    const page = queue.shift();
    if (!page) {
      throw new Error('search fetched more pages than the test scripted');
    }
    return { url: DuckDuckGoSearchBackend.DDG_URL, truncated: false, ...page };
  };
  /** @type {any} */ (backend).delay = async (/** @type {number} */ ms) => { waits.push(ms); };
  return { backend, calls, waits };
}

/**
 * A blocked proxy response (DuckDuckGo's HTTP 202 rate-limit answer) is
 * retried like a captcha page, and a later real page is returned as results.
 * @returns {Promise<{passed: boolean, error?: string}>} Test result
 */
async function testBlockedStatusIsRetried() {
  try {
    const { backend, calls } = scriptedDuckDuckGo([
      { content: '', status: 202, blocked: true },
      { content: DUCKDUCKGO_HTML_RESPONSE, status: 200 }
    ]);
    const result = await backend.search({ query: 'test query', count: 10 });
    if (calls.length !== 2) {
      throw new Error(`Expected 2 fetches (blocked, then retried), got ${calls.length}`);
    }
    if (result.results.length !== 3) {
      throw new Error(`Expected the retried page's 3 results, got ${result.results.length}`);
    }
    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * When every attempt is blocked, the backend reports a block — the kind of
 * failure the WebSearch tool rests a backend for — naming the status and
 * saying the search was rate-limited, rather than a bare HTTP code.
 * @returns {Promise<{passed: boolean, error?: string}>} Test result
 */
async function testBlockedEveryAttemptExplains() {
  try {
    const attempts = DuckDuckGoSearchBackend.MAX_RETRIES + 1;
    const pages = Array.from({ length: attempts }, () => ({ content: '', status: 202, blocked: true }));
    const { backend, calls } = scriptedDuckDuckGo(pages);
    /** @type {any} */
    let thrown = null;
    try {
      await backend.search({ query: 'test query', count: 10 });
    } catch (e) {
      thrown = e;
    }
    if (calls.length !== attempts) {
      throw new Error(`Expected ${attempts} fetches, got ${calls.length}`);
    }
    if (!(thrown instanceof SearchBlockedError)) {
      throw new Error(`Expected a SearchBlockedError, got ${thrown?.name}: ${thrown?.message}`);
    }
    if (!thrown.message.includes('HTTP 202') || !thrown.message.includes('rate-limiting')) {
      throw new Error(`Expected a rate-limit error naming HTTP 202, got "${thrown.message}"`);
    }
    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * Retries of a rate-limited search are spaced far enough apart to give the
 * limit a chance to lift: every wait is at least a few seconds, and each is
 * longer than the one before. A sub-second ladder only re-hits a block that
 * is still in force.
 * @returns {Promise<{passed: boolean, error?: string}>} Test result
 */
async function testBlockedRetriesAreSpaced() {
  try {
    const attempts = DuckDuckGoSearchBackend.MAX_RETRIES + 1;
    const pages = Array.from({ length: attempts }, () => ({ content: '', status: 202, blocked: true }));
    const { backend, waits } = scriptedDuckDuckGo(pages);
    await backend.search({ query: 'test query', count: 10 }).catch(() => {});
    if (waits.length !== attempts - 1) {
      throw new Error(`Expected ${attempts - 1} backoff waits, got ${waits.length}`);
    }
    if (waits.some(ms => ms < 3000)) {
      throw new Error(`Every backoff wait should be at least 3s, got ${JSON.stringify(waits)}`);
    }
    for (const [i, wait] of waits.entries()) {
      const before = waits[i - 1];
      if (before !== undefined && wait <= before) {
        throw new Error(`Backoff waits should grow, got ${JSON.stringify(waits)}`);
      }
    }
    return { passed: true };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    return { passed: false, error: error.message };
  }
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test results
 */
export async function runTests() {
  const tests = [
    { name: 'DuckDuckGo HTML parsing', fn: testDuckDuckGoParsing },
    { name: 'DuckDuckGo params building', fn: testDuckDuckGoParamsBuilding },
    { name: 'Empty and blocked results handling', fn: testEmptyResultsHandling },
    { name: 'Blocked status is retried', fn: testBlockedStatusIsRetried },
    { name: 'Blocked on every attempt explains', fn: testBlockedEveryAttemptExplains },
    { name: 'Blocked retries are spaced', fn: testBlockedRetriesAreSpaced }
  ];
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  for (const test of tests) {
    const result = await test.fn();
    if (result.passed) {
      passed++;
    } else {
      failed++;
      errors.push(`${test.name}: ${result.error || 'unknown error'}`);
    }
  }
  return { passed, failed, errors };
}
