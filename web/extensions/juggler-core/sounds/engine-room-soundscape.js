//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import Soundscape from 'juggler/soundscape';
import { createEngineRoomEnsemble } from './engine-room/ensemble.js';

/**
 * Engine room: below decks on a ship. The main engine (`engine-room/ensemble.js`)
 * runs as hard as the room works and idles while anyone waits; each
 * conversation is a machine on the deck, a pump with its own cycle and
 * pipework, whose work is its piston and whose tools are jobs on the deck;
 * the bridge calls with sonar and the engine-order telegraph
 * (`engine-room/performer.js`, sounds in `engine-room/voices.js`).
 *
 * Its recording slots are `engine`, `sonar`, `telegraph` and `ships-bell`.
 * It ships no recordings, so each plays its synthesised stand-in; naming a
 * file in `SAMPLES` changes no other code.
 * @module extensions/juggler-core/sounds/engine-room-soundscape
 */
export default class EngineRoomSoundscape extends Soundscape {
  static MANIFEST = {
    id: 'engine-room',
    name: 'Engine room',
    version: '1.0.0',
    description: 'Below decks on a ship: the engine works as hard as your agents do, and sonar calls you.',
    author: 'Juggler Team',
    gestures: ['start:*', 'end:run'],
  };

  /**
   * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers
   * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble
   */
  createEnsemble(host) {
    return createEngineRoomEnsemble(host);
  }
}
