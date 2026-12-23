//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Every shipped soundscape has a conformance suite. The checks themselves
 * (utilities/soundscape-conformance.js) run once per soundscape, each in its
 * own suite so the pool runs them side by side; this suite is what makes a
 * soundscape shipped without one fail loudly rather than go unchecked. It
 * lists each built-in extension's `provides.soundscapes`, and for each
 * soundscape `<id>` requires a suite named `unit:<id>-conformance` (the file
 * `_tests/<id>-conformance-test.js` in its extension) whose `SOUNDSCAPE`
 * export is that soundscape.
 * @module unit-tests/soundscape-conformance-test
 */

import { assert } from '../utilities/test-helpers.js';
import { apiUrl } from '../../js/utils/api-url.js';
import { fetchExtensions } from '../../js/services/extensions.js';
import { importModuleUrl, resolveAssetUrl } from '../../js/utils/asset-url.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts of passed/failed cases and any error messages.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => (void | Promise<void>)} fn
   */
  async function run(label, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const extensions = (await fetchExtensions()).filter((e) => e.source === 'builtin' && !e.error);
  /** @type {{ ext: string, id: string }[]} */
  const shipped = [];
  for (const ext of extensions) {
    const caps = /** @type {Record<string, string[]>} */ (/** @type {unknown} */ (ext.capabilities || {}));
    for (const url of caps.soundscapes || []) {
      const mod = await importModuleUrl(resolveAssetUrl(url));
      const id = /** @type {any} */ (mod.default)?.MANIFEST?.id;
      if (typeof id === 'string') shipped.push({ ext: ext.manifest.id, id });
    }
  }
  const resp = await fetch(apiUrl('/test/extension-tests'));
  /** @type {{ tests?: {name: string, path: string}[] }} */
  const listed = resp.ok ? await resp.json() : {};
  const suites = new Map((listed.tests ?? []).map((t) => [t.name, t.path]));
  const prefix = /** @type {any} */ (window).__assetPrefix || '';

  await run('the built-in soundscapes are found', () => {
    assert(shipped.some((s) => s.ext === '@juggler/core' && s.id === 'orrery'), `found: ${shipped.map((s) => `${s.ext}/${s.id}`).join(', ') || 'none'}`);
  });

  for (const { ext, id } of shipped) {
    await run(`${ext}/${id} has a conformance suite`, async () => {
      const path = suites.get(`unit:${id}-conformance`);
      assert(Boolean(path), `no suite unit:${id}-conformance: add _tests/${id}-conformance-test.js to ${ext}, exporting SOUNDSCAPE and runTests = () => conformanceTests(SOUNDSCAPE)`);
      const mod = await import(prefix + path);
      assert(mod.SOUNDSCAPE?.MANIFEST?.id === id, `${path} checks ${mod.SOUNDSCAPE?.MANIFEST?.id ?? 'nothing'}, not ${id}`);
    });
  }

  return { passed, failed, errors };
}
