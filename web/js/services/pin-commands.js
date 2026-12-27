//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * pin-commands — a keyboard command for every pin type the board can add.
 *
 * Each item type the add picker offers, an extension's included, gets a
 * command `pin:<type id>` that opens its pin, or shows the one already on the
 * board. They are defined when the types are known — they follow the enabled
 * extensions — rather than in the shortcut table, which holds only the keys
 * the few built-in ones ship with (PIN_COMMAND_KEYS). The pinboard defines and
 * dispatches them (components/pinboard-shell.js); this builds the definitions.
 * @module services/pin-commands
 */

import { markForTranslation, markUntranslated, t } from '../../sdk/lib/i18n.js';
import { PIN_COMMAND_KEYS, pinCommandId } from './key-shortcut-manager.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import { capabilityLabel } from '../utils/capability-label.js';

/** @typedef {import('./key-shortcut-manager.js').ShortcutDef} ShortcutDef */

/** The family the pin commands are defined under (KeyShortcutManager#setDynamicCommands). */
export const PIN_COMMAND_GROUP = 'pins';

/** The settings page's heading for them. */
const PINS_CATEGORY = markForTranslation('Pins');

/**
 * The item types that have a command: every enabled one the add picker
 * offers.
 * @returns {ReturnType<typeof pinboardItemRegistry.getEnabledTypes>} The types, in registration order.
 */
export function pinCommandTypes() {
  return pinboardItemRegistry.getEnabledTypes().filter((type) => type.getManifest().addable !== false);
}

/**
 * The command definitions for the types that have one. A type's name is its
 * manifest's English, translated in its own extension's catalogue where it is
 * drawn, as the picker draws it; the English stays in `label` for the help
 * corpus the model reads.
 * @returns {ShortcutDef[]} One definition per type.
 */
export function pinCommandDefs() {
  return pinCommandTypes().map((type) => {
    const name = () => capabilityLabel(type.name, type.id, pinboardItemRegistry);
    /** @type {ShortcutDef} */
    const def = {
      id: pinCommandId(type.id),
      label: markUntranslated(`Open ${type.name}`),
      description: markUntranslated(`Show the ${type.name} pin, adding it to the board if it is not there.`),
      localizedLabel: () => t('Open {pin}', { pin: name() }),
      localizedDescription: () => t('Show the {pin} pin, adding it to the board if it is not there.', { pin: name() }),
      category: PINS_CATEGORY,
      // From the message box, which has focus almost all the time: the keys
      // these ship with all hold a modifier, so none lands as typed text.
      allowInInput: true,
      // The board is the window's, so the key goes on past a menu or the
      // floating board itself.
      scope: 'window',
    };
    const shipped = PIN_COMMAND_KEYS[type.id];
    if (shipped) def.defaultBinding = shipped;
    return def;
  });
}
