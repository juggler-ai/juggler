//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A stand-in for Web Locks over a BroadcastChannel, for a page that has none:
 * one served over plain HTTP from another machine is not a secure context, and
 * browsers offer Web Locks only to secure ones. It answers the same `request`
 * as `navigator.locks`, so ambient sounds use either without knowing which.
 *
 * **Claims.** A window that takes a lock says so on the channel with a claim:
 * whether it stole it (a window taking focus) or only asked, when, and who it
 * is. Every window settles a clash between two claims the same way, so exactly
 * one survives: a steal beats an ask; between two steals the later wins, as the
 * window in front should; between two asks the earlier wins, so a window
 * opened in the background never takes the lock from one that holds it. The
 * holder answers a claim it beats with its own again, so the newcomer learns
 * it lost; until then the newcomer holds the lock for a moment, which ambient
 * sounds take up silently.
 *
 * **Release.** A holder that lets go, or whose page goes, says so; every
 * window waiting then asks at once and the rule above picks one. A page that
 * dies without a word leaves the others waiting until one of them steals.
 *
 * Window clocks are one machine's, and each claim is stamped later than any
 * this window has heard, so a steal always beats what came before it.
 * @module services/sonic/channel-locks
 */

/**
 * @typedef {object} ChannelLike
 * @property {(message: unknown) => void} postMessage - Sends to every other window's channel of the same name.
 * @property {(fn: (data: unknown) => void) => void} listen - Hears the others.
 */

/**
 * @typedef {object} ChannelLocksDeps
 * @property {(name: string) => ChannelLike} open - Opens a channel.
 * @property {string} id - This window, unique among the windows on the channel.
 * @property {() => number} now - Wall-clock milliseconds, shared by the windows on the channel.
 * @property {(fn: () => void) => void} onUnload - Runs `fn` as the page goes.
 */

/**
 * @typedef {object} Claim
 * @property {boolean} steal - Taken from whoever held it, rather than asked for.
 * @property {number} t - When, on {@link ChannelLocksDeps.now}'s clock.
 * @property {string} id - Whose.
 */

/**
 * @typedef {object} Req
 * @property {(lock: unknown) => unknown} cb - Runs while the lock is held.
 * @property {(value: unknown) => void} resolve - Settles the request with `cb`'s result.
 * @property {(error: unknown) => void} reject - Settles it with a failure.
 * @property {boolean} done - Settled.
 */

/**
 * Whether claim `a` beats claim `b`. Every window decides alike.
 * @param {Claim} a
 * @param {Claim} b
 * @returns {boolean} True when `a` keeps the lock.
 */
function beats(a, b) {
  if (a.steal !== b.steal) return a.steal;
  if (a.t !== b.t) return a.steal ? a.t > b.t : a.t < b.t;
  return a.id > b.id;
}

/**
 * @param {unknown} data
 * @returns {data is Claim} Whether `data` is a well-formed claim.
 */
const isClaim = (data) => {
  const c = /** @type {Record<string, unknown>|null} */ (data);
  return !!c && typeof c.steal === 'boolean' && typeof c.t === 'number' && typeof c.id === 'string';
};

/** @returns {ChannelLocksDeps} The browser's own. */
function browserDeps() {
  return {
    open: (name) => {
      const channel = new BroadcastChannel(name);
      return {
        postMessage: (message) => { channel.postMessage(message); },
        listen: (fn) => { channel.onmessage = (event) => { fn(event.data); }; },
      };
    },
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    now: () => Date.now(),
    onUnload: (fn) => { window.addEventListener('pagehide', fn); },
  };
}

/**
 * Locks shared by the windows of this origin over BroadcastChannels.
 * @param {Partial<ChannelLocksDeps>} [deps] - Overrides of the browser's own, for tests.
 * @returns {import('./sound-owner.js').LockManagerLike} The locks.
 */
export function createChannelLocks(deps = {}) {
  /** @type {ChannelLocksDeps} */
  const d = { ...browserDeps(), ...deps };
  /** @type {Map<string, ReturnType<typeof lockFor>>} */
  const locks = new Map();
  let latest = 0;

  /**
   * One lock name: its channel, and what this window knows of it.
   * @param {string} name
   * @returns {{ request: (options: { steal?: boolean, signal?: AbortSignal }, req: Req) => void, unload: () => void }} The lock.
   */
  function lockFor(name) {
    const channel = d.open(name);
    /** @type {{ req: Req, claim: Claim }|null} The request of this window holding it. */
    let held = null;
    /** @type {Claim|null} Another window holding it, as last heard. */
    let other = null;
    /** @type {Req[]} This window's requests waiting for it. */
    const waiting = [];

    /** @param {unknown} message */
    const post = (message) => {
      try {
        channel.postMessage(message);
      } catch { /* the channel is closed: the page is going */ }
    };

    /**
     * Settle a request, once.
     * @param {Req} req
     * @param {(req: Req) => void} how
     */
    const settle = (req, how) => {
      if (req.done) return;
      req.done = true;
      how(req);
    };

    /** @param {Req} req - Lost the lock to another window, or to this one's steal. */
    const lose = (req) => {
      settle(req, (r) => r.reject(new DOMException('The lock was stolen', 'AbortError')));
    };

    /**
     * Take the lock and run `req`'s callback; letting go when it settles.
     * @param {Req} req
     * @param {boolean} steal
     */
    const grant = (req, steal) => {
      latest = Math.max(latest + 1, d.now());
      const claim = { steal, t: latest, id: d.id };
      held = { req, claim };
      other = null;
      post({ claim });
      void Promise.resolve().then(() => req.cb({ name, mode: 'exclusive' })).then(
        (value) => finish(req, (r) => r.resolve(value)),
        (error) => finish(req, (r) => r.reject(error)),
      );
    };

    /**
     * The callback of `req` settled: let go if it still holds the lock.
     * @param {Req} req
     * @param {(req: Req) => void} how
     */
    const finish = (req, how) => {
      if (held?.req === req) {
        held = null;
        post({ release: d.id });
        next();
      }
      settle(req, how);
    };

    /** Grant the next request waiting here, if nobody holds the lock. */
    const next = () => {
      const req = !held && !other ? waiting.shift() : undefined;
      if (req) grant(req, false);
    };

    channel.listen((data) => {
      const msg = /** @type {{ claim?: unknown, release?: unknown }|null} */ (data);
      if (isClaim(msg?.claim)) {
        const claim = msg.claim;
        latest = Math.max(latest, claim.t);
        if (held) {
          if (beats(held.claim, claim)) {
            post({ claim: held.claim });
            return;
          }
          const { req } = held;
          held = null;
          other = claim;
          lose(req);
          return;
        }
        if (!other || !beats(other, claim)) other = claim;
      } else if (typeof msg?.release === 'string' && other?.id === msg.release) {
        other = null;
        next();
      }
    });

    return {
      request(options, req) {
        if (options.steal) {
          const old = held;
          held = null;
          if (old) lose(old.req);
          grant(req, true);
          return;
        }
        const { signal } = options;
        if (signal?.aborted) {
          settle(req, (r) => r.reject(new DOMException('Aborted', 'AbortError')));
          return;
        }
        waiting.push(req);
        signal?.addEventListener('abort', () => {
          const i = waiting.indexOf(req);
          if (i < 0) return;
          waiting.splice(i, 1);
          settle(req, (r) => r.reject(new DOMException('Aborted', 'AbortError')));
        });
        next();
      },
      unload() {
        if (held) post({ release: d.id });
      },
    };
  }

  d.onUnload(() => {
    for (const lock of locks.values()) lock.unload();
  });

  return {
    request(name, options, cb) {
      let lock = locks.get(name);
      if (!lock) locks.set(name, (lock = lockFor(name)));
      const target = lock;
      return new Promise((resolve, reject) => {
        target.request(options, { cb, resolve, reject, done: false });
      });
    },
  };
}
