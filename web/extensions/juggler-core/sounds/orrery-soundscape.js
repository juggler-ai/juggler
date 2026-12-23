//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import Soundscape from 'juggler/soundscape';
import { markForTranslation } from 'juggler/i18n';
import { createOrreryEnsemble } from './orrery/ensemble.js';

/**
 * Orrery: a non-human, generative soundscape. Every conversation is an
 * instrument in one shared, slowly turning harmony (`orrery/harmony.js`):
 * work is melody, each activity a section of its own; tools are short figures;
 * signals are harmonic events, from a call that hangs on a suspension until
 * answered to an unresolved cluster for a failed turn (`orrery/performer.js`).
 *
 * It plays the tool-start figures and a run's end; every other tool end is
 * silent, so it declares only those gestures and the room spends no budget on
 * the rest.
 * @module extensions/juggler-core/sounds/orrery-soundscape
 */
export default class OrrerySoundscape extends Soundscape {
  static MANIFEST = {
    id: 'orrery',
    name: 'Orrery',
    version: '1.0.0',
    description: 'Each conversation plays one voice in a slowly turning shared harmony, with a clear figure for every moment that needs you.',
    author: 'Juggler Team',
    gestures: ['start:*', 'end:run'],
    sounds: {
      'call-question': markForTranslation('Bells rising to a high note, then a held, unresolved chord'),
      'call-approval': markForTranslation('A suspended bell chord, struck twice'),
      'answered': markForTranslation('The held chord settles and a soft bell rings'),
      'done': markForTranslation('Bells falling home, over a low mallet'),
      'failed': markForTranslation('A wrong turn, then a harsh cluster that growls and sinks'),
      'cancelled': markForTranslation('Three soft felt notes, falling, the last cut short'),
      'stalled': markForTranslation('Two identical glass notes over a beating drone'),
      'still-stalled': markForTranslation('One glass note every twelve seconds'),
      'frustrated': markForTranslation('A clanging cluster that sags flat and growls'),
      'retrying': markForTranslation('A breath drawn in on an open chord, cut off'),
      'compacting': markForTranslation('Quick felt runs down through the chord'),
      'start-run': markForTranslation('A low mallet note and its octave'),
      'end-run': markForTranslation('Two mallet notes, rising'),
      'end-run-long': markForTranslation('Two mallet notes, rising'),
      'end-run-failed': markForTranslation('A soft, sour pair of notes, quickly gone'),
      'start-edit': markForTranslation('A double wooden knock'),
      'start-search': markForTranslation('Four quick plucked notes'),
      'start-read': markForTranslation('Two plucked notes'),
      'start-other': markForTranslation('Two plucked notes'),
      'start-web': markForTranslation('Three distant glass notes'),
    },
  };

  /**
   * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers
   * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble
   */
  createEnsemble(host) {
    return createOrreryEnsemble(host);
  }
}
