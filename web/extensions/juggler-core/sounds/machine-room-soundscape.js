//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import Soundscape from 'juggler/soundscape';
import { createMachineRoomEnsemble } from './machine-room/ensemble.js';

/**
 * Mainframe (id `machine-room`, which a stored choice keeps using): a
 * 1960s–70s computer room. Its air conditioning and fans,
 * and the machines' hum, are the bed (`machine-room/ensemble.js`), thinning to
 * the fans alone while anyone waits; each conversation is a computer with
 * its own front panel, tape drive, relays and teleprinter, whose work is its
 * typing and whose tools are its peripherals; the console calls with the
 * terminal bell and the operator's chime (`machine-room/performer.js`, sounds
 * in `machine-room/voices.js`).
 *
 * Its recording slots are `teleprinter`, `tape-drive`, `disk-seek` and
 * `terminal-bell`. It ships no recordings, so each plays its synthesised
 * stand-in; naming a file in `SAMPLES` changes no other code.
 * @module extensions/juggler-core/sounds/machine-room-soundscape
 */
export default class MachineRoomSoundscape extends Soundscape {
  static MANIFEST = {
    id: 'machine-room',
    name: 'Mainframe',
    version: '1.0.0',
    description: 'A computer room of tape drives, disk seeks and teleprinters; a terminal bell calls you.',
    author: 'Juggler Team',
    gestures: ['start:*', 'end:run'],
  };

  /**
   * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers
   * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble
   */
  createEnsemble(host) {
    return createMachineRoomEnsemble(host);
  }
}
