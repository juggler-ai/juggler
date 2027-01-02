//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The REST calls the settings panel and its tabs make, one function per
 * endpoint, so a view states what it wants rather than how to ask for it.
 *
 * Every JSON call goes through {@link fetchJson} and keeps its failure policy:
 * a function throws an {@link import('./http.js').HttpError} on a non-OK
 * response unless its {@link RequestPolicy} carries a `fallback`, in which case
 * it resolves to that instead. `errorPrefix` prefixes the thrown message, as it
 * does there. A policy is passed through as given, so a `fallback` of
 * `undefined` still counts as one.
 * @module services/settings-api
 */

import { fetchJson } from './http.js';
import { apiUrl, machinePath } from '../utils/api-url.js';
import { settingsUrl, settingsHeaders } from './settings-endpoint.js';

/**
 * How a call reports a failure — the failure-policy half of fetchJson's options.
 * @typedef {object} RequestPolicy
 * @property {string} [errorPrefix] - Translated prefix for the thrown message (or the warning, with a fallback).
 * @property {any} [fallback] - Resolve to this on failure instead of throwing.
 */

/**
 * The model chosen for a role (default, cheap, decision, enrich), as the server reports it.
 * @typedef {object} ModelChoice
 * @property {string} [provider] - Provider name; empty for Automatic.
 * @property {string} [model] - Model id; empty for Automatic.
 * @property {string} [thinking] - Reasoning level; empty for the model's default.
 * @property {string} [serviceTier] - Serving tier; empty for standard.
 * @property {boolean} [explicit] - False when the server chooses (Automatic).
 * @property {boolean} [disabled] - Cheap model only: the user wants none.
 * @property {boolean} [available] - Decision and enrich models: whether an explicit choice can serve now.
 * @property {{provider: string, model: string}} [autoResolved] - The cheap and enrich models: what Automatic resolved to.
 */

/**
 * The default model as GET /api/default-model reports it: provider and model
 * are always present, both empty while the server chooses (Automatic).
 * @typedef {ModelChoice & {provider: string, model: string}} DefaultModelChoice
 */

/**
 * The answer a provider sign-in endpoint gives: `success` false carries `error`.
 * @typedef {{success?: boolean, error?: string, [field: string]: any}} SuccessEnvelope
 */

// ── /api/config (credentials.json) ─────────────────────────────────────────

/**
 * GET /api/config: the stored configuration (which keys exist, provider hosts,
 * the background-job switches).
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The config object.
 */
export function getConfig(policy = {}) {
  return fetchJson(apiUrl('/config'), { ...policy });
}

/** @type {Promise<any>|null} */
let sharedConfigRead = null;

/**
 * GET /api/config for the mirrors that read one switch out of it at startup
 * (auto-naming, reply suggestions): callers arriving while a read is out share
 * it, so a page asks once per round trip however many mirrors seed together.
 *
 * Only the request in flight is shared, never its answer. A config write
 * publishes no broadcast, so a remembered answer would hide another window's
 * change from every later refresh; a read that starts after this one settles
 * fetches afresh. Best-effort: resolves null when the config can't be read.
 * @returns {Promise<any>} The config object, or null.
 */
export function getConfigShared() {
  if (!sharedConfigRead) {
    sharedConfigRead = fetchJson(apiUrl('/config'), { fallback: null })
      .finally(() => { sharedConfigRead = null; });
  }
  return sharedConfigRead;
}

/**
 * PUT /api/config with one key. The server merges a PUT into what is stored,
 * so every other key keeps its value; an empty string clears a stored key.
 * @param {string} key - The wire name (snake_case), e.g. `auto_name_disabled`.
 * @param {any} value - The value to store.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The server's answer (usually nothing).
 */
export function setConfig(key, value, policy = {}) {
  return fetchJson(apiUrl('/config'), { method: 'PUT', body: { [key]: value }, ...policy });
}

/**
 * POST /api/config/provider-enabled: switch a keyless or sign-in provider on or
 * off. The server queues a provider recompute, whose providers-update reaches
 * every model selector.
 * @param {string} provider - Provider name.
 * @param {boolean} enabled
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The server's answer.
 */
export function setProviderEnabled(provider, enabled, policy = {}) {
  return fetchJson(apiUrl('/config/provider-enabled'), {
    method: 'POST',
    body: { provider, enabled },
    ...policy,
  });
}

// ── /api/settings (settings.json) ──────────────────────────────────────────

/**
 * PUT /api/settings with a partial document. The server merges it section by
 * section and answers with the whole document as stored.
 * @param {object} patch - The sections to change, e.g. `{updates: {mode}}`.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The settings document after the write.
 */
export function updateSettings(patch, policy = {}) {
  return fetchJson(settingsUrl(), { method: 'PUT', body: patch, headers: settingsHeaders(), ...policy });
}

/**
 * GET /api/project-state: where this project's local state lives now, and
 * where it would live with the outside setting on.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<{stateDir: string, outside: boolean, outsideDir: string, byEnv: boolean}|null>} Where the state is and would be.
 */
export function getProjectState(policy = {}) {
  return fetchJson(apiUrl('/project-state'), { ...policy });
}

// ── Providers ──────────────────────────────────────────────────────────────

/**
 * GET /api/providers: the published provider catalogue. `ready` is false while
 * the server's first refresh is still running.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<{providers?: any[], ready?: boolean}>} The catalogue payload.
 */
export function getProviders(policy = {}) {
  return fetchJson(apiUrl('/providers'), { ...policy });
}

/**
 * GET /api/providers/copilot/host: the GitHub host Copilot signs in against.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<SuccessEnvelope|null>} `{success, host}`.
 */
export function getCopilotHost(policy = {}) {
  return fetchJson(apiUrl('/providers/copilot/host'), { ...policy });
}

/**
 * POST /api/providers/copilot/host: store the GitHub host.
 * @param {string} host - e.g. `github.com`.
 * @returns {Promise<SuccessEnvelope|null>} `{success}` or `{success: false, error}`.
 */
export function setCopilotHost(host) {
  return fetchJson(apiUrl('/providers/copilot/host'), { method: 'POST', body: { host } });
}

/**
 * POST /api/providers/copilot/device/start: begin a GitHub device-code sign-in.
 * @param {string} host - GitHub host to sign in against.
 * @returns {Promise<SuccessEnvelope|null>} `{success, userCode, verificationUri, deviceCode, interval}`.
 */
export function startCopilotDeviceLogin(host) {
  return fetchJson(apiUrl('/providers/copilot/device/start'), { method: 'POST', body: { host } });
}

/**
 * POST /api/providers/copilot/device/poll: ask whether the device code was authorized.
 * @param {string} deviceCode - From {@link startCopilotDeviceLogin}.
 * @param {string} host - The host the flow was started against.
 * @param {string} [account] - The Copilot account signing in; none is the default account.
 * @returns {Promise<SuccessEnvelope|null>} `{success, status}`; status is authorized, pending, slow_down, expired or denied.
 */
export function pollCopilotDeviceLogin(deviceCode, host, account = '') {
  return fetchJson(apiUrl('/providers/copilot/device/poll'), {
    method: 'POST',
    body: { deviceCode, host, account },
  });
}

/**
 * POST /api/providers/copilot/signout: forget the GitHub login Juggler stored.
 * @param {string} [account] - The Copilot account signing out; none is the default account.
 * @returns {Promise<SuccessEnvelope|null>} `{success}` or `{success: false, error}`.
 */
export function signOutCopilot(account = '') {
  return fetchJson(apiUrl('/providers/copilot/signout'), { method: 'POST', body: { account } });
}

// ── Model roles ────────────────────────────────────────────────────────────

/**
 * GET /api/default-model: the model new conversations start on.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<DefaultModelChoice>} The choice.
 */
export function getDefaultModel(policy = {}) {
  return fetchJson(apiUrl('/default-model'), { ...policy });
}

/**
 * PUT /api/default-model. An empty provider/model returns it to Automatic.
 * @param {ModelChoice} choice
 * @returns {Promise<any>} The server's answer.
 */
export function setDefaultModel(choice) {
  return fetchJson(apiUrl('/default-model'), { method: 'PUT', body: choice });
}

/**
 * GET /api/cheap-model: the model background jobs spend.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<ModelChoice|null>} The choice.
 */
export function getCheapModel(policy = {}) {
  return fetchJson(apiUrl('/cheap-model'), { ...policy });
}

/**
 * PUT /api/cheap-model. `disabled: true` means none; an empty provider/model
 * returns it to Automatic.
 * @param {ModelChoice} choice
 * @returns {Promise<any>} The server's answer.
 */
export function setCheapModel(choice) {
  return fetchJson(apiUrl('/cheap-model'), { method: 'PUT', body: choice });
}

/**
 * GET /api/decision-model: the model that answers yes/no questions with probabilities.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<ModelChoice|null>} The choice.
 */
export function getDecisionModel(policy = {}) {
  return fetchJson(apiUrl('/decision-model'), { ...policy });
}

/**
 * PUT /api/decision-model. An empty provider/model clears it.
 * @param {{provider: string, model: string}} choice
 * @returns {Promise<any>} The server's answer.
 */
export function setDecisionModel(choice) {
  return fetchJson(apiUrl('/decision-model'), { method: 'PUT', body: choice });
}

/**
 * GET /api/enrich-model: the model the composer's Enrich button rewrites prompts with.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<ModelChoice|null>} The choice.
 */
export function getEnrichModel(policy = {}) {
  return fetchJson(apiUrl('/enrich-model'), { ...policy });
}

/**
 * PUT /api/enrich-model. An empty provider/model clears it (Automatic).
 * @param {{provider: string, model: string, thinking?: string}} choice
 * @returns {Promise<any>} The server's answer.
 */
export function setEnrichModel(choice) {
  return fetchJson(apiUrl('/enrich-model'), { method: 'PUT', body: choice });
}

/**
 * GET /api/standard-model or /api/advanced-model: the model an agent gets when
 * it asks for that tier. Unset, it is `{explicit: false}`: the model of the
 * conversation that asks.
 * @param {'standard'|'advanced'} tier
 * @param {RequestPolicy} [policy]
 * @returns {Promise<ModelChoice|null>} The choice.
 */
export function getTierModel(tier, policy = {}) {
  return fetchJson(apiUrl(`/${tier}-model`), { ...policy });
}

/**
 * PUT /api/standard-model or /api/advanced-model. An empty provider/model
 * returns it to Automatic.
 * @param {'standard'|'advanced'} tier
 * @param {ModelChoice} choice
 * @returns {Promise<any>} The server's answer.
 */
export function setTierModel(tier, choice) {
  return fetchJson(apiUrl(`/${tier}-model`), { method: 'PUT', body: choice });
}

// ── Connectivity ───────────────────────────────────────────────────────────

/**
 * GET /api/connectivity: the clients connected to this session, and whether
 * this viewer may switch LAN access and tunnels here (`exposure`).
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The connectivity state.
 */
export function getConnectivity(policy = {}) {
  return fetchJson(apiUrl('/connectivity'), { ...policy });
}

/**
 * One address another device can open, with the server's QR drawing of it.
 * @typedef {object} ExposureURL
 * @property {string} url - The address
 * @property {string} [interface] - The network interface it is on (LAN only)
 * @property {string} [qr] - SVG markup drawing the address as a QR code
 * @property {{url: string, qr?: string}} [session] - This session at the address, with its QR
 */

/**
 * LAN access, as the machine server reports it.
 * @typedef {object} LANState
 * @property {boolean} enabled - Whether devices on this network may come in
 * @property {ExposureURL[]} urls - This machine's addresses on its networks, while enabled
 * @property {boolean} [announced] - Whether the server's announcements are leaving the machine, so other computers' apps list it
 * @property {{reason: 'local-network-denied'|'failed', error?: string, app?: string, removable?: boolean}} [notAnnounced] -
 *   Why not, while LAN access is on and they are not: macOS refusing the
 *   local network to `app` (when it can be told; `removable` when System
 *   Settings can remove it from its list so macOS asks again), or another
 *   failure, `error`
 * @property {{port: number}} [firewall] - The TCP port a host firewall must
 *   let in (with mDNS), on a server where one may be dropping it unseen (Linux)
 */

/**
 * One tunnel mode a build registered. Each text field is English, with its
 * translatable message beside it as `<field>Message`.
 * @typedef {object} TunnelMode
 * @property {string} mode - Its id
 * @property {boolean} available - Whether it can start on this machine
 * @property {string} [title] - Its name
 * @property {string} [description] - What it does, and its trade-offs
 * @property {string} [startLabel] - Its start button's label
 * @property {string} [relayNote] - Said of an open link whose traffic is relayed
 * @property {string} [unavailableHint] - Why it cannot start, and what would let it
 */

/**
 * The machine's tunnel: the modes it can open, and the open one, if any.
 * @typedef {object} TunnelState
 * @property {TunnelMode[]} modes - Every mode this build registered
 * @property {{mode: string, url: string, relay: boolean, qr?: string, session?: {url: string, qr?: string}}|null} running -
 *   The open tunnel: its mode, link, whether it is relayed, the link's QR
 *   drawing, and this session through it
 */

/**
 * GET /api/connectivity/server: the machine server's status — its process and
 * address, and whether the desktop app started it (`appStarted`).
 * @returns {Promise<import('../components/connectivity/exposure-view.js').ServerStatus>} The status.
 */
export function getServer() {
  return fetchJson(apiUrl('/connectivity/server'));
}

/**
 * The way in a viewer off the server's machine came by, as GET
 * /api/connectivity/ways-in answers it: LAN access with its addresses for a
 * LAN viewer, the running tunnel for one that came through it, else neither.
 * @typedef {object} WayIn
 * @property {{enabled: boolean, urls: ExposureURL[]}} [lan] - LAN access, cut to its addresses
 * @property {{mode: TunnelMode, running: NonNullable<TunnelState['running']>}} [tunnel] - The tunnel this viewer came through
 */

/**
 * GET /api/connectivity/ways-in: the way in this viewer came by, to bring
 * another device into the session the same way.
 * @returns {Promise<WayIn>} It.
 */
export function getWayIn() {
  return fetchJson(apiUrl('/connectivity/ways-in'));
}

/**
 * The name of the computer the server runs on, as GET /api/version reports
 * it (the name LAN access announces it by); '' when it does not say.
 * @returns {Promise<string>} The name.
 */
export async function getMachineName() {
  const v = await fetchJson(apiUrl('/version'), { fallback: null });
  return typeof v?.name === 'string' ? v.name.trim() : '';
}

/**
 * GET /api/connectivity/lan: this machine's LAN access (the machine server's).
 * @returns {Promise<LANState>} LAN access as it stands.
 */
export function getLAN() {
  return fetchJson(apiUrl('/connectivity/lan'));
}

/**
 * PUT /api/connectivity/lan: let devices on this network in, or not.
 * @param {boolean} enabled
 * @returns {Promise<LANState>} LAN access as it now stands.
 */
export function setLAN(enabled) {
  return fetchJson(apiUrl('/connectivity/lan'), { method: 'PUT', body: { enabled } });
}

/**
 * PUT /api/connectivity/lan: open LAN access to anyone on this network, so a
 * device on it comes in without pairing, or shut it to paired devices only.
 * @param {boolean} open
 * @returns {Promise<LANState>} LAN access as it now stands.
 */
export function setLANOpen(open) {
  return fetchJson(apiUrl('/connectivity/lan'), { method: 'PUT', body: { open } });
}

/**
 * DELETE /api/connectivity/lan/open/{address}: put a device let in without
 * pairing out again; it stays out until LAN access is next opened to anyone.
 * @param {string} address
 * @returns {Promise<LANState>} LAN access as it now stands.
 */
export function putOutOfLAN(address) {
  return fetchJson(apiUrl(`/connectivity/lan/open/${encodeURIComponent(address)}`), { method: 'DELETE' });
}

/**
 * PUT /api/connectivity/lan: save whether the server is also findable while
 * LAN access is on, in a build that can be.
 * @param {boolean} findable
 * @returns {Promise<LANState>} LAN access as it now stands.
 */
export function setLANFindable(findable) {
  return fetchJson(apiUrl('/connectivity/lan'), { method: 'PUT', body: { findable } });
}

/**
 * GET /api/connectivity/tunnel: this machine's tunnel (the machine server's).
 * @returns {Promise<TunnelState>} The tunnel as it stands.
 */
export function getTunnel() {
  return fetchJson(apiUrl('/connectivity/tunnel'));
}

/**
 * PUT /api/connectivity/tunnel: open the tunnel in mode, or close it with ''.
 * @param {string} mode
 * @returns {Promise<TunnelState>} The tunnel as it now stands.
 */
export function setTunnel(mode) {
  return fetchJson(apiUrl('/connectivity/tunnel'), { method: 'PUT', body: { mode } });
}

/**
 * What opens whenever Juggler starts: LAN access, and one tunnel mode ('' for none).
 * @typedef {{lanOnLaunch: boolean, wanOnLaunch: string}} LaunchState
 */

/**
 * GET /api/connectivity/launch: what the machine server opens whenever it starts.
 * @returns {Promise<LaunchState>} The saved choices.
 */
export function getLaunch() {
  return fetchJson(apiUrl('/connectivity/launch'));
}

/**
 * PUT /api/connectivity/launch: save the keys of what opens at start that change.
 * @param {Partial<LaunchState>} change - One key, or both.
 * @returns {Promise<LaunchState>} Both, as now saved.
 */
export function setLaunch(change) {
  return fetchJson(apiUrl('/connectivity/launch'), { method: 'PUT', body: change });
}

// ── Who can connect ────────────────────────────────────────────────────────

/**
 * @typedef {import('../components/connectivity/exposure-view.js').MintedCode} MintedCode
 * @typedef {import('../components/connectivity/exposure-view.js').PairedDevice} PairedDevice
 * @typedef {import('../components/connectivity/exposure-view.js').TailscaleState} TailscaleState
 */

/**
 * POST /api/connectivity/pairing: a pairing code from this machine, for a
 * device that goes on to next once paired.
 * @param {string} next - Where the device goes, below the machine server.
 * @returns {Promise<MintedCode>} The code and the links to it.
 */
export function mintPairing(next) {
  return fetchJson(apiUrl('/connectivity/pairing'), { method: 'POST', body: { next } });
}

/**
 * POST /pair/new on the machine server: a pairing code minted on this
 * viewer's own credential, for a viewer off this machine (Pair a device).
 * @param {string} next - Where the device goes, below the machine server.
 * @returns {Promise<MintedCode>} The code and the links to it.
 */
export function mintOwnPairing(next) {
  return fetchJson(machinePath('/pair/new'), { method: 'POST', body: { next } });
}

/**
 * POST /pair/forget on the machine server: this device unpairs itself.
 * @returns {Promise<void>} Resolves once forgotten.
 */
export async function forgetThisDevice() {
  await fetchJson(machinePath('/pair/forget'), { method: 'POST' });
}

/**
 * The devices asking to connect, and answering them: through the session's
 * relay for a viewer on this machine (local), on its own credential at the
 * machine server's /pair/requests for a paired device off it. A device is let
 * in on the number its own screen shows; the server declines it for a wrong
 * one.
 * @param {boolean} local - The viewer is on this machine.
 * @returns {{
 *   list: () => Promise<{id: string, name: string, addr: string, via: string, expiresAt?: string}[]>,
 *   approve: (id: string, number: string) => Promise<void>,
 *   decline: (id: string) => Promise<void>,
 *   approveNumber: (number: string) => Promise<{id?: string, name?: string}>,
 *   declineAll: () => Promise<void>,
 * }} The calls. approveNumber lets in whichever request shows number (refused
 *   when none does); declineAll turns every waiting one away.
 */
export function pairRequestsApi(local) {
  const at = (/** @type {string} */ path) => (local ? apiUrl(`/connectivity/pair-requests${path}`) : machinePath(`/pair/requests${path}`));
  return {
    list: async () => {
      const got = await fetchJson(at(''));
      return Array.isArray(got?.requests) ? got.requests : [];
    },
    approve: async (id, number) => { await fetchJson(at('/approve'), { method: 'POST', body: { id, number } }); },
    decline: async (id) => { await fetchJson(at('/decline'), { method: 'POST', body: { id } }); },
    approveNumber: async (number) => (await fetchJson(at('/approve'), { method: 'POST', body: { number } })) || {},
    declineAll: async () => { await fetchJson(at('/decline'), { method: 'POST', body: { all: true } }); },
  };
}

/**
 * GET /api/connectivity/devices: the paired devices.
 * @returns {Promise<PairedDevice[]>} Them.
 */
export async function listDevices() {
  const got = await fetchJson(apiUrl('/connectivity/devices'));
  return Array.isArray(got?.devices) ? got.devices : [];
}

/**
 * PUT /api/connectivity/devices/{id}: name a paired device anew.
 * @param {string} id
 * @param {string} name
 * @returns {Promise<void>} Resolves once renamed.
 */
export async function renameDevice(id, name) {
  await fetchJson(apiUrl(`/connectivity/devices/${encodeURIComponent(id)}`), { method: 'PUT', body: { name } });
}

/**
 * DELETE /api/connectivity/devices/{id}: unpair a device.
 * @param {string} id
 * @returns {Promise<void>} Resolves once removed.
 */
export async function removeDevice(id) {
  await fetchJson(apiUrl(`/connectivity/devices/${encodeURIComponent(id)}`), { method: 'DELETE' });
}

/**
 * DELETE /api/connectivity/devices: unpair every device.
 * @returns {Promise<void>} Resolves once removed.
 */
export async function removeAllDevices() {
  await fetchJson(apiUrl('/connectivity/devices'), { method: 'DELETE' });
}

/**
 * DELETE /api/connectivity/devices?stranded=1: unpair every stranded device,
 * one whose every host is an address this computer no longer has.
 * @returns {Promise<void>} Resolves once removed.
 */
export async function removeStrandedDevices() {
  await fetchJson(apiUrl('/connectivity/devices?stranded=1'), { method: 'DELETE' });
}

/**
 * GET /api/connectivity/tailscale: this machine's Tailscale, as its CLI says.
 * @returns {Promise<TailscaleState>} It.
 */
export function getTailscale() {
  return fetchJson(apiUrl('/connectivity/tailscale'));
}

/**
 * PUT /api/connectivity/tailscale: whether the owner's own Tailscale devices
 * come in without pairing.
 * @param {boolean} owner
 * @returns {Promise<TailscaleState>} Tailscale as it now stands.
 */
export function setTailscaleOwner(owner) {
  return fetchJson(apiUrl('/connectivity/tailscale'), { method: 'PUT', body: { owner } });
}

/**
 * POST /api/connectivity/tailscale/serve: run `tailscale serve` for this
 * server's port.
 * @returns {Promise<TailscaleState>} Tailscale as it now stands.
 */
export function runTailscaleServe() {
  return fetchJson(apiUrl('/connectivity/tailscale/serve'), { method: 'POST' });
}

/**
 * @typedef {import('../components/connectivity/exposure-view.js').PasswordStatus} PasswordStatus
 */

/**
 * GET /api/connectivity/pairing/password: the pairing password as it stands.
 * @returns {Promise<PasswordStatus>} It.
 */
export function getPairingPassword() {
  return fetchJson(apiUrl('/connectivity/pairing/password'));
}

/**
 * PUT /api/connectivity/pairing/password: set the pairing password.
 * @param {string} password - At least 8 characters.
 * @param {boolean} removeOld - Remove the devices paired with the old one too.
 * @returns {Promise<PasswordStatus>} It as it now stands.
 */
export function setPairingPassword(password, removeOld) {
  return fetchJson(apiUrl('/connectivity/pairing/password'), { method: 'PUT', body: { password, removeOld } });
}

/**
 * DELETE /api/connectivity/pairing/password[?removeOld=1]: remove the pairing
 * password.
 * @param {boolean} removeOld - Remove the devices paired with it too.
 * @returns {Promise<PasswordStatus>} It as it now stands.
 */
export function clearPairingPassword(removeOld) {
  return fetchJson(apiUrl(`/connectivity/pairing/password${removeOld ? '?removeOld=1' : ''}`), { method: 'DELETE' });
}

/**
 * POST /api/connectivity/pairing/password/resume: turn password pairing back
 * on after too many wrong tries paused it.
 * @returns {Promise<PasswordStatus>} It as it now stands.
 */
export function resumePairingPassword() {
  return fetchJson(apiUrl('/connectivity/pairing/password/resume'), { method: 'POST' });
}

/**
 * GET /api/connectivity/pairing/password/suggestion: a password to suggest.
 * @returns {Promise<string>} Random words, joined by hyphens.
 */
export async function suggestPairingPassword() {
  const got = await fetchJson(apiUrl('/connectivity/pairing/password/suggestion'));
  return typeof got?.password === 'string' ? got.password : '';
}

// ── Updates ────────────────────────────────────────────────────────────────

/**
 * GET /api/update-status: this build's version and the latest one known.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<any>} The update status.
 */
export function getUpdateStatus(policy = {}) {
  return fetchJson(apiUrl('/update-status'), { ...policy });
}

/**
 * POST /api/update-status/check: check the update server now.
 * @returns {Promise<any>} The fresh update status; `error` is set when the server could not be reached.
 */
export function checkForUpdate() {
  return fetchJson(apiUrl('/update-status/check'), { method: 'POST' });
}

// ── Logs ───────────────────────────────────────────────────────────────────

/**
 * GET /api/logs: this session's log files.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<{files?: any[]}|null>} The file list.
 */
export function listLogs(policy = {}) {
  return fetchJson(apiUrl('/logs'), { ...policy });
}

/**
 * One conversation's log among the files {@link listLogs} gave. Its id is the
 * stable half of the file name (`<name>--<convID>.log`), so a renamed
 * conversation still matches.
 * @param {any[]} files - The files.
 * @param {string} conversationId - The conversation.
 * @returns {any|null} Its log file, or null when it has none yet.
 */
export function conversationLogFile(files, conversationId) {
  if (!conversationId) return null;
  return files.find((f) => f.group === 'conversations' && String(f.name).endsWith(`${conversationId}.log`)) || null;
}

/**
 * GET /api/logs/content: one log file from `offset` on.
 * @param {string} path - Absolute path of the log file.
 * @param {number} offset - Byte offset to read from.
 * @param {RequestPolicy} [policy]
 * @returns {Promise<{content: string, replaced?: boolean, [field: string]: any}|null>} The content read.
 */
export function getLogContent(path, offset, policy = {}) {
  return fetchJson(apiUrl(`/logs/content?path=${encodeURIComponent(path)}&offset=${offset}`), { ...policy });
}
