//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import BaseRegistry from './base-registry.js';
import { getExtensionCapabilities } from '../services/extensions.js';
import { validateSoundscapeManifest } from 'juggler/soundscape';

/**
 * SoundscapeRegistry - the voices of ambient activity sounds.
 *
 * Filled from the `soundscapes` capability of every enabled extension. Which one
 * plays is the user's choice (services/sonic), stored as
 * `<extension id>/<soundscape id>`, not registry order.
 *
 * Viewer-only, like info cards: sound plays where someone is listening, so
 * this registry is only ever initialised in the viewer realm (see
 * reload-registries.js).
 * @augments {BaseRegistry<typeof import('juggler/soundscape').default>}
 */
class SoundscapeRegistry extends BaseRegistry {
  constructor() {
    super('SoundscapeRegistry', ['id', 'name', 'version', 'description']);
  }

  /**
   * @returns {Promise<import('../services/extensions.js').CapabilityRef[]>} Soundscape capability descriptors
   * @protected
   */
  async getModulePaths() {
    return getExtensionCapabilities('soundscape');
  }

  /**
   * Where a soundscape's class was loaded from, for an author told where its code is.
   * @param {string} id - The soundscape's id.
   * @returns {string} Its served URL, or '' when unknown.
   */
  getModulePath(id) {
    return this.modulePaths.get(id) ?? '';
  }

  /**
   * @override
   * @param {unknown} SoundscapeClass - Class to validate
   * @protected
   */
  validateClass(SoundscapeClass) {
    super.validateClass(SoundscapeClass);
    validateSoundscapeManifest(/** @type {typeof import('juggler/soundscape').default} */ (SoundscapeClass));
  }
}

const soundscapeRegistry = new SoundscapeRegistry();

export default soundscapeRegistry;
