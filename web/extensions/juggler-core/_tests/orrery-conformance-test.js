//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Orrery against the shared soundscape conformance checks
 * (js-tests/utilities/soundscape-conformance.js): one suite per soundscape,
 * named `<id>-conformance`, which `unit:soundscape-conformance` requires of
 * every shipped soundscape.
 * @module extensions/juggler-core/orrery-conformance-test
 */

import { conformanceTests } from '../../../js-tests/utilities/soundscape-conformance.js';
import OrrerySoundscape from '../sounds/orrery-soundscape.js';

/** The soundscape this suite checks. */
export const SOUNDSCAPE = OrrerySoundscape;

/** @returns {ReturnType<typeof conformanceTests>} The results. */
export const runTests = () => conformanceTests(OrrerySoundscape);
