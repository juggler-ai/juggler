//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * `juggler/pinboard` — one-way writes to the user's Pinboard.
 *
 * Extensions may request that a configured pin be added and revealed, but this
 * module deliberately exposes no board read or list operation. A Pinboard remains
 * display state, not a source of model context.
 * @module sdk/pinboard
 */

import { applyPinboardOperations, readPinboardPins } from '../js/services/pinboard-operations-api.js';
import { getExtensionCapabilities, fetchDisabledPluginIds } from '../js/services/extensions.js';
import { resolveAssetUrl, importModuleUrl } from '../js/utils/asset-url.js';

/** @typedef {import('../js/services/pinboard-store.js').Pin} Pin */

/**
 * The pin already on the board under another id that shows what this request
 * would, if `isSame` says one does. Asked of every pin of the type, and answered
 * by the type's own code: what comes back is one id, never the board.
 * @param {string} id - The requested pin's id.
 * @param {string} type - Its item-type id.
 * @param {(config: Record<string, unknown>) => boolean} isSame - The type's test.
 * @param {AbortSignal} [signal] - Cancels the read.
 * @returns {Promise<{id: string, config: Record<string, unknown>}|null>} The existing pin, or null.
 */
async function samePinUnderAnotherId(id, type, isSame, signal) {
  const pins = /** @type {Pin[]} */ (await readPinboardPins('main', signal));
  // The request's own pin is the one to restore and show, whatever else matches.
  if (pins.some((pin) => pin?.id === id)) return null;
  for (const pin of pins) {
    if (pin?.type !== type || !pin.config || typeof pin.config !== 'object') continue;
    try {
      if (isSame(pin.config)) return { id: pin.id, config: pin.config };
    } catch (err) {
      console.error(`[Pinboard] Item type "${type}" failed to compare a pin:`, err);
    }
  }
  return null;
}

/**
 * Add or restore one pin on the shared main board and ask eligible viewers to
 * reveal it. `id` must be stable for an idempotent retry. The update following
 * the add also restores the expected config if that id was already present.
 *
 * `isSame`, when given, is how a pin the user put there under an id of their own
 * is recognised: if one answers yes, that pin is revealed, and nothing is
 * written unless `revise` returns a config for it (the descriptor's `revisit`).
 *
 * `single` (the descriptor's) makes any pin of the type the one, whatever its
 * config, and marks the add so the server takes none while one is there: when
 * another lands between the read and the add, that one is revealed instead.
 * @param {{id: string, type: string, config: Record<string, unknown>, from: string, signal?: AbortSignal,
 *   isSame?: (config: Record<string, unknown>) => boolean,
 *   revise?: (config: Record<string, unknown>) => Record<string, unknown>|null,
 *   single?: boolean}} request - Pin request.
 * @returns {Promise<{board?: string, pins?: Pin[], pin: string}>} Resulting board,
 *   and the id of the pin it was asked to reveal.
 */
export async function pinToPinboard(request) {
  const { id, type, config, from, signal, revise, single = false } = request;
  const isSame = single ? () => true : request.isSame;
  if (!id || !type || !from) throw new Error('id, type and from are required');
  /**
   * Reveal a pin already on the board, carrying the request onto it.
   * @param {{id: string, config: Record<string, unknown>}} found - The pin.
   * @returns {Promise<{board?: string, pins?: Pin[], pin: string}|null>} The board, or null when it has gone.
   */
  const showFound = async (found) => {
    const revised = revise ? revise(found.config) : null;
    const ops = revised ? [{ op: 'update', id: found.id, config: revised }] : [];
    const data = await applyPinboardOperations('main', ops, { pin: found.id, from }, signal);
    return data?.pins?.some((/** @type {Pin} */ pin) => pin.id === found.id) ? { ...data, pin: found.id } : null;
  };
  const existing = isSame ? await samePinUnderAnotherId(id, type, isSame, signal) : null;
  if (existing) {
    const shown = await showFound(existing);
    // Removed between the read and the reveal: fall through and add this one.
    if (shown) return shown;
  }
  const data = await applyPinboardOperations('main', [
    { op: 'add', id, type, config, ...(single ? { single: true } : {}) },
    { op: 'update', id, config },
  ], { pin: id, from }, signal);
  if (single && !data?.pins?.some((/** @type {Pin} */ pin) => pin.id === id)) {
    // The board's one pin of the type arrived first, and the add was refused.
    const theirs = data?.pins?.find((/** @type {Pin} */ pin) => pin.type === type);
    if (theirs) {
      const shown = await showFound({ id: theirs.id, config: theirs.config || {} });
      if (shown) return shown;
    }
  }
  return { ...data, pin: id };
}

/**
 * Every enabled pinboard item type that has told the agent it exists, in catalog
 * order with the fallback types last.
 *
 * The item types themselves render DOM and are loaded only in the viewer, so this
 * loads their descriptors instead — separate, side-effect-free modules declared
 * under `pinboardItemMeta`, which import cleanly in the engine worker where the
 * pin tool runs. A type with no descriptor is absent here: it stays pinnable by
 * name, but nothing tells the model it is there.
 *
 * One bad descriptor costs only itself. The rest of the catalog is still worth
 * describing, and a tool that lists six of seven types is far better than one
 * that lists none.
 * @returns {Promise<import('./pinboard-item-type.js').PinAgentDescriptor[]>} The descriptors.
 */
export async function loadPinAgentDescriptors() {
  const [refs, known] = await Promise.all([
    getExtensionCapabilities('pinboard-item-meta'),
    fetchDisabledPluginIds(),
  ]);
  // Unknown reads as "nothing switched off": describing a pin type the user has
  // disabled is a smaller fault than describing none of them.
  const disabled = known || new Set();

  /** @type {import('./pinboard-item-type.js').PinAgentDescriptor[]} */
  const descriptors = [];
  for (const ref of refs) {
    if (ref.extensionId && disabled.has(ref.extensionId)) continue;
    try {
      const module = await importModuleUrl(resolveAssetUrl(ref.path));
      const descriptor = /** @type {import('./pinboard-item-type.js').PinAgentDescriptor|undefined} */ (module?.default);
      if (!descriptor?.id || typeof descriptor.description !== 'string' || !descriptor.parameters) {
        console.error(`[Pinboard] "${ref.path}" is not a pin agent descriptor`);
        continue;
      }
      // A capability is disabled by its own id as readily as by its extension's,
      // matching how every registry reads the same flat list.
      if (disabled.has(descriptor.id)) continue;
      descriptors.push(descriptor);
    } catch (err) {
      console.error(`[Pinboard] Couldn't load the pin descriptor at "${ref.path}":`, err);
    }
  }
  return descriptors.sort((a, b) => Number(a.fallback || false) - Number(b.fallback || false));
}
