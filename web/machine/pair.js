//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The pairing page's entry point (web/machine/pair.html): runs pair-view.js
 * against this window.
 * @module machine/pair
 */

import { pageURL } from '../js/utils/page-url.js';
import { readPairConfig, runPairPage } from './pair-view.js';

const root = document.getElementById('pair-root');
if (root) {
  void runPairPage({
    root,
    config: readPairConfig(document),
    where: { hash: window.location.hash, search: window.location.search },
    // Replaced, not pushed: Back from where it goes never lands on a spent code.
    // Through pageURL, so a page loaded into a link's own address goes on
    // within that link.
    go: (url) => { window.location.replace(pageURL(url)); },
    fetchImpl: (input, init) => fetch(input, init),
    framed: window.top !== window,
    origin: window.location.origin,
  });
}
