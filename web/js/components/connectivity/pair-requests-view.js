//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Devices asking to connect, for the owner to let in or turn away: a card for
 * each, saying who it says it is and where it asked from, with a box for the
 * number its own screen shows. Approving takes that number, which only
 * someone looking at the device can know; the server declines a request
 * whose number is wrong. Shown wherever the owner manages who can connect —
 * on this machine, and on a device already paired with it.
 *
 * Cards are kept by request across redraws, so a number half typed survives
 * the list being told again.
 * @module components/connectivity/pair-requests-view
 */

import { serverText, t } from '../../../sdk/lib/i18n.js';

/**
 * A device asking to connect, as the server lists it (never with its number).
 * @typedef {object} PairRequest
 * @property {string} id - The request's handle, to answer it by.
 * @property {string} name - The name it gives.
 * @property {string} addr - The address it asked from.
 * @property {string} via - How it arrived: "lan", "proxy", or a tunnel's mode.
 * @property {string} [expiresAt] - When the request ends.
 */

/**
 * How requests are answered. A refusal throws an error whose `message` (or a
 * server message it carries as `serverMessage`) says why.
 * @typedef {object} PairRequestsApi
 * @property {(id: string, number: string) => Promise<void>} approve - Lets it in on the number typed.
 * @property {(id: string) => Promise<void>} decline - Turns it away.
 */

/**
 * Where a request came from, in words.
 * @param {PairRequest} request
 * @returns {string} The line.
 */
function fromLine(request) {
  switch (request.via) {
    case 'lan':
      return t('From {addr}, on this network', { addr: request.addr });
    case 'proxy':
      return t('From {addr}, through a proxy on this computer', { addr: request.addr });
    default:
      // A data channel's caller has no address to show.
      if (!request.addr) return t('Through {way}', { way: request.via });
      return t('From {addr}, through {way}', { addr: request.addr, way: request.via });
  }
}

/**
 * What a refusal says.
 * @param {unknown} err
 * @param {string} fallback
 * @returns {string} The text.
 */
function refusalText(err, fallback) {
  const e = /** @type {{serverMessage?: unknown, detail?: unknown, message?: unknown}} */ (err || {});
  const server = e.serverMessage && typeof e.serverMessage === 'object' ? /** @type {{key?: unknown}} */ (e.serverMessage) : null;
  const english = typeof e.detail === 'string' ? e.detail : typeof e.message === 'string' ? e.message : '';
  return serverText(server, english) || fallback;
}

export class PairRequestsView {
  /**
   * @param {object} options
   * @param {HTMLElement} options.section - Where the cards are drawn; hidden while none wait.
   * @param {PairRequestsApi} options.api
   */
  constructor({ section, api }) {
    /** @private */
    this._section = section;
    /** @private */
    this._api = api;
    /** @type {Map<string, HTMLElement>} @private - Each request's card, by id. */
    this._cards = new Map();
    section.classList.add('connectivity-requests');
    section.hidden = true;
    /**
     * The last answer given, settled once it is shown.
     * @type {Promise<void>}
     */
    this.pending = Promise.resolve();
  }

  /**
   * Show the requests waiting: a card for each new one, and none for one that
   * has gone. A card already shown is left as it is.
   * @param {PairRequest[]} requests
   */
  show(requests) {
    const ids = new Set(requests.map((r) => r.id));
    for (const [id, card] of this._cards) {
      // A card saying why an answer failed stays until dismissed, though the
      // request it was for has gone (a wrong number declines it).
      if (!ids.has(id) && !card.dataset.failed) {
        card.remove();
        this._cards.delete(id);
      }
    }
    for (const request of requests) {
      if (!this._cards.has(request.id)) {
        const card = this._card(request);
        this._cards.set(request.id, card);
        this._section.appendChild(card);
      }
    }
    this._section.hidden = this._cards.size === 0;
  }

  /**
   * A request's card.
   * @private
   * @param {PairRequest} request
   * @returns {HTMLElement} The card.
   */
  _card(request) {
    const card = document.createElement('div');
    card.className = 'connectivity-request';
    card.dataset.request = request.id;

    const title = document.createElement('div');
    title.className = 'connectivity-request-title';
    title.textContent = t('{name} wants to connect', { name: request.name });
    const from = document.createElement('div');
    from.className = 'connectivity-note';
    from.textContent = fromLine(request);
    const ask = document.createElement('label');
    ask.className = 'connectivity-request-ask';
    ask.textContent = t('To let it in, type the number its screen shows:');

    const form = document.createElement('form');
    form.className = 'connectivity-request-form';
    const input = document.createElement('input');
    input.className = 'field-input field-input-sm connectivity-request-number';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.maxLength = 2;
    input.setAttribute('aria-label', t('The number {name} shows', { name: request.name }));
    const approve = document.createElement('button');
    approve.type = 'submit';
    approve.className = 'btn btn-sm btn-primary';
    approve.textContent = t('Let in');
    const decline = document.createElement('button');
    decline.type = 'button';
    decline.className = 'btn btn-sm';
    decline.textContent = t('Decline');
    form.append(input, approve, decline);
    ask.appendChild(form);

    const error = document.createElement('div');
    error.className = 'connectivity-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;

    /** @param {boolean} busy */
    const setBusy = (busy) => {
      approve.disabled = busy;
      decline.disabled = busy;
      input.disabled = busy;
    };
    /**
     * Say why an answer failed, and keep the card to say it until dismissed.
     * @param {string} text
     */
    const fail = (text) => {
      error.textContent = text;
      error.hidden = false;
      card.dataset.failed = '1';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'btn btn-sm';
      ok.textContent = t('OK');
      ok.addEventListener('click', () => { this._drop(request.id); });
      ask.replaceWith(ok);
    };

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const number = input.value.replace(/\D/g, '');
      if (!number) {
        input.focus();
        return;
      }
      setBusy(true);
      error.hidden = true;
      this.pending = this._api.approve(request.id, number).then(() => {
        this._drop(request.id);
      }, (err) => {
        // The server declines a request on a wrong number: the card says so.
        fail(refusalText(err, t('{name} could not be let in.', { name: request.name })));
      });
    });
    decline.addEventListener('click', () => {
      setBusy(true);
      this.pending = this._api.decline(request.id).then(() => {
        this._drop(request.id);
      }, (err) => {
        fail(refusalText(err, t('The request could not be declined.')));
      });
    });

    card.append(title, from, ask, error);
    return card;
  }

  /**
   * Take request id's card away, once answered.
   * @private
   * @param {string} id
   */
  _drop(id) {
    this._cards.get(id)?.remove();
    this._cards.delete(id);
    this._section.hidden = this._cards.size === 0;
  }
}
