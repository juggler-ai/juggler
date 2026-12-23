//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Engine room against the shared soundscape conformance checks
 * (js-tests/utilities/soundscape-conformance.js): one suite per soundscape,
 * named `<id>-conformance`, which `unit:soundscape-conformance` requires of
 * every shipped soundscape.
 * @module extensions/juggler-core/engine-room-conformance-test
 */

import { conformanceTests } from '../../../js-tests/utilities/soundscape-conformance.js';
import EngineRoomSoundscape from '../sounds/engine-room-soundscape.js';

/** The soundscape this suite checks. */
export const SOUNDSCAPE = EngineRoomSoundscape;

/** @returns {ReturnType<typeof conformanceTests>} The results. */
export const runTests = () => conformanceTests(EngineRoomSoundscape);
