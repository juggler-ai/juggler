//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Whether a workspace offers its settings to the user, and in what words.
 *
 * Settings stored on a row are honoured whatever its provider; what the
 * provider decides is only whether they are offered — the box menu item, the
 * permission scope, the mark on a picker — through
 * `WorkspaceProvider#settingsWords`. A closed row offers nothing, and neither
 * does one whose provider is not loaded: the words are the provider's own.
 * @module services/workspace-settings-words
 */

import workspaceProviderRegistry from '../registries/workspace-provider-registry.js';

/**
 * The words a workspace's provider uses for its settings.
 * @param {import('../model/session.js').Workspace|null|undefined} workspace - The row
 * @returns {import('../../sdk/workspace-provider.js').WorkspaceSettingsWords|null} The words, or null when it offers none
 */
export function workspaceSettingsWords(workspace) {
  if (!workspace || workspace.state === 'closed') return null;
  const provider = workspaceProviderRegistry.createProvider(workspace.providerId ?? '');
  return provider?.settingsWords?.(workspace) ?? null;
}

/**
 * The words for the workspace a conversation is bound to right now.
 * @param {{getWorkspace?: (id: string) => any}|null|undefined} session - The session
 * @param {string|null|undefined} workspaceId - The conversation's binding
 * @returns {import('../../sdk/workspace-provider.js').WorkspaceSettingsWords|null} The words, or null when it offers none
 */
export function settingsWordsFor(session, workspaceId) {
  if (!workspaceId || typeof session?.getWorkspace !== 'function') return null;
  return workspaceSettingsWords(session.getWorkspace(workspaceId));
}
