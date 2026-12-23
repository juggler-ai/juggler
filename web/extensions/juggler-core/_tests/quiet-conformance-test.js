//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Quiet against the shared soundscape conformance checks
 * (js-tests/utilities/soundscape-conformance.js): one suite per soundscape,
 * named `<id>-conformance`, which `unit:soundscape-conformance` requires of
 * every shipped soundscape.
 * @module extensions/juggler-core/quiet-conformance-test
 */

import { conformanceTests } from '../../../js-tests/utilities/soundscape-conformance.js';
import QuietSoundscape from '../sounds/quiet-soundscape.js';

/** The soundscape this suite checks. */
export const SOUNDSCAPE = QuietSoundscape;

/** @returns {ReturnType<typeof conformanceTests>} The results. */
export const runTests = () => conformanceTests(QuietSoundscape);
