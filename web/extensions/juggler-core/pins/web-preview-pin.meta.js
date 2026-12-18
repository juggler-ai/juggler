//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { normalizePage, normalizePreviewConfig } from '../lib/web-preview.js';

/**
 * The agent's side of the Web preview pin. Loaded in the engine worker, so it
 * is pure: no DOM, nothing at import.
 *
 * One pin per port: asking again for a port already pinned reveals that pin,
 * taking the path asked for when one is.
 */

/** @type {import('juggler/pinboard-item-type').PinAgentDescriptor} */
export default {
  id: 'web-preview',
  description: 'A live web page served by a dev server on this machine, shown from a loopback port — for showing the user the app you are building as it runs. Pin it right after starting the server. Start the server with its base path set to `$JUGGLER_PREVIEW_PREFIX/<port>/` (an environment variable every shell command gets), e.g. `vite --base "$JUGGLER_PREVIEW_PREFIX/5173/"`, Next.js `basePath`, webpack `publicPath`: without it the page loads only in part for a user viewing Juggler from another machine. Waits for the port to answer, so it can be pinned while the server is still starting.',
  parameters: {
    type: 'object',
    properties: {
      port: { type: 'integer', description: 'The TCP port the server listens on, on this machine.' },
      path: { type: 'string', description: 'The page to open, below the app\u2019s root (e.g. `/admin`). Defaults to `/`.' },
    },
    required: ['port'],
  },
  // The root is left unsaid, so a request naming only the port is told apart
  // from one asking for the root page.
  normalize: (parameters) => {
    const config = normalizePreviewConfig(parameters);
    if (!config) return null;
    return config.path === '/' && typeof parameters.path !== 'string' ? { port: config.port } : config;
  },
  identity: (parameters) => (typeof parameters.port === 'number' ? `${parameters.port}` : ''),
  // Asked again with a path, the pin already open goes there.
  revisit: (existing, requested) => {
    if (typeof requested.path !== 'string' || typeof existing.port !== 'number') return null;
    const path = normalizePage(existing.port, requested.path);
    return path === normalizePage(existing.port, existing.path) ? null : { ...existing, path };
  },
};
