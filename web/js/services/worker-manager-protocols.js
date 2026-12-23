//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Worker-manager sub-protocols: three request/response pairs (context items,
 * tool definitions, approval) plus the approval-adjacent tool-action mutation
 * helpers.
 *
 * Each function takes the WorkerManager instance (`wm`) as its first argument,
 * so the WorkerManager class methods delegate here in one line, and so do
 * their entries in the inbound table (`worker-manager-inbound.js`).
 * @module services/worker-manager-protocols
 */

import { isEngine } from '../../sdk/lib/client-role.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { TOOL_STATES } from '../../sdk/lib/message.js';
import { markUntranslated } from '../../sdk/lib/i18n.js';
import contextItemRegistry from '../registries/context-item-registry.js';
import strategyRegistry from '../registries/strategy-registry.js';
import { whenRegistriesRebuilt } from '../registries/registry-ready.js';
import actionExecutor from './action-executor.js';
import { runBeforeFinishHooks } from './hook-runtime.js';
import { heldDelivery } from './held-calls.js';
import wsService from './websocket.js';
import * as Y from '../vendor/yjs.mjs';
import {
  handleNewToolAction,
  executeToolAction,
  claimRunning,
  reassertRunning,
  saveAutoApprovalPermission,
  toolActionHasResult,
  awaitingEvaluation,
  decideToolCall,
} from '../model/conversation-tool-actions.js';
import { buildApprovalButtons } from './approval-options.js';

// ── context/tools round-trip stamps ──────────────────────────────────────────
//
// The worker waits for `render-context-items-request` and `request-tools` for
// as long as the engine it asked stays attached (ContextTimeout, worker
// strategy.go). Three separate stages can spend that wait — the request's trip
// to the engine, the engine's own work, and the reply's trip back — and the
// worker can distinguish them only if the
// reply says when the engine picked the request up and when it answered. Both
// realms run on one machine and one wall clock, so those stamps subtract
// directly against the worker's own.
//
// The stamp is taken when the request ARRIVES, not when the reply is built:
// the context handler awaits a conversation load and a sync flush before it
// reaches the callback, and that wait is precisely the stage worth measuring.
// It is therefore parked here between the two, keyed by request id.

/**
 * Cap on remembered stamps. Both handlers always answer, so entries are
 * released as fast as they are made; this only bounds the leak from a handler
 * that throws before replying, and never grows into a long run's memory.
 */
const MAX_TRACKED_ROUND_TRIPS = 128;

/**
 * How often the engine says it is still working on a request it has picked up
 * and not yet answered (`request-working`, an engine-trace on that
 * conversation's worker tape).
 *
 * A request can spend a long time inside the engine — a conversation load, a
 * sync flush, a registry rebuild, every other conversation's requests ahead of
 * it in one realm — and none of that is visible outside until the reply. On a
 * slow core that silence is long enough to read as a wedge to anything
 * watching the worker. The trace is sent only while a request is in flight, so
 * an idle engine sends nothing, and it says which request and for how long.
 */
const REQUEST_WORKING_INTERVAL_MS = 5000;
/** @type {ReturnType<typeof setInterval> | null} */
let _requestWorkingTimer = null;

/**
 * Record the moment a worker request arrived, so the reply can report how long
 * each stage of the round-trip took, and say it has been picked up.
 * @param {any} wm - WorkerManager instance
 * @param {any} data - Worker message payload, carrying `requestId` and `sentAt`
 * @param {string} [conversationId] - The conversation it came from, for the request-working traces
 */
export function beginRoundTrip(wm, data, conversationId = '') {
  const requestId = data?.requestId;
  if (!requestId) return;
  if (!wm._roundTripStamps) wm._roundTripStamps = new Map();
  const stamps = wm._roundTripStamps;
  if (stamps.size >= MAX_TRACKED_ROUND_TRIPS) {
    stamps.delete(stamps.keys().next().value);
  }
  stamps.set(requestId, { sentAt: Number(data.sentAt) || 0, receivedAt: Date.now(), conversationId });
  if (!conversationId) return;
  sendEngineTrace(wm, conversationId, 'request-recv', { requestId });
  _requestWorkingTimer ??= setInterval(() => sendRequestWorkingTraces(wm), REQUEST_WORKING_INTERVAL_MS);
}

/**
 * One request-working tick: a trace for each request still in flight, and the
 * timer disarmed once none is. Exported so tests can drive a tick.
 * @param {any} wm - WorkerManager instance
 */
export function sendRequestWorkingTraces(wm) {
  const stamps = /** @type {Map<string, {receivedAt: number, conversationId?: string}>|undefined} */ (wm._roundTripStamps);
  let any = false;
  for (const [requestId, s] of stamps ?? []) {
    if (!s.conversationId) continue;
    any = true;
    sendEngineTrace(wm, s.conversationId, 'request-working', { requestId, workingMs: Date.now() - s.receivedAt });
  }
  if (!any && _requestWorkingTimer) {
    clearInterval(_requestWorkingTimer);
    _requestWorkingTimer = null;
  }
}

/**
 * Close out a round-trip, yielding the timing fields to attach to its reply.
 * A request nobody stamped yields nothing rather than invented stamps — a reply
 * carrying half a measurement is worse than one carrying none.
 * @param {any} wm - WorkerManager instance
 * @param {string} requestId - The request being answered
 * @returns {{sentAt?: number, receivedAt?: number, repliedAt?: number}} Timing fields
 */
function finishRoundTrip(wm, requestId) {
  const started = wm._roundTripStamps?.get(requestId);
  if (!started) return {};
  wm._roundTripStamps.delete(requestId);
  return { sentAt: started.sentAt, receivedAt: started.receivedAt, repliedAt: Date.now() };
}

// ── tool-execution reporter (level-based liveness, engine-only) ──────────────
//
// A single engine-owned timer, armed while any tool-action is executing, that
// periodically reports the executor's full executing set to each conversation's
// worker. The worker uses these reports to finalize a tool stuck at
// running-with-no-result that no engine is actually executing (INV-B).
//
// Reports are emitted ONLY from this timer macrotask — never inline from an
// execution/completion path. Combined with the await-free contiguity between the
// executing-set removal and the terminal doc write (action-executor.js execute()
// finally + ResponseHandler._runActionAndComplete), this is INV-C: any report
// showing a tool absent was necessarily sent after that tool's terminal write,
// which rides the same ordered channel and is therefore already applied by the
// worker before it processes the report.
//
// Cadence ~3s, no reports while idle → zero steady-state traffic. Module-level
// singleton state: the engine is one process, the executor is engine-wide.
const EXEC_REPORT_INTERVAL_MS = 3000;
/** @type {ReturnType<typeof setInterval> | null} */
let _execReportTimer = null;
let _execReportSeq = 0;
/** @type {Set<string>} */
let _execReportPrevConvs = new Set();

/**
 * Arm the reporter timer if it isn't already running. Called right after the
 * engine claims a tool (handleExecuteTool), so the executing set is reported
 * throughout the execution. The timer self-disarms once the executor drains.
 * @param {any} wm - WorkerManager instance
 */
function noteToolExecutionActivity(wm) {
  if (!isEngine()) return;
  if (_execReportTimer) return;
  _execReportTimer = setInterval(() => sendToolExecutionReports(wm), EXEC_REPORT_INTERVAL_MS);
}

/**
 * One reporter tick: send one tool-execution-report per conversation that has
 * running work, plus one final EMPTY (settle) report per conversation that had
 * work last tick and has none now, then disarm when the registry is fully drained.
 * Exported so tests can drive a deterministic tick without waiting on the timer.
 * @param {any} wm - WorkerManager instance
 */
export function sendToolExecutionReports(wm) {
  if (!isEngine()) return;
  const byConv = actionExecutor.snapshotRunningByConversation();
  const nowConvs = new Set(byConv.keys());
  for (const [conversationId, executing] of byConv) {
    wm.sendToWorker(conversationId, {
      type: 'tool-execution-report',
      conversationId,
      seq: ++_execReportSeq,
      sentAt: Date.now(),
      executing
    });
  }
  // Settle: a conversation that had entries last tick and none now gets one empty
  // report so the worker sees the set drained (and its freshness clock advances)
  // rather than inferring it from silence.
  for (const conversationId of _execReportPrevConvs) {
    if (!nowConvs.has(conversationId)) {
      wm.sendToWorker(conversationId, {
        type: 'tool-execution-report',
        conversationId,
        seq: ++_execReportSeq,
        sentAt: Date.now(),
        executing: []
      });
    }
  }
  _execReportPrevConvs = nowConvs;
  reportOverdueExecutions(wm);
  if (nowConvs.size === 0 && _execReportTimer) {
    clearInterval(_execReportTimer);
    _execReportTimer = null;
  }
}

/**
 * Trace any execution the executor has been running for longer than its
 * watchdog threshold.
 *
 * It rides the reporter's tick because that timer is armed exactly while
 * something is executing and disarms when nothing is — the same condition the
 * watchdog needs — so a wedge costs no extra timer and an idle engine costs
 * nothing at all.
 *
 * The trace is diagnostic and the worker treats it as such: handleEngineTrace
 * logs a `tool-overdue` at Warn (every other engine-trace is Trace) so a wedge
 * that used to be entirely silent is one grep away, and nothing is failed or
 * aborted on the strength of it. See ActionExecutor.overdueRunningActions for
 * why reporting, rather than acting, is the whole of the response.
 * @param {any} wm - WorkerManager instance
 */
function reportOverdueExecutions(wm) {
  for (const o of actionExecutor.overdueRunningActions()) {
    sendEngineTrace(wm, o.conversationId, 'tool-overdue', {
      toolUseId: o.toolUseId,
      actionId: o.actionId,
      runningMs: o.runningMs
    });
  }
}

/**
 * Test hook: reset the module-level reporter state (timer, seq, prev-conversation
 * set) so unit tests start from a clean slate. Not used in production.
 */
export function __resetToolExecutionReporterForTest() {
  if (_execReportTimer) { clearInterval(_execReportTimer); _execReportTimer = null; }
  _execReportSeq = 0;
  _execReportPrevConvs = new Set();
}

// ── render-context-items ─────────────────────────────────────────────

/**
 * Dispatch a render-context-items-request from the worker to the registered
 * callback (set via setOnContextRequest).
 *
 * The request is BROADCAST, so it reaches viewers too, and the engine is the
 * only realm that may answer it: two answers make the turn's system prompt a
 * race between two replicas, and the loser reaches a worker that has already
 * taken the other one (logged there as a round-trip that "answered a request
 * nothing was waiting for"). A viewer therefore returns before it stamps,
 * renders, or loads anything.
 *
 * Like every other engine command handler (handleExecuteTool, handleCancelTool,
 * handleRunStrategyHook), this first ensures the engine has actually LOADED the
 * conversation. Being the sole responder, the engine MUST always reply — an
 * unanswered request wedges the worker's requestContextAndTools until its
 * ceiling (ContextCeiling). Awaiting the load here (a freshly-created conversation or
 * cold engine can have its first context request arrive before auto-load
 * finishes) narrows that race; the callback itself closes it by waiting briefly
 * for still-in-flight item syncs and then responding regardless (see
 * setOnContextRequest in session-worker-callbacks.js).
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').RenderContextItemsRequestMessage} data - Worker message payload
 * @returns {Promise<void>}
 */
export async function handleRenderContextItemsRequest(wm, conversationId, data) {
  if (!isEngine()) return;
  if (!wm._onContextRequest) return;
  beginRoundTrip(wm, data, conversationId);
  // loadAndFlush applies any batched/deferred syncs before rendering so the
  // callback sees the turn's items (e.g. the just-synced user message / context
  // items). Without this the callback's "requested context-item not in local
  // view" guard bails without responding — and, context being engine-only, that
  // wedges the turn.
  await loadAndFlush(wm, conversationId, 'render-context-items');
  // The prompt is assembled from the registries (strategies, context items,
  // extension contributions); see handleRequestTools for why this waits.
  await whenRegistriesRebuilt();
  wm._onContextRequest(data, conversationId);
}

/**
 * Send the rendered context items back to the worker.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} requestId
 * @param {Array<{itemId: string, content: string, tokens: number}>} contexts
 * @param {string} [systemPrompt]
 */
export function sendRenderContextItemsResponse(wm, conversationId, requestId, contexts, systemPrompt = '') {
  wm.sendToWorker(conversationId, {
    type: 'render-context-items-response',
    requestId,
    contexts,
    systemPrompt,
    ...finishRoundTrip(wm, requestId)
  });
}

// ── request-tools ────────────────────────────────────────────────────

/**
 * Dispatch a request-tools message from the worker to the registered
 * callback (set via setOnToolsRequest). Broadcast like the context request and
 * answered by the engine alone, for the same reason: the tool list a turn is
 * offered must come from one realm, not from whichever replica replied first.
 *
 * Like the context request, it first ensures the engine has loaded the
 * conversation. The list is filtered through the strategy of the thread the
 * turn belongs to, and mid-load the engine holds only the stub the loader
 * adopted first: an empty document, whose root resolves to the default strategy
 * and which has no sub-threads to find. Answered from that, a turn is offered
 * the default strategy's tools whatever its own strategy says.
 *
 * It then waits out any registry rebuild caught between its reset and its
 * re-init (a plugin toggle or extension reload): built inside that window, the
 * list is partial or empty, and the worker refuses the model's calls to the
 * missing tools as unavailable. It waits for that window only, not the whole
 * reload, which first waits for running turns, this one included.
 * @param {any} wm
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').RequestToolsMessage} data - Worker message payload
 * @returns {Promise<void>}
 */
export async function handleRequestTools(wm, conversationId, data) {
  if (!isEngine()) return;
  if (!wm._onToolsRequest) return;
  beginRoundTrip(wm, data, conversationId);
  await loadAndFlush(wm, conversationId, 'request-tools');
  await whenRegistriesRebuilt();
  wm._onToolsRequest(data, conversationId);
}

/**
 * Send tool definitions back to the worker.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} requestId
 * @param {Array<object>} tools
 * @param {boolean} [finishHooks] - Whether any beforeFinish hook is registered
 */
export function sendToolsResult(wm, conversationId, requestId, tools, finishHooks = false) {
  wm.sendToWorker(conversationId, {
    type: 'tools-result',
    requestId,
    tools,
    finishHooks,
    ...finishRoundTrip(wm, requestId)
  });
}

// ── subthread delegation (worker-driven; engine-only) ────────────────

/**
 * Dispatch a build-subthread-spec request from the worker to the registered
 * engine callback (set via setOnSubthreadSpecRequest). Ensures the engine's
 * copy of the conversation is loaded and its pending syncs applied first, so the
 * callback can resolve the tool's item (mirrors handleRenderContextItemsRequest).
 * @param {any} wm
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').BuildSubthreadSpecMessage} data - Worker message payload
 * @returns {Promise<void>}
 */
export async function handleBuildSubthreadSpec(wm, conversationId, data) {
  if (!wm._onSubthreadSpecRequest) return;
  await loadAndFlush(wm, conversationId, 'build-subthread-spec');
  wm._onSubthreadSpecRequest(data, conversationId);
}

/**
 * Send a built subthread spec (or null) back to the worker.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} requestId
 * @param {object|null} spec - SubthreadSpec, or null to run the tool normally
 * @param {string} [error]
 */
export function sendBuildSubthreadSpecResponse(wm, conversationId, requestId, spec, error = '') {
  wm.sendToWorker(conversationId, {
    type: 'build-subthread-spec-response',
    requestId,
    spec: spec || null,
    error: error || ''
  });
}

// ── run-strategy-hook (worker-driven; engine-only) ───────────────────

/**
 * Run a strategy lifecycle hook (onActivate / onWorkerIdle) on the engine's
 * loaded copy of the conversation, on behalf of the worker. The worker is the
 * single decider of WHEN a hook fires; the engine is the single place this
 * session-wide flow runs. For onActivate (which carries a requestId) the engine
 * reports the ids of the items the hook injected, so the worker can block until
 * that durable guidance has synced into its doc before building the turn.
 *
 * This is the ONLY sanctioned place these hooks fire. Running them in a viewer —
 * elected via the old strategyOwnerIframeId — is the regression we deleted, so
 * the engine role is hard-asserted here.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').RunStrategyHookMessage} data - Worker message payload
 * @returns {Promise<void>} Resolves once the hook has run (and, for onActivate, the response is sent)
 */
export async function handleRunStrategyHook(wm, conversationId, data) {
  if (!isEngine()) {
    throw new Error('run-strategy-hook received in a viewer — strategy flow runs only in the engine');
  }
  const hook = /** @type {string} */ (data.hook);
  const requestId = /** @type {string|undefined} */ (data.requestId);

  const conversation = await ensureEngineConversationLoaded(wm, conversationId);

  // Strategy is PER-THREAD, so the hook runs on the thread the worker named —
  // never on root by default. A sub-agent thread activating its own strategy
  // must not install that strategy over the root's: the root instance is cached
  // for the conversation's life and nothing puts it back, so a leaked sub-agent
  // strategy would go on refusing the user's own tool approvals.
  const thread = resolveHookThread(conversation, data.threadItemId, conversationId);

  // Run the hook on the WORKER's authoritative strategy. The engine's synced
  // copy of currentStrategyId can lag (it auto-loaded an earlier snapshot, or
  // the switch update hasn't applied yet), so align the thread's strategy to the
  // id the worker sent before invoking — otherwise we'd run the stale strategy's
  // hook (e.g. default's no-op) and silently inject nothing. The pin holds only
  // until the document's strategy next changes, which is the copy catching up.
  const strategyId = /** @type {string|undefined} */ (data.strategyId);
  const strategy = thread && strategyId ? thread.pinStrategy(strategyId) : thread?.strategy;

  if (requestId) {
    // onActivate: CAPTURE the guidance rather than writing it to the doc. The
    // worker is the single writer of these durable items (it appends them after
    // the already-promoted user message), so the order is deterministic with no
    // CRDT race between the engine and the worker over where the guidance lands.
    // injectGuidance is the strategy's only doc-writing action in onActivate, so
    // intercepting it captures the hook's full effect.
    /** @type {Array<{content: string, source?: string}>} */
    const guidance = [];
    const original = strategy?.injectGuidance?.bind(strategy);
    if (strategy && original) {
      strategy.injectGuidance = (/** @type {string} */ content, /** @type {{source?: string}} */ opts = {}) => {
        // Preserve injectGuidance's default source tag (the active strategy id)
        // so worker-written guidance keeps the same provenance as before.
        if (content) guidance.push({ content, source: opts.source ?? strategyId });
      };
    }
    const lapsed = strategyId ? lapsedGuidanceNotice(data.previousStrategyId, strategyId) : '';
    if (lapsed) guidance.push({ content: lapsed, source: strategyId });
    try {
      await runStrategyHookGuarded(strategy, hook, data.previousStrategyId, conversationId);
    } finally {
      if (strategy && original) strategy.injectGuidance = original;
    }
    sendStrategyHookResponse(wm, conversationId, requestId, guidance);
    return;
  }

  // onWorkerIdle (fire-and-forget): runs normally. Its effects — e.g. plan
  // execution spawning sub-threads — re-enter through the worker, so there is
  // nothing to capture or reply.
  await runStrategyHookGuarded(strategy, hook, data.previousStrategyId, conversationId);
}

/**
 * The notice that ends the previous strategy's instructions, for an activation
 * that leaves a strategy which declared `GUIDANCE`. That guidance is a durable
 * reminder still in the history ("you cannot read or change the project"), and
 * a strategy that declares nothing of its own would otherwise leave it standing
 * as the last word on what the model may do. It goes ahead of the new
 * strategy's own guidance, and is written whatever the new strategy's
 * `onActivate` does.
 * @param {string|null|undefined} previousStrategyId - The strategy last activated
 * @param {string} strategyId - The strategy being activated
 * @returns {string} The notice, or '' when the previous strategy declared nothing
 */
function lapsedGuidanceNotice(previousStrategyId, strategyId) {
  if (!previousStrategyId || previousStrategyId === strategyId) return '';
  const previous = /** @type {any} */ (strategyRegistry.get(previousStrategyId));
  if (!previous?.GUIDANCE) return '';
  const current = /** @type {any} */ (strategyRegistry.get(strategyId));
  const from = previous.MANIFEST?.name || previousStrategyId;
  const to = current?.MANIFEST?.name || strategyId;
  return markUntranslated(
    `STRATEGY CHANGED: the user switched this conversation from ${from} to ${to}. `
    + `The ${from} instructions given earlier no longer apply. `
    + 'The tools offered with this request are the ones you can use now.'
  );
}

/**
 * Resolve the MessageThread a strategy hook targets. An empty/absent
 * threadItemId means the root thread. A named sub-thread that can't be found —
 * the engine's copy hasn't synced it yet, or it was folded away — resolves to
 * nothing rather than falling back to root: running a sub-thread's strategy on
 * root is the leak this argument exists to prevent.
 * @param {any} conversation - The engine's loaded conversation (may be undefined)
 * @param {string|undefined} threadItemId - Thread the hook belongs to, empty for root
 * @param {string} conversationId - For the error log only
 * @returns {any} The MessageThread, or undefined when the sub-thread is unknown
 */
function resolveHookThread(conversation, threadItemId, conversationId) {
  if (!threadItemId) return conversation?.rootMessageThread;
  try {
    return conversation?.resolveMessageThread(threadItemId);
  } catch {
    console.error(`[worker-manager] strategy hook for unknown thread ${threadItemId} in ${conversationId} — skipped`);
    return undefined;
  }
}

/**
 * Run a strategy lifecycle hook, swallowing (and logging) any error it throws so
 * a misbehaving hook can never wedge the worker's turn. Shared by both the
 * onActivate and onWorkerIdle paths of handleRunStrategyHook.
 * @param {any} strategy - The active strategy instance (may be undefined)
 * @param {string} hook - Hook name ('onActivate' | 'onWorkerIdle')
 * @param {string|null|undefined} previousStrategyId
 * @param {string} conversationId - For the error log only
 * @returns {Promise<void>}
 */
async function runStrategyHookGuarded(strategy, hook, previousStrategyId, conversationId) {
  try {
    await strategy?.[hook]?.(previousStrategyId || null);
  } catch (err) {
    console.error(`[worker-manager] strategy ${hook} threw for ${conversationId}:`, err);
  }
}

// ── run-finish-hooks (worker-driven; engine-only) ────────────────────

/**
 * Ask the beforeFinish hooks whether a run may end, and tell the worker what
 * those that hold it said. Always answers: the run is waiting on it.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').RunFinishHooksMessage} data - Worker message payload
 * @returns {Promise<void>}
 */
export async function handleRunFinishHooks(wm, conversationId, data) {
  if (!isEngine()) {
    throw new Error('run-finish-hooks received in a viewer — hooks run only in the engine');
  }
  /** @type {Array<{source: string, text: string}>} */
  let holds = [];
  try {
    await whenRegistriesRebuilt();
    holds = await runBeforeFinishHooks({
      conversationId,
      threadId: data.threadItemId || conversationId,
      run: /** @type {import('juggler/hook-type').HookRunKind} */ (data.run),
      toolsUsed: data.toolsUsed || [],
      finalText: data.finalText,
      conversation: wm.session?.getConversation(conversationId),
    });
  } catch (err) {
    console.error(`[worker-manager] finish hooks failed for ${conversationId}:`, err);
  }
  wm.sendToWorker(conversationId, { type: 'finish-hooks-response', requestId: data.requestId, holds });
}

// ── decide-tool-call (worker-driven; engine-only) ────────────────────

/**
 * Rule on a tool call nobody has made: the call an agent's request for
 * permission amounts to (cmd/juggler/worker/provider_ask.go). It is decided
 * as the model's own call in that thread would be — saved rules, allowed
 * paths, hooks, the strategy, the floor under a catastrophic delete — and
 * nothing is run or written. A call that parks carries the approval buttons
 * Juggler's own would offer, so a "don't ask again" saves a Juggler rule. A
 * thread the engine does not hold, or a decision that throws, is `invalid`,
 * which puts the question to the user. Always answers: the agent is waiting.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').DecideToolCallMessage} data - Worker message payload
 * @returns {Promise<void>}
 */
export async function handleDecideToolCall(wm, conversationId, data) {
  if (!isEngine()) {
    throw new Error('decide-tool-call received in a viewer — tool calls are decided only in the engine');
  }
  /** @type {{verdict: string, reason: string, options?: unknown}} */
  let ruling = { verdict: 'invalid', reason: 'the engine could not rule on it' };
  try {
    await whenRegistriesRebuilt();
    const conversation = wm.session?.getConversation(conversationId);
    const messageThread = resolveHookThread(conversation, data.threadItemId, conversationId);
    if (messageThread) {
      const decision = await decideToolCall({
        messageThread,
        conversation,
        toolName: data.toolName,
        toolInput: data.toolInput || {},
        toolUseId: `provider-ask-${data.requestId}`,
      });
      ruling = { verdict: decision.verdict, reason: decision.reason };
      if (decision.verdict === 'park' && decision.action && decision.prepared) {
        // The buttons buildApprovalOptions gives Juggler's own call.
        ruling.options = decision.prepared.approval?.options || buildApprovalButtons(decision.action, decision.prepared.params || {});
      }
    }
  } catch (err) {
    console.error(`[worker-manager] deciding ${data.toolName} failed for ${conversationId}:`, err);
  }
  wm.sendToWorker(conversationId, { type: 'tool-call-decision', requestId: data.requestId, ...ruling });
}

// ── run-context-hook (worker-driven; engine-only) ────────────────────

/**
 * Per-conversation abort scope for the in-flight context-turn hook run. Keyed by
 * conversationId; the newest run's controller supersedes and aborts the previous
 * one so overlapping turns don't pile up. Module-level: the engine is one
 * process and this flow only ever runs there.
 * @type {Map<string, AbortController>}
 */
const _contextHookAborters = new Map();

/**
 * Run a context-item lifecycle hook (onTurnEnd) across every registered
 * context-item TYPE, on the engine's loaded copy of the conversation, on behalf
 * of the worker. Dispatched from the worker's root-idle chokepoint (one call per
 * completed turn), this is the context-item counterpart to the onWorkerIdle
 * strategy hook.
 *
 * Unlike a strategy hook — which runs the conversation's one active strategy
 * instance — this fans out over the registry and invokes each type's STATIC hook.
 * That is deliberate: context items are per-tool-call (there is no canonical
 * per-conversation instance), and the hook must fire even for a type that
 * produced no items this turn (a memory extension retaining every turn is the
 * motivating case). A type opts in purely by defining `static onTurnEnd`; types
 * that don't are skipped, so the fan-out is free unless something opts in.
 *
 * Fire-and-forget: onTurnEnd performs external side-effects (not doc writes), so
 * there is nothing to capture or reply. Each type's call is isolated so one
 * throwing hook can neither wedge the turn nor stop the others.
 *
 * Engine-only, like all session-wide flow — hard-asserted here.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {import('./worker-manager-inbound.js').RunContextHookMessage} data - Worker message payload
 * @returns {Promise<void>} Resolves once every type's hook has run
 */
export async function handleRunContextHook(wm, conversationId, data) {
  if (!isEngine()) {
    throw new Error('run-context-hook received in a viewer — context-item flow runs only in the engine');
  }
  const hook = /** @type {string} */ (data.hook);
  const conversation = await ensureEngineConversationLoaded(wm, conversationId);
  if (!conversation) return;
  conversation.flushPendingSyncs?.();

  // A context hook is fire-and-forget and can still be running when the next
  // turn's hook arrives. Open a fresh abort scope for this run and abort the
  // prior one for this conversation, so turn N+1 supersedes turn N: a slow
  // retain can't pile up or keep running against superseded state. A hook opts
  // into this by forwarding ctx.signal to its own async work.
  _contextHookAborters.get(conversationId)?.abort();
  const aborter = new AbortController();
  _contextHookAborters.set(conversationId, aborter);

  const ctx = {
    conversation,
    messageThread: conversation.rootMessageThread,
    session: conversation.session,
    turnIndex: /** @type {number} */ (data.turnIndex),
    signal: aborter.signal,
  };

  // Fan out over every registered type concurrently, each isolated: a type that
  // hangs or throws can't block or break the others (runContextHookGuarded never
  // rejects). Types without the hook are skipped, so the fan-out is free unless
  // an extension opts in.
  const runs = [];
  for (const { class: ItemClass } of contextItemRegistry.getAll()) {
    const Typed = /** @type {any} */ (ItemClass);
    if (typeof Typed[hook] !== 'function') continue;
    runs.push(runContextHookGuarded(Typed, hook, ctx, conversationId));
  }
  try {
    await Promise.all(runs);
  } finally {
    // Only clear if we're still the current scope — a superseding turn may have
    // already replaced us, and it owns cleanup of its own aborter.
    if (_contextHookAborters.get(conversationId) === aborter) {
      _contextHookAborters.delete(conversationId);
    }
  }
}

/**
 * Run one context-item type's static lifecycle hook, swallowing (and logging)
 * any error it throws so a misbehaving hook can neither wedge the worker's turn
 * nor stop the remaining types' hooks from running.
 * @param {any} ItemClass - The context-item class (static hook holder)
 * @param {string} hook - Hook name ('onTurnEnd')
 * @param {any} ctx - The TurnEndContext passed to the hook
 * @param {string} conversationId - For the error log only
 * @returns {Promise<void>}
 */
async function runContextHookGuarded(ItemClass, hook, ctx, conversationId) {
  try {
    await ItemClass[hook](ctx);
  } catch (err) {
    const id = ItemClass.MANIFEST?.id || ItemClass.name;
    console.error(`[worker-manager] context-item ${id} ${hook} threw for ${conversationId}:`, err);
  }
}

/**
 * How long the preamble may take before it is worth a trace of its own.
 *
 * The preamble is invisible by construction: a command's first trace is emitted
 * after it, so a worker tape showing `tool-command` at T and `evaluate-start` at
 * T+3s says only that three seconds went somewhere. Every timestamped sighting in
 * scratch/flaky-tests.md brackets exactly that gap, and the gap has never been
 * split into the four things inside it — transit, an awaited auto-load, a load
 * from disk, and the sync flush.
 *
 * Only a slow one is traced. A preamble that costs nothing is the normal case and
 * a trace per command would bury the interesting one; a quarter second is far
 * past anything the healthy path does and far below the seconds these sightings
 * report.
 */
const PREAMBLE_SLOW_MS = 250;

/**
 * Ensure the engine's copy of a conversation is loaded, then flush its batched-
 * but-unapplied syncs so any state the worker pushed ahead of this command is
 * visible. The shared preamble for every worker-driven engine command
 * (render-context-items, request-tools, build-subthread-spec, evaluate-tool,
 * execute-tool, cancel-tool). Returns the loaded conversation, or null if it
 * could not be loaded.
 *
 * The flush matters because the worker's tool commands are the ONLY driver of
 * the tool lifecycle (the engine has no reactive tool observer), so the engine
 * must read the freshest doc before resolving a command's toolUseId: the
 * tool-action the command refers to was pushed ahead of the command through the
 * same ordered mailbox, and applySyncUpdate defers behind a setTimeout. This is
 * the engine half of the command-driven ordering invariant (the worker pushes
 * state ahead of the command; the engine applies pending syncs before acting).
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {string} [command] - Which command is waiting on it, for the slow-preamble trace.
 * @returns {Promise<any>} The loaded conversation, or null
 */
async function loadAndFlush(wm, conversationId, command = 'command') {
  const started = Date.now();
  /** @type {{awaitedAutoLoad: boolean, loadedFromDisk: boolean}} */
  const notes = { awaitedAutoLoad: false, loadedFromDisk: false };
  const c = await ensureEngineConversationLoaded(wm, conversationId, notes);
  const loadMs = Date.now() - started;
  c?.flushPendingSyncs?.();
  const elapsedMs = Date.now() - started;
  if (elapsedMs >= PREAMBLE_SLOW_MS) {
    sendEngineTrace(wm, conversationId, 'preamble-slow', {
      command,
      elapsedMs,
      loadMs,
      awaitedAutoLoad: notes.awaitedAutoLoad,
      loadedFromDisk: notes.loadedFromDisk,
      found: Boolean(c)
    });
  }
  return c;
}

/**
 * Find the message thread (root or nested) that holds a given tool-action.
 * The worker addresses tool-commands by toolUseId only; the engine resolves
 * which thread owns it.
 * @param {any} c - Conversation instance
 * @param {string} toolUseId
 * @returns {any} The owning MessageThread, or null
 */
function findThreadForTool(c, toolUseId) {
  for (const mt of c.getAllMessageThreads()) {
    if (mt.getToolAction(toolUseId)) return mt;
  }
  return null;
}

/**
 * The tool states that sit AFTER `approved`. Seeing one of these while handling
 * an `execute-tool` command means the worker's doc is behind this engine's: the
 * worker only commands execute-tool for a tool it still reads as `approved`.
 */
const PAST_APPROVED = /** @type {Set<string>} */ (new Set([
  TOOL_STATES.RUNNING, TOOL_STATES.COMPLETED, TOOL_STATES.CANCELLED,
]));

/**
 * How long a delta repair sent for one tool is presumed still on its way to the
 * worker. Commands the worker dispatched before the repair reached it carry a
 * vector that does not yet cover the repair, and resending for each of them is
 * the feedback loop this guards against: a worker whose inbox is minutes behind
 * re-drives every few seconds, and each duplicate is more for it to apply while
 * it is behind. A command whose vector covers the repair proves it landed and
 * lifts the hold at once; this span only bounds how long a repair that was lost
 * outright goes unsent, so it is several of the worker's re-drive intervals.
 */
const REPAIR_IN_TRANSIT_MS = 30_000;

/**
 * Per conversation, per tool: the engine's state vector (decoded) when a delta
 * repair was last sent for that tool, and when. Weakly keyed so an unloaded
 * conversation takes its entries with it.
 * @type {WeakMap<object, Map<string, {vector: Map<number, number>, at: number}>>}
 */
const _workerRepairs = new WeakMap();

/**
 * Whether a decoded state vector holds every struct another one names: each
 * client's clock at least as far on. Deletions advance no clock, so they are
 * outside what this can see.
 * @param {Map<number, number>} held - The vector being tested
 * @param {Map<number, number>} wanted - The structs it must cover
 * @returns {boolean} True when nothing in `wanted` is missing from `held`.
 */
function vectorCovers(held, wanted) {
  for (const [client, clock] of wanted) {
    if ((held.get(client) ?? 0) < clock) return false;
  }
  return true;
}

/**
 * Repair a worker that commanded `execute-tool` for a tool this engine has
 * already moved past `approved`, if — and only if — the worker actually lacks
 * an engine write.
 *
 * The worker drives the tool lifecycle off its own doc, so a `running` or
 * terminal write of ours that never reached it leaves it commanding execute-tool
 * forever against a tool this engine has already dealt with. It re-drives to its
 * attempt cap and fails a tool that ran — the failure the user sees as "the
 * engine acknowledged the request but never carried it out", since our decline
 * traces are exactly what proves the engine is alive.
 *
 * But a command can also simply be stale: dispatched before our write, already
 * queued at the worker, was applied there. The command's `workerStateVector` —
 * the worker's vector at dispatch — tells the two apart. When it covers every
 * struct this engine holds, the worker is merely slow and is sent nothing
 * (`stale-command`). Otherwise it is sent just the ops it lacks, as an ordinary
 * yjs-sync (`resync-diverged`, with the delta's size), and later commands for
 * the tool that predate that delta's arrival send nothing more
 * (`resync-in-flight`; see REPAIR_IN_TRANSIT_MS). Full state is never sent: on
 * a large conversation it is megabytes the worker must decode and save, which
 * is exactly what keeps a backed-up worker behind.
 *
 * Only repaired when we are AHEAD (PAST_APPROVED). Being behind instead needs no
 * repair: the worker pushes its own state ahead of every command it dispatches.
 * A delta is a Yjs merge and cannot revert the worker — ops it already holds are
 * a no-op, and anything it wrote more recently still wins.
 * @param {any} wm - WorkerManager instance
 * @param {any} c - Conversation instance
 * @param {string} conversationId
 * @param {string} toolUseId
 * @param {string} observedState - This engine's state for the tool
 * @param {Uint8Array|null} workerStateVector - The command's worker state vector
 * @returns {void}
 */
function resyncWorkerBehindTool(wm, c, conversationId, toolUseId, observedState, workerStateVector) {
  if (!PAST_APPROVED.has(observedState)) return;
  if (!workerStateVector) {
    sendEngineTrace(wm, conversationId, 'resync-no-vector', { toolUseId, state: observedState });
    return;
  }
  try {
    const held = Y.decodeStateVector(workerStateVector);
    const ours = Y.decodeStateVector(c.getYjsStateVector());
    let repairs = _workerRepairs.get(c);
    if (!repairs) {
      repairs = new Map();
      _workerRepairs.set(c, repairs);
    }
    if (vectorCovers(held, ours)) {
      repairs.delete(toolUseId);
      sendEngineTrace(wm, conversationId, 'stale-command', { toolUseId, state: observedState });
      return;
    }
    const prior = repairs.get(toolUseId);
    if (prior && !vectorCovers(held, prior.vector) && Date.now() - prior.at < REPAIR_IN_TRANSIT_MS) {
      sendEngineTrace(wm, conversationId, 'resync-in-flight', { toolUseId, state: observedState, sinceMs: Date.now() - prior.at });
      return;
    }
    const bytes = c.sendMissingOpsToWorker(workerStateVector);
    repairs.set(toolUseId, { vector: ours, at: Date.now() });
    sendEngineTrace(wm, conversationId, 'resync-diverged', { toolUseId, state: observedState, bytes });
  } catch (err) {
    sendEngineTrace(wm, conversationId, 'resync-diverged-failed', { toolUseId, error: extractErrorMessage(err) });
  }
}

/**
 * Engine handler for the worker's `evaluate-tool` command: evaluate a newly
 * created tool-action (approval-gate or auto-approve) by id. The worker is the
 * sole driver of the tool lifecycle (the engine has no reactive tool reducer);
 * the `_handlingNewToolAction` guard makes this idempotent against a re-driven
 * command for the same tool.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {string} toolUseId
 * @returns {Promise<boolean>} true if handled, false if it could not act. The
 *   caller ignores it — the worker re-drives from doc state, not from an ack —
 *   but the value stays as a diagnostic of whether this command found its tool.
 */
export async function handleEvaluateTool(wm, conversationId, toolUseId) {
  if (!isEngine()) {
    throw new Error('evaluate-tool received in a viewer — tool execution runs only in the engine');
  }
  // false → could not act (conv/tool not loaded yet); the worker re-drives this
  // tool from its unchanged doc state once the dispatch goes stale.
  //
  // Each no-act exit is traced (evaluate-noact + reason), symmetrically with
  // handleExecuteTool. A tool the engine never evaluates stays at state='' until
  // the worker escalates it to a terminal error (escalateStaleToolCommand), and
  // an untraced no-act makes that indistinguishable from a command the engine
  // never received — the two have opposite causes and opposite fixes.
  //
  // The `reason` is a WIRE CONTRACT, not just a log string: the worker classifies
  // it against engineUnreachableReasons (cmd/juggler/worker/tool_command_state.go)
  // to decide whether this decline is about the TOOL — in which case the tool is
  // failed at the attempt cap — or about the ENGINE's own readiness, in which case
  // the tool is held while we finish loading. A reason meaning "I couldn't reach
  // the tool at all" must be listed there, or the engine's loading window is
  // reported to the user as a tool that never carried out its command. A Go test
  // reads this file and fails on any reason string it has never heard of.
  // Emitted before the preamble, so the worker's `tool-command` line and this one
  // bracket the transit alone. Everything the engine then does before
  // evaluate-start is inside loadAndFlush, which traces itself when slow — so a
  // gap that used to be one unattributable number is now three: worker→engine,
  // load, and the evaluation itself.
  sendEngineTrace(wm, conversationId, 'command-recv', { toolUseId, command: 'evaluate-tool' });
  const c = await loadAndFlush(wm, conversationId, 'evaluate-tool');
  if (!c) { sendEngineTrace(wm, conversationId, 'evaluate-noact', { toolUseId, reason: 'conv-not-loaded' }); return false; }
  const mt = findThreadForTool(c, toolUseId);
  if (!mt) { sendEngineTrace(wm, conversationId, 'evaluate-noact', { toolUseId, reason: 'no-thread' }); return false; }
  // Synchronous guard: don't launch a second concurrent evaluation while one is
  // in flight for this tool (e.g. a re-driven command). The in-flight evaluation
  // will produce the result, so this is "handled", not a retry.
  if (c._handlingNewToolAction.has(toolUseId)) {
    // Traced too: a re-drive only reaches this after redriveInterval, so seeing
    // it means the first evaluation has been running that long — an evaluation
    // stalled inside action.prepare() reads as repeated 'in-flight' lines.
    sendEngineTrace(wm, conversationId, 'evaluate-noact', { toolUseId, reason: 'in-flight' });
    return true;
  }
  // Evaluation rules once. A re-driven or stale command for a call already
  // ruled on (any state past ''), or one carrying a result, has nothing left
  // to evaluate: re-running it would run the hooks again and could rewrite a
  // settled call. Declined before any hook runs or anything is written. Like
  // 'in-flight', it answers the command, so the worker counts it as one.
  const evaluating = mt.getToolAction(toolUseId);
  if (evaluating && !awaitingEvaluation(evaluating)) {
    sendEngineTrace(wm, conversationId, 'evaluate-noact', { toolUseId, reason: 'already-evaluated', state: evaluating.get('state') ?? '', hasResult: toolActionHasResult(evaluating) });
    return true;
  }
  c._handlingNewToolAction.add(toolUseId);
  // Entering and leaving are traced separately because the gap between them is
  // unbounded: the evaluation awaits action.prepare(), which for the edit family
  // is an HTTP round-trip whose only backstop is measured in minutes. Without the
  // pair, an evaluation still inside prepare() and one that finished and lost its
  // write look the same from the worker — and so does a command that never
  // arrived, since success used to say nothing at all.
  sendEngineTrace(wm, conversationId, 'evaluate-start', { toolUseId });
  try {
    await handleNewToolAction(mt, toolUseId, c);
  } catch (err) {
    // Carried as `error`, like the other acting traces, rather than as `reason`:
    // a reason is the worker's wire contract for classifying a DECLINE, and this
    // is not one — the engine acted and the action threw, which is engagement and
    // should reach the attempt cap rather than be held as an unreachable engine.
    sendEngineTrace(wm, conversationId, 'evaluate-error', { toolUseId, error: extractErrorMessage(err) });
    throw err;
  } finally {
    c._handlingNewToolAction.delete(toolUseId);
  }
  // The strategy the call was decided under, and the state it was left in
  // (approved, pending, …): what a report of a call asking when it should not
  // have — or not asking when it should — turns on, and nothing else records.
  sendEngineTrace(wm, conversationId, 'evaluate-done', {
    toolUseId,
    strategyId: mt.currentStrategyId,
    state: mt.getToolAction(toolUseId)?.get('state') ?? ''
  });
  return true;
}

/**
 * Hand an approved item's answer to the call its running program holds for the
 * user (services/held-calls.js), if one waits: the approval is the answer that
 * call is waiting for, not a reason to run the program again. A "don't ask
 * again" on it is saved first, as it is for any approval — but only one that
 * names its grant: a bare one would be derived from the item's own tool, the
 * program, not from the held call (tool-invoker.js keepNamedGrants).
 * @param {any} c - Conversation
 * @param {any} mt - The item's thread
 * @param {any} ymap - The approved tool-action
 * @param {string} toolUseId - Its id
 * @returns {boolean} True when a held call took the answer
 */
export function handOverToHeldCall(c, mt, ymap, toolUseId) {
  const deliver = heldDelivery(c, ymap, toolUseId);
  if (!deliver) return false;
  const namesGrant = (ymap.get('approvalRules') && ymap.get('approvalItemType')) || ymap.get('approvalAllowedPaths');
  if (ymap.get('approvalResponse') === 'yes-always' && namesGrant) saveAutoApprovalPermission(c, ymap, mt);
  deliver();
  return true;
}

/**
 * Engine handler for the worker's `execute-tool` command: claim an approved
 * tool-action (approved→running) and run its side effect by id. The worker is
 * the sole driver of the tool lifecycle (the engine has no reactive tool
 * reducer). Exactly-once against a re-driven command rests on two guards: the
 * claimRunning compare-and-set (only one caller wins the APPROVED → RUNNING
 * transition), and — because that claim is only as durable as the doc state
 * holding it — the executor's own in-flight map, which decides re-entrancy
 * when the doc has lost the claim.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {string} toolUseId
 * @param {Uint8Array|null} workerStateVector - The worker's encoded Yjs state
 *   vector when it dispatched the command (ToolCommand.StateVector).
 * @returns {Promise<boolean>} true if handled, false if it could not act. The
 *   caller ignores it — the worker re-drives from doc state, not from an ack —
 *   but the value stays as a diagnostic of whether this command found its tool.
 */
export async function handleExecuteTool(wm, conversationId, toolUseId, workerStateVector) {
  if (!isEngine()) {
    throw new Error('execute-tool received in a viewer — tool execution runs only in the engine');
  }
  // false → could not act (conv/tool not loaded yet); the worker re-drives this
  // tool from its unchanged doc state. Once claimRunning moves it to running,
  // driveToolActions no longer selects it, so a re-driven command is a no-op.
  // See handleEvaluateTool: this is the anchor that separates transit from the
  // engine's own preamble.
  sendEngineTrace(wm, conversationId, 'command-recv', { toolUseId, command: 'execute-tool' });
  const c = await loadAndFlush(wm, conversationId, 'execute-tool');
  if (!c) { sendEngineTrace(wm, conversationId, 'execute-noact', { toolUseId, reason: 'conv-not-loaded' }); return false; }
  const mt = findThreadForTool(c, toolUseId);
  if (!mt) { sendEngineTrace(wm, conversationId, 'execute-noact', { toolUseId, reason: 'no-thread' }); return false; }
  const ymap = mt.getToolAction(toolUseId);
  if (!ymap) { sendEngineTrace(wm, conversationId, 'execute-noact', { toolUseId, reason: 'no-ymap' }); return false; }
  // A call carrying a result is finished whatever its state reads — the model
  // has been told how it ended — so it is never claimed or run. The worker
  // settles its state from the result, and the decline answers the command.
  if (toolActionHasResult(ymap)) {
    const state = /** @type {string} */ (ymap.get('state'));
    sendEngineTrace(wm, conversationId, 'execute-noact', { toolUseId, reason: 'has-result', state });
    return true;
  }
  // Re-entrancy guard: never start a second concurrent run of a toolUseId this
  // engine is already executing. claimRunning's compare-and-set holds only while
  // the doc keeps the `running` it wrote; when that claim is lost the worker's
  // level-based re-drive dispatches again and the CAS succeeds a second time.
  // Nothing cancels the first run, so both complete and the later result
  // overwrites the earlier one IN PLACE — which runs a side-effecting tool twice
  // and, for a provider that has already sent the earlier result (claudecode's
  // held session), diverges its transcript and burns the whole prompt cache.
  // The executor's map outranks doc state here: this engine is the sole
  // executor, so if it says the id is running, it is. Repair the doc rather than
  // just declining — a tool left at approved is re-driven, answered in-flight
  // each time, until the worker's in-flight ceiling escalates it to a terminal
  // error while it is still running.
  const inFlight = c._actionExecutor?.runningActionFor(toolUseId, c.id);
  if (inFlight) {
    if (handOverToHeldCall(c, mt, ymap, toolUseId)) {
      sendEngineTrace(wm, conversationId, 'execute-handover', { toolUseId });
      return true;
    }
    const repaired = reassertRunning(c, ymap, inFlight);
    // `state` is what the repair turned on: reassertRunning only writes when it
    // reads `approved`, so repaired=false means the doc was already past it and
    // the divergence is the worker's. Without the state in the trace the two are
    // indistinguishable in the log, and repaired=false reaches the worker as
    // nothing at all.
    const state = /** @type {string} */ (ymap.get('state'));
    sendEngineTrace(wm, conversationId, 'execute-noact', { toolUseId, reason: 'already-executing', repaired, state });
    if (!repaired) resyncWorkerBehindTool(wm, c, conversationId, toolUseId, state, workerStateVector);
    return false;
  }
  // 'yes-always' persists the auto-approval permission. resolveApproval writes
  // approvalResponse='yes-always' and state='approved' in one transaction, so
  // by the time the worker commands execute-tool the response is already set.
  // Save it here (move, not duplicate) before claiming → running.
  if (ymap.get('approvalResponse') === 'yes-always') {
    saveAutoApprovalPermission(c, ymap, mt);
  }
  // Trace the execution lifecycle so the "tool stuck in running" wedge is
  // diagnosable: claim → execute-start → execute-done. A wedge appears in the
  // log as execute-start with no following execute-done/execute-error — the tool
  // claimed running but stalled inside executeToolAction (e.g. a bash awaiting a
  // shell-output 'done' that never arrives). See handleEngineTrace (worker).
  // Read the state BEFORE the claim: it is the state the compare-and-set acted
  // on, and the only thing that explains a claimed=false. A bare claimed=false
  // says the doc did not read `approved` without saying what it did read, which
  // is the difference between a tool this engine has already run (worker behind)
  // and one it has not reached yet.
  const observed = /** @type {string} */ (ymap.get('state'));
  const claimed = claimRunning(c, ymap);
  sendEngineTrace(wm, conversationId, 'execute-claim', { toolUseId, toolName: ymap.get('toolName'), claimed, state: observed });
  if (!claimed) resyncWorkerBehindTool(wm, c, conversationId, toolUseId, observed, workerStateVector);
  if (claimed) {
    sendEngineTrace(wm, conversationId, 'execute-start', { toolUseId });
    // Arm the level-based tool-execution reporter for the duration of this run.
    // Idempotent (single shared timer); it self-disarms once the executor drains.
    // Armed here — after the claim, before executeToolAction registers the action —
    // so the first tick after registration reports this execution to the worker.
    noteToolExecutionActivity(wm);
    try {
      await executeToolAction(mt, toolUseId, c);
      sendEngineTrace(wm, conversationId, 'execute-done', { toolUseId });
    } catch (err) {
      sendEngineTrace(wm, conversationId, 'execute-error', { toolUseId, error: extractErrorMessage(err) });
      throw err;
    }
    // A cancelled-no-write exit (execution left the tool RUNNING with no result —
    // _runActionAndComplete's `result.cancelled` branch, where the browser
    // deliberately wrote nothing under the single-writer rule) is recovered by the
    // worker's level-based tool-execution-report rule: the executing set this
    // engine reports no longer contains this id, so the worker finalizes it.
  }
  return true;
}

/**
 * Emit a diagnostic trace event from the engine to the worker, which logs it to
 * the per-project server log (handleEngineTrace). The engine's WebView console
 * isn't captured anywhere, so this is the only durable record of the engine-side
 * tool-execution lifecycle — used to diagnose the "tool stuck in running" wedge.
 * Fire-and-forget and purely diagnostic; never gate behaviour on it.
 *
 * Sent straight down the WS rather than through wm.sendToWorker: a trace has to
 * survive the very conditions it reports. sendToWorker drops the message when
 * the engine holds no worker entry for the conversation and otherwise awaits
 * worker-ready (a promise that REJECTS on timeout, which here would surface as
 * an unhandled rejection) — exactly the states an 'evaluate-noact
 * conv-not-loaded' trace exists to record. The Go worker is addressed by
 * conversation id and is necessarily initialized: it sent the command being
 * traced. The wm argument is kept for call-site symmetry with the handlers.
 * @param {any} wm - WorkerManager instance (unused; call-site symmetry)
 * @param {string} conversationId
 * @param {string} event - short event name (e.g. 'execute-start', 'cancel')
 * @param {Record<string, any>} [fields] - extra correlation fields (toolUseId, etc.)
 */
function sendEngineTrace(wm, conversationId, event, fields = {}) {
  try {
    wsService.sendWorkerMessage(conversationId, { type: 'engine-trace', event, ...fields });
  } catch {
    // Diagnostics never break the path they observe.
  }
}

/**
 * Engine handler for the worker's `cancel-tool` command: abort an in-flight
 * execution by id. Idempotent — a no-op unless this engine has the action
 * running. The optional runningEpoch scopes the abort to one execution
 * generation so a cancel meant for a prior run can't kill a fresh re-run of the
 * same toolUseId (cancelByToolUseId's generation guard); absent → unscoped.
 * @param {any} wm - WorkerManager instance
 * @param {string} conversationId
 * @param {string} toolUseId
 * @param {number} [runningEpoch] - Execution generation the worker cancelled
 * @returns {Promise<void>}
 */
export async function handleCancelTool(wm, conversationId, toolUseId, runningEpoch) {
  if (!isEngine()) {
    throw new Error('cancel-tool received in a viewer — tool execution runs only in the engine');
  }
  const c = await loadAndFlush(wm, conversationId, 'cancel-tool');
  if (!c) { sendEngineTrace(wm, conversationId, 'cancel-noconv', { toolUseId }); return; }
  // outcome disambiguates the three cases: 'hit' — a real execution was aborted;
  // 'miss' — this engine had NO registered in-flight execution for the id (the
  // tool was flagged running in the doc but nothing was executing here to abort,
  // the wedge signature); 'epoch-mismatch' — an execution was running but under a
  // DIFFERENT generation (a re-run re-claimed the id), so this stale cancel was
  // correctly ignored. "Escape visibly cancels" looks identical for all three.
  const outcome = c._actionExecutor?.cancelByToolUseId(toolUseId, c.id, runningEpoch);
  sendEngineTrace(wm, conversationId, 'cancel', { toolUseId, runningEpoch, outcome, hit: outcome === 'hit' });
}

/**
 * Send the strategy-hook response — the guidance the hook captured — back to the
 * worker, which writes those durable items itself (single writer).
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} requestId
 * @param {Array<{content: string, source?: string}>} guidance
 */
function sendStrategyHookResponse(wm, conversationId, requestId, guidance) {
  wm.sendToWorker(conversationId, {
    type: 'strategy-hook-response',
    requestId,
    guidance
  });
}

/**
 * Resolve and fully load the engine's copy of a conversation, awaiting any
 * in-flight auto-load — on a cold engine restart the worker may have only just
 * pushed its state, so the conversation can still be loading when the hook
 * arrives. Returns null if it cannot be loaded.
 * @param {any} wm
 * @param {string} conversationId
 * @param {{awaitedAutoLoad: boolean, loadedFromDisk: boolean}} [notes] - Filled in
 *   with which of the two waits this call actually did. Both are unbounded and
 *   neither is otherwise visible, so a caller timing the preamble can say which
 *   one it spent its time in rather than reporting a bare total.
 * @returns {Promise<any>} The loaded conversation, or null
 */
async function ensureEngineConversationLoaded(wm, conversationId, notes = undefined) {
  const pending = wm.loader?.pendingAutoLoad(conversationId);
  if (pending) {
    if (notes) notes.awaitedAutoLoad = true;
    try {
      await pending;
    } catch {
      // Auto-load failed; fall through to an explicit load attempt below.
    }
  }
  let conversation = wm._session?.conversations.get(conversationId);
  if (wm._session && (!conversation || conversation.loadState !== 'loaded')) {
    if (notes) notes.loadedFromDisk = true;
    try {
      conversation = await wm.loader.loadExisting(conversationId, wm._session);
    } catch (err) {
      console.error(`[worker-manager] could not load ${conversationId} for strategy hook:`, err);
      return null;
    }
  }
  return conversation;
}

/**
 * Send the approval response back to the worker.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} toolUseId
 * @param {string} response
 */
export function sendApprovalResponse(wm, conversationId, toolUseId, response) {
  wm.sendToWorker(conversationId, {
    type: 'approval-response',
    toolUseId,
    response
  });
}

/**
 * Re-ask a completed tool-action: reset it to its pending approval state,
 * clearing the result and prior response so the approval/question UI
 * re-renders for a fresh answer (e.g. re-running AskUserQuestion).
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} toolUseId
 */
export function retryToolApproval(wm, conversationId, toolUseId) {
  wm.sendToWorker(conversationId, { type: 'retry-tool-approval', toolUseId });
}

/**
 * Retry a tool action (reset to pending state).
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} toolUseId
 */
export function retryToolAction(wm, conversationId, toolUseId) {
  wm.sendToWorker(conversationId, { type: 'retry-tool-action', toolUseId });
}

/**
 * Re-run a turn that ran out of Max output, once, at the larger figure its
 * truncation notice offered. The worker checks the notice is still the thread's
 * last item before it removes the cut-off turn and continues.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string|null} threadItemId - The thread the notice is in; null for the root
 * @param {string} noticeId - The truncation notice's item id
 */
export function retryTruncatedTurn(wm, conversationId, threadItemId, noticeId) {
  wm.sendToWorker(conversationId, { type: 'retry-truncated-turn', threadItemId: threadItemId || undefined, noticeId });
}

/**
 * Update tool action for retry: set approvalOptions and displayData.
 * Called when retrying an action — worker resets to pending, main updates options.
 * @param {any} wm
 * @param {string} conversationId
 * @param {string} toolUseId
 * @param {object} approvalOptions
 * @param {object} [displayData]
 */
export function updateToolActionForRetry(wm, conversationId, toolUseId, approvalOptions, displayData) {
  wm.sendToWorker(conversationId, {
    type: 'update-tool-action-for-retry',
    toolUseId,
    approvalOptions,
    displayData
  });
}
