//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Devices asking to connect, for the owner to let in or turn away, at the top
 * of Connectivity under a heading counting them: an entry for each, saying who
 * it says it is and where it asked from. Letting one in takes the number its
 * own screen shows, which only someone looking at the device can know; the
 * server declines a request whose number is wrong. Shown wherever the owner
 * manages who can connect — on this machine, and on a device already paired
 * with it.
 *
 * One waiting has a box for its number on its own entry. While two or more
 * wait, each entry keeps only Decline, and one box under them lets in
 * whichever device shows the number typed into it — the number already says
 * which — with Decline all beside it. A number half typed moves with the
 * layout: into the shared box when a second request arrives, back to the
 * entry left when one goes.
 *
 * Entries are kept by request across redraws, so a number half typed
 * survives the list being told again.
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
 * @property {(number: string) => Promise<{id?: string}|void>} [approveNumber] - Lets
 *   in whichever request shows number, answering which; refused when none does.
 * @property {() => Promise<unknown>} [declineAll] - Turns every waiting request away.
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
    /** @type {Map<string, {ask: HTMLElement, input: HTMLInputElement, decline: HTMLButtonElement}>} @private - Each card's number box and its Decline alone, by id. */
    this._parts = new Map();
    /** @type {boolean} @private - The shared box answers the requests, not each card its own. */
    this._many = false;
    /** @type {HTMLInputElement|null} @private - The shared box's number field, while it is shown. */
    this._allInput = null;
    /** @type {HTMLDivElement} @private - The heading counting the requests. */
    this._heading = document.createElement('div');
    this._heading.className = 'connectivity-requests-title';
    section.replaceChildren(this._heading);
    /** @type {Set<string>} @private - The requests waiting, as last told. */
    this._waiting = new Set();
    /** @type {HTMLElement|null} @private - The box answering them all, while two or more wait. */
    this._all = null;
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
        this._parts.delete(id);
      }
    }
    for (const request of requests) {
      if (!this._cards.has(request.id)) {
        const card = this._card(request);
        this._cards.set(request.id, card);
        this._section.insertBefore(card, this._all);
      }
    }
    this._waiting = ids;
    this._showAll();
    this._section.hidden = this._cards.size === 0;
  }

  /**
   * Show the box answering every request while two or more wait, under
   * their entries, each then keeping only its Decline; take it away
   * otherwise, giving each entry its own box back. A number half typed moves
   * with the change. The box is kept across redraws, so a number half typed
   * survives.
   * @private
   */
  _showAll() {
    const count = this._waiting.size;
    this._heading.textContent = t('{count, plural, one {A device is asking to connect} other {# devices are asking to connect}}', { count: Math.max(count, 1) });
    const many = count >= 2 && !!this._api.approveNumber;
    const shared = count >= 2 && (many || !!this._api.declineAll);
    const typedShared = this._many ? this._allInput?.value || '' : '';
    if (shared && !this._all) this._all = this._allBox();
    if (!shared && this._all) {
      this._all.remove();
      this._all = null;
      this._allInput = null;
    }
    if (this._all && this._section.lastChild !== this._all) this._section.appendChild(this._all);
    if (many !== this._many) {
      const waiting = [...this._waiting].map((id) => this._parts.get(id));
      const allInput = this._allInput;
      if (many && allInput && !allInput.value) {
        // A number typed into the one entry moves to the shared box.
        allInput.value = waiting.find((p) => p?.input.value)?.input.value || '';
      } else if (!many && typedShared && waiting.length === 1) {
        // And back, to the entry left.
        const left = waiting[0];
        if (left && !left.input.value) left.input.value = typedShared;
      }
    }
    this._many = many;
    for (const [id, part] of this._parts) {
      if (this._cards.get(id)?.dataset.failed) continue;
      part.ask.hidden = many;
      part.decline.hidden = !many;
    }
  }

  /**
   * The box answering every request: a number to let in the device showing
   * it, and Decline all.
   * @private
   * @returns {HTMLElement} The box.
   */
  _allBox() {
    const box = document.createElement('div');
    box.className = 'connectivity-request connectivity-request-all';
    const form = document.createElement('form');
    form.className = 'connectivity-request-form';
    const error = document.createElement('div');
    error.className = 'connectivity-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    /** @type {HTMLButtonElement[]} */
    const buttons = [];
    /** @type {HTMLInputElement|null} */
    let input = null;
    /** @param {boolean} busy */
    const setBusy = (busy) => {
      for (const b of buttons) b.disabled = busy;
      if (input) input.disabled = busy;
    };
    const { approveNumber, declineAll } = this._api;
    if (approveNumber) {
      const ask = document.createElement('label');
      ask.className = 'connectivity-request-ask';
      ask.textContent = t('Let in the device showing this number:');
      const field = document.createElement('input');
      field.className = 'field-input field-input-sm connectivity-request-number';
      field.inputMode = 'numeric';
      field.autocomplete = 'off';
      field.maxLength = 2;
      field.setAttribute('aria-label', t('The number the device shows'));
      input = field;
      this._allInput = field;
      const approve = document.createElement('button');
      approve.type = 'submit';
      approve.className = 'btn btn-sm btn-primary';
      approve.textContent = t('Let in');
      buttons.push(approve);
      form.append(field, approve);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const number = field.value.replace(/\D/g, '');
        if (!number) {
          field.focus();
          return;
        }
        setBusy(true);
        error.hidden = true;
        this.pending = approveNumber(number).then((answer) => {
          setBusy(false);
          field.value = '';
          const id = answer && typeof answer.id === 'string' ? answer.id : '';
          if (id) this._drop(id);
        }, (err) => {
          setBusy(false);
          error.textContent = refusalText(err, t('No device asking to connect shows {number}.', { number }));
          error.hidden = false;
          field.select();
        });
      });
      ask.appendChild(form);
      box.appendChild(ask);
    }
    if (declineAll) {
      const decline = document.createElement('button');
      decline.type = 'button';
      decline.className = 'btn btn-sm btn-ghost';
      decline.textContent = t('Decline all');
      buttons.push(decline);
      decline.addEventListener('click', () => {
        setBusy(true);
        error.hidden = true;
        this.pending = declineAll().then(() => {
          setBusy(false);
          for (const id of [...this._waiting]) this._drop(id);
        }, (err) => {
          setBusy(false);
          error.textContent = refusalText(err, t('The requests could not be declined.'));
          error.hidden = false;
        });
      });
      if (approveNumber) form.appendChild(decline);
      else box.appendChild(decline);
    }
    box.appendChild(error);
    return box;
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

    const head = document.createElement('div');
    head.className = 'connectivity-request-head';
    const who = document.createElement('div');
    who.className = 'connectivity-request-who';
    const title = document.createElement('div');
    title.className = 'connectivity-request-title';
    title.textContent = t('{name} wants to connect', { name: request.name });
    const from = document.createElement('div');
    from.className = 'connectivity-note';
    from.textContent = fromLine(request);
    who.append(title, from);
    // Decline alone, for while the shared box lets devices in.
    const declineOnly = document.createElement('button');
    declineOnly.type = 'button';
    declineOnly.className = 'btn btn-sm btn-ghost';
    declineOnly.textContent = t('Decline');
    declineOnly.hidden = true;
    head.append(who, declineOnly);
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
    decline.className = 'btn btn-sm btn-ghost';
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
      declineOnly.disabled = busy;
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
      declineOnly.remove();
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
    const onDecline = () => {
      setBusy(true);
      this.pending = this._api.decline(request.id).then(() => {
        this._drop(request.id);
      }, (err) => {
        fail(refusalText(err, t('The request could not be declined.')));
      });
    };
    decline.addEventListener('click', onDecline);
    declineOnly.addEventListener('click', onDecline);

    this._parts.set(request.id, { ask, input, decline: declineOnly });
    card.append(head, ask, error);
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
    this._parts.delete(id);
    this._waiting.delete(id);
    this._showAll();
    this._section.hidden = this._cards.size === 0;
  }
}
