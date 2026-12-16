//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The help guide's actions: what a `juggler:` link in a topic body, and a
 * feature's "Try it", do. Both go through {@link runAction}, so there is one
 * path from a link to the app.
 *
 * A link is written `juggler:<kind>/<target>`:
 * - `settings/<tab>[?new=<name>]` — open Settings on a tab (`new` opens the
 *   Slash commands tab on a new command of that name);
 * - `pin/<type>[?k=v…]` — open a pin, the query its config;
 * - `draft?text=<text>` — put text in the message box;
 * - `command/<id>` — put `/<id> ` in the message box;
 * - `show/<anchor>` — ring a control (an anchor of `services/spotlight.js`);
 * - `help/<topic>[#section]` — go to a topic of this guide, at a section.
 *
 * None of them acts for the user: each opens, shows or drafts, and a command
 * is drafted, never run. That is the rule `services.app` keeps too. A draft
 * or a command ({@link draftText}) is not carried out on the click that asks
 * for it: the guide shows what would go in the message box first, and puts it
 * there only when the user says so.
 * @module about-juggler/lib/help-actions
 */

/**
 * @typedef {{kind: 'settings', tab: string, query: Record<string, string>}
 *   | {kind: 'pin', type: string, config: Record<string, string>}
 *   | {kind: 'draft', text: string}
 *   | {kind: 'command', id: string}
 *   | {kind: 'show', anchor: string}
 *   | {kind: 'help', topic: string, section: string}} HelpAction
 */

/** The scheme of an action link. */
const SCHEME = 'juggler:';

/** What a name in a link may be: a tab, pin type, command, anchor or topic id. */
const NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * @param {URLSearchParams} params
 * @returns {Record<string, string>} Them as a plain object, the last of a repeated key kept.
 */
function plain(params) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of params) out[k] = v;
  return out;
}

/**
 * Read a link.
 * @param {unknown} href - An href, `juggler:` and all.
 * @returns {HelpAction|null} What it asks for, or null when it is not a well-formed action link.
 */
export function parseAction(href) {
  if (typeof href !== 'string' || !href.startsWith(SCHEME)) return null;
  let rest = href.slice(SCHEME.length);
  let hash = '';
  const h = rest.indexOf('#');
  if (h >= 0) {
    hash = rest.slice(h + 1);
    rest = rest.slice(0, h);
  }
  let search = '';
  const q = rest.indexOf('?');
  if (q >= 0) {
    search = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  const params = new URLSearchParams(search);
  const [kind, target = '', ...extra] = rest.split('/');
  if (extra.length) return null;
  if (kind === 'draft') {
    const text = params.get('text') ?? '';
    return target === '' && text.trim() ? { kind, text } : null;
  }
  if (!NAME.test(target)) return null;
  switch (kind) {
    case 'settings': return { kind, tab: target, query: plain(params) };
    case 'pin': return { kind, type: target, config: plain(params) };
    case 'command': return search ? null : { kind, id: target };
    case 'show': return search ? null : { kind, anchor: target };
    case 'help': return search || (hash && !NAME.test(hash)) ? null : { kind, topic: target, section: hash };
    default: return null;
  }
}

/**
 * A catalogue feature's "Try it" as the action it is.
 * @param {import('../../../js/services/guidance/feature-catalogue.js').TryIt|undefined} tryIt
 * @returns {HelpAction|null} The action, or null for none.
 */
export function tryItAction(tryIt) {
  switch (tryIt?.kind) {
    case 'settings': return { kind: 'settings', tab: tryIt.tab, query: {} };
    case 'pin': return { kind: 'pin', type: tryIt.type, config: {} };
    case 'draft': return { kind: 'draft', text: tryIt.text };
    case 'command': return { kind: 'command', id: tryIt.id };
    default: return null;
  }
}

/**
 * What a draft or a command would put in the message box.
 * @param {HelpAction} action
 * @param {(text: string) => string} [translate] - Translate a draft's text; defaults to leaving it.
 * @returns {string|null} The text, or null for an action that drafts nothing.
 */
export function draftText(action, translate = (s) => s) {
  if (action.kind === 'draft') return translate(action.text);
  if (action.kind === 'command') return `/${action.id} `;
  return null;
}

/**
 * Where an action is carried out: the app's half (`services.app`), and the
 * guide's own navigation.
 * @typedef {object} ActionTarget
 * @property {import('juggler/services').AppService|undefined} app - The host's app service.
 * @property {(topic: string, section: string) => boolean} go - Open a topic at a section.
 * @property {(text: string) => string} [translate] - Translate a draft's text; defaults to leaving it.
 */

/**
 * Carry out an action. A draft or a command goes straight to `app.draft`,
 * which refuses a busy thread or a box with text in it; a surface that wants
 * to say why, or offer another way, calls `app.draft` with {@link draftText}
 * itself.
 * @param {HelpAction} action
 * @param {ActionTarget} target
 * @returns {Promise<boolean>} Whether it happened.
 */
export async function runAction(action, target) {
  const { app, go } = target;
  const text = draftText(action, target.translate);
  if (text !== null) return app ? (await app.draft(text)).drafted : false;
  switch (action.kind) {
    case 'help': return go(action.topic, action.section);
    case 'settings': {
      if (!app) return false;
      const name = action.query.new;
      return app.openSettings(action.tab, typeof name === 'string' ? { newCommand: { name } } : undefined);
    }
    case 'pin': return app ? app.openPin(action.type, action.config) : false;
    case 'show': return app ? app.spotlight(action.anchor) : false;
    default: return false;
  }
}
