//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The Web preview pin's decisions, kept apart from its DOM so the agent's
 * descriptor can share them in the engine worker and a test can ask them
 * directly: what a config is, and which URL shows the page to this viewer.
 * @module lib/web-preview
 */

/** The longest path a config keeps. */
const MAX_PREVIEW_PATH = 2048;

/**
 * @typedef {object} PreviewConfig
 * @property {number} port - The loopback port on the server's machine.
 * @property {string} path - The page below the app's root, starting with '/'.
 */

/**
 * A port as a number, or 0 when it is not one.
 * @param {unknown} value - A number, or a string of digits, optionally after a colon.
 * @returns {number} The port, 1–65535, or 0.
 */
export function parsePort(value) {
  const text = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim().replace(/^:/, '') : '');
  if (!/^\d{1,5}$/.test(text)) return 0;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : 0;
}

/**
 * A path as the pin keeps it: starting with one '/', never a URL of its own.
 * @param {unknown} value - The requested path.
 * @returns {string} The path, '/' for none.
 */
function normalizePath(value) {
  if (typeof value !== 'string') return '/';
  let path = value.trim().slice(0, MAX_PREVIEW_PATH);
  // A full URL to the port names its path; anything else with a scheme is not a page of this app.
  const url = /^https?:\/\/[^/?#]*(.*)$/i.exec(path);
  if (url) path = url[1] ?? '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return '/';
  // Leading slashes collapse to one, so '//host' can never leave the app.
  path = `/${path.replace(/^[/\\]+/, '')}`;
  return path;
}

/**
 * A page of the app on a port, as a config keeps it: {@link normalizePath},
 * less any preview prefix ({@link pageBelowPrefix}).
 * @param {number} port - The port.
 * @param {unknown} value - The requested path.
 * @returns {string} The path, '/' for the root.
 */
export function normalizePage(port, value) {
  return pageBelowPrefix({ port, path: normalizePath(value) });
}

/**
 * Collapse a config, stored or requested, to one spelling.
 * @param {unknown} config - The config.
 * @returns {PreviewConfig|null} It, or null when it names no port.
 */
export function normalizePreviewConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const c = /** @type {Record<string, unknown>} */ (config);
  const port = parsePort(c.port);
  if (!port) return null;
  return { port, path: normalizePage(port, c.path) };
}

/**
 * The config `/preview` asks for: a port, then optionally a page of it
 * (`5173`, `:5173 /about`), or a loopback link (`http://localhost:5173/about`).
 * A bare `localhost:5173` is read as that link.
 * @param {string[]} args - The words after the command.
 * @param {string} ownOrigin - This page's origin, never previewed.
 * @returns {PreviewConfig|null} The config, or null when they name no port.
 */
export function parsePreviewArgs(args, ownOrigin) {
  const [first = '', second] = args.filter(Boolean);
  if (!first) return null;
  if (/^https?:\/\//i.test(first) || /^(localhost|127\.|\[::1\])/i.test(first)) {
    const url = /^https?:\/\//i.test(first) ? first : `http://${first}`;
    return previewConfigFromURL(url, ownOrigin);
  }
  const port = parsePort(first);
  if (!port) return null;
  return { port, path: normalizePage(port, second ?? '/') };
}

/**
 * Whether a host name is this machine's loopback.
 * @param {string} hostname - `location.hostname`.
 * @returns {boolean} True for localhost, 127.0.0.0/8 and ::1.
 */
function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host) || host === '::1';
}

/**
 * The config that previews a link, when it is to a page on the machine: plain
 * http, a loopback host, and not this page's own server.
 * @param {string} url - The absolute URL.
 * @param {string} ownOrigin - This page's origin, never previewed.
 * @returns {PreviewConfig|null} The config, or null for any other link.
 */
export function previewConfigFromURL(url, ownOrigin) {
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) return null;
  if (parsed.origin === ownOrigin || parsed.username || parsed.password) return null;
  return normalizePreviewConfig({ port: parsed.port || '80', path: `${parsed.pathname}${parsed.search}${parsed.hash}` });
}

/**
 * How this viewer can see a page served on the server's machine:
 * - `direct` — the viewer is on that machine (its page is on loopback), so it
 *   frames the port itself, with nothing between it and the app;
 * - `proxy` — the viewer is elsewhere and reached the server over the network,
 *   so the page comes through the server's preview route;
 * - `unavailable` — the viewer reached the server through juggler.studio's
 *   peer-to-peer link, which carries no framed page: a service worker does not
 *   serve a sandboxed frame, and nothing carries its WebSockets.
 * @param {{hostname: string, peerLink: boolean}} viewer - Where this page was loaded from.
 * @returns {'direct'|'proxy'|'unavailable'} The way.
 */
export function previewMode(viewer) {
  if (viewer.peerLink) return 'unavailable';
  return isLoopbackHost(viewer.hostname) ? 'direct' : 'proxy';
}

/**
 * The page a path names below the preview prefix. A dev server started with
 * the prefix as its base prints its URLs with the prefix in them, and a link
 * to one carries it: that is the app's root, not a page below it. Any
 * session's prefix is taken off, since a link outlives the session it was
 * printed in.
 * @param {PreviewConfig} config - The pin's config.
 * @returns {string} The path, starting with '/'.
 */
function pageBelowPrefix(config) {
  const prefixed = new RegExp(`^(?:/p/[^/?#]+)?/preview/[^/?#]+/${config.port}(?=[/?#]|$)`);
  const rest = config.path.replace(prefixed, '');
  return rest.startsWith('/') ? rest : `/${rest}`;
}

/**
 * The URL that shows a page of the app.
 * @param {'direct'|'proxy'} mode - From {@link previewMode}.
 * @param {PreviewConfig} config - The pin's config.
 * @param {{url: string, keep: boolean, prefix: string}} status - What the server said on opening the port.
 * @returns {string} Absolute for `direct`; server-relative for `proxy`.
 */
export function previewURL(mode, config, status) {
  const rest = pageBelowPrefix(config).replace(/^\//, '');
  if (mode === 'proxy') {
    return `${status.url.replace(/\/?$/, '/')}${rest}`;
  }
  // An app started with the preview prefix as its base serves nothing at its root.
  const base = status.keep && status.prefix ? `${status.prefix.replace(/\/$/, '')}/${config.port}/` : '/';
  return `http://localhost:${config.port}${base}${rest}`;
}

/**
 * Whether to suggest a base path: through the preview route an app at the
 * root of its port has its URLs kept below the preview, but cannot route by
 * path — a router reads the preview's prefix in location.pathname, and a
 * sandboxed page may not pushState another path.
 * @param {'direct'|'proxy'|'unavailable'} mode - From {@link previewMode}.
 * @param {{keep: boolean}} status - What the server said on opening the port.
 * @returns {boolean} True when the base-path advice applies.
 */
export function needsBasePath(mode, status) {
  return mode === 'proxy' && !status.keep;
}
