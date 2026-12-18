//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Links in terminal output to servers on the machine.
 *
 * A dev server announces itself with a line such as
 * `Local: http://localhost:5173/`. In command output that is plain text; here
 * it becomes a link, and the link guard (services/link-guard.js) opens a plain
 * click on it on the Pinboard, where it can be seen from whichever machine the
 * viewer is on. Only loopback addresses with a port are linked: they name a
 * server on the machine the command ran on, which is what the Pinboard shows,
 * and any other URL in output is as likely to be a fragment of something else.
 * @module utils/loopback-links
 */

import { FILE_REFS_ATTR } from './file-refs.js';

/** A loopback http URL with an explicit port, up to whitespace or a closing quote or bracket. */
const LOOPBACK_URL_RE = /\bhttp:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:[/?#][^\s"'<>`)\]}]*)?/g;

/** Punctuation that ends a sentence rather than a URL. */
const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/;

/**
 * The loopback URLs in a run of text, with where each is.
 * @param {string} text - The text.
 * @returns {Array<{start: number, end: number, url: string}>} The URLs, in order.
 */
export function findLoopbackURLs(text) {
  const found = [];
  for (const match of text.matchAll(LOOPBACK_URL_RE)) {
    const url = match[0].replace(TRAILING_PUNCTUATION_RE, '');
    const start = match.index ?? 0;
    found.push({ start, end: start + url.length, url });
  }
  return found;
}

/**
 * Link the loopback URLs in the text of every element in `scope` carrying
 * {@link FILE_REFS_ATTR}, `scope` included. Text already inside a link is left
 * alone, so decorating the same element again adds nothing; each URL is split
 * out of its text node, so the styling around it is kept.
 * @param {ParentNode & Node} scope - What to search for opted-in elements.
 */
export function decorateLoopbackLinks(scope) {
  /** @type {Element[]} */
  const opted = [...scope.querySelectorAll(`[${FILE_REFS_ATTR}]`)];
  if (scope instanceof Element && scope.hasAttribute(FILE_REFS_ATTR)) opted.unshift(scope);
  /** @type {Array<{node: Text, hits: Array<{start: number, end: number, url: string}>}>} */
  const scanned = [];
  /** @type {Set<Text>} */
  const seen = new Set();
  for (const el of opted) {
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = /** @type {Text|null} */ (walker.nextNode()); node; node = /** @type {Text|null} */ (walker.nextNode())) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (!node.data.includes('http://') || node.parentElement?.closest('a')) continue;
      const hits = findLoopbackURLs(node.data);
      if (hits.length) scanned.push({ node, hits });
    }
  }
  for (const { node, hits } of scanned) {
    // Last hit first, so splitting off the tail leaves the earlier offsets valid.
    for (const { start, end, url } of [...hits].reverse()) {
      const hit = node.splitText(start);
      hit.splitText(end - start);
      const anchor = node.ownerDocument.createElement('a');
      anchor.href = url;
      /** @type {ParentNode} */ (hit.parentNode).replaceChild(anchor, hit);
      anchor.appendChild(hit);
    }
  }
}
