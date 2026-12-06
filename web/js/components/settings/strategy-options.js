//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The options of a "default strategy" select, shared by the project's default
 * (Settings → Conversations) and a group's (the group settings dialog), so the two
 * name and order the strategies the same way.
 * @module components/settings/strategy-options
 */

import strategyRegistry from '../../registries/strategy-registry.js';
import { BUILTIN_DEFAULT_STRATEGY_ID } from '../../services/default-strategy.js';
import { t } from '../../../sdk/lib/i18n.js';

/**
 * Fill a select with every registered strategy, the chosen one selected.
 *
 * A chosen strategy that is no longer registered (disabled or removed) is
 * shown as a selected "unavailable" option, so the state stays visible rather
 * than silently snapping to another. With `inheritLabel`, the first option
 * (value '') chooses nothing, leaving the choice to whatever comes next;
 * without it, the built-in Default is the "no choice" option and is labelled
 * so.
 * @param {HTMLSelectElement} select - The select to fill
 * @param {{selected: string|null, inheritLabel?: string}} opts - The chosen
 *   strategy id (null or '' for none), and the label of the option that
 *   chooses none
 */
export function fillStrategySelect(select, { selected, inheritLabel }) {
  const manifests = strategyRegistry.getAllManifests();
  const chosen = selected || '';
  const chosenIsRegistered = !chosen || manifests.some((/** @type {{id: string}} */ m) => m.id === chosen);

  if (inheritLabel) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = inheritLabel;
    opt.selected = !chosen;
    select.appendChild(opt);
  }

  for (const { id, manifest, extensionId } of manifests) {
    const opt = document.createElement('option');
    opt.value = id;
    // The name is the manifest's, translated by its own extension's catalogue first.
    const name = t(manifest.name, undefined, { namespace: extensionId || undefined });
    opt.textContent = id === BUILTIN_DEFAULT_STRATEGY_ID && !inheritLabel
      ? t('{name} (built-in default)', { name })
      : name;
    opt.selected = chosenIsRegistered
      && (chosen ? id === chosen : !inheritLabel && id === BUILTIN_DEFAULT_STRATEGY_ID);
    select.appendChild(opt);
  }

  if (!chosenIsRegistered) {
    const opt = document.createElement('option');
    opt.value = chosen;
    opt.textContent = t('{id} — unavailable', { id: chosen });
    opt.selected = true;
    select.insertBefore(opt, inheritLabel ? select.children[1] ?? null : select.firstChild);
  }
}
