//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import { recordTape } from '../utils/event-tape.js';
import { isEngine } from '../../sdk/lib/client-role.js';
import { wsUrl, apiUrl } from '../utils/api-url.js';
import { withApiToken } from './http.js';
import { WSChunkReassembler, WS_CHUNK_KIND_TEXT, WS_CHUNK_KIND_BINARY } from '../utils/ws-chunk.js';
import { encodeYjsSyncFrame, decodeYjsSyncFrame, isYjsSyncFrame, fitsYjsSyncFrame } from '../utils/yjs-sync-frame.js';
import { bytesToBase64 } from '../utils/base64.js';
import { viewerId } from '../utils/viewer-id.js';
import { ownerViewerId, isPinboardView, boardId } from '../utils/view-mode.js';
import { reportFault } from '../utils/fault-report.js';

const WEBRTC_CHUNK_TYPE = '__juggler_dc_chunk';
/** How a chunk envelope's raw text begins, as the server marshals it. */
const STUDIO_CHUNK_PREFIX = `{"type":"${WEBRTC_CHUNK_TYPE}"`;

// Link liveness. The server sends a beat whenever it has had nothing to say for
// serverBeatInterval (cmd/juggler/server/link_liveness.go), and checks each link
// on a tick of a third of that — so on a healthy but idle link, the longest
// legitimate gap between inbound messages is one beat interval plus one tick:
// 20 seconds. Everything below is measured in that window.
//
// This matters because a link can die without either end being told. A half-open
// TCP connection — a laptop suspended mid-turn, a phone off wifi, a NAT dropping
// a mapping — has no RST to deliver, so the page sits on a socket that will never
// speak again until the kernel gives up minutes later.

/** How often the link is examined: inbound stall, outbound beat, stuck connect. */
const LINK_CHECK_MS = 5000;

/** How long this client may stay quiet before it says it is still here. Mirrors serverBeatInterval. */
const VIEWER_BEAT_MS = 15000;

/**
 * How long the link may produce nothing before it is presumed dead. Three beat
 * windows (60s vs the 20s worst-case gap), so two consecutive beats must go
 * missing before a link is dropped — a link that merely stalled for a few
 * seconds, or a page whose timers were starved by a busy main thread, is never
 * mistaken for a dead one. The server's own patience is longer still
 * (viewerSilenceWindow, 75s), so a viewer always heals its link before the
 * server gives up on it.
 */
const LINK_STALL_MS = 60000;

/**
 * How long a connection attempt may go silent before the server is asked
 * whether it is there. An attempt that neither opens nor fails is the shape of
 * a wake-from-sleep: the socket was created into a network that is no longer
 * there, and nothing will ever complete or fail it. It is also the shape of a
 * handshake to a server too busy to finish one quickly, which this span alone
 * cannot tell apart — so it ends in a question (_askAboutStalledAttempt), not
 * a drop.
 */
const CONNECT_STALL_MS = 20000;

/**
 * How long a wake signal tolerates silence before dropping the link. A beat
 * should have landed within 20s, so nothing at 30s means the link did not
 * survive whatever the page just came back from — no reason to wait out the
 * full stall threshold.
 */
const WAKE_STALE_MS = 30000;

/**
 * How recently a connection attempt must have started for a wake signal to leave
 * it alone. Wake signals arrive in bursts, and the attempt the first one starts
 * is still handshaking when the rest land. Beyond that window the attempt is not
 * a live one but one that went under with the page — see
 * {@link WebSocketService#_retryNow}.
 */
const WAKE_ATTEMPT_GRACE_MS = 3000;

/**
 * First retry after a link drops. Most drops are momentary, and a floor of a
 * full second would be a second of nothing on every one of them.
 */
const RECONNECT_FIRST_DELAY_MS = 300;

/**
 * Fraction each backoff delay is spread by, in both directions. Several viewers
 * of one server all drop at the same instant when it restarts; without this they
 * would return in lockstep, every tier, for as long as the outage lasts.
 */
const RECONNECT_JITTER = 0.25;

/**
 * How long a link must stay up before the backoff it cost is forgiven.
 *
 * Opening is not the same as working. A server that accepts the upgrade and
 * drops the socket a moment later — restarting, overloaded, or refusing a token
 * it no longer recognises — produces an unbroken run of successful opens, and
 * crediting each of them resets the backoff to its first tier every time. The
 * viewer then reconnects three times a second for as long as the far end keeps
 * doing it, which is load applied exactly when the server can least afford it.
 *
 * Ten seconds is well past a handshake and well short of anything a user would
 * call a session, so a link that clears it has demonstrably carried traffic.
 */
const LINK_STABLE_AFTER_MS = 10000;

/**
 * @typedef {'open'|'close'|'error'|'message'|'session'|'file-change'|'topic-event'|'agent-run-progress'|'agent-run-result'|'plugin-changed'|'providers-update'|'providers-ready'|'shell-output'|'reconnect-attempt'|'engine-bridge'|'update-status'|'clients-changed'|'pinboard-changed'|'pinboard-reveal'|'processes-changed'|'term-output'|'term-exit'|'term-status'|'term-size'|'viewer-relay'|'workspaces-changed'|'settings-changed'|'server-full'|'stable'} WSEventType
 */

/**
 * What this client has received on its link, counted since the service was
 * made. A message the server has to split arrives as many frames — binary
 * chunk frames on a WebSocket, `__juggler_dc_chunk` envelopes and binary
 * pieces on a DataChannel — and each frame is stamped as it lands, so a wait for something
 * queued behind a large message can tell a link still delivering it from one
 * that has gone quiet. Server beats are deliberately not chunk progress: they
 * prove the link is alive, not that anything queued for this client is moving.
 * @typedef {object} ReceiveProgress
 * @property {number} chunkAt - When a chunk frame last arrived, as epoch ms; 0 before the first
 * @property {number} chunks - How many chunk frames have arrived
 * @property {number} bytes - How much has arrived on the link, in bytes (UTF-16 units for text frames)
 */

/**
 * An engine-bridge frame: relayed by the server as the bytes the engine wrote,
 * so it has no server struct, and its shape is whatever the engine sent.
 * @typedef {object} EngineBridgeFrame
 * @property {'engine-bridge'} type - Wire type
 * @property {unknown} [channel] - The BroadcastChannel it is replayed on
 * @property {unknown} [payload] - The event, opaque to the transport
 */

/**
 * Any frame the server sends, told apart by `type`. The shapes are generated
 * from cmd/juggler/server (protocol/server-wire-types.gen.js) and held to its
 * frame structs by TestWireTypedefs, so a renamed field fails checkJs where it
 * is read.
 * @typedef {import('../protocol/server-wire-types.gen.js').FileChangeFrame
 *   |import('../protocol/server-wire-types.gen.js').PluginChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').SettingsChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').PinboardChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').PinboardRevealFrame
 *   |import('../protocol/server-wire-types.gen.js').WorkspacesChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').ProcessesChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').ViewerRelayFrame
 *   |import('../protocol/server-wire-types.gen.js').ProvidersUpdateFrame
 *   |import('../protocol/server-wire-types.gen.js').UpdateStatusFrame
 *   |import('../protocol/server-wire-types.gen.js').ClientsChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').ShellOutputFrame
 *   |import('../protocol/server-wire-types.gen.js').HeartbeatFrame
 *   |import('../protocol/server-wire-types.gen.js').SessionFrame
 *   |import('../protocol/server-wire-types.gen.js').WorkerMessageFrame
 *   |import('../protocol/server-wire-types.gen.js').ConversationsChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').ConversationsReorderedFrame
 *   |import('../protocol/server-wire-types.gen.js').NoticeFrame
 *   |import('../protocol/server-wire-types.gen.js').SessionMetadataChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').SessionChangedFrame
 *   |import('../protocol/server-wire-types.gen.js').RunOneShotFrame
 *   |import('../protocol/server-wire-types.gen.js').ErrorFrame
 *   |import('../protocol/server-wire-types.gen.js').ServerFullFrame
 *   |import('../protocol/server-wire-types.gen.js').ServerShutdownFrame
 *   |import('../protocol/server-wire-types.gen.js').TopicEventFrame
 *   |import('../protocol/server-wire-types.gen.js').RunAgentFrame
 *   |import('../protocol/server-wire-types.gen.js').CancelAgentRunFrame
 *   |import('../protocol/server-wire-types.gen.js').AgentRunProgressFrame
 *   |import('../protocol/server-wire-types.gen.js').AgentRunResultFrame
 *   |import('../protocol/server-wire-types.gen.js').TermOutputFrame
 *   |import('../protocol/server-wire-types.gen.js').TermExitFrame
 *   |import('../protocol/server-wire-types.gen.js').TermStatusFrame
 *   |import('../protocol/server-wire-types.gen.js').TermSizeFrame
 *   |EngineBridgeFrame} ServerFrame
 */

/**
 * A route for one frame type, against that frame's shape.
 * @template {ServerFrame['type']} K
 * @typedef {(ws: WebSocketService, data: Extract<ServerFrame, {type: K}>) => (boolean|void)} RouteFor
 */

/**
 * @typedef {function(unknown): void} WSEventCallback
 */

/**
 * WebSocket service for real-time communication with Juggler backend
 * @class
 */
class WebSocketService {
  constructor() {
    /** @type {WebSocket|null} @private */
    this._transport = null;
    /** @type {boolean} */
    this.connected = false;
    /** @type {string|null} - This client's server-assigned id, from the session message. Used to exclude self from the connected-clients list. */
    this.clientId = null;
    /** @type {string} - This viewer's own id as the server accepted it; '' when nothing can address this viewer. */
    this.viewerId = '';
    /**
     * The server instance this page belongs to, taken from the session message's
     * boot id. Recorded on the first session message and compared on every
     * reconnect — see {@link WebSocketService#_resolveReconnect}.
     * @type {string|null}
     */
    this.serverBootId = null;
    /**
     * Set while a viewer's reconnect waits for the session message that says
     * which server answered. The 'open' event is withheld for that window
     * (parked in {@link WebSocketService#_heldOpenEvent}), because everything
     * downstream of 'open' treats the link as one worth catching up over, and
     * against a restarted server it is not.
     * @type {boolean} @private
     */
    this._reconnectPending = false;
    /** @type {Event|undefined} @private - The withheld 'open' event, released once the server is identified. */
    this._heldOpenEvent = undefined;
    /** @type {string} @private - Name of the current transport, for the connected log line. */
    this._transportLabel = 'WebSocket';
    /** @type {number} @private */
    this._reconnectAttempts = 0;
    /** @type {boolean} @private */
    this._intentionalDisconnect = false;
    /** @type {boolean} @private */
    this._suppressNextCloseReconnect = false;
    /**
     * Whether {@link WebSocketService#_reconnect} announces the countdown it is
     * arming. Cleared for the span of a drop whose timer is replaced by an
     * immediate attempt — see {@link WebSocketService#_retryNow}, whose own
     * announcement is the one listeners can act on.
     * @type {boolean} @private
     */
    this._announceReconnect = true;
    /**
     * One-shot mark, set by {@link WebSocketService#_dropLink} for the single
     * death it is about to hand to {@link WebSocketService#_onTransportClosed}
     * and consumed there. It separates a link we condemned from one the other
     * end closed, which is the whole of the difference between a bad link and a
     * server that restarted — see the unidentified-death branch of
     * _onTransportClosed.
     * @type {boolean} @private
     */
    this._selfInflictedDrop = false;
    /**
     * How to re-establish the CURRENT transport after the link drops. Set by
     * connect() to a transport-specific thunk so the backoff loop in
     * _reconnect() stays transport-agnostic: every transport drops into the
     * same detect → back off → re-establish → repeat policy, differing only in
     * this one primitive.
     *   - WebSocket: reopen the socket; its own open/close events re-drive
     *     the loop.
     *   - juggler.studio: reload the page (the only way to re-run the external
     *     bootstrap's WebRTC handshake), throttled so a still-dead link can't
     *     cause a reload storm.
     * @type {(() => void)|null} @private
     */
    this._reestablish = null;
    /**
     * When a message last arrived on the transport, as epoch ms; 0 before the
     * first one. This is the only honest evidence the link is alive, so it is
     * stamped by EVERY inbound message rather than by the beat alone.
     * @type {number} @private
     */
    this._lastInboundAt = 0;
    /** @type {number} @private - When something was last handed to the transport, as epoch ms. */
    this._lastOutboundAt = 0;
    /** @type {number} @private - How many engine heartbeats this realm has tried to send. */
    this._engineBeatSeq = 0;
    /** @type {number} @private - How many of those the link refused before they reached the transport. */
    this._engineBeatRefused = 0;
    /** @type {number} @private - When the current connection attempt started, as epoch ms. */
    this._connectStartedAt = 0;
    /**
     * When the outstanding attempt last showed progress — its transport opening,
     * or anything arriving on it before it settled — as epoch ms. The
     * connect-stall check measures from the later of this and the attempt's
     * start, so it bounds an attempt's silence rather than its length.
     * @type {number} @private
     */
    this._connectProgressAt = 0;
    /**
     * The transport of the attempt the server was last asked about, while the
     * answer is outstanding (see _askAboutStalledAttempt). One question per
     * attempt; a newer attempt asks afresh even if the old answer never comes.
     * @type {any} @private
     */
    this._stallQuestionFor = null;
    /**
     * Set while a connection attempt is outstanding — from the moment the
     * transport primitive runs until the transport opens or dies. It is what
     * stops a burst of wake signals turning into a burst of parallel sockets.
     * @type {boolean} @private
     */
    this._connecting = false;
    /** @type {any} @private - The link watchdog's interval, or null while it is not running. */
    this._linkTimer = null;
    /** @type {any} @private - Pending timer that will forgive the backoff if this link lasts. */
    this._stabilityTimer = null;
    /** @type {any} @private - The pending backoff timer; at most one exists at a time. */
    this._retryTimer = null;
    /** @type {boolean} @private - Whether the visibility/online listeners are installed (once per service). */
    this._wakeListenersInstalled = false;
    /**
     * Reassembly for messages the server split because they were too large to
     * send whole (utils/ws-chunk.js).
     * @type {WSChunkReassembler} @private
     */
    this._wsChunks = new WSChunkReassembler();
    /**
     * Whether the server on the current link takes Yjs sync as binary frames
     * (utils/yjs-sync-frame.js). Granted by the session message, and forgotten
     * with the link: until the next server says so, sync goes as JSON.
     * @type {boolean} @private
     */
    this._binarySync = false;
    /**
     * What has arrived on the link, for waits that are bounded by progress
     * rather than by wall time (see {@link WebSocketService#receiveProgress}).
     * Updated in place on every inbound frame, so reading it costs nothing.
     * @type {ReceiveProgress} @private
     */
    this._received = { chunkAt: 0, chunks: 0, bytes: 0 };
    /** @type {Record<WSEventType, WSEventCallback[]>} @private */
    this._listeners = {
      open: [],
      close: [],
      error: [],
      message: [],
      session: [],
      'file-change': [],
      'topic-event': [],
      'agent-run-progress': [],
      'agent-run-result': [],
      'plugin-changed': [],
      'providers-update': [],
      'providers-ready': [],
      'shell-output': [],
      'term-output': [],
      'term-exit': [],
      'term-status': [],
      'term-size': [],
      'reconnect-attempt': [],
      'engine-bridge': [],
      'update-status': [],
      'clients-changed': [],
      'pinboard-changed': [],
      'pinboard-reveal': [],
      'processes-changed': [],
      'viewer-relay': [],
      'workspaces-changed': [],
      'settings-changed': [],
      'server-full': [],
      stable: []
    };
  }

  connect() {
    this._intentionalDisconnect = false;
    this._connecting = true;
    this._connectStartedAt = Date.now();
    this._installWakeListeners();
    this._startLinkWatchdog();

    const role = isEngine() ? 'engine' : 'viewer';

    // Default re-establish primitive for socket transports: reopen the socket.
    // Its open/close events feed the shared backoff loop. The studio branch
    // below overrides this with a reload-based primitive (its handshake lives in
    // an external bootstrap that only a full page reload can re-run).
    this._reestablish = () => this.connect();

    // juggler.studio remote path: the bootstrap page has already established a
    // WebRTC DataChannel and published window.__jugglerStudio, then injected
    // the app into this same page without navigating. Adopt that channel as the
    // realtime transport instead of opening a socket: there is no other route
    // to the server from a remote browser, and recovery is a full page reload,
    // which re-runs bootstrap.
    if (role === 'viewer' && typeof globalThis.window !== 'undefined' && /** @type {any} */ (window).__jugglerStudio) {
      this._adoptStudioChannel();
      return;
    }

    this._connectWebSocket(role);
  }

  /**
   * The query a viewer's or the engine's socket opens with.
   * @param {string} role
   * @returns {string} The query, without its "?".
   * @private
   */
  _socketQuery(role) {
    // Replay the per-instance session token so the server accepts the upgrade
    // (see cmd/juggler/server/websocket_loop.go). A viewer has it from the served
    // page; the engine from its host — the webview worker's start message, or
    // JUGGLER_TOKEN for the node host — and the server refuses an engine without
    // it. A remote-ingress viewer may have none and is admitted without.
    const token = /** @type {{__jugglerToken?: string}} */ (globalThis).__jugglerToken;
    const tokenParam = token ? `&token=${encodeURIComponent(token)}` : '';
    // A viewer names itself so another viewer can address it (see utils/viewer-id).
    // The engine needs no identity and sends none.
    const id = role === 'viewer' ? viewerId() : '';
    const viewerParam = id ? `&viewerId=${encodeURIComponent(id)}` : '';
    // A detached pinboard says whose window it is, so the others count it as
    // part of that window rather than as one more client sharing the session.
    const owner = role === 'viewer' ? ownerViewerId() : '';
    const ownerParam = owner ? `&owner=${encodeURIComponent(owner)}` : '';
    // And which board it is, so a window restoring its boards is not handed one
    // that already has its window (core.SessionManager.ClaimDetachedBoards).
    const board = owner && isPinboardView() ? boardId() : '';
    const boardParam = board ? `&board=${encodeURIComponent(board)}` : '';
    // This client reads Yjs sync as binary frames (utils/yjs-sync-frame.js).
    return `role=${role}${tokenParam}${viewerParam}${ownerParam}${boardParam}&sync=binary`;
  }

  /**
   * @param {string} role
   * @private
   */
  _connectWebSocket(role) {
    // wsUrl reads globalThis.location, which works in both the window and a
    // module worker, so the engine builds its URL off-thread the same way.
    this._transport = new WebSocket(wsUrl(this._socketQuery(role)));
    this._configureTransport(this._transport, 'WebSocket');
  }

  /**
   * Adopt the WebRTC DataChannel that the juggler.studio bootstrap page already
   * opened (published on window.__jugglerStudio), using it as the realtime
   * transport. The channel is already OPEN, so we mark connected synchronously
   * and fire the open path rather than waiting on an onopen event.
   *
   * The channel ends on the machine server, which serves every session there
   * is; the first frame on it opens this session's socket — the path and query
   * a WebSocket would have dialled — and every frame after it is a message on
   * that socket.
   * @private
   */
  _adoptStudioChannel() {
    /** @type {{dc: RTCDataChannel, sendFrame: (frame: string|ArrayBuffer) => void, setRealtimeHandler: (fn: (raw: string|ArrayBuffer) => void) => void}} */
    const studio = /** @type {any} */ (window).__jugglerStudio;

    // A minimal send-adapter, not the raw RTCDataChannel: studio.sendFrame
    // applies the channel's own chunking.
    this._transport = /** @type {any} */ ({
      send: (/** @type {string|Uint8Array} */ payload) => studio.sendFrame(/** @type {any} */ (payload)),
      close: () => {}
    });
    const socket = new URL(wsUrl(this._socketQuery('viewer')));
    studio.sendFrame(JSON.stringify({ type: '__juggler_ws_open', path: socket.pathname + socket.search }));

    // Inbound messages arrive already reassembled (chunks and pieces merged) and
    // pre-filtered (http/chunk frames removed) by bootstrap, a binary one as an
    // ArrayBuffer as a WebSocket delivers it, so feed them straight in.
    studio.setRealtimeHandler((/** @type {string|ArrayBuffer} */ raw) => this._handleMessageData(raw));

    // Bootstrap swallows the chunk envelopes it reassembles, so a large message
    // would reach this service only whole — minutes after its first frame on a
    // slow link. Watching the channel itself counts each frame as it lands. The
    // server marshals the envelope with `type` first (chunk in
    // cmd/juggler/tunnel/peer/chunk.go), so a prefix test identifies one without
    // parsing it.
    studio.dc.addEventListener('message', (/** @type {MessageEvent} */ event) => this._observeStudioFrame(event.data));

    // The channel is open at adoption time; settle it as a first connection.
    // There was no prior connection to compare servers against, so this never
    // takes the reconnect handshake in _configureTransport.
    this._transportLabel = 'studio';
    this._settleOpen(undefined);

    // Studio's only recovery lever is a full page reload (it re-runs the
    // external bootstrap's WebRTC handshake — app-side JS can't rebuild the
    // channel). The reload is throttled rather than probed for, so a still-dead
    // link can't reload-storm; see _reloadToReconnect. This plugs into the
    // SAME backoff loop as every other transport via this._reestablish.
    this._reestablish = () => this._reloadToReconnect();

    // Route channel death through the shared transport-death handler so studio
    // uses the identical reconnect policy as the socket transports. The death is
    // reported against the send-adapter rather than the channel, because that is
    // what the watchdog would drop — one object carries the handled-once marker
    // whichever of them notices first (see _onTransportClosed).
    const adapter = this._transport;
    const onDead = (/** @type {Event} */ event) => this._onTransportClosed(event, adapter);
    studio.dc.addEventListener('close', onDead);
    studio.dc.addEventListener('error', onDead);
  }

  /**
   * @param {WebSocket} transport
   * @param {string} label
   * @private
   */
  _configureTransport(transport, label) {
    this._transportLabel = label;
    // Chunk frames arrive as binary, and a Blob would make reading them
    // asynchronous — which would reorder them against the text messages either
    // side. Both transports default to 'arraybuffer' or accept it.
    transport.binaryType = 'arraybuffer';
    transport.onopen = (event) => {
      // A viewer's reconnect is not settled here. Which server answered decides
      // whether this page can carry on — the same instance means the outage was
      // a link blip and the Yjs resync repairs it — and that is only knowable
      // from the session message, so withhold 'open' until _resolveReconnect
      // reads it. The engine is exempt: it is a headless page with no token or
      // cache-busted asset URLs baked into it and no reload to fall back on, so
      // resync is its recovery either way.
      if (this._reconnectAttempts > 0 && !isEngine()) {
        this._reconnectPending = true;
        this._heldOpenEvent = event;
        // The attempt stays outstanding while the park lasts, so the watchdog's
        // connect-stall check bounds it: a socket that opens and then never
        // hears a session message is as stuck as one that never opened. The
        // opening is progress, so that bound runs from here, not from when a
        // slow handshake began.
        this._connectProgressAt = Date.now();
        return;
      }
      this._settleOpen(event);
    };

    transport.onclose = (/** @type {CloseEvent|Event} */ event) => this._onTransportClosed(event, transport);

    transport.onerror = (/** @type {Event} */ error) => {
      console.error(`[ESSENTIAL] [${label}] transport error (type=${error?.type})`, error);
      this._emit('error', error);
    };

    transport.onmessage = (event) => {
      this._countReceived(event.data);
      this._handleMessageData(event.data);
    };
  }

  /**
   * What this client has received on its link so far. The object is live and
   * updated in place — read its fields, don't keep it as a snapshot.
   * @returns {Readonly<ReceiveProgress>} The running totals
   */
  get receiveProgress() {
    return this._received;
  }

  /**
   * Add one raw inbound frame to {@link WebSocketService#receiveProgress}'s
   * byte count.
   * @param {unknown} data - The frame as the transport delivered it
   * @private
   */
  _countReceived(data) {
    if (typeof data === 'string') this._received.bytes += data.length;
    else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) this._received.bytes += data.byteLength;
  }

  /**
   * Stamp the arrival of one frame of a split message.
   * @private
   */
  _noteChunkFrame() {
    this._received.chunkAt = Date.now();
    this._received.chunks++;
  }

  /**
   * Count one raw frame from the juggler.studio DataChannel, which the
   * bootstrap page reassembles and delivers separately. Every binary frame on
   * it is a piece of a binary message (cmd/juggler/tunnel/peer/chunk.go), so
   * a chunk frame as much as a chunk envelope is.
   * @param {unknown} data - The frame as the channel delivered it
   * @private
   */
  _observeStudioFrame(data) {
    this._countReceived(data);
    const isChunk = typeof data === 'string' ? data.startsWith(STUDIO_CHUNK_PREFIX) : data instanceof ArrayBuffer;
    if (isChunk) this._noteChunkFrame();
  }

  /**
   * Handle one received binary message: a Yjs sync frame, or a chunk frame of
   * a message the server had to split, which is fed to the reassembler and
   * handed on once whole — as text, or as the sync frame it was.
   *
   * Anything else is dropped rather than guessed at — and said out loud,
   * because a binary message nobody sent means the two ends disagree about the
   * wire format.
   * @param {ArrayBuffer} raw - The received binary message
   * @private
   */
  _handleBinaryMessage(raw) {
    if (isYjsSyncFrame(raw)) {
      this._deliverSyncFrame(raw);
      return;
    }
    this._noteChunkFrame();
    const message = this._wsChunks.accept(raw);
    if (!message) return;
    if (message.kind === WS_CHUNK_KIND_TEXT) {
      this._handleMessageData(new TextDecoder().decode(message.bytes));
      return;
    }
    if (message.kind === WS_CHUNK_KIND_BINARY && isYjsSyncFrame(message.bytes)) {
      this._deliverSyncFrame(message.bytes);
      return;
    }
    console.error(
      `[ESSENTIAL] [WebSocket] Dropped a reassembled message of kind ${message.kind}, which this client cannot read`
    );
  }

  /**
   * Deliver a Yjs sync frame as the worker-message its JSON envelope would
   * have been, with its byte fields as bytes rather than base64.
   * @param {ArrayBuffer|Uint8Array} raw - The frame
   * @private
   */
  _deliverSyncFrame(raw) {
    const decoded = decodeYjsSyncFrame(raw);
    if (!decoded) {
      console.error('[ESSENTIAL] [WebSocket] Dropped a malformed Yjs sync frame');
      return;
    }
    const data = {
      type: 'worker-message',
      conversationId: decoded.conversationId,
      workerMsgType: decoded.workerMsgType,
      payload: decoded.payload
    };
    recordTape('ws-in', data.conversationId, { type: data.type, workerMsgType: data.workerMsgType });
    this._emit('message', data);
  }

  /**
   * Single transport-death handler for EVERY transport (WebSocket,
   * juggler.studio). Marks the link down, notifies listeners, and — unless this
   * was an intentional teardown or an expected failed-probe close — enters the
   * shared backoff reconnect loop. The loop is transport-agnostic; HOW the link
   * is actually re-established is the per-transport this._reestablish thunk.
   * @param {CloseEvent|Event} event - The close/error event
   * @param {WebSocket|null} [transport] - The dead transport
   * @private
   */
  _onTransportClosed(event, transport) {
    // Spend the self-inflicted mark first, ahead of every early return below, so
    // it can never outlive the one death _dropLink set it for and be read as the
    // verdict on the next.
    const selfInflicted = this._selfInflictedDrop;
    this._selfInflictedDrop = false;
    // A transport can announce its death more than once: the studio channel
    // fires both 'error' and 'close', and a link the watchdog drops closes for real a
    // moment after we have already handled it. Handle the first announcement and
    // ignore the rest — otherwise one death arms two backoff loops, which is two
    // sockets racing to reconnect.
    const dead = /** @type {any} */ (transport);
    if (dead) {
      if (dead.__jugglerDeathHandled) return;
      dead.__jugglerDeathHandled = true;
    }
    this.connected = false;
    this._connecting = false;
    this._binarySync = false;
    // A link that died never proved itself, whether or not it is retried.
    this._cancelStabilityCheck();
    // Frames of a message the dead socket never finished sending. The next
    // connection numbers its runs from one again, so keeping them would let a
    // fragment of the old link be spliced onto the new one.
    this._wsChunks.reset();
    // A reconnect whose socket opened and then died at the other end's hand
    // before the server ever said who it is. That is what a restarted server
    // looks like from here: it completes the upgrade and then closes the socket
    // because the token this page replays belongs to a process that is gone.
    // Left alone it flaps forever — every bogus open would reset the backoff —
    // so the page reloads, being exactly as stale as the token it sent.
    //
    // A drop we inflicted ourselves is not that. It says the link stopped
    // carrying traffic, which is evidence about the link and none at all about
    // which server is on the far end, and it is the ordinary shape of a laptop
    // waking onto a network that has moved. Reloading over it would cost a full
    // app boot plus a full-state resync of every conversation to every attached
    // client. Nor is there a flap to protect against: the park never settled, so
    // the backoff was never reset and the retry loop escalates as usual.
    const diedUnidentified = this._reconnectPending && !selfInflicted;

    this._reconnectPending = false;
    this._heldOpenEvent = undefined;
    this._emit('close', event);
    // Skip auto-reconnect for a link this service closed on purpose and has
    // already arranged to recover.
    if (this._suppressNextCloseReconnect) {
      this._suppressNextCloseReconnect = false;
      return;
    }
    if (diedUnidentified && this._reloadStalePage('the link opened and closed without the server identifying itself')) {
      return;
    }
    if (!this._intentionalDisconnect) {
      this._reconnect();
    }
  }

  /**
   * Inbound messages that are identified by their `type`, keyed by that type.
   * Each route translates one wire message into the service events subscribers
   * listen for, and is dispatched by {@link WebSocketService#_handleMessageData}
   * before the generic 'message' emit. Returning `false` declines the message so
   * it falls through to that emit — only engine-bridge does that, for a malformed
   * channel.
   * @type {{[K in ServerFrame['type']]?: RouteFor<K>}}
   */
  static TYPED_MESSAGE_ROUTES = {
    'file-change': (ws, data) => {
      ws._emit('file-change', data.changes);
    },
    // An event of a topic, only for the keys this connection subscribed to
    // (services/topics.js).
    'topic-event': (ws, data) => {
      ws._emit('topic-event', data);
    },
    // An agent run's progress and its end, sent only to the connection that
    // started it (services/agent-runs.js).
    'agent-run-progress': (ws, data) => {
      ws._emit('agent-run-progress', data);
    },
    'agent-run-result': (ws, data) => {
      ws._emit('agent-run-result', data);
    },

    // Plugin file changes (hot reload)
    'plugin-changed': (ws, data) => {
      ws._emit('plugin-changed', data.path);
    },

    // The global settings document, after this or any other project's server
    // wrote it — they all share one file. The whole document rides the event, so
    // every window converges on one broadcast instead of answering it with a GET
    // apiece.
    'settings-changed': (ws, data) => {
      ws._emit('settings-changed', data.settings && typeof data.settings === 'object' ? data.settings : {});
    },

    // One board's composition after a viewer edited it. The whole board rides
    // the event, so viewers converge without replaying ops — and the board it is
    // about rides with it, because a project has several and the server has no
    // way to know which one any viewer is reading.
    'pinboard-changed': (ws, data) => {
      ws._emit('pinboard-changed', {
        board: typeof data.board === 'string' ? data.board : '',
        pins: Array.isArray(data.pins) ? data.pins : [],
      });
    },

    // Advisory request to open one board on one pin. Composition arrives through
    // pinboard-changed first; the shell applies the per-viewer interruption guard.
    'pinboard-reveal': (ws, data) => {
      ws._emit('pinboard-reveal', {
        board: typeof data.board === 'string' ? data.board : '',
        pin: typeof data.pin === 'string' ? data.pin : '',
        from: typeof data.from === 'string' ? data.from : '',
      });
    },

    // The project's process inventory — every shell process any conversation has
    // running — after one started or exited. The whole table rides the event, so
    // a viewer that missed one is corrected by the next.
    'processes-changed': (ws, data) => {
      ws._emit('processes-changed', { processes: Array.isArray(data.processes) ? data.processes : [] });
    },

    // The session's workspace table after an edit — the places a conversation
    // can work other than the project. The whole table rides the event, as the
    // pinboard's does and for the same reason: it is a short, wholly-owned list,
    // and shipping it entire is what lets every window converge without
    // replaying anyone's edits. It is also what carries a workspace's
    // provisioning → ready flip to a window that is only watching.
    'workspaces-changed': (ws, data) => {
      ws._emit('workspaces-changed', {
        workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
      });
    },

    // A message another viewer addressed to this one. `from` is the sending
    // viewer's id as the server saw it, so it can be trusted and answered; the
    // payload is whatever the two viewers agreed between themselves.
    'viewer-relay': (ws, data) => {
      ws._emit('viewer-relay', { from: data.from || '', payload: data.payload });
    },

    'providers-update': (ws, data) => {
      ws._emit('providers-update', data.providers);
      // Whether this snapshot is the settled, post-compute list (true) or the
      // pre-compute connect seed (false). Emitted second so any 'providers-update'
      // listener has already applied the array before readiness is signalled.
      ws._emit('providers-ready', data.ready === true);
    },

    // Version/update-status pushes (server re-evaluated the remote version
    // manifest and the surfaced notice changed).
    'update-status': (ws, data) => {
      ws._emit('update-status', data);
    },

    // Connected-client changes (a viewer joined or left). `count` is the total
    // number of viewer clients (this one included); `clients` describes each, so
    // listeners can exclude self by id and show origin/connect-time.
    'clients-changed': (ws, data) => {
      ws._emit('clients-changed', { count: data.count, clients: data.clients || [] });
    },

    'shell-output': (ws, data) => {
      ws._emit('shell-output', data);
    },

    // A terminal's output, its size, and its shell ending, sent only to the
    // connections attached to it (services/terminals.js).
    'term-output': (ws, data) => {
      ws._emit('term-output', data);
    },
    'term-exit': (ws, data) => {
      ws._emit('term-exit', data);
    },
    'term-status': (ws, data) => {
      ws._emit('term-status', data);
    },
    'term-size': (ws, data) => {
      ws._emit('term-size', data);
    },

    // Cross-origin engine→viewer event bridge. Each viewer's WS
    // sees this message exactly once, so it is emitted as a direct
    // wsService event, which is the only delivery there is. The
    // engine itself both originated the message and skips it.
    //
    // Deliberately not also replayed onto a same-window
    // BroadcastChannel: a channel never delivers a post to the
    // context that made it, so in the multi-iframe test pool a
    // lane would hear its own events only as its siblings' copies
    // — N-1 of them, or none while they are between tests.
    'engine-bridge': (ws, data) => {
      if (typeof data.channel !== 'string') return false;
      if (isEngine()) return true;
      // The engine has no tape of its own (separate window, no
      // BroadcastChannel reach), so its bridged events are the
      // only record of what it executed. Stamp them onto this
      // viewer's tape so a failure block shows the engine's
      // tool-exec timeline interleaved with local events.
      // Record a COMPACT summary, never the raw payload: progress
      // events carry chunks of tool output, and retaining those
      // strings in a 2000-entry ring across every iframe turns a
      // large-output tool run into a memory bomb.
      const p = /** @type {any} */ (data.payload) || {};
      recordTape('engine:' + data.channel.replace(/^juggler-/, ''),
        p.conversationId ?? null, {
          toolUseId: p.toolUseId,
          toolName: p.toolName,
          phase: p.phase,
          ok: p.ok,
          status: p.status,
          aborted: p.aborted,
          eventType: p.event?.type,
          contentLen: typeof p.event?.content === 'string' ? p.event.content.length : undefined
        });
      ws._emit('engine-bridge', { channel: data.channel, payload: data.payload });
      return true;
    },

    // The server's beat on an otherwise silent link (link_liveness.go). Its
    // arrival is the entire message: _handleMessageData has already stamped it,
    // which is what the stall watchdog reads. Routed rather than left to fall
    // through so it is not delivered to every 'message' subscriber.
    heartbeat: () => {},

    // The server already holds as many viewers as it takes (client_hub.go) and
    // closes this socket right after saying so. A retry gets the same answer on
    // a backoff that never gives up, so the close that follows must not start
    // one; the refusal is reported instead, for the shell to explain.
    'server-full': (ws) => {
      ws._intentionalDisconnect = true;
      ws._emit('server-full', undefined);
    },

    // The server is going down and closes this socket next. The close is the
    // part that matters, and the ordinary reconnect is the right answer to it:
    // a restarted server comes back under a new boot id and the page reloads.
    'server-shutdown': () => {}
  };

  /**
   * @param {any} rawData
   * @private
   */
  _handleMessageData(rawData) {
    // Any inbound byte proves the link still carries traffic, whatever it turns
    // out to say — so stamp before parsing, ahead of every early return below.
    // A chunk frame counts too, even though the message it belongs to may not
    // be complete for several more frames.
    this._lastInboundAt = Date.now();
    if (this._connecting) this._connectProgressAt = this._lastInboundAt;

    // Binary is a Yjs sync frame, or a frame of a message the server had to
    // split, held until its last frame arrives.
    if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
      this._handleBinaryMessage(/** @type {ArrayBuffer} */ (rawData));
      return;
    }

    // Ignore empty or whitespace-only messages (newlines from streaming)
    if (!rawData || String(rawData).trim().length === 0) {
      return;
    }

    try {
      const data = JSON.parse(String(rawData));

      // Messages identified by `type` route through the table above. A route
      // returning false declined the message (see engine-bridge), so it falls
      // through to the generic path below, as a frame of no known type does. The
      // table is typed per key; the frame is not yet, so look it up as the
      // untyped row it is at this point.
      const routes = /** @type {Record<string, ((ws: WebSocketService, data: any) => boolean|void)|undefined>} */ (WebSocketService.TYPED_MESSAGE_ROUTES);
      const route = routes[data.type];
      if (route && route(this, data) !== false) return;

      // Record every inbound WS message in the event tape so the
      // failure dump can correlate JS-side reception with worker-side
      // sends.
      recordTape('ws-in', /** @type {any} */ (data).conversationId || null, {
        type: data.type,
        workerMsgType: /** @type {any} */ (data).workerMsgType
      });

      // Handle session initialization message from server
      if (data.type === 'session') {
        // Remember our own server-assigned id so the connected-clients UI can
        // exclude this window from the list of other clients.
        if (data.clientId) this.clientId = data.clientId;
        // Our own id as the server took it: empty means this viewer sent none, or
        // sent one the server would not accept, and so cannot be addressed.
        this.viewerId = data.viewerId || '';
        // Whether this server takes Yjs sync as binary frames, as this client asked.
        this._binarySync = data.binarySync === true;
        // The boot id rides the same message, and on a reconnect it decides
        // whether this page carries on or reloads. A page on its way out has
        // nothing worth handing to listeners.
        if (this._resolveReconnect(data.bootId)) return;
        this._emit('session', data);
      } else {
        // All other messages go through normal message handler
        this._emit('message', data);
      }
    } catch (error) {
      console.error(`[ESSENTIAL] [WebSocket] Failed to parse message: ${error}`);
      console.error(`[ESSENTIAL] [WebSocket] Raw message data: ${rawData}`);
      console.error(`[ESSENTIAL] [WebSocket] Message length: ${rawData ? String(rawData).length : 0}`);
    }
  }

  /**
   * Send a message over the selected transport: text, or a binary Yjs sync
   * frame. (The studio channel's adapter chunks for itself.)
   * @param {string|Uint8Array} payload
   * @private
   */
  _sendTransport(payload) {
    if (!this._transport) throw new Error('transport not connected');
    // Real traffic is a beat as far as the server is concerned, so record it and
    // spare the link a beat it does not need.
    this._lastOutboundAt = Date.now();
    this._transport.send(/** @type {string|ArrayBufferView<ArrayBuffer>} */ (payload));
  }

  /**
   * Serialize `obj` and hand it to the transport, applying the uniform
   * connected-guard + try/catch that every send* method needs. `label` names
   * the message in the two error logs ("Not connected, cannot send <label>" /
   * "Failed to send <label>: <error>"). Pass `{silent: true}` for the
   * fire-and-forget senders (session-changed, engine-bridge, tool-started) that
   * must not log on a dead link.
   * @param {object} obj - Payload object to JSON-serialize and send
   * @param {string} label - Human name of the message for the error logs
   * @param {{silent?: boolean}} [opts]
   * @returns {boolean} True if handed to the transport; false on guard/serialize failure
   * @private
   */
  _sendJson(obj, label, opts = {}) {
    if (!this.connected || !this._transport) {
      if (!opts.silent) {
        console.error(`[ESSENTIAL] [WebSocket] Not connected, cannot send ${label}`);
      }
      return false;
    }
    try {
      this._sendTransport(JSON.stringify(obj));
      return true;
    } catch (error) {
      if (!opts.silent) {
        console.error(`[ESSENTIAL] [WebSocket] Failed to send ${label}: ${error}`);
      }
      return false;
    }
  }

  disconnect() {
    this._intentionalDisconnect = true;
    this._reconnectPending = false;
    this._heldOpenEvent = undefined;
    this._connecting = false;
    this._stopLinkWatchdog();
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._transport) {
      this._transport.close();
      this._transport = null;
    }
    this.connected = false;
  }

  /**
   * Send a shell-start request to execute a command with streaming output
   * @param {string} shellId - Unique ID for this shell execution
   * @param {string} convId - Conversation that owns this shell (spill-file bucket); '' when unknown
   * @param {string} command - Shell command to execute
   * @param {string} [cwd] - Working directory (optional)
   * @param {number} [timeout] - Timeout in milliseconds (optional)
   * @param {string} [workspaceId] - Workspace the command runs in; '' is the project
   * @param {{threadId?: string, toolUseId?: string}} [owner] - Thread and tool call that
   *   started it, which the session's process list leads back to
   * @returns {boolean} True if sent successfully
   */
  sendShellStart(shellId, convId, command, cwd, timeout, workspaceId, owner = {}) {
    /** @type {import('../protocol/server-wire-types.gen.js').ShellStartFrame} */
    const frame = {
      type: 'shell-start',
      shellId,
      convId,
      threadId: owner.threadId || '',
      toolUseId: owner.toolUseId || '',
      command,
      cwd,
      timeout,
      workspaceId: workspaceId || ''
    };
    return this._sendJson(frame, 'shell-start');
  }

  /**
   * Send a shell-cancel request to stop a running shell command
   * @param {string} shellId - ID of the shell to cancel
   * @returns {boolean} True if sent successfully
   */
  sendShellCancel(shellId) {
    /** @type {import('../protocol/server-wire-types.gen.js').ShellCancelFrame} */
    const frame = { type: 'shell-cancel', shellId };
    return this._sendJson(frame, 'shell-cancel');
  }

  /**
   * Drive a terminal this window shows (services/terminals.js): attach to it,
   * detach, type into it, resize it, or say how much of its output has been
   * drawn. Silent when there is no connection: the terminals service attaches
   * again on every 'open', and what was typed meanwhile went nowhere.
   * @param {import('../protocol/server-wire-types.gen.js').TermRequestFrame|import('../protocol/server-wire-types.gen.js').TermInputFrame|import('../protocol/server-wire-types.gen.js').TermResizeFrame|import('../protocol/server-wire-types.gen.js').TermAckFrame} frame - The frame.
   * @returns {boolean} Whether it was sent
   */
  sendTerminal(frame) {
    return this._sendJson(frame, frame.type, { silent: true });
  }

  /**
   * Send a message to the worker via WebSocket
   * Wraps message in worker-message envelope for server routing. A yjs-sync's
   * `bytes` may be a Uint8Array, which travels raw where the server allows it.
   * @param {string} conversationId - Conversation ID to route message to
   * @param {{type: string, [key: string]: unknown}} message - Message to send to worker
   * @returns {boolean} True if sent successfully
   */
  sendWorkerMessage(conversationId, message) {
    if (!this.connected || !this._transport) {
      // A dropped yjs-sync is recovered, so it is not an error: the ops stay in
      // this client's doc and the reconnect resync ships them to the worker as
      // the delta since its state vector (worker-manager.resyncReadyConversations).
      // Every other worker message is genuinely lost with nothing to replay it.
      const line = `[ESSENTIAL] [WebSocket] Not connected, cannot send worker message (type=${message?.type}, connected=${this.connected}, ws=${!!this._transport})`;
      if (message?.type === 'yjs-sync') {
        console.warn(line);
      } else {
        console.error(line);
      }
      return false;
    }

    if (!conversationId) {
      console.error(`[ESSENTIAL] [WebSocket] Cannot send worker message without conversationId`);
      return false;
    }

    recordTape('ws-out', conversationId, {
      workerMsgType: message.type,
      ackId: /** @type {any} */ (message).ackId
    });

    // A sync's bytes go raw in a binary frame where the server takes one and the
    // frame can carry the sync's fields, and as base64 in the JSON envelope
    // otherwise.
    let payload = message;
    if (message.type === 'yjs-sync' && message.bytes instanceof Uint8Array) {
      /** @type {import('../utils/yjs-sync-frame.js').YjsSyncFrameFields} */
      const fields = {
        conversationId,
        update: message.bytes,
        engineDerived: message.engineDerived === true,
        sinceEditMs: typeof message.sinceEditMs === 'number' ? message.sinceEditMs : undefined
      };
      if (this._binarySync && fitsYjsSyncFrame(fields)) {
        try {
          this._sendTransport(encodeYjsSyncFrame(fields));
          return true;
        } catch (error) {
          console.error(`[ESSENTIAL] [WebSocket] Failed to send worker message: ${error}`);
          return false;
        }
      }
      payload = { ...message, bytes: bytesToBase64(message.bytes) };
    }

    const envelope = {
      type: 'worker-message',
      conversationId,
      workerMsgType: message.type,
      payload
    };
    return this._sendJson(envelope, 'worker message');
  }

  /**
   * Notify other views that session state has changed.
   * The server broadcasts this to all other viewers in the same session.
   * @returns {boolean} Whether the message was sent
   */
  sendSessionChanged() {
    return this._sendJson({ type: 'session-changed' }, 'session-changed', { silent: true });
  }

  /**
   * Name every key of one topic this connection wants the events of, in place
   * of whatever it named before for that topic (none names nothing). Silent
   * when there is no connection: services/topics.js names them again on every
   * 'open'.
   * @param {string} topic - The topic.
   * @param {string[]} keys - Its keys.
   * @returns {boolean} Whether the message was sent
   */
  sendSubscriptions(topic, keys) {
    /** @type {import('../protocol/server-wire-types.gen.js').SubscriptionsFrame} */
    const frame = { type: 'subscriptions', topic, keys };
    return this._sendJson(frame, 'subscriptions', { silent: true });
  }

  /**
   * Tell the server this engine's realm is still running.
   *
   * The server cannot infer that from the socket: in WebKit the WebSocket lives
   * in the network process, so a suspended or wedged engine keeps completing
   * handshakes and answering pings while executing nothing. This beat is sent
   * from the module worker — the realm a tool would actually run in — so it
   * cannot be answered on behalf of an engine that has stopped.
   *
   * Silent: a beat that misses because the link is down is not news, and the
   * reconnect path reports that already. Each beat is numbered and carries how
   * many earlier ones the link refused, so the server can tell from a gap
   * whether the beats were never sent (the timer did not fire), refused here, or
   * sent and lost on the way.
   * @returns {boolean} True if sent
   */
  sendEngineHeartbeat() {
    this._engineBeatSeq += 1;
    /** @type {import('../protocol/server-wire-types.gen.js').EngineHeartbeatFrame} */
    const frame = { type: 'engine-heartbeat', seq: this._engineBeatSeq, refused: this._engineBeatRefused };
    const sent = this._sendJson(frame, 'engine-heartbeat', { silent: true });
    if (!sent) this._engineBeatRefused += 1;
    return sent;
  }

  /**
   * Tell the server this viewer is still on the other end of the link.
   *
   * The server closes a viewer that has said nothing for viewerSilenceWindow
   * (link_liveness.go), because a socket held open by a machine that is never
   * coming back is indistinguishable from a quiet one until somebody says
   * otherwise. Sent only when there was nothing else to send — ordinary traffic
   * says the same thing.
   *
   * Silent: a beat that misses because the link is down is not news, and the
   * watchdog above is already dealing with it.
   * @returns {boolean} True if sent
   */
  sendViewerHeartbeat() {
    /** @type {import('../protocol/server-wire-types.gen.js').ViewerHeartbeatFrame} */
    const frame = { type: 'viewer-heartbeat' };
    return this._sendJson(frame, 'viewer-heartbeat', { silent: true });
  }

  /**
   * Report an uncaught fault in this page to the app log.
   *
   * This window's console cannot be opened in a release build, so a fault that
   * reaches nothing but console.error reaches nobody: the UI misrenders or stops
   * updating, and the only log anyone can read shows a server behaving
   * perfectly. Sending it is what makes a viewer-side failure investigable at
   * all.
   *
   * Silent: a report that cannot be sent is not worth a second failure on top of
   * the one being reported, and it is already on the console.
   * @param {{source: string, message: string, stack?: string, convId?: string, detail?: string}} fault - The fault.
   * @returns {boolean} True if sent
   */
  sendViewerFault(fault) {
    /** @type {import('../protocol/server-wire-types.gen.js').ViewerFaultFrame} */
    const frame = { type: 'viewer-fault', ...fault };
    return this._sendJson(frame, 'viewer-fault', { silent: true });
  }

  /**
   * Report the outcome of the run the server asked this engine to make.
   *
   * Not silent: the process that asked is blocked on this message, so a send
   * that fails is the difference between a result and a run that never answers.
   * @param {{requestId: string, status: string, conversationId: string, turns: number, finalText: string, parkedTool: string, errorText: string}} result - The run's outcome
   * @returns {boolean} True if sent
   */
  sendOneShotResult(result) {
    return this._sendJson({ type: 'one-shot-result', ...result }, 'one-shot-result');
  }

  /**
   * Ask the server for an ephemeral agent run. Its progress and its result come
   * back to this connection alone, as 'agent-run-progress' and
   * 'agent-run-result' events carrying the run id.
   * @param {Omit<import('../protocol/server-wire-types.gen.js').AgentRunStartFrame, 'type'>} request - The run
   * @returns {boolean} True if sent
   */
  sendAgentRunStart(request) {
    return this._sendJson({ type: 'agent-run-start', ...request }, 'agent-run-start');
  }

  /**
   * Abandon an agent run this connection started.
   * @param {string} runId - The run
   * @returns {boolean} True if sent
   */
  sendAgentRunCancel(runId) {
    /** @type {import('../protocol/server-wire-types.gen.js').AgentRunCancelFrame} */
    const frame = { type: 'agent-run-cancel', runId };
    return this._sendJson(frame, 'agent-run-cancel');
  }

  /**
   * Report one tool call of a run this engine is carrying out.
   * @param {{runId: string, toolUseId: string, toolName: string, summary: string}} progress - The line
   * @returns {boolean} True if sent
   */
  sendAgentRunProgress(progress) {
    return this._sendJson({ type: 'agent-run-progress', ...progress }, 'agent-run-progress', { silent: true });
  }

  /**
   * Report how a run this engine carried out ended. Not silent: the requester
   * is waiting on it.
   * @param {{runId: string, status: string, text: string, turns: number, parkedTool: string, errorText: string, errorKind?: string, conversationId: string}} result - The end
   * @returns {boolean} True if sent
   */
  sendAgentRunResult(result) {
    return this._sendJson({ type: 'agent-run-result', ...result }, 'agent-run-result');
  }

  /**
   * Bridge a cross-window event from the engine to every viewer via the
   * server. Each viewer's WS handler emits it as a wsService
   * 'engine-bridge' event carrying `{channel, payload}`.
   * @param {string} channel - Channel name subscribers filter on (e.g. 'juggler-action-progress')
   * @param {unknown} payload - Payload to deliver to viewers
   * @returns {boolean} True if sent
   */
  sendEngineBridge(channel, payload) {
    return this._sendJson({ type: 'engine-bridge', channel, payload }, 'engine-bridge', { silent: true });
  }

  /**
   * Send a message to one other viewer of this project, addressed by the viewer
   * id it named itself by (see utils/viewer-id). The server routes it and reads
   * nothing inside the payload; the recipient sees it as a `viewer-relay` event
   * carrying this viewer's id as `from`.
   *
   * Delivery is best-effort and unqueued: a viewer that is not connected right
   * now never receives it, and nothing reports that. Anything two viewers must
   * agree on durably belongs in server state, not here.
   * @param {string} to - Recipient's viewer id
   * @param {unknown} payload - Opaque payload for the recipient
   * @returns {boolean} True if handed to the transport
   */
  relayTo(to, payload) {
    if (!to) return false;
    /** @type {import('../protocol/server-wire-types.gen.js').ViewerRelayRequestFrame} */
    const frame = { type: 'viewer-relay', to, payload };
    return this._sendJson(frame, 'viewer-relay', { silent: true });
  }

  /**
   * Register an event listener. The returned function unregisters it, so a
   * subscriber can keep that instead of keeping the callback for {@link off}
   * (the same shape as `session.subscribe`).
   *
   * A name off the closed {@link WSEventType} list throws, in every build. Such
   * a subscription would never be called — a silent dead listener — and every
   * caller is code in this tree that subscribes as its module loads, so the
   * throw lands in the first test that loads it, long before a release.
   * @param {WSEventType} event - Event type to listen for
   * @param {WSEventCallback} callback - Callback function
   * @returns {() => void} Unsubscribe function
   * @throws {TypeError} For a name this service never emits
   */
  on(event, callback) {
    if (!this._listeners[event]) {
      throw new TypeError(`[WebSocket] no event named '${event}' is ever emitted; the names are WSEventType`);
    }
    this._listeners[event].push(callback);
    return () => this.off(event, callback);
  }

  /**
   * @param {WSEventType} event
   * @param {WSEventCallback} callback
   */
  off(event, callback) {
    if (this._listeners[event]) {
      this._listeners[event] = this._listeners[event].filter(cb => cb !== callback);
    }
  }

  /**
   * Emit an event to all registered listeners.
   *
   * Each listener is contained: its throw is reported and the fan-out carries
   * on. The subscribers to one event are independent of each other, so one
   * failing costs that one its update and nothing else — and nothing reaches
   * the caller, which for an inbound message is the receive path, whose catch
   * would otherwise log a listener's bug as a message that failed to parse.
   * @param {WSEventType} event - Event type
   * @param {any} data - Event data
   * @private
   */
  _emit(event, data) {
    if (this._listeners[event]) {
      this._listeners[event].forEach(callback => {
        try {
          callback(data);
        } catch (err) {
          reportFault(`ws-listener:${event}`, err);
        }
      });
    }
  }

  /**
   * Mark the link up and release the 'open' event — the single place that does
   * either, for a first connection and for a reconnect cleared to carry on
   * alike.
   * @param {Event|undefined} event - The transport's open event.
   * @private
   */
  _settleOpen(event) {
    this._reconnectPending = false;
    this._heldOpenEvent = undefined;
    // The backoff is forgiven by a link that LASTS, not by one that opens — see
    // _armStabilityCheck.
    this._armStabilityCheck();
    this._connecting = false;
    // A fresh link must not inherit the dead one's stamps, or the watchdog
    // condemns it on its first tick.
    this._lastInboundAt = Date.now();
    this._lastOutboundAt = Date.now();
    this._startLinkWatchdog();
    this.connected = true;
    console.info(`[WebSocket] Connected via ${this._transportLabel}`);
    this._emit('open', event);
  }

  /**
   * Read the session message's boot id and, on a reconnect, decide what the
   * outage meant.
   *
   * The boot id names the server process. Unchanged, it is the same server we
   * were talking to a moment ago: it still holds this project's workers, still
   * honours the token and the cache-busted asset URLs baked into this page, and
   * everything missed while the socket was down is recovered by the Yjs
   * state-vector resync that releasing 'open' sets off. Changed, the server
   * restarted: this page was served by a process that no longer exists, so its
   * token is refused, its `/v<version>/` module URLs 404 unless the new
   * server's assets are byte-identical (the version is a hash of them), and its
   * project may not even be the same one. Nothing short of a reload recovers
   * from that.
   *
   * A reconnect that arrives with no boot id to compare — the server sent none,
   * or this page never received a session message to record one from — is
   * treated as a restart. The comparison is the only evidence there is, and
   * without it carrying on would mean assuming the good case.
   * @param {string|undefined} bootId - The session message's boot id.
   * @returns {boolean} True if a reload was started, so nothing else matters.
   * @private
   */
  _resolveReconnect(bootId) {
    if (!this._reconnectPending) {
      // First connection of this page: nothing to compare against yet, so just
      // record which server it belongs to.
      if (bootId) this.serverBootId = bootId;
      return false;
    }
    if (bootId && bootId === this.serverBootId) {
      this._settleOpen(this._heldOpenEvent);
      return false;
    }
    const reason = `server instance changed (was ${this.serverBootId || 'unknown'}, now ${bootId || 'unknown'})`;
    if (this._reloadStalePage(reason)) return true;
    // Throttled — the server is restarting repeatedly, and one reload per
    // restart is a reload loop. Drop this connection rather than carry on
    // against a server whose workers know nothing of this page, and re-arm the
    // backoff loop that keeps the disconnection overlay counting down, so the
    // reload is retried as soon as the throttle allows one.
    this._suppressNextCloseReconnect = true;
    try {
      this._transport?.close();
    } catch {
      /* already closing */
    }
    this.connected = false;
    this._reconnect();
    return true;
  }

  /**
   * Reload because this page belongs to a server instance that is gone.
   * Throttled, so a crash-looping server cannot put the viewer in a reload
   * loop; the caller decides what to do with the link when it is refused.
   * @param {string} reason - What made the page stale, for the log line.
   * @returns {boolean} True if the reload was started.
   * @private
   */
  _reloadStalePage(reason) {
    this._reconnectPending = false;
    this._heldOpenEvent = undefined;
    return this.reloadStalePage(reason);
  }

  /**
   * Reload a page that belongs to a server instance that is gone, however that
   * was found out. Shares the socket's throttle, so no combination of the ways
   * of finding out can put the viewer in a reload loop.
   * @param {string} reason - What made the page stale, for the log line.
   * @param {object} [options]
   * @param {boolean} [options.throttled=true] - False for a reload the user asked for.
   * @returns {boolean} True if the reload was started; false if the throttle refused it.
   */
  reloadStalePage(reason, { throttled = true } = {}) {
    if (throttled && !this._shouldReloadOnReconnect()) return false;
    console.warn(`[ESSENTIAL] [WebSocket] Reloading: ${reason}`);
    this._reloadPage();
    return true;
  }

  /**
   * Gate a reload-to-recover so a flapping connection can't trigger a reload
   * storm. Returns true at most once per RELOAD_THROTTLE_MS (tracked in
   * sessionStorage so it survives the reload itself, per tab). When throttled,
   * the caller keeps trying to re-establish the link instead.
   * @returns {boolean} True if a reload-to-recover is allowed right now
   * @private
   */
  _shouldReloadOnReconnect() {
    const KEY = 'jugglerLastReconnectReload';
    const RELOAD_THROTTLE_MS = 60000;
    let last = 0;
    try {
      last = parseInt(sessionStorage.getItem(KEY) || '0', 10) || 0;
    } catch {
      // sessionStorage unavailable — fail open is unsafe (storm risk), so
      // fail closed: skip the reload, keep the live connection.
      return false;
    }
    const now = Date.now();
    if (now - last < RELOAD_THROTTLE_MS) {
      console.warn('[ESSENTIAL] [WebSocket] Skipping reload-on-reconnect (throttled) — link is flapping');
      return false;
    }
    try {
      sessionStorage.setItem(KEY, String(now));
    } catch {
      /* ignore write failure */
    }
    return true;
  }

  /**
   * Watch the link for the failures it cannot report itself: a connection that
   * has stopped delivering, and a connection attempt that will never complete.
   * Also the outbound half of the beat — a viewer that says nothing at all is
   * eventually closed by the server (link_liveness.go).
   *
   * Runs for every transport. All three conditions are properties of the link
   * rather than of how it was established, and each transport's death already
   * routes through the same _onTransportClosed, so the recovery is identical
   * whichever one is underneath.
   * @private
   */
  _startLinkWatchdog() {
    if (this._linkTimer) return;
    this._linkTimer = setInterval(() => this._checkLink(), LINK_CHECK_MS);
  }

  /** @private */
  _stopLinkWatchdog() {
    if (this._linkTimer) clearInterval(this._linkTimer);
    this._linkTimer = null;
    this._cancelStabilityCheck();
  }

  /**
   * Start the clock on a newly settled link. If it is still up when the clock
   * runs out the link has proven itself and the backoff starts fresh; if it
   * dies first, the attempts it cost stand and the next retry eases off.
   * @private
   */
  _armStabilityCheck() {
    this._cancelStabilityCheck();
    this._stabilityTimer = setTimeout(() => {
      this._stabilityTimer = null;
      this._proveLinkStable();
    }, LINK_STABLE_AFTER_MS);
  }

  /** @private */
  _cancelStabilityCheck() {
    if (this._stabilityTimer) clearTimeout(this._stabilityTimer);
    this._stabilityTimer = null;
  }

  /**
   * This link has lasted: forgive the backoff so the next drop, whenever it
   * comes, gets the fast first retry a one-off blip deserves, and tell those
   * waiting out an outage ('stable') that it is over — which 'open' cannot,
   * since a link that opens may drop again a moment later.
   * @private
   */
  _proveLinkStable() {
    this._reconnectAttempts = 0;
    this._emit('stable', undefined);
  }

  /**
   * One watchdog tick.
   * @private
   */
  _checkLink() {
    if (this._intentionalDisconnect) return;
    const now = Date.now();

    if (!this.connected) {
      // Nothing to measure unless an attempt is outstanding: while the backoff
      // timer is counting down there is no link to have an opinion about. The
      // bound is on silence: an attempt that opened or heard something lately
      // is slow, not stuck.
      const silent = now - Math.max(this._connectStartedAt, this._connectProgressAt);
      if (this._connecting && silent > CONNECT_STALL_MS) this._askAboutStalledAttempt(silent);
      return;
    }

    const quiet = now - this._lastInboundAt;
    if (this._lastInboundAt && quiet > LINK_STALL_MS) {
      this._dropLink(`nothing has arrived for ${Math.round(quiet / 1000)}s`);
      return;
    }

    // The engine keeps its own, faster beat from inside its module worker, which
    // proves something this one cannot (engine-app.js).
    if (!isEngine() && now - this._lastOutboundAt >= VIEWER_BEAT_MS) {
      this.sendViewerHeartbeat();
    }
  }

  /**
   * A connection attempt has gone silent past CONNECT_STALL_MS: ask the server,
   * over a plain request, whether it is there. If it answers, the attempt is
   * slow rather than stuck — a busy machine finishing the upgrade — and its
   * answer counts as progress, so the attempt is left to finish and asked about
   * again after the next silent span. If it does not, nothing is there to finish
   * it, and the attempt is dropped for a fresh one.
   *
   * No clock decides while the question is out: the answer does, and an
   * answer about an attempt that has since opened or been replaced is ignored.
   * The wake signals (_retryNow) bound the one case the question cannot, a page
   * that slept through both.
   *
   * Over juggler.studio every request is tunnelled through the link in
   * question, so the answer would say nothing about it; there the attempt is
   * dropped at once.
   * @param {number} silent - How long the attempt has been silent, in ms.
   * @private
   */
  _askAboutStalledAttempt(silent) {
    const reason = `the connection attempt went unanswered for ${Math.round(silent / 1000)}s`;
    const attempt = this._transport;
    if (this._transportLabel === 'studio') {
      this._dropLink(reason);
      return;
    }
    if (attempt && this._stallQuestionFor === attempt) return;
    this._stallQuestionFor = attempt;
    const current = () => this._connecting && !this._intentionalDisconnect && this._transport === attempt;
    this._askServer().then((answers) => {
      if (this._stallQuestionFor === attempt) this._stallQuestionFor = null;
      if (!current()) return;
      if (answers) {
        console.info(`[WebSocket] ${reason}, but the server answers: waiting on it`);
        this._connectProgressAt = Date.now();
        return;
      }
      this._dropLink(`${reason}, and so did the server`);
    });
  }

  /**
   * Whether the server this page belongs to answers a plain request. Through
   * the machine server's proxy a session that is gone answers 404 or 503, which
   * is not this server answering.
   * @returns {Promise<boolean>} True when its health route answered OK.
   * @private
   */
  async _askServer() {
    try {
      const res = await fetch(apiUrl('/health'), { cache: 'no-store', headers: withApiToken({}) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Declare the current link dead and start recovering, without waiting for the
   * transport to admit it.
   *
   * Routed through the ordinary death handler rather than reconnecting directly,
   * so the boot-id park, the 'close' event, the transport cleanup and the backoff
   * loop all behave as they do for a link that closed on its own. The transport's
   * real close event follows later and is ignored as a repeat (see
   * _onTransportClosed).
   *
   * The single distinction the handler draws is the mark set here. Condemning a
   * silent link is a statement about the link; it is not the restarted-server
   * flap that reloads the page, and must not be read as one.
   * @param {string} reason - What made the link look dead, for the log line.
   * @private
   */
  _dropLink(reason) {
    const dead = this._transport;
    console.warn(`[ESSENTIAL] [WebSocket] Dropping the link: ${reason}`);
    // Marked before the close, so a transport that answers close() by running its
    // handler there and then still reaches the death handler carrying the mark.
    this._selfInflictedDrop = true;
    try {
      dead?.close();
    } catch {
      /* already gone */
    }
    this._onTransportClosed(new Event('close'), dead);
  }

  /**
   * Listen for the two moments a suspended page comes back: the tab becoming
   * visible (laptop wake, phone unlock, tab switch) and the browser reporting the
   * network back. Both mean the answer to "is the link alive" has just changed,
   * and neither is worth waiting out a backoff tier to discover.
   *
   * Installed once, and only from connect() — a service nobody connected has
   * nothing to wake up. `document` is absent in the engine's module worker, so
   * the engine gets the 'online' half only.
   * @private
   */
  _installWakeListeners() {
    if (this._wakeListenersInstalled) return;
    this._wakeListenersInstalled = true;
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', () => this._wake('the browser says the network is back'));
    }
    const doc = /** @type {any} */ (globalThis).document;
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState === 'visible') this._wake('the page became visible');
      });
    }
  }

  /**
   * Act on a wake signal.
   *
   * A page that has been asleep believes whatever it believed when it went under.
   * If it thought it was connected, the socket it is holding may have died
   * silently while nothing was running to notice — so a link with no recent
   * traffic is dropped rather than trusted. If it thought it was disconnected,
   * the remaining backoff was measured against a network that has since changed,
   * so it is abandoned and the attempt made now.
   * @param {string} reason - What woke us, for the log line.
   * @private
   */
  _wake(reason) {
    if (this._intentionalDisconnect) return;
    if (this.connected) {
      const quiet = Date.now() - this._lastInboundAt;
      if (this._lastInboundAt && quiet > WAKE_STALE_MS) {
        this._dropLink(`${reason}, but nothing has arrived for ${Math.round(quiet / 1000)}s`);
      }
      return;
    }
    this._retryNow(reason);
  }

  /**
   * Retry the connection immediately instead of waiting out the pending backoff.
   *
   * At most one attempt is in flight when this returns, and the age of any
   * attempt already under way decides which one it is.
   *
   * Younger than WAKE_ATTEMPT_GRACE_MS, the attempt is genuinely handshaking and
   * is left to finish: wake signals arrive in bursts — 'online' and
   * 'visibilitychange' together — and each extra socket would be one more the
   * backoff loop has to reconcile. Older, it is not a live attempt at all but one
   * that went under with the page, opened into a network that has since changed
   * and will typically neither open nor fail; it is condemned here rather than
   * left to the watchdog's connect-stall check, whose patience is measured in the
   * tens of seconds this signal exists to save.
   *
   * Condemning it re-arms the backoff loop, as any death does. So the pending
   * timer is cleared after that drop and before this attempt takes its place —
   * whether it is the one the drop just armed or one already counting down, at
   * most one attempt and no timer survive this call.
   * @param {string} reason - Why we are retrying now, for the log line.
   * @private
   */
  _retryNow(reason) {
    if (this.connected || this._intentionalDisconnect) return;
    if (this._connecting) {
      const age = Date.now() - this._connectStartedAt;
      if (age < WAKE_ATTEMPT_GRACE_MS) return;
      // The drop re-arms the backoff loop as any death does, and the timer it
      // arms is cleared below in favour of the attempt made here. Announcing
      // that delay would put a countdown in front of the user that nothing is
      // waiting out, so the announcement this call makes is the only one.
      this._announceReconnect = false;
      try {
        this._dropLink(`${reason}, and the attempt under way is ${Math.round(age / 1000)}s old`);
      } finally {
        this._announceReconnect = true;
      }
    }
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    console.info(`[WebSocket] Reconnecting now: ${reason}`);
    this._emit('reconnect-attempt', { attempt: this._reconnectAttempts, delayMs: 0 });
    this._reestablishNow();
  }

  /**
   * Run the current transport's re-establish primitive (set in connect()),
   * recording that an attempt is outstanding. Falls back to a plain reconnect if
   * connect() never ran.
   * @private
   */
  _reestablishNow() {
    this._connecting = true;
    this._connectStartedAt = Date.now();
    (this._reestablish || (() => this.connect()))();
  }

  /**
   * How long to wait before attempt number `attempt`.
   *
   * The tiers hold a reconnecting viewer at roughly one attempt a second for the
   * first minute, then ease off for an outage that is clearly not ending — but
   * the FIRST retry is fast, because the overwhelming majority of drops are a
   * blip and a second of blank screen is the whole cost of one. Every delay is
   * jittered so a server restart does not bring its viewers back in lockstep.
   * @param {number} attempt - 1-based attempt number.
   * @returns {number} Delay in milliseconds.
   * @private
   */
  _backoffDelay(attempt) {
    let base;
    if (attempt <= 1) {
      base = RECONNECT_FIRST_DELAY_MS;
    } else if (attempt <= 50) {
      base = 1000;
    } else if (attempt <= 100) {
      base = 2000;
    } else {
      base = 5000;
    }
    return Math.round(base * (1 - RECONNECT_JITTER + Math.random() * 2 * RECONNECT_JITTER));
  }

  _reconnect() {
    // Whatever link we had is gone, so it never earned its reprieve.
    this._cancelStabilityCheck();
    this._reconnectAttempts++;
    const delay = this._backoffDelay(this._reconnectAttempts);

    // Emit reconnect-attempt event with delay so UI can show countdown
    if (this._announceReconnect) {
      this._emit('reconnect-attempt', { attempt: this._reconnectAttempts, delayMs: delay });
    }

    // One pending attempt at a time. A drop that arrives while a timer is
    // already counting down replaces it rather than adding to it.
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (this.connected || this._intentionalDisconnect) return;
      this._reestablishNow();
    }, delay);
  }

  /**
   * Reload the page. A single overridable seam so both reload-to-recover paths
   * (the socket onopen reload-on-reconnect and the studio re-establish reload)
   * go through one place, and tests can spy it without touching globals.
   * @private
   */
  _reloadPage() {
    globalThis.location.reload();
  }

  /**
   * Studio re-establish primitive: reload the page to re-run the external
   * bootstrap's WebRTC handshake. A reload is studio's sole recovery — app-side
   * JS cannot rebuild the DataChannel once it dies.
   *
   * We deliberately do NOT probe /api/health (or any other endpoint) first.
   * Over studio the service worker tunnels EVERY same-origin request from this
   * page — /api/health included — through the very DataChannel that just died,
   * so the probe can only ever return an instant 504. Gating the reload on it
   * would wedge the session in an endless health-check loop that never
   * recovers (the reachability signal it waits for is unreachable by
   * construction). There is no out-of-band path to juggler.studio from here to
   * probe instead, and a reload's success depends on the P2P host being
   * reachable — which cannot be known without redoing the handshake anyway.
   *
   * So reload directly, relying on two existing storm-guards: this loop is only
   * ever entered on a real link death, _shouldReloadOnReconnect throttles reloads
   * to once per 60s (sessionStorage-backed, survives the reload), and a reload
   * against a still-dead host ends on bootstrap's static "connection isn't
   * possible" panel (no auto-retry) — so it cannot storm. When throttled we
   * re-arm the shared backoff loop instead, keeping the disconnection overlay
   * countdown alive until a reload is allowed again.
   * @returns {Promise<void>}
   * @private
   */
  async _reloadToReconnect() {
    if (this.connected || this._intentionalDisconnect) return;
    if (this._shouldReloadOnReconnect()) {
      this._reloadPage();
      return;
    }
    // Reload throttled (link is flapping) — re-arm the same backoff loop that
    // drives the disconnection overlay countdown rather than reload-storming.
    this._reconnect();
  }

  /**
   * Check if WebSocket is currently connected
   * @returns {boolean} True if connected, false otherwise
   */
  isConnected() {
    return this.connected;
  }

  // ============================================================================
  // Test Harness Methods
  // ============================================================================

  /**
   * Deliver an event to this service's listeners as if it had arrived from the
   * server, for tests that stand in for the far end of the socket.
   * @param {WSEventType} event - Event type
   * @param {unknown} data - Event data
   */
  __emitForTests(event, data) {
    this._emit(event, data);
  }

  /**
   * Simulate WebSocket disconnection for testing.
   * Closes the connection without triggering auto-reconnect, and resolves once
   * the transport's death has been handled. Waiting for that event rather than
   * for a span of time matters: a close handled after the next
   * {@link WebSocketService#__reconnectForTests} has begun reads as a drop of
   * the NEW link — it clears the reconnect it is parked on, so 'open' is never
   * released, and arms a second, competing reconnect.
   * @returns {Promise<void>}
   */
  async __simulateDisconnectForTests() {
    this._intentionalDisconnect = true;
    const transport = /** @type {any} */ (this._transport);
    /** @type {Promise<void>} */
    let closed = Promise.resolve();
    if (transport && !transport.__jugglerDeathHandled && typeof transport.addEventListener === 'function' &&
        transport.readyState !== WebSocket.CLOSED) {
      // Registered after the transport's own onclose, so _onTransportClosed has
      // run by the time this listener does.
      closed = new Promise((resolve) => transport.addEventListener('close', () => resolve(), { once: true }));
    }
    transport?.close();
    this.connected = false;
    await closed;
  }

  /**
   * Reconnect WebSocket for testing (after __simulateDisconnectForTests).
   * Resolves when 'open' is released, and rejects if the attempt errors or dies
   * first. It has no clock of its own: the caller bounds the wait (a test wraps
   * it in a patient wait), and the link watchdog drops an attempt that stops
   * getting anywhere, which arrives here as a close.
   * @returns {Promise<void>}
   */
  async __reconnectForTests() {
    return new Promise((resolve, reject) => {
      const settle = () => {
        this.off('open', onOpen);
        this.off('error', onError);
        this.off('close', onClose);
      };
      const onOpen = () => {
        settle();
        resolve();
      };
      const onError = (/** @type {unknown} */ err) => {
        settle();
        reject(err instanceof Error ? err : new Error(`the reconnect's transport errored (${String(/** @type {any} */ (err)?.type ?? err)})`));
      };
      const onClose = () => {
        settle();
        reject(new Error('the reconnect\'s transport closed before the link was released'));
      };
      this.on('open', onOpen);
      this.on('error', onError);
      this.on('close', onClose);

      this._intentionalDisconnect = false;
      this.connect();
    });
  }
}

// Export singleton instance
const wsService = new WebSocketService();
export default wsService;

/**
 * Call `onDrop` once the link to the server is dead: at once if it is down
 * now, else when it closes. The link watchdog declares a silent link dead
 * ({@link LINK_STALL_MS}), so this ends for a link that hangs as well as one
 * that fails — the liveness to bound a request to this server by, where a
 * clock would give up on one that is merely slow.
 * @param {() => void} onDrop - Called once, when the link is dead
 * @returns {() => void} Stops watching
 */
export function whenLinkDrops(onDrop) {
  if (!wsService.isConnected()) {
    onDrop();
    return () => {};
  }
  return wsService.on('close', () => onDrop());
}

// Also export the class for isolated unit testing of the reconnect policy.
export { WebSocketService };
