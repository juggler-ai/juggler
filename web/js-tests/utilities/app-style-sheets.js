//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The stylesheets a CSS-contract test holds to the app's rules.
 *
 * A vendored library's own sheet (`js/vendor/`, xterm's) is left out: it keeps
 * the library's conventions, not the app's, and it is linked only once the
 * first component that needs it mounts — so whether a lane holds it depends on
 * which suites ran there before, and a contract read over it passes or fails by
 * test order.
 * @module utilities/app-style-sheets
 */

/**
 * @returns {CSSStyleSheet[]} The document's sheets, less vendored ones.
 */
export function appStyleSheets() {
  return Array.from(document.styleSheets).filter((sheet) => !/\/js\/vendor\//.test(sheet.href ?? ''));
}
