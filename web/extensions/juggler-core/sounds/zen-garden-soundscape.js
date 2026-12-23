//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import Soundscape from 'juggler/soundscape';
import { createZenGardenEnsemble } from './zen-garden/ensemble.js';

/**
 * Zen garden: a raked gravel garden with a stream, a wind chime for each
 * desk and a shishi-odoshi (the bamboo water-clapper). The stream is the bed
 * (`zen-garden/ensemble.js`), thinning to a trickle while anyone waits; each
 * conversation is a wind chime and its corner of the garden, whose work is
 * the weather and the water and whose finished turn is the bamboo's knock
 * (`zen-garden/performer.js`, sounds in `zen-garden/voices.js`).
 *
 * Its recording slots are `drop`, `stream`, `bamboo-knock` and `rin`. It
 * ships no recordings, so each plays its synthesised stand-in; naming a file
 * in `SAMPLES` changes no other code.
 * @module extensions/juggler-core/sounds/zen-garden-soundscape
 */
export default class ZenGardenSoundscape extends Soundscape {
  static MANIFEST = {
    id: 'zen-garden',
    name: 'Zen garden',
    version: '1.0.0',
    description: 'Water, wind and chimes in a raked garden; bamboo knocks when a turn is done.',
    author: 'Juggler Team',
    gestures: ['start:*', 'end:run'],
  };

  /**
   * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers
   * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble
   */
  createEnsemble(host) {
    return createZenGardenEnsemble(host);
  }
}
