//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The domain filtering the WebSearch item applies to every search backend's
 * results. Pure: results in, results out.
 * @module juggler-core/context-items/web-search/result-filter
 */

/**
 * Check if host matches domain pattern (ported from Go)
 * @param {string} host - Hostname to check
 * @param {string} pattern - Domain pattern
 * @returns {boolean} True if matches
 */
export function matchesDomain(host, pattern) {
  if (host === pattern) {
    return true;
  }
  return host.endsWith('.' + pattern);
}

/**
 * Apply domain filters to results. A result whose URL does not parse is
 * dropped, since neither filter can be answered for it.
 * @template {{url: string}} T
 * @param {T[]} results - Search results
 * @param {string[]} [allowedDomains] - Allowed domains
 * @param {string[]} [blockedDomains] - Blocked domains
 * @returns {T[]} Filtered results
 */
export function filterResults(results, allowedDomains, blockedDomains) {
  return results.filter(result => {
    try {
      const resultUrl = new URL(result.url);
      const host = resultUrl.hostname.toLowerCase();

      // Check blocked domains
      if (blockedDomains && blockedDomains.length > 0) {
        for (const domain of blockedDomains) {
          if (matchesDomain(host, domain.toLowerCase())) {
            return false;
          }
        }
      }

      // Check allowed domains
      if (allowedDomains && allowedDomains.length > 0) {
        let allowed = false;
        for (const domain of allowedDomains) {
          if (matchesDomain(host, domain.toLowerCase())) {
            allowed = true;
            break;
          }
        }
        if (!allowed) return false;
      }

      return true;
    } catch {
      // Invalid URL, filter out
      return false;
    }
  });
}
