//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Feature probes — what the app's own state says the person has set up: their
 * commands, skills, extensions, hooks, MCP servers, providers, chosen model
 * tiers, workspaces and conversations. A probe proves a feature is in use even
 * when the usage record is younger than the habit (see `knownWhen` in
 * {@link module:services/guidance/feature-catalogue}, whose `PROBES` names them).
 *
 * Each is read through the client function that already serves it, most of
 * them cached by their own module, at most once per page until the app says it
 * changed (`plugin-changed`, `providers-update`, `settings-changed`, and the
 * session's workspace and conversation events). Readers are synchronous
 * ({@link cachedFeatureProbes}): the first asks for a read, and the values land
 * later with {@link FEATURE_PROBES_CHANGED_EVENT}. A probe that cannot be read
 * keeps the value it had, so a dropped request never makes a feature unknown.
 * @module services/guidance/feature-probes
 */

import { PROBES } from './feature-catalogue.js';
import { fetchUserCommands } from '../user-commands.js';
import { fetchSkills } from '../skills.js';
import { fetchExtensions } from '../extensions.js';
import { fetchUserHooks } from '../user-hooks.js';
import { mcpListServers } from '../ops-api.js';
import providersCache from '../providers-cache.js';
import { getCheapModel, getTierModel } from '../settings-api.js';
import wsService from '../websocket.js';
import { getAppSession } from '../../utils/app-session.js';

/** Fired on `window` when a probe's value changes. */
export const FEATURE_PROBES_CHANGED_EVENT = 'juggler:feature-probes-changed';

/**
 * How to read each probe: a number, or null when it cannot be read yet.
 * @typedef {Record<string, () => Promise<number|null>|number|null>} ProbeSources
 */

/**
 * @typedef {object} FeatureProbes
 * @property {() => Record<string, number>} cached - The values read so far; asks for a read of any stale ones.
 * @property {() => Promise<Record<string, number>>} read - Read every stale probe, then the values.
 * @property {(names: string[]) => void} invalidate - These probes have changed; read them again.
 */

/**
 * Probes over sources the caller supplies; the app's are built below.
 * @param {object} opts
 * @param {ProbeSources} opts.sources
 * @param {() => void} [opts.onChange] - Called when a value changes.
 * @returns {FeatureProbes} The probes.
 */
function createFeatureProbes({ sources, onChange = () => {} }) {
  /** @type {Record<string, number>} */
  const values = {};
  const stale = new Set(Object.keys(sources));
  /**
   * Probes whose last read failed. Tried again by an explicit read or an
   * invalidation, never by a synchronous reader: one that keeps failing would
   * otherwise be asked again on every render.
   */
  const failed = new Set();
  /** @type {Promise<Record<string, number>>|null} */
  let reading = null;

  /**
   * @param {boolean} retry - Try the failed probes too.
   * @returns {Promise<Record<string, number>>} The values, once the probes have been tried.
   */
  const readSome = (retry) => {
    if (reading) return reading;
    const names = [...stale, ...(retry ? failed : [])];
    if (names.length === 0) return Promise.resolve({ ...values });
    stale.clear();
    if (retry) failed.clear();
    reading = Promise.all(names.map(async (name) => {
      let v = null;
      const source = sources[name];
      try { v = source ? await source() : null; } catch { v = null; }
      if (typeof v !== 'number' || !Number.isFinite(v)) { failed.add(name); return false; }
      if (values[name] === v) return false;
      values[name] = v;
      return true;
    })).then((changed) => {
      reading = null;
      if (changed.some(Boolean)) onChange();
      return { ...values };
    });
    return reading;
  };

  return {
    cached() {
      if (stale.size > 0 && !reading) void readSome(false);
      return { ...values };
    },
    read: () => readSome(true),
    invalidate(names) {
      for (const name of names) {
        if (!(name in sources)) continue;
        failed.delete(name);
        stale.add(name);
      }
    },
  };
}

/**
 * @param {Array<{error?: string}>} list
 * @returns {number} How many have no error.
 */
const valid = (list) => list.filter((x) => !x.error).length;

/** @type {ProbeSources} */
const APP_SOURCES = {
  'conversations': () => getAppSession()?.conversations?.size ?? null,
  'user-commands': async () => valid(await fetchUserCommands()),
  'skills': async () => valid(await fetchSkills()),
  'user-extensions': async () => (await fetchExtensions()).filter((e) => !e.error && e.source !== 'builtin').length,
  'user-hooks': async () => valid(await fetchUserHooks()),
  'mcp-servers': async () => (await mcpListServers())?.servers?.length ?? null,
  'providers': () => providersCache.get().filter((p) => p.available).length,
  'model-tiers': async () => {
    const choices = await Promise.all([getCheapModel(), getTierModel('standard'), getTierModel('advanced')]);
    return choices.filter((c) => c?.explicit === true).length;
  },
  // The project folder itself is listed too, as the `head` row.
  'workspaces': () => {
    const rows = getAppSession()?.workspaces;
    return Array.isArray(rows) ? rows.filter((w) => w.place !== 'head').length : null;
  },
};

for (const name of Object.keys(PROBES)) {
  if (!(name in APP_SOURCES)) throw new Error(`feature probe ${name} has no source`);
}

const appProbes = createFeatureProbes({
  sources: APP_SOURCES,
  onChange: () => {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(FEATURE_PROBES_CHANGED_EVENT));
  },
});

/** @returns {Record<string, number>} The probe values read so far, by PROBES name. */
export function cachedFeatureProbes() { return appProbes.cached(); }

/** @returns {Promise<Record<string, number>>} Every probe, read where stale. */
export function readFeatureProbes() { return appProbes.read(); }

if (typeof document !== 'undefined') {
  wsService.on('plugin-changed', () => appProbes.invalidate(['user-commands', 'skills', 'user-extensions', 'user-hooks', 'mcp-servers']));
  wsService.on('providers-update', () => appProbes.invalidate(['providers']));
  wsService.on('settings-changed', () => appProbes.invalidate(['model-tiers']));
  wsService.on('workspaces-changed', () => appProbes.invalidate(['workspaces']));
  wsService.on('session', () => appProbes.invalidate(['conversations', 'workspaces']));
}
