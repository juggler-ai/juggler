//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The sessions page's entry point (web/machine/index.html): wires the page to
 * the machine server's control API, and to the desktop app when a window of
 * its shows the page (native-host.js), and mounts it.
 * @module machine/sessions-page
 */

// First: the page's settings go to the machine server before any module below
// reads one as it loads (settings-route.js).
import './settings-route.js';
import { hasNativeHost, reportFolderDropped } from '../sdk/lib/window-control.js';
import { createControlApi, readPageConfig } from './control-api.js';
import { desktopHost, olderAppNotice } from './native-host.js';
import { mountSessionsPage, pageTitle, paintedTheme, RELOAD_FRAME, relayFramerEvents } from './sessions-view.js';
import { APPEARANCE_EVENT, followFramerAppearance, mountHeaderButtons } from './header-buttons.js';
import { noteFramedServer } from '../js/services/settings-endpoint.js';
import { startShortcutStore } from '../js/services/shortcut-store.js';
import { reportFault } from '../js/utils/fault-report.js';
import { moveDeviceToName, takeMovedMarker } from './name-move.js';

/**
 * Load a distribution's panels (PageConfig.panels; sdk/lib/page-panels.js).
 * Each adds itself to the page's registry as it loads, which hands it to the
 * page however late, so nothing waits on them; one that fails to load costs
 * only itself.
 * @param {string[]} urls - The panel modules' URLs.
 */
function loadPanels(urls) {
  for (const url of urls) {
    import(url).catch((err) => { reportFault('page-panel', err, { url }); });
  }
}

/**
 * Take over the hooks the native side calls with the paths of a folder dropped
 * on the window, and hand them to the host, which announces the folder back.
 *
 * The native side reaches the page by ExecJS onto `window._wails`, and the
 * Wails runtime's own versions of these hooks cannot work here: each ends in
 * an RPC to `/wails/runtime`, a route only the Wails asset server answers,
 * whereas this page is served by Juggler's own server; and its drop handler
 * hit-tests the drop point against coordinates in window points, a unit page
 * zoom has already changed. These read the paths straight off the argument
 * list and let the host decide what they name.
 */
function installFolderDrop() {
  const w = /** @type {{_wails?: Record<string, unknown>}} */ (/** @type {unknown} */ (window));
  w._wails = w._wails || {};
  Object.assign(w._wails, {
    handleDragEnter: () => {},
    handleDragLeave: () => {},
    handleDragOver: () => {},
    handlePlatformFileDrop: (/** @type {string[]} */ paths) => { void reportFolderDropped(paths); },
  });
}

/**
 * The other computer's server a desktop window shows framed in this page, as
 * the app names it: ?server=, an http(s) address, ?frameCtl=, the control
 * address for the page framed, and ?serverName=, the name the server gave its
 * machine, if any; with the theme and zoom this page painted, which the framed
 * page wears.
 * @param {URLSearchParams} query - The page's query.
 * @returns {import('./sessions-view.js').FramedServer|null} The server, or
 *   null for a page framing none.
 */
function readFramed(query) {
  const server = query.get('server') || '';
  const frameCtl = query.get('frameCtl') || '';
  if (!server || !frameCtl) return null;
  try {
    const { protocol } = new URL(server);
    if (protocol !== 'http:' && protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const name = (query.get('serverName') || '').trim();
  const zoom = parseFloat(document.documentElement.style.fontSize) || 0;
  return {
    server, frameCtl, ...(name ? { name } : {}), ...paintedTheme(document.documentElement.dataset),
    ...(zoom > 0 ? { zoom } : {}),
  };
}

/**
 * Whether this page is one a device was just moved to, at the server's name
 * (name-move.js), taking the marker that says so out of the address, so a
 * bookmark made of it, or a reload, says nothing again. Only a page that owns
 * its window rewrites the address: a framed one shares its history.
 * @returns {boolean} It was moved here.
 */
function takeMovedNotice() {
  const { moved, search } = takeMovedMarker(window.location.search);
  if (!moved) return false;
  if (window.top === window) {
    try {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
    } catch {
      // The marker stays in the address; the notice is shown all the same.
    }
  }
  return true;
}

/** Title the page and its header bar, and mount it. */
function start() {
  // The user's keyboard shortcuts, before the header's keys are pressed.
  startShortcutStore();
  const config = readPageConfig();
  const moved = takeMovedNotice();
  const query = new URL(window.location.href).searchParams;
  // A desktop window on another computer's server is marked before the first
  // paint (index.html), as the app loads it with ?window=1&external=1. That
  // server's page framed in this machine's (?embed=1) is another computer's
  // too, and is loaded with no ?window.
  const embedded = query.get('embed') === '1';
  const host = hasNativeHost()
    ? desktopHost({ external: embedded || document.documentElement.dataset.externalServer === '1' })
    : null;
  // Only the app frames a server here, and only in a window it may switch.
  const framed = host?.switchServer ? readFramed(query) : null;
  if (host?.takesDroppedFolders && !framed) installFolderDrop();
  if (embedded && window.parent !== window) {
    relayFramerEvents(window, window.parent);
    followFramerAppearance(window);
  }
  if (framed) noteFramedServer(framed.name || new URL(framed.server).host);
  document.title = pageTitle(config, framed);
  // The header's zoom, theme and — for a viewer on this machine, whose
  // computer's settings they are — Settings. A page framing a server hands it
  // each change of theme and zoom, which sessions-view passes on.
  const actions = document.getElementById('sessions-actions');
  if (actions) {
    mountHeaderButtons(actions, {
      settings: config.local,
      onAppearance: (appearance) => {
        if (framed) window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: appearance }));
      },
    });
  }
  const root = document.getElementById('sessions-root');
  // A page framing another server shows none of this server's panels.
  if (!framed) loadPanels(config.panels || []);
  // A page framed on a ticket is loaded again by its framer, on a fresh one:
  // the ticket in its address is spent.
  const reload = embedded && window.parent !== window && query.has('ticket')
    ? () => { window.parent.postMessage({ type: RELOAD_FRAME }, '*'); }
    : undefined;
  if (root) {
    mountSessionsPage(root, {
      reload,
      api: createControlApi({ token: config.token, base: config.base }),
      config,
      host,
      notice: query.get('notice') || (host ? olderAppNotice(config.version) : ''),
      header: document.getElementById('sessions-title'),
      framed,
      movedTo: moved ? window.location.hostname : '',
    });
  }
  // A paired browser that came in at one of the server's IP addresses moves
  // onto its name, once the name answers from here. A desktop window, or a
  // page framed in one, is the app's to place. Once the user has touched the
  // page, it stays: the move would take them away from what they started.
  if (!host && !embedded && window.top === window && config.you?.kind === 'device' && config.nameHost) {
    let touched = false;
    const touch = () => { touched = true; };
    document.addEventListener('pointerdown', touch, { capture: true, once: true });
    document.addEventListener('keydown', touch, { capture: true, once: true });
    void moveDeviceToName(config, `${window.location.pathname}${window.location.search}`, {
      fetchImpl: (input, init) => fetch(input, init),
      go: (url) => { window.location.replace(url); },
      mark: true,
      still: () => !touched,
    });
  }
}

start();
