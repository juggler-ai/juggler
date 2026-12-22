//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * An image for a model whose provider would strip it from the request — the
 * model's published `imagesWithheld` — is refused, with a notice that names
 * the image and the model and, where one is available, a model to switch to.
 * Without it the image reaches the model only as a note that it was not sent,
 * and the user learns of it from a model that says it cannot see. An image
 * staged before the model changed, or restored by a rewind, blocks the send
 * with the same notice and stays staged.
 *
 * A model the server does not withhold images from is sent them, whatever its
 * published `inputModalities` say: an empty list is "text-only by convention"
 * for a model nobody catalogued, which is no reason to refuse. Nor is an
 * automatic model choice, which the browser cannot name.
 *
 * Driven through a mounted composer's real entry points (`acceptFiles`,
 * `sendMessage`) with the providers list and the upload stubbed, so nothing
 * reaches a server.
 * @module unit-tests/composer-image-refusal-test
 */

import { initializeRegistries, assert, waitFor } from '../utilities/test-helpers.js';
import { underPseudoLocale } from '../utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import providersCache from '../../js/services/providers-cache.js';
import apiService from '../../js/services/api.js';
import '../../js/components/composer.js';

/**
 * A provider entry as `providersCache` holds it, with one model.
 * @param {string} name
 * @param {string} id
 * @param {string} displayName
 * @param {{inputModalities?: string[], imagesWithheld?: boolean}} model
 * @returns {any} The provider.
 */
function providerWith(name, id, displayName, model) {
  return { name, displayName: name, available: true, modelsWithContext: [{ id, displayName, ...model }] };
}

/**
 * Mount a composer-box whose send target is `modelConfig` (null: automatic),
 * against `providers`, recording its notices, uploads and sends.
 * @param {any} modelConfig
 * @param {any[]} providers
 * @returns {{box: any, warnings: string[], uploads: File[], sent: any[], done: () => void}} The box, what it did, and the teardown.
 */
function mount(modelConfig, providers) {
  const realGet = providersCache.get;
  const realUpload = apiService.uploadAsset;
  providersCache.get = () => providers;
  /** @type {File[]} */
  const uploads = [];
  apiService.uploadAsset = async (/** @type {string} */ _conv, /** @type {File} */ file) => {
    uploads.push(file);
    return { id: `asset-${uploads.length}`, mime: file.type, filename: file.name, bytes: file.size, width: 1, height: 1 };
  };

  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:900px;height:600px;';
  const box = /** @type {any} */ (document.createElement('composer-box'));
  box.isCoarsePointer = () => false;
  container.appendChild(box);
  document.body.appendChild(container);
  box.setupListeners();
  box.setupListeners = () => {};
  /** @type {string[]} */
  const warnings = [];
  box.showWarning = (/** @type {string} */ m) => { warnings.push(m); };
  box._conversation = { id: 'conv-1', modelConfig, isTurnActive: () => false, unobserveMetadata() {} };
  box._messageThread = {
    contextItems: [],
    getEffectiveModelConfig: () => modelConfig,
    sendWillQueue: false,
    executeContextItem: async () => {},
    executeContextItemIntoPending: async () => {},
  };
  /** @type {any[]} */
  const sent = [];
  container.addEventListener('send-message', (e) => sent.push(/** @type {CustomEvent} */ (e).detail));
  const done = () => {
    providersCache.get = realGet;
    apiService.uploadAsset = realUpload;
    container.remove();
  };
  return { box, warnings, uploads, sent, done };
}

const WITHHELD = providerWith('zai', 'glm-5.3', 'GLM-5.3', { imagesWithheld: true });
const SEES = providerWith('zai2', 'glm-5.4', 'GLM-5.4', { inputModalities: ['text', 'image'] });
const UNCATALOGUED = providerWith('local', 'mystery-1', 'Mystery 1', { inputModalities: [] });

/**
 * @param {string} [name] - The file name
 * @returns {File} A small PNG-typed file.
 */
function png(name = 'shot.png') {
  return new window.File(['x'], name, { type: 'image/png' });
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  await initializeRegistries();

  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>} fn
   */
  const run = async (name, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /**
   * Give `files` to a composer aimed at `modelConfig` and return the one
   * notice it raised, having checked nothing was staged or uploaded.
   * @param {any} modelConfig
   * @param {any[]} providers
   * @param {File[]} files
   * @returns {Promise<string>} The notice.
   */
  const refusal = async (modelConfig, providers, files) => {
    const { box, warnings, uploads, done } = mount(modelConfig, providers);
    try {
      box.acceptFiles(files);
      await waitFor(() => warnings.length > 0 || box._pendingAttachments.length > 0,
        () => 'the image was neither refused nor staged');
      assert(warnings.length === 1, `one notice per image, got ${JSON.stringify(warnings)}`);
      assert(uploads.length === 0, `a refused image was uploaded: ${uploads.map((f) => f.name)}`);
      assert(box._pendingAttachments.length === 0, 'a refused image was staged');
      return warnings[0] || '';
    } finally {
      done();
    }
  };

  /**
   * Give an image to a composer aimed at `modelConfig` and check it is staged
   * and uploaded with no notice.
   * @param {any} modelConfig
   * @param {any[]} providers
   */
  const accepted = async (modelConfig, providers) => {
    const { box, warnings, uploads, done } = mount(modelConfig, providers);
    try {
      box.acceptFiles([png()]);
      await waitFor(() => box._pendingAttachments.some((/** @type {any} */ a) => a.id) || warnings.length > 0,
        () => 'the image was neither refused nor staged');
      assert(warnings.length === 0, `the image was refused: ${JSON.stringify(warnings)}`);
      assert(uploads.length === 1, 'the image must be uploaded');
    } finally {
      done();
    }
  };

  await run('an image for a model whose provider withholds images is refused, naming the model', async () => {
    const notice = await refusal({ provider: 'zai', model: 'glm-5.3' }, [WITHHELD], [png('shot.png')]);
    assert(notice.includes('"shot.png" is an image') && notice.includes('GLM-5.3'),
      `the notice must say the file is an image and name the model: ${notice}`);
  });

  await run('the refusal names a model that does take images', async () => {
    const notice = await refusal({ provider: 'zai', model: 'glm-5.3' }, [WITHHELD, SEES], [png()]);
    assert(notice.includes('GLM-5.3') && notice.includes('GLM-5.4'),
      `the notice must name the target and the model to switch to: ${notice}`);
  });

  await run('a model that takes images is sent them', async () => {
    await accepted({ provider: 'zai2', model: 'glm-5.4' }, [WITHHELD, SEES]);
  });

  await run('a model published with no modalities but not withheld is sent them', async () => {
    await accepted({ provider: 'local', model: 'mystery-1' }, [UNCATALOGUED]);
  });

  await run('an automatic model is sent them', async () => {
    await accepted(null, [WITHHELD]);
  });

  await run('an image staged before the model changed blocks the send, and stays staged', async () => {
    const { box, warnings, sent, done } = mount({ provider: 'zai', model: 'glm-5.3' }, [WITHHELD]);
    try {
      box._pendingAttachments = [{ id: 'i1', mime: 'image/png', filename: 'pixel.png', bytes: 10, width: 1, height: 1 }];
      /** @type {HTMLTextAreaElement} */ (box.querySelector('textarea')).value = 'what is this?';
      const result = await box.sendMessage();
      assert(result === 'image not accepted', `the send must be blocked, got ${JSON.stringify(result)}`);
      assert(sent.length === 0, 'a blocked send dispatched');
      const [warning = ''] = warnings;
      assert(warnings.length === 1 && warning.includes('"pixel.png" is an image') && warning.includes('GLM-5.3'),
        `the block must explain itself: ${JSON.stringify(warnings)}`);
      assert(box._pendingAttachments.length === 1, 'the blocked image must stay staged');
    } finally {
      done();
    }
  });

  await run('en-XA: every refusal draws no plain English', async () => {
    await underPseudoLocale('composer-image-refusal-test', async () => {
      // Digits only outside the message, so any letter is the message's own.
      const one = providerWith('1', '2', '3', { imagesWithheld: true });
      const two = providerWith('4', '5', '6', { inputModalities: ['text', 'image'] });
      const notices = [
        await refusal({ provider: '1', model: '2' }, [one], [new window.File(['x'], '7', { type: 'image/png' })]),
        await refusal({ provider: '1', model: '2' }, [one, two], [new window.File(['x'], '8', { type: 'image/png' })]),
      ];
      const plain = notices.filter((n) => !isPseudoLocalized(n));
      assert(plain.length === 0, `plain English under en-XA: ${JSON.stringify(plain)}`);
    });
  });

  return { passed, failed, errors };
}
