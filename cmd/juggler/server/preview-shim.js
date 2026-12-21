//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/* global window, document, location, history, navigator, parent, addEventListener, Document, Element, Request, XMLHttpRequest, MutationObserver, URL */

// The script the web preview puts first in every page of a previewed app
// (previewPage, preview_rewrite.go). A classic script, run before anything of
// the app's: it is inlined into the page, so it never contains a closing
// script tag. Its own element carries what the server tells it, in
// data-juggler-preview: {mount, port} for an app served at the root of its
// port, nothing for one served below the preview's prefix.
(() => {
  const script = document.currentScript;
  /** @type {{mount?: string, port?: number}} */
  let config = {};
  try {
    config = JSON.parse(script?.dataset.jugglerPreview || '{}');
  } catch {
    // Nothing to keep below a mount.
  }
  script?.remove();

  /**
   * In-memory stand-ins for document.cookie, localStorage and sessionStorage,
   * which throw in a sandboxed frame. Only what throws is replaced, so a page
   * that has them (a tab of its own on a browser that allows them) keeps the
   * real ones. Nothing persists: a reload starts the app afresh, as a private
   * window would.
   */
  const installStorage = () => {
    const memoryStorage = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };
    for (const name of ['localStorage', 'sessionStorage']) {
      try {
        void window[name];
      } catch {
        Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
      }
    }
    const jar = new Map();
    try {
      void document.cookie;
    } catch {
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        get() {
          return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
        },
        set(cookie) {
          const kv = String(cookie).split(';')[0];
          const i = kv.indexOf('=');
          if (i < 0) return;
          const k = kv.slice(0, i).trim();
          if (/max-age=0|expires=thu, 01 jan 1970/i.test(cookie)) jar.delete(k);
          else jar.set(k, kv.slice(i + 1));
        },
      });
    }
  };

  /**
   * For an app served at the root of its port, which writes URLs to its own
   * root: every URL its scripts hand the browser that would leave the mount
   * for the rest of this origin (or name the app's own loopback port) is put
   * below the mount. The page's markup and stylesheets come from the server
   * already rewritten; this is for what scripts build. A navigation by
   * assigning to location cannot be caught, and history is no concern: a
   * sandboxed document may not pushState another path at all.
   * @param {string} mount - The path the app is served below.
   * @param {number} port - The app's loopback port.
   */
  const installURLs = (mount, port) => {
    const inside = (path) => path === mount || path.startsWith(`${mount}/`);
    const loopback = ['localhost', '127.0.0.1', '[::1]'];
    /**
     * @param {unknown} value - A URL as the app gave it.
     * @param {boolean} [socket] - A WebSocket's, which must stay absolute.
     * @returns {unknown} It below the mount, or as it was.
     */
    const below = (value, socket = false) => {
      if (value === null || value === undefined) return value;
      let url;
      try {
        url = new URL(value instanceof URL ? value.href : String(value), document.baseURI);
      } catch {
        return value;
      }
      const web = url.protocol === 'http:' || url.protocol === 'https:';
      const ws = url.protocol === 'ws:' || url.protocol === 'wss:';
      if (!web && !(socket && ws)) return value;
      const ours = url.host === location.host;
      const app = url.port === String(port) && loopback.includes(url.hostname);
      if (!(ours || app) || (ours && inside(url.pathname))) return value;
      const rest = `${inside(url.pathname) ? '' : mount}${url.pathname}${url.search}${url.hash}`;
      if (!socket) return rest;
      return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${rest}`;
    };

    const fetchOriginal = window.fetch;
    window.fetch = function fetch(input, init) {
      if (input instanceof Request) {
        const fixed = below(input.url);
        return fetchOriginal.call(this, fixed === input.url ? input : new Request(String(fixed), input), init);
      }
      return fetchOriginal.call(this, below(input), init);
    };

    const xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
      return xhrOpen.call(this, method, below(url), ...rest);
    };

    /**
     * @param {string} name - A constructor on window taking a URL first.
     * @param {boolean} socket - Whether that URL is a WebSocket's.
     */
    const wrapConstructor = (name, socket) => {
      const original = window[name];
      if (typeof original !== 'function') return;
      window[name] = new Proxy(original, {
        construct(target, args, newTarget) {
          if (args.length) args[0] = below(args[0], socket);
          return Reflect.construct(target, args, newTarget);
        },
      });
    };
    wrapConstructor('WebSocket', true);
    wrapConstructor('EventSource', false);
    wrapConstructor('Worker', false);
    wrapConstructor('SharedWorker', false);

    if (typeof navigator.sendBeacon === 'function') {
      const beacon = navigator.sendBeacon;
      navigator.sendBeacon = function sendBeacon(url, data) {
        return beacon.call(this, below(url), data);
      };
    }

    // Element URL properties, set by a script.
    const properties = [
      ['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLLinkElement', 'href'], ['HTMLBaseElement', 'href'],
      ['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'], ['HTMLEmbedElement', 'src'],
      ['HTMLSourceElement', 'src'], ['HTMLTrackElement', 'src'], ['HTMLMediaElement', 'src'], ['HTMLInputElement', 'src'],
      ['HTMLFormElement', 'action'], ['HTMLButtonElement', 'formAction'], ['HTMLInputElement', 'formAction'],
      ['HTMLVideoElement', 'poster'], ['HTMLObjectElement', 'data'],
    ];
    for (const [type, property] of properties) {
      const proto = window[type]?.prototype;
      const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
      if (!descriptor?.set) continue;
      const set = descriptor.set;
      Object.defineProperty(proto, property, {
        ...descriptor,
        set(value) {
          set.call(this, below(value));
        },
      });
    }

    // The same, as attributes: set by a script, or arriving in markup it
    // inserts (innerHTML), which no setter sees.
    const attributes = ['href', 'src', 'action', 'formaction', 'poster', 'xlink:href'];
    /**
     * @param {Element} element - The element.
     * @param {string} name - An attribute's name.
     * @returns {boolean} Whether that attribute of it holds a URL.
     */
    const holdsURL = (element, name) => {
      const lower = String(name).toLowerCase();
      return attributes.includes(lower) || (lower === 'data' && element.localName === 'object');
    };
    const setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function setAttributeBelow(name, value) {
      return setAttribute.call(this, name, holdsURL(this, name) ? below(value) : value);
    };
    const selector = '[href],[src],[action],[formaction],[poster],object[data]';
    /** @param {Element} element - An element put into the page, with what is inside it. */
    const fixTree = (element) => {
      const found = element.matches(selector) ? [element] : [];
      for (const el of [...found, ...element.querySelectorAll(selector)]) {
        for (const attribute of el.attributes) {
          if (!holdsURL(el, attribute.name)) continue;
          const fixed = below(attribute.value);
          if (fixed !== attribute.value) setAttribute.call(el, attribute.name, fixed);
        }
      }
    };
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) fixTree(/** @type {Element} */ (node));
        }
      }
    }).observe(document, { childList: true, subtree: true });
  };

  /**
   * Lets the Web preview pin follow a previewed page and move it back and
   * forward. It speaks only in the pin's own frame — the one named
   * "juggler-preview" — and not in frames the app opens inside it.
   * - It tells the pin the page's path whenever it changes: on loading, on
   *   pushState and replaceState (marked replace, which renames the pin's
   *   entry rather than adding one), and on popstate and hashchange.
   * - Asked by the pin to traverse to a path, it goes there by the frame's own
   *   history when the entry that far away is that path — so a single-page app
   *   keeps its state — and otherwise loads it in place, with no new entry.
   * It never reads anything the pin sends but a path on this same origin.
   */
  const installNav = () => {
    if (window.name !== 'juggler-preview' || window.parent === window) return;
    const here = () => location.pathname + location.search + location.hash;
    let last = '';
    const tell = (replace) => {
      const h = here();
      if (h === last) return;
      last = h;
      parent.postMessage({ type: 'juggler-preview:location', href: h, replace: !!replace }, '*');
    };
    for (const k of ['pushState', 'replaceState']) {
      const f = history[k];
      history[k] = function told(...a) {
        const r = f.apply(this, a);
        tell(k === 'replaceState');
        return r;
      };
    }
    addEventListener('popstate', () => tell());
    addEventListener('hashchange', () => tell());
    addEventListener('message', (e) => {
      const d = e.data;
      if (e.source !== parent || !d || d.type !== 'juggler-preview:traverse' || typeof d.href !== 'string' || !/^\/(?![/\\])/.test(d.href)) return;
      try {
        const n = window.navigation;
        const cur = n && n.currentEntry;
        const to = cur && n.entries()[cur.index + (d.delta | 0)];
        if (to) {
          const u = new URL(to.url);
          if (u.pathname + u.search + u.hash === d.href) {
            n.traverseTo(to.key);
            return;
          }
        }
      } catch {
        // No Navigation API: load it in place.
      }
      location.replace(d.href);
    });
    tell();
  };

  installStorage();
  if (typeof config.mount === 'string' && config.mount.startsWith('/')) installURLs(config.mount, Number(config.port));
  installNav();
})();
