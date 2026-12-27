//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Moving a device onto the server's .local name. A page the machine server
 * served at one of its IP addresses to a device on the LAN is handed the
 * server's checked name (`nameHost`, e.g. juggler-mac.local:3939) and its
 * machine id. A cookie is for one host, and DHCP can give this computer a
 * new IP address, so a device paired at an address loses its pairing when
 * that changes; at the name it keeps it.
 *
 * Whether this device can reach the name is checked from the device itself:
 * GET http://<name>/api/version, which answers this page's origin by CORS, must
 * come back within NAME_CHECK_MS naming the same machine. Anything else —
 * a name the device cannot resolve, a browser that blocks the request, another
 * machine answering — leaves the device where it is.
 *
 * Then a paired device spends a ticket minted on its own credential at the
 * name's /pair/enter, which gives it the same credential's cookie there and
 * sends it on (moveDeviceToName). A device not yet paired pairs first, at the
 * address it opened. The name is not proved to be this server (the machine id
 * is public), so nothing is typed there, and the ticket is bound to this
 * device's address (POST /api/pair/ticket?bind=1): handed to whatever answers
 * for the name in this server's place, it is no use to it. The sessions page
 * it lands on is marked (MOVED_PARAM) to say once where it now is.
 * @module machine/name-move
 */

import { pairTicketUrl } from './control-api.js';

/** How long the name has to answer before the device stays where it is. */
export const NAME_CHECK_MS = 4000;

/**
 * The query parameter that marks a sessions page a device was moved to, for
 * it to say so once (takeMovedMarker).
 */
export const MOVED_PARAM = 'movedToName';

/**
 * Where the page may move its device, as the server's config names it.
 * @typedef {object} NameTarget
 * @property {string} [nameHost] - The server's checked .local name with its
 *   port; absent where there is nowhere better to go.
 * @property {string} [machineId] - The machine id the name must answer with.
 * @property {string} [base] - The path the page was reached under ('' at the root).
 */

/**
 * @typedef {(input: string, init: RequestInit) => Promise<Response>} FetchImpl
 */

/**
 * Whether this device reaches the server at its name: /api/version there
 * answers in time with this server's machine id.
 * @param {NameTarget} target
 * @param {FetchImpl} fetchImpl
 * @returns {Promise<boolean>} It does; false on any failure.
 */
export async function nameAnswers({ nameHost = '', machineId = '' }, fetchImpl) {
  if (!nameHost || !machineId) return false;
  const abort = new AbortController();
  const timer = setTimeout(() => { abort.abort(); }, NAME_CHECK_MS);
  try {
    // Another origin, the name's, served at its root (nameHostFor): no base applies.
    // eslint-disable-next-line juggler/no-absolute-api-url -- the name's own origin, not this page's
    const resp = await fetchImpl(`http://${nameHost}/api/version`, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: abort.signal,
    });
    if (!resp.ok) return false;
    const body = /** @type {{machineId?: unknown}|null} */ (await resp.json());
    return body?.machineId === machineId;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * path with the marker that says a device was moved there.
 * @param {string} path - A path on this server, with its query and fragment.
 * @returns {string} The path, marked, its fragment kept last.
 */
function marked(path) {
  const hashAt = path.indexOf('#');
  const fragment = hashAt >= 0 ? path.slice(hashAt) : '';
  const rest = hashAt >= 0 ? path.slice(0, hashAt) : path;
  const at = rest.indexOf('?');
  const query = new URLSearchParams(at >= 0 ? rest.slice(at + 1) : '');
  query.set(MOVED_PARAM, '1');
  return `${at >= 0 ? rest.slice(0, at) : rest}?${query}${fragment}`;
}

/**
 * Move a paired device onto the name, if this device reaches it there: mint a
 * ticket on its credential here, and go to the name's /pair/enter with it,
 * which sets the same credential's cookie for the name and goes on to path.
 * @param {NameTarget} target
 * @param {string} path - Where to go on to at the name: a path on this server, with its query.
 * @param {object} deps
 * @param {FetchImpl} deps.fetchImpl
 * @param {(url: string) => void} deps.go - Leaves the page for url.
 * @param {boolean} [deps.mark] - Mark path for the notice (MOVED_PARAM).
 * @param {() => boolean} [deps.still] - Whether moving is still wanted once
 *   the name has answered; the user may have started something here.
 * @returns {Promise<boolean>} Whether it went.
 */
export async function moveDeviceToName(target, path, { fetchImpl, go, mark = false, still = () => true }) {
  if (!target.nameHost || !await nameAnswers(target, fetchImpl) || !still()) return false;
  let ticket = '';
  try {
    // Bound to this device's address: the name is not proved to be this
    // server, and a ticket whatever answers there is handed is then no use
    // to it here.
    const resp = await fetchImpl(`${pairTicketUrl(target.base)}?bind=1`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const body = resp.ok ? /** @type {{ticket?: unknown}|null} */ (await resp.json()) : null;
    ticket = typeof body?.ticket === 'string' ? body.ticket : '';
  } catch {
    // No ticket: the device stays here.
  }
  if (!ticket || !still()) return false;
  const next = mark ? marked(path) : path;
  go(`http://${target.nameHost}/pair/enter?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`);
  return true;
}

/**
 * Read and take out the marker a moved device's page carries.
 * @param {string} search - The page's query, with its '?' or empty.
 * @returns {{moved: boolean, search: string}} Whether it was marked, and the
 *   query without the marker ('' for none left).
 */
export function takeMovedMarker(search) {
  const query = new URLSearchParams(search);
  const moved = query.get(MOVED_PARAM) === '1';
  query.delete(MOVED_PARAM);
  const rest = query.toString();
  return { moved, search: rest ? `?${rest}` : '' };
}
