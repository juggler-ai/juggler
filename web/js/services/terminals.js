//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The terminals this window shows, over the realtime socket.
 *
 * A terminal runs on the server (cmd/juggler/term) and is started through the
 * `terminal` tool; this module is how a window watches one and types into it.
 * Attaching sends `term-attach`, and the server answers with everything the
 * terminal holds as one reset `term-output`, then its output as it comes, a
 * `term-size` wherever its size changes, a `term-status` when its shell
 * moves to another directory, and a `term-exit` when its shell ends. Keys,
 * boxes and acknowledgements go back as `term-input`, `term-resize` and
 * `term-ack`.
 *
 * A terminal is one size, every viewer's, and the server decides it: the box
 * of the viewer in use — the one last typed into, or that claimed it by being
 * focused or shown — or, while none is, of the last to report one. So a viewer
 * reports its box and draws at the size it is told, which comes in order with
 * the output.
 *
 * The acknowledgements are what pace the shell: a viewer says how much it has
 * drawn, and the server stops reading a shell whose every viewer is too far
 * behind. So `drawn` is to be called once output is on screen, not when it
 * arrives. They are gathered and sent at most once a task.
 *
 * The server forgets a connection's attachments when it goes, so each is made
 * again on every new connection, and the reset output that answers it replaces
 * whatever was shown — including anything sent while the link was down.
 * @module services/terminals
 */

import wsService from './websocket.js';
import { cachedMachinePref, setMachinePref, reconcilePref, notifyPrefChanged } from './prefs.js';
import { ZOOM_APPLIED } from '../utils/zoom-manager.js';

/**
 * @typedef {import('../protocol/server-wire-types.gen.js').TermOutputFrame} TermOutputFrame
 * @typedef {import('../protocol/server-wire-types.gen.js').TermExitFrame} TermExitFrame
 * @typedef {import('../protocol/server-wire-types.gen.js').TermStatusFrame} TermStatusFrame
 * @typedef {import('../protocol/server-wire-types.gen.js').TermSizeFrame} TermSizeFrame
 */

/**
 * What a terminal says, to the one watching it.
 * @typedef {object} TerminalHandlers
 * @property {(frame: TermOutputFrame) => void} output - Output: a reset frame
 *   replaces everything shown, any other follows on.
 * @property {(frame: TermExitFrame) => void} exit - Its shell ended, or the
 *   server has no such terminal (`missing`).
 * @property {(frame: TermStatusFrame) => void} [status] - Its shell moved to
 *   another directory. Where it is to begin with comes on the reset output.
 * @property {(frame: TermSizeFrame) => void} [size] - Its size changed: what
 *   follows is drawn at this size. The size to begin with comes on the reset
 *   output.
 */

/**
 * One window's view of one terminal.
 * @typedef {object} TerminalStream
 * @property {(data: string) => void} input - Type into it.
 * @property {(cols: number, rows: number, options?: {claim?: boolean}) => void} report -
 *   The box it is shown in, in cells; `claim` makes this the viewer in use.
 * @property {(bytes: number) => void} drawn - That this many more characters of
 *   its output are on screen.
 * @property {(row: number) => void} placed - The row its new shell starts on,
 *   below a replayed history.
 * @property {() => void} close - Stop watching it. Safe to call twice.
 */

/**
 * @typedef {object} Attachment
 * @property {TerminalHandlers} handlers - Who hears it
 * @property {number} unsentAck - Characters drawn and not yet acknowledged
 * @property {ReturnType<typeof setTimeout>|null} ackTimer - The pending acknowledgement
 * @property {{cols: number, rows: number}|null} box - The box last reported
 */

/** @type {Map<string, Attachment>} Attachments, by terminal id. */
const _attached = new Map();

/**
 * @param {string} termId - The terminal.
 */
function sendAttach(termId) {
  wsService.sendTerminal({ type: 'term-attach', termId });
}

/**
 * Call one handler, so a throwing one cannot stop the socket's dispatch.
 * @param {() => void} fn - The call.
 */
function guarded(fn) {
  try {
    fn();
  } catch (err) {
    console.error('[Terminals] A terminal failed to handle its output:', err);
  }
}

/**
 * Watch a terminal, until the returned stream is closed. A window watches a
 * terminal once: attaching again replaces the earlier attachment, which hears
 * nothing more.
 * @param {string} termId - The terminal, as its pin names it.
 * @param {TerminalHandlers} handlers - What to tell.
 * @returns {TerminalStream} The stream.
 */
function attachTerminal(termId, handlers) {
  if (typeof termId !== 'string' || !termId) throw new TypeError('attachTerminal needs a terminal id');
  /** @type {Attachment} */
  const me = { handlers, unsentAck: 0, ackTimer: null, box: null };
  const previous = _attached.get(termId);
  if (previous?.ackTimer) clearTimeout(previous.ackTimer);
  _attached.set(termId, me);
  sendAttach(termId);

  const flushAck = () => {
    me.ackTimer = null;
    if (me.unsentAck > 0 && _attached.get(termId) === me) {
      wsService.sendTerminal({ type: 'term-ack', termId, bytes: me.unsentAck });
    }
    me.unsentAck = 0;
  };

  let closed = false;
  return {
    input(data) {
      if (closed || !data) return;
      wsService.sendTerminal({ type: 'term-input', termId, data });
    },
    report(cols, rows, { claim = false } = {}) {
      if (closed || !(cols > 0 && rows > 0)) return;
      me.box = { cols, rows };
      wsService.sendTerminal({ type: 'term-resize', termId, cols, rows, ...(claim ? { claim: true } : {}) });
    },
    drawn(bytes) {
      if (closed || !(bytes > 0)) return;
      me.unsentAck += bytes;
      if (!me.ackTimer) me.ackTimer = setTimeout(flushAck, 0);
    },
    placed(row) {
      if (closed || !(row > 0) || _attached.get(termId) !== me) return;
      wsService.sendTerminal({ type: 'term-ack', termId, bytes: 0, row });
    },
    close() {
      if (closed) return;
      closed = true;
      if (me.ackTimer) clearTimeout(me.ackTimer);
      if (_attached.get(termId) !== me) return;
      _attached.delete(termId);
      wsService.sendTerminal({ type: 'term-detach', termId });
    },
  };
}

wsService.on('term-output', (data) => {
  const frame = /** @type {TermOutputFrame} */ (data);
  const me = _attached.get(frame.termId);
  if (!me) return;
  if (frame.reset) {
    // What was owed for the old screen is owed no longer: the server counts
    // afresh from what this frame carries.
    if (me.ackTimer) clearTimeout(me.ackTimer);
    me.ackTimer = null;
    me.unsentAck = 0;
  }
  guarded(() => me.handlers.output(frame));
});

wsService.on('term-status', (data) => {
  const frame = /** @type {TermStatusFrame} */ (data);
  const me = _attached.get(frame.termId);
  if (me?.handlers.status) guarded(() => me.handlers.status?.(frame));
});

wsService.on('term-size', (data) => {
  const frame = /** @type {TermSizeFrame} */ (data);
  const me = _attached.get(frame.termId);
  if (me?.handlers.size) guarded(() => me.handlers.size?.(frame));
});

wsService.on('term-exit', (data) => {
  const frame = /** @type {TermExitFrame} */ (data);
  const me = _attached.get(frame.termId);
  if (me) guarded(() => me.handlers.exit(frame));
});

// A new connection has no attachments on the server's side; make them again,
// with the box each was last shown in — not claimed: coming back is not the
// user turning to it.
wsService.on('open', () => {
  for (const [termId, me] of _attached) {
    sendAttach(termId);
    if (me.box) wsService.sendTerminal({ type: 'term-resize', termId, cols: me.box.cols, rows: me.box.rows });
  }
});

// --- the terminals' text size -------------------------------------------------
//
// A terminal's text is the app's small monospace size, which is in rems and so
// follows the window's zoom, plus an offset the user sets in whole pixels. The
// offset is a Machine preference: it is about the screen in front of them, so
// every desktop window on this computer shares it, and a phone viewing
// remotely keeps its own.

/** The offset's name in the Machine realm. */
const FONT_OFFSET_PREF = 'juggler-terminal-font-offset';
/** Announces that the offset changed, here or in another window. */
const FONT_OFFSET_EVENT = 'juggler-terminal-font-offset-changed';
/** How far the offset goes either way, in pixels. */
const FONT_OFFSET_MIN = -6;
const FONT_OFFSET_MAX = 16;

let fontOffsetReconciled = false;

/**
 * @param {unknown} raw - A stored or asked-for offset.
 * @returns {number} It as a whole number of pixels within range; 0 when it is not a number.
 */
function clampFontOffset(raw) {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.max(FONT_OFFSET_MIN, Math.min(FONT_OFFSET_MAX, n)) : 0;
}

/**
 * The pixels added to every terminal's text size on this machine.
 * @returns {number} The offset; 0 for the app's own size.
 */
function terminalFontOffset() {
  return clampFontOffset(cachedMachinePref(FONT_OFFSET_PREF, 0));
}

/**
 * Set the pixels added to every terminal's text size on this machine, and tell
 * every terminal on screen. 0 is the app's own size.
 * @param {number} offset - The offset, clamped to its range.
 */
function setTerminalFontOffset(offset) {
  const next = clampFontOffset(offset);
  if (next === terminalFontOffset()) return;
  void setMachinePref(FONT_OFFSET_PREF, next === 0 ? null : next);
  notifyPrefChanged(FONT_OFFSET_EVENT);
}

/**
 * Hear when a terminal's text size may have changed: the offset, set here or
 * in another window, or this window's zoom. Until signal aborts.
 * @param {() => void} listener - Called with nothing; read the size afresh.
 * @param {AbortSignal} signal - The listener's lifetime.
 */
function onTerminalFontChange(listener, signal) {
  if (signal.aborted) return;
  window.addEventListener(FONT_OFFSET_EVENT, listener);
  document.addEventListener(ZOOM_APPLIED, listener);
  signal.addEventListener('abort', () => {
    window.removeEventListener(FONT_OFFSET_EVENT, listener);
    document.removeEventListener(ZOOM_APPLIED, listener);
  }, { once: true });
  if (!fontOffsetReconciled) {
    // Once a page: what the realm holds, if the cache did not know it, and
    // from then on every change another window makes.
    fontOffsetReconciled = true;
    void reconcilePref('machine', FONT_OFFSET_PREF, FONT_OFFSET_EVENT);
  }
}

/**
 * The terminals service an extension is handed, bound to the lifetime of what
 * it was handed for: every stream opened through it is closed when `signal`
 * aborts.
 * @param {AbortSignal} signal - The extension's lifetime (a pin's mount).
 * @returns {import('juggler/services').TerminalsService} The service.
 */
export function createTerminalsService(signal) {
  return {
    fontOffset: terminalFontOffset,
    setFontOffset: setTerminalFontOffset,
    onFontChange(listener) {
      const mine = new AbortController();
      const end = () => mine.abort();
      signal.addEventListener('abort', end, { once: true });
      onTerminalFontChange(listener, mine.signal);
      return () => {
        signal.removeEventListener('abort', end);
        mine.abort();
      };
    },
    attach(termId, handlers) {
      const stream = attachTerminal(termId, handlers);
      const end = () => stream.close();
      if (signal.aborted) end();
      else signal.addEventListener('abort', end, { once: true });
      return {
        input: stream.input,
        report: stream.report,
        drawn: stream.drawn,
        placed: stream.placed,
        close() {
          signal.removeEventListener('abort', end);
          stream.close();
        },
      };
    },
  };
}
