//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The pairing page (web/machine/pair.html): where a device that is not paired
 * with this Juggler server lands. Opened with a code in its address — the
 * link or QR another device showed — it pairs at once and goes on to `next`,
 * with nothing to tap. A device already paired goes straight on and leaves the
 * code unused. With no code, it names the computer to pair with, says where
 * its pairing QR is, and asks for the code shown with it. With a pairing
 * password set, it asks for the password first (machine/spake2plus.js, so
 * the password never crosses the network), the code and asking to connect
 * folded away under it.
 *
 * The code and `next` come from the fragment (`#code=…&next=…`), which reaches
 * no log, Referer or link-preview bot, or from the query, where a tunnel's
 * link puts them because its own fragment is the path. Pairing sets a cookie
 * the page never sees.
 * @module machine/pair-view
 */

import { serverText, t } from '../sdk/lib/i18n.js';
import { createCopyButton } from '../sdk/lib/copy-button.js';
import { pairingUrl, pairPasswordUrl, pairRequestsUrl, REQUEST_SECRET_HEADER } from './control-api.js';
import { moveDeviceToName } from './name-move.js';
import { passwordContext, passwordScalars, newPasswordProver, bytesToBase64, base64ToBytes } from './spake2plus.js';

/**
 * @typedef {object} PairConfig
 * @property {boolean} paired - The caller already holds a credential the server
 *   accepts, or needs none.
 * @property {string} base - The path the server is reached under ("" at the root).
 * @property {string} version - The server's version.
 * @property {string} [name] - The computer the server runs on, as it announces
 *   itself ("" or absent for none).
 * @property {string} [nameHost] - The server's checked .local name, with its
 *   port, for a page served on the LAN at an IP address: where the device
 *   moves once it reaches it (name-move.js). Absent for none.
 * @property {string} [machineId] - This machine's id: the one the name must
 *   answer with, and the one a password's exchange is bound to.
 * @property {boolean} [password] - A pairing password is set, which the page
 *   asks for first.
 */

/**
 * Read the page's configuration (#pair-config).
 * @param {Document} doc
 * @returns {PairConfig} The configuration, with defaults for what it lacks.
 */
export function readPairConfig(doc) {
  const el = doc.getElementById('pair-config');
  /** @type {Record<string, unknown>} */
  let raw = {};
  try {
    raw = JSON.parse(el?.textContent || '{}') || {};
  } catch {
    // An unreadable config pairs nothing; the page asks for a code.
  }
  return {
    paired: raw.paired === true,
    base: typeof raw.base === 'string' ? raw.base : '',
    version: typeof raw.version === 'string' ? raw.version : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    nameHost: typeof raw.nameHost === 'string' ? raw.nameHost : '',
    machineId: typeof raw.machineId === 'string' ? raw.machineId : '',
    password: raw.password === true,
  };
}

/**
 * `next` if it is a path on this server, else "/": where a device is sent is
 * never another site (machineserver localPath). A backslash or a control
 * character refuses it too: a browser reads \ as / and drops a tab or newline,
 * either of which can turn /…/host into //host.
 * @param {string|null|undefined} next
 * @returns {string} A path on this server.
 */
function localNext(next) {
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  if (!next || !next.startsWith('/') || next.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(next)) return '/';
  return next;
}

/**
 * The code and where to go next, as the page's address carries them: the
 * fragment's, else the query's, else the query of the path a link's own
 * fragment names (a P2P link, `#fp=…&/pair?code=…&next=…`, whose page is
 * loaded into the link's address).
 * @param {{hash: string, search: string}} where
 * @returns {{code: string, next: string}} The code ("" for none) and a path on this server.
 */
function pairParams(where) {
  const fragment = where.hash.replace(/^#/, '');
  const hash = new URLSearchParams(fragment);
  const query = new URLSearchParams(where.search);
  const at = fragment.indexOf('?');
  const linked = new URLSearchParams(at >= 0 ? fragment.slice(at + 1) : '');
  return {
    code: hash.get('code') || query.get('code') || linked.get('code') || '',
    next: localNext(hash.get('next') || query.get('next') || linked.get('next')),
  };
}

/**
 * A code as typed made comparable: capitals, with the dash it is shown with and
 * any spaces taken out (machineserver normalizeCode).
 * @param {string} typed
 * @returns {string} The code as the server compares it.
 */
function normalizeCode(typed) {
  return typed.replace(/[\s-]/g, '').toUpperCase();
}

/**
 * How redeeming went: paired, going on to next, or refused with what to say.
 * @typedef {{ok: true, next: string} | {ok: false, message: string}} RedeemResult
 */

/**
 * Redeem a code with the server.
 * @param {string} base
 * @param {string} code
 * @param {(input: string, init: RequestInit) => Promise<Response>} fetchImpl
 * @returns {Promise<RedeemResult>} How it went.
 */
async function redeemCode(base, code, fetchImpl) {
  let resp;
  try {
    resp = await fetchImpl(pairingUrl(base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: normalizeCode(code) }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    return { ok: false, message: t('Could not reach this Juggler server. Check the connection, then try again.') };
  }
  /** @type {Record<string, unknown>} */
  let body = {};
  try {
    body = (await resp.json()) || {};
  } catch {
    // No body to read: the status says what happened.
  }
  if (resp.ok) {
    return { ok: true, next: localNext(typeof body.next === 'string' ? body.next : '/') };
  }
  const message = /** @type {{key?: unknown}|null} */ (body.message && typeof body.message === 'object' ? body.message : null);
  const english = typeof body.error === 'string' ? body.error : '';
  return { ok: false, message: serverText(message, english) || t('That code did not work. Ask for a new one.') };
}

/**
 * The server's refusal, as its body says it: the message it was rendered
 * from, else its English, else fallback.
 * @param {Record<string, unknown>} body
 * @param {string} fallback
 * @returns {string} The line to show.
 */
function refusalText(body, fallback) {
  const message = /** @type {{key?: unknown}|null} */ (body.message && typeof body.message === 'object' ? body.message : null);
  return serverText(message, typeof body.error === 'string' ? body.error : '') || fallback;
}

/**
 * POST body as JSON to url, answering its status and decoded body; null
 * when the server could not be reached.
 * @param {(input: string, init: RequestInit) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {unknown} body
 * @returns {Promise<{ok: boolean, body: Record<string, unknown>}|null>} The answer.
 */
async function postJSON(fetchImpl, url, body) {
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    return null;
  }
  /** @type {Record<string, unknown>} */
  let answer = {};
  try {
    answer = (await resp.json()) || {};
  } catch {
    // No body to read: the status says what happened.
  }
  return { ok: resp.ok, body: answer };
}

/**
 * Pair with the password (machineserver password.go): open an exchange, derive
 * the password's secrets over its salt (the slow step, onChecking is told
 * before it), send the guess, check the server's confirmation — a mismatch is
 * a wrong password, known here without redeeming — then redeem the exchange
 * as a code is, going on to next.
 * @param {object} opts
 * @param {string} opts.base
 * @param {string} opts.machineId - The machine the exchange is bound to.
 * @param {string} opts.password - As typed.
 * @param {string} opts.next - Where to go once paired.
 * @param {(input: string, init: RequestInit) => Promise<Response>} opts.fetchImpl
 * @param {() => void} [opts.onChecking]
 * @returns {Promise<RedeemResult>} How it went.
 */
async function pairWithPassword({ base, machineId, password, next, fetchImpl, onChecking = () => {} }) {
  const unreachable = t('Could not reach this Juggler server. Check the connection, then try again.');
  const failed = t('Pairing with the password did not work. Try again.');
  const opened = await postJSON(fetchImpl, pairPasswordUrl(base), {});
  if (!opened) return { ok: false, message: unreachable };
  if (!opened.ok) return { ok: false, message: refusalText(opened.body, failed) };
  const { exchange, salt, iterations } = opened.body;
  if (typeof exchange !== 'string' || typeof salt !== 'string' || typeof iterations !== 'number') {
    return { ok: false, message: failed };
  }
  onChecking();
  let prover;
  try {
    const { w0, w1 } = await passwordScalars(password, base64ToBytes(salt), iterations);
    prover = newPasswordProver(passwordContext(machineId), w0, w1);
  } catch {
    return { ok: false, message: failed };
  }
  const answered = await postJSON(fetchImpl, pairPasswordUrl(base), { exchange, shareP: bytesToBase64(prover.shareP) });
  if (!answered) return { ok: false, message: unreachable };
  if (!answered.ok) return { ok: false, message: refusalText(answered.body, failed) };
  const { shareV, confirmV } = answered.body;
  if (typeof shareV !== 'string' || typeof confirmV !== 'string') return { ok: false, message: failed };
  let confirmP;
  try {
    confirmP = prover.finish(base64ToBytes(shareV), base64ToBytes(confirmV));
  } catch (e) {
    if (/** @type {{wrongPassword?: boolean}} */ (e)?.wrongPassword) {
      return { ok: false, message: t('That password is wrong. Check it, then try again.') };
    }
    return { ok: false, message: failed };
  }
  const paired = await postJSON(fetchImpl, pairingUrl(base), { exchange, confirmP: bytesToBase64(confirmP), next });
  if (!paired) return { ok: false, message: unreachable };
  if (!paired.ok) return { ok: false, message: refusalText(paired.body, failed) };
  return { ok: true, next: localNext(typeof paired.body.next === 'string' ? paired.body.next : next) };
}

/**
 * The control address of the desktop app window `next` was loaded in, if it
 * was one: the app's own loopback endpoint, as its windows' pages carry it
 * (?nativeCtl=). Anything else — another host, another scheme — is no app's.
 * @param {string} next - A path on this server, with its query.
 * @returns {string} The control address, without a trailing slash; '' for none.
 */
function appControlOf(next) {
  try {
    const ctl = new URL(next, 'http://page.invalid').searchParams.get('nativeCtl') || '';
    if (!ctl) return '';
    const u = new URL(ctl);
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return '';
    return ctl.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * Run the pairing page in root.
 *
 * Served at an IP address with the server's name in its config, the page
 * pairs the device here, then moves it onto the name if the name answers from
 * here (name-move.js), through a ticket bound to this device's address, going
 * on to next. It never sends a device to the name to pair: the name is not
 * proved to be this server, so a code or a password is typed only at the
 * address the device opened.
 *
 * Landed on in a desktop app's window (the page it was going to carries the
 * window's control address), it hands pairing to the app, which pairs the
 * computer once for every window rather than this window alone. Framed by
 * an older app, which cannot pair, it says to update that app, or to open the
 * address in a browser.
 * @param {object} deps
 * @param {HTMLElement} deps.root - Where the page draws.
 * @param {PairConfig} deps.config
 * @param {{hash: string, search: string}} deps.where - The page's address.
 * @param {(url: string) => void} deps.go - Leaves the page for url.
 * @param {(input: string, init: RequestInit) => Promise<Response>} deps.fetchImpl
 * @param {boolean} deps.framed - The page is framed by another (an older
 *   desktop app framing this server), where pairing cannot work.
 * @param {string} [deps.origin] - The page's origin, for the address a
 *   browser opens it at.
 * @returns {Promise<void>} Settles once the page has gone on or is showing
 *   what it asks.
 */
export async function runPairPage({ root, config, where, go, fetchImpl, framed, origin = '' }) {
  const doc = root.ownerDocument;
  const { code, next } = pairParams(where);
  const target = (/** @type {string} */ path) => `${config.base}${path}`;
  const name = config.name || '';
  if (framed) {
    drawOlderApp(root, name, `${origin}${config.base}/`);
    return;
  }
  // A desktop app's window is the app's to pair and move.
  const ctl = appControlOf(next);
  const nameHost = !ctl && config.nameHost ? config.nameHost : '';
  // Going on to path once paired: through the name when this device reaches
  // it there, else here. A name is served at the root (nameHostFor), so with
  // one the base is ''.
  const goOn = async (/** @type {string} */ path) => {
    if (nameHost && await moveDeviceToName(config, path, { fetchImpl, go, mark: isSessionsPage(path) })) return;
    go(target(path));
  };
  // The ways in the page offers: with a password set (and the machine it is
  // bound to named), the password first.
  const ways = {
    next,
    go: nameHost ? (/** @type {string} */ url) => { void goOn(url); } : go,
    fetchImpl, base: config.base, name, machineId: config.password ? config.machineId || '' : '',
  };

  if (config.paired) {
    await goOn(next);
    return;
  }
  if (code) {
    draw(root, { title: t('Pairing…') });
    const result = await redeemCode(config.base, code, fetchImpl);
    if (result.ok) {
      await goOn(result.next);
      return;
    }
    drawAsk(root, doc, { ...ways, error: result.message });
    return;
  }
  if (ctl) {
    const refused = await handToApp(root, ctl, next, fetchImpl);
    if (refused === null) return;
    drawAsk(root, doc, { ...ways, error: refused });
    return;
  }
  drawAsk(root, doc, { ...ways, error: '' });
}

/**
 * Whether next is the sessions page, which says once that the device moved.
 * @param {string} next - A path on this server, with its query.
 * @returns {boolean} It is.
 */
function isSessionsPage(next) {
  return next.split(/[?#]/)[0] === '/';
}

/**
 * Hand pairing to the desktop app whose window shows the page (its
 * pair-window action, at ctl), which pairs the computer and moves the window
 * on itself.
 * @param {HTMLElement} root
 * @param {string} ctl - The window's control address.
 * @param {string} next - Where the window was going.
 * @param {(input: string, init: RequestInit) => Promise<Response>} fetchImpl
 * @returns {Promise<string|null>} null once the app has taken it; else why
 *   not ('' for an app too old to), for the page to ask here instead.
 */
async function handToApp(root, ctl, next, fetchImpl) {
  draw(root, { title: t('Pairing this computer…') });
  let resp;
  try {
    resp = await fetchImpl(`${ctl}/pair-window?next=${encodeURIComponent(next)}`, { method: 'POST' });
  } catch {
    return '';
  }
  if (resp.ok) {
    draw(root, { title: t('Pairing this computer…'), text: t('Juggler is opening this computer’s pairing in this window.') });
    return null;
  }
  /** @type {{error?: unknown, message?: unknown}} */
  let body = {};
  try {
    body = (await resp.json()) || {};
  } catch {
    // An app that answers with no body predates pair-window.
  }
  const message = /** @type {{key?: unknown}|null} */ (body.message && typeof body.message === 'object' ? body.message : null);
  return serverText(message, typeof body.error === 'string' ? body.error : '');
}

/**
 * Draw what a page framed by an older desktop app says: that app cannot pair
 * here, so update it, or open the address in a browser on that computer.
 * @param {HTMLElement} root
 * @param {string} name - The computer this server runs on ('' for unnamed).
 * @param {string} address - This server's address.
 * @returns {void}
 */
function drawOlderApp(root, name, address) {
  const doc = root.ownerDocument;
  const card = draw(root, {
    title: name ? t('Update Juggler to connect to {name}', { name }) : t('Update Juggler to connect'),
    text: name
      ? t('{name} asks each computer to pair before it connects, and the Juggler app on this computer is too old to pair. Update it in Juggler’s Settings → Updates, then choose {name} again.', { name })
      : t('This Juggler server asks each computer to pair before it connects, and the Juggler app on this computer is too old to pair. Update it in Juggler’s Settings → Updates, then choose the server again.'),
  });
  const line = doc.createElement('p');
  line.className = 'pair-address';
  const link = doc.createElement('code');
  link.textContent = address;
  line.append(link, createCopyButton(address, 'btn btn-icon btn-neutral', t('Copy address')));
  card.append(paragraph(doc, t('Or open this address in a browser on this computer, which can ask to connect:'), 'pair-text'), line);
}

/**
 * Draw the page's frame — the logo over a card — and return the card, empty.
 * @param {HTMLElement} root
 * @returns {HTMLElement} The card, to draw the page's content in.
 */
function drawCard(root) {
  const doc = root.ownerDocument;
  const card = doc.createElement('section');
  card.className = 'pair-card';
  root.replaceChildren(logo(doc), card);
  return card;
}

/**
 * Draw a title, and text under it, in the page's card.
 * @param {HTMLElement} root
 * @param {{title: string, text?: string}} what
 * @returns {HTMLElement} The card.
 */
function draw(root, { title, text }) {
  const doc = root.ownerDocument;
  const card = drawCard(root);
  card.append(heading(doc, title));
  if (text) card.append(paragraph(doc, text, 'pair-text'));
  return card;
}

/**
 * The rule between the ways in, labelled "or".
 * @param {Document} doc
 * @returns {HTMLElement} The rule.
 */
function divider(doc) {
  const rule = doc.createElement('div');
  rule.className = 'pair-divider';
  rule.setAttribute('role', 'separator');
  const label = doc.createElement('span');
  label.textContent = t('or');
  rule.append(label);
  return rule;
}

/**
 * A number to type elsewhere, a tile for each digit: read whole (its
 * textContent is the number), and selectable as one.
 * @param {Document} doc
 * @param {string} number
 * @returns {HTMLElement} The number.
 */
function numberTiles(doc, number) {
  const shown = doc.createElement('div');
  shown.className = 'pair-number';
  for (const digit of number) {
    const tile = doc.createElement('span');
    tile.className = 'pair-digit';
    tile.textContent = digit;
    shown.append(tile);
  }
  return shown;
}

/**
 * Draw the form that asks for a code, with what went wrong last, if anything.
 * It names the computer to pair with — over a link that comes through another
 * site, the address bar names that site — and says where a code comes from:
 * Pair a device there, whose QR pairs this device with nothing to type.
 *
 * With a password set (machineId given), the password comes first, and the
 * code and asking are folded away under it; a refused code opens its fold.
 * @param {HTMLElement} root
 * @param {Document} doc
 * @param {{error: string, next: string, base: string, name: string, machineId?: string, go: (url: string) => void,
 *   fetchImpl: (input: string, init: RequestInit) => Promise<Response>, onEngage?: () => void}} opts -
 *   onEngage is told once the user types a code or a password, or asks to connect.
 * @returns {void}
 */
function drawAsk(root, doc, { error, next, base, name, machineId = '', go, fetchImpl, onEngage = () => {} }) {
  const form = doc.createElement('form');
  form.className = 'pair-form';
  const input = doc.createElement('input');
  input.className = 'field-input pair-code';
  input.name = 'code';
  input.autocomplete = 'one-time-code';
  input.autocapitalize = 'characters';
  input.spellcheck = false;
  input.placeholder = 'K7QM-2XPA'; // i18n-ignore: a code's shape, the same in every language
  input.setAttribute('aria-label', t('Pairing code'));
  input.maxLength = 16;
  const button = doc.createElement('button');
  button.type = 'submit';
  button.className = 'btn btn-primary';
  button.textContent = t('Pair');
  form.append(input, button);

  const errorLine = paragraph(doc, error, 'pair-error');
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = !error;

  const askBox = doc.createElement('div');
  askBox.className = 'pair-ask';
  const ask = () => {
    onEngage();
    void askToConnect(askBox, { next, base, name, go, fetchImpl });
  };
  const askButton = doc.createElement('button');
  askButton.type = 'button';
  askButton.className = 'btn btn-primary pair-ask-button';
  askButton.textContent = t('Ask to connect');
  askButton.addEventListener('click', ask);
  askBox.append(
    askButton,
    paragraph(doc, name
      ? t('{name} shows that this device is asking, and lets it in once someone there types the number this page then shows.', { name })
      : t('The computer running Juggler shows that this device is asking, and lets it in once someone there types the number this page then shows.'), 'pair-text pair-aside'),
  );

  // Asking is the way in; a code from Pair a device is the other, under a rule.
  const codeWay = doc.createElement('div');
  codeWay.className = 'pair-code-way';
  codeWay.append(
    paragraph(doc, name
      ? t('{name} lets in only the devices paired with it. On {name}, choose Pair a device beside the address you opened, on Juggler’s sessions page or in a session’s Settings → Connectivity. Scan the QR code it shows with this device: that pairs it, with nothing to type.', { name })
      : t('The computer running Juggler lets in only the devices paired with it. On it, choose Pair a device beside the address you opened, on Juggler’s sessions page or in a session’s Settings → Connectivity. Scan the QR code it shows with this device: that pairs it, with nothing to type.'), 'pair-text'),
    paragraph(doc, t('Can’t scan it? Type the code shown with the QR code:'), 'pair-text pair-label'),
    form,
    errorLine,
  );

  const card = drawCard(root);
  /** @type {HTMLInputElement|null} */
  let passwordInput = null;
  if (machineId) {
    const passwordWay = drawPasswordWay(doc, { base, name, machineId, next, go, fetchImpl, onEngage });
    passwordInput = passwordWay.input;
    const codeFold = fold(doc, t('Have a one-time code?'), codeWay);
    codeFold.open = !!error;
    card.append(
      heading(doc, name ? t('Enter the pairing password for {name}', { name }) : t('Enter the pairing password')),
      passwordWay.box,
      codeFold,
      fold(doc, t('No password? Ask to connect'), askBox),
    );
  } else {
    card.append(
      heading(doc, name ? t('Pair this device with {name}', { name }) : t('Pair this device')),
      askBox,
      divider(doc),
      codeWay,
    );
  }
  root.append(paragraph(doc, t('A device already paired with it can pair this one the same way, and juggler server pair prints a code in its terminal.'), 'pair-text pair-aside pair-foot'));

  input.addEventListener('input', onEngage);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    onEngage();
    const typed = normalizeCode(input.value);
    if (!typed) return;
    button.disabled = true;
    errorLine.hidden = true;
    void redeemCode(base, typed, fetchImpl).then((result) => {
      if (result.ok) {
        go(`${base}${result.next || next}`);
        return;
      }
      button.disabled = false;
      errorLine.textContent = result.message;
      errorLine.hidden = false;
      input.select();
    });
  });
  // Asking is the way in, so the code field takes the focus only once a code
  // was refused (on a phone, a focused field raises the keyboard over Ask);
  // with a password set, the password is the way in, and its box takes it.
  if (error) input.focus();
  else passwordInput?.focus();
}

/**
 * A way in folded away under its summary.
 * @param {Document} doc
 * @param {string} summary
 * @param {HTMLElement} content
 * @returns {HTMLDetailsElement} The fold, closed.
 */
function fold(doc, summary, content) {
  const details = doc.createElement('details');
  details.className = 'pair-fold';
  const label = doc.createElement('summary');
  label.textContent = summary;
  details.append(label, content);
  return details;
}

/**
 * The password's way in: a box for the password (with the computer's name as
 * the username beside it, hidden, so a password manager saves the two
 * together), Connect, and what went wrong last. Connect runs the exchange
 * (pairWithPassword) and goes on to next.
 * @param {Document} doc
 * @param {{base: string, name: string, machineId: string, next: string, go: (url: string) => void,
 *   fetchImpl: (input: string, init: RequestInit) => Promise<Response>, onEngage: () => void}} opts
 * @returns {{box: HTMLElement, input: HTMLInputElement}} The way in, and its box.
 */
function drawPasswordWay(doc, { base, name, machineId, next, go, fetchImpl, onEngage }) {
  const form = doc.createElement('form');
  form.className = 'pair-password-form';
  if (name) {
    const user = doc.createElement('input');
    user.type = 'text';
    user.name = 'username';
    user.autocomplete = 'username';
    user.value = name;
    user.hidden = true;
    form.append(user);
  }
  const input = doc.createElement('input');
  input.type = 'password';
  input.className = 'field-input pair-password';
  input.name = 'password';
  input.autocomplete = 'current-password';
  input.spellcheck = false;
  input.setAttribute('aria-label', t('Pairing password'));
  const button = doc.createElement('button');
  button.type = 'submit';
  button.className = 'btn btn-primary';
  button.textContent = t('Connect');
  form.append(input, button);

  const status = paragraph(doc, '', 'pair-text pair-aside pair-password-status');
  status.hidden = true;
  const errorLine = paragraph(doc, '', 'pair-error pair-password-error');
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = true;

  input.addEventListener('input', onEngage);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    onEngage();
    const password = input.value;
    if (!password || button.disabled) return;
    button.disabled = true;
    errorLine.hidden = true;
    status.textContent = t('Connecting…');
    status.hidden = false;
    void pairWithPassword({
      base, machineId, password, next, fetchImpl,
      onChecking: () => { status.textContent = t('Checking the password…'); },
    }).then((result) => {
      if (result.ok) {
        go(`${base}${result.next}`);
        return;
      }
      button.disabled = false;
      status.hidden = true;
      errorLine.textContent = result.message;
      errorLine.hidden = false;
      input.select();
    });
  });

  const box = doc.createElement('div');
  box.className = 'pair-password-way';
  box.append(form, status, errorLine);
  return { box, input };
}

/**
 * Ask the server to let this device in, in box: the number to type there, and
 * then, as the server answers, either on to next (the code it hands back
 * redeemed as any code is) or why not, with Ask again.
 * @param {HTMLElement} box - Where the request is shown.
 * @param {{next: string, base: string, name: string, go: (url: string) => void,
 *   fetchImpl: (input: string, init: RequestInit) => Promise<Response>}} opts
 * @returns {Promise<void>} Settles once the request is answered or has failed.
 */
async function askToConnect(box, { next, base, name, go, fetchImpl }) {
  const doc = box.ownerDocument;
  const named = name ? 'yes' : 'no';
  /** @param {string} text */
  const stop = (text) => {
    const again = doc.createElement('button');
    again.type = 'button';
    again.className = 'btn btn-primary';
    again.textContent = t('Ask again');
    again.addEventListener('click', () => { void askToConnect(box, { next, base, name, go, fetchImpl }); });
    box.replaceChildren(paragraph(doc, text, 'pair-text'), again);
  };
  box.replaceChildren(paragraph(doc, t('Asking {named, select, yes {{name}} other {the computer running Juggler}} to let this device in…', { named, name }), 'pair-text'));

  /** @type {Record<string, unknown>} */
  let asked;
  try {
    const resp = await fetchImpl(pairRequestsUrl(base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ next }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    asked = (await resp.json().catch(() => null)) || {};
    if (!resp.ok) {
      const message = /** @type {{key?: unknown}|null} */ (asked.message && typeof asked.message === 'object' ? asked.message : null);
      stop(serverText(message, typeof asked.error === 'string' ? asked.error : '') || t('Could not reach this Juggler server. Check the connection, then try again.'));
      return;
    }
  } catch {
    stop(t('Could not reach this Juggler server. Check the connection, then try again.'));
    return;
  }
  const id = typeof asked.id === 'string' ? asked.id : '';
  const secret = typeof asked.secret === 'string' ? asked.secret : '';
  const number = typeof asked.number === 'string' ? asked.number : '';

  let withdrawn = false;
  const cancel = doc.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-sm btn-ghost';
  cancel.textContent = t('Cancel');
  cancel.addEventListener('click', () => {
    withdrawn = true;
    void fetchImpl(pairRequestsUrl(base, id), { method: 'DELETE', headers: { [REQUEST_SECRET_HEADER]: secret }, credentials: 'same-origin' }).catch(() => {});
    stop(t('You withdrew the request.'));
  });
  const status = doc.createElement('div');
  status.className = 'pair-status';
  const waiting = doc.createElement('span');
  waiting.className = 'pair-waiting';
  waiting.textContent = t('Waiting to be let in.');
  status.append(waiting, cancel);
  box.replaceChildren(
    paragraph(doc, t('On {named, select, yes {{name}} other {the computer running Juggler}}, or on a device already paired with it, open Juggler’s sessions page and type this number where it shows this device asking to connect:', { named, name }), 'pair-text'),
    numberTiles(doc, number),
    status,
    paragraph(doc, t('On a computer with no screen, run juggler server approve {number} in its terminal.', { number }), 'pair-text pair-aside'),
  );

  for (;;) {
    /** @type {Record<string, unknown>} */
    let answer = {};
    let gone = false;
    try {
      const resp = await fetchImpl(`${pairRequestsUrl(base, id)}?wait=1`, {
        method: 'GET',
        headers: { [REQUEST_SECRET_HEADER]: secret },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      gone = resp.status === 404;
      answer = (await resp.json().catch(() => null)) || {};
    } catch {
      if (!withdrawn) stop(t('Could not reach this Juggler server. Check the connection, then try again.'));
      return;
    }
    if (withdrawn) return;
    const state = gone ? 'expired' : answer.state;
    if (state === 'pending') continue;
    if (state === 'approved' && typeof answer.code === 'string') {
      box.replaceChildren(paragraph(doc, t('Pairing…'), 'pair-text'));
      const result = await redeemCode(base, answer.code, fetchImpl);
      if (result.ok) {
        go(`${base}${result.next || next}`);
        return;
      }
      stop(result.message);
      return;
    }
    stop(state === 'declined'
      ? t('{named, select, yes {{name}} other {The computer running Juggler}} turned this device away.', { named, name })
      : t('No one let this device in before the request ran out.'));
    return;
  }
}

/**
 * The Juggler wordmark: a mask over the text colour (pair.css), so it
 * follows the theme, as the app's other logos do.
 * @param {Document} doc
 * @returns {HTMLElement} The logo.
 */
function logo(doc) {
  const mark = doc.createElement('div');
  mark.className = 'pair-logo';
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

/**
 * @param {Document} doc
 * @param {string} text
 * @returns {HTMLHeadingElement} The page's heading.
 */
function heading(doc, text) {
  const h = doc.createElement('h1');
  h.className = 'pair-title';
  h.textContent = text;
  return h;
}

/**
 * @param {Document} doc
 * @param {string} text
 * @param {string} className
 * @returns {HTMLParagraphElement} A paragraph of text.
 */
function paragraph(doc, text, className) {
  const p = doc.createElement('p');
  p.className = className;
  p.textContent = text;
  return p;
}
