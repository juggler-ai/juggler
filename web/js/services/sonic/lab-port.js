//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The Soundscape Lab, as Settings reaches it: a port, so the Notifications tab
 * imports neither the lab (which follows the registries) nor the Pinboard.
 * The Settings drawn on the machine server's sessions page has neither, and no
 * import map for what they import. `app.js` registers the port; where nothing
 * has, {@link labPort} answers null and Settings offers no lab.
 * @module services/sonic/lab-port
 */

/**
 * @typedef {object} LabPort
 * @property {(choice: import('./soundscapes.js').SoundscapeChoice, purpose: import('juggler/soundscape').SoundPurpose) => void} hearOnce - Play one purpose's sound alone (`lab.js` `hearOnce`).
 * @property {() => boolean} canOpen - Whether the Soundscape Lab pin can be opened (its extension is on).
 * @property {(config: Record<string, string>) => void} open - Open the Soundscape Lab pin on this config.
 */

/** @type {LabPort|null} */
let port = null;

/**
 * Register the lab's port.
 * @param {LabPort|null} next - The port, or null for none.
 * @returns {() => void} Puts back the port registered before.
 */
export function registerLabPort(next) {
  const previous = port;
  port = next;
  return () => { port = previous; };
}

/** @returns {LabPort|null} The lab's port, or null where there is no lab. */
export function labPort() {
  return port;
}
