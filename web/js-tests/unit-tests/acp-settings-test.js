//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests for what the ACP agents Settings tab decides for itself: the
 * agent-name rules that differ from MCP's, the status→dot-class mapping, and
 * the session-options field and its "Load options" button.
 * The shared config-tab helpers (form → config, the whole-scope-map producers,
 * scope-of) and the shared name rules are pinned in `unit:mcp-settings`; the
 * live round-trip (config write, agent resolution, availability) is covered by
 * the Go acp config/ops tests.
 * @module unit-tests/acp-settings-test
 */

import { assert } from '../utilities/test-helpers.js';
import {
  validateAcpAgentName,
  acpDotClass,
  acpSeedFormExtra,
  acpFormToConfigExtra,
  AcpTab,
} from '../../js/components/settings/subprocess-tabs.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';
import { underPseudoLocale, assertPseudoLocalized } from '../utilities/pseudo-locale.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests
 * @property {number} failed - Number of failed tests
 * @property {string[]} errors - Error messages for failed tests
 */

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Test label
   * @param {() => (void | Promise<void>)} fn - Test body
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // --- validateAcpAgentName -------------------------------------------------

  await run('name validation: rejects slash (would break the model id)', () => {
    assert(validateAcpAgentName('a/b', []) !== '', 'slash accepted');
  });

  await run('name validation: does NOT reserve "juggler" (unlike MCP)', () => {
    assert(validateAcpAgentName('juggler', []) === '', 'agent names are model ids, not tool prefixes');
  });

  // --- acpDotClass ----------------------------------------------------------

  await run('dot class: maps status to the shared MCP dot classes', () => {
    assert(acpDotClass('available') === 'running', 'available should be green (running)');
    assert(acpDotClass('unavailable') === 'failed', 'unavailable should be red (failed)');
    assert(acpDotClass('disabled') === 'stopped', 'disabled should be grey (stopped)');
    assert(acpDotClass('anything-else') === 'stopped', 'unknown should default to stopped');
  });

  // --- session options ------------------------------------------------------

  await run('session options: an entry seeds the form text and saves back unchanged', () => {
    const options = { model: 'big-model', thought_level: 'high' };
    const seeded = acpSeedFormExtra({ command: 'agy', options });
    assert(seeded.optionsText === JSON.stringify(options, null, 2), `seeded text: ${seeded.optionsText}`);
    assert(JSON.stringify(acpFormToConfigExtra(seeded).options) === JSON.stringify(options), 'options changed on the way back');
  });

  await run('session options: none seeds blank text and saves no key', () => {
    assert(acpSeedFormExtra({}).optionsText === '', 'an entry without options should seed blank text');
    for (const text of ['', '   ', '{}']) {
      assert(!('options' in acpFormToConfigExtra({ optionsText: text })), `${JSON.stringify(text)} should save no options key`);
    }
  });

  await run('session options: rejects text that is not a JSON object of text values', () => {
    for (const text of ['{', '[]', 'null', '"model"', '{"model": 1}', '{"model": {"id": "x"}}']) {
      let threw = false;
      try { acpFormToConfigExtra({ optionsText: text }); } catch { threw = true; }
      assert(threw, `${text} accepted`);
    }
  });

  // --- Load options ---------------------------------------------------------
  // The real tab with every op stubbed; the probe answers only when the test
  // settles it, so each state can be looked at before the next.

  /** Let the probe's settled promise reach the form's handlers. */
  const flush = async () => { for (let i = 0; i < 3; i++) await null; };

  /** @returns {{tab: AcpTab, ctrl: any, formHost: HTMLElement, host: HTMLElement, probes: any[]}} A tab whose probe calls queue in `probes` */
  const probeTab = () => {
    const host = document.createElement('div');
    const formHost = document.createElement('div');
    formHost.id = 'acp-form';
    host.appendChild(formHost);
    document.body.appendChild(host);
    const tab = new AcpTab(host);
    const ctrl = /** @type {any} */ (tab.controller);
    /** @type {any[]} */
    const probes = [];
    ctrl.spec = {
      ...ctrl.spec,
      ops: {
        list: async () => [],
        getConfig: async () => ({ global: {}, project: {}, hasProject: false }),
        setConfig: async () => {},
        probeOptions: (/** @type {any} */ params, /** @type {AbortSignal} */ signal) => new Promise((resolve, reject) => {
          probes.push({ params, signal, resolve, reject });
        }),
      },
    };
    return { tab, ctrl, formHost, host, probes };
  };

  const agentOptions = () => ({
    options: [
      { id: 'model', name: 'Model', currentValue: 'flash', options: [{ value: 'flash', name: 'Flash' }, { value: 'opus', name: 'Opus' }] },
      { id: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
    ],
  });

  await run('load options: sends the typed agent, shows rows, and a value choice reloads', async () => {
    const { tab, ctrl, formHost, host, probes } = probeTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      const q = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (formHost.querySelector(sel));
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agy';
      q('.mcp-add-row').click();
      /** @type {HTMLInputElement} */ (q('.acp-arg-input')).value = 'acp';
      const typedOptions = /** @type {HTMLTextAreaElement} */ (q('.acp-options-input'));
      typedOptions.value = '{"thought_level": "low"}';
      typedOptions.dispatchEvent(new Event('input'));

      q('.acp-load-options').click();
      assert(probes.length === 1, `probe calls: ${probes.length}`);
      const sent = probes[0].params;
      assert(sent.command === 'agy' && JSON.stringify(sent.args) === '["acp"]', `sent ${JSON.stringify(sent)}`);
      assert(JSON.stringify(sent.options) === '{"thought_level":"low"}', `sent options ${JSON.stringify(sent.options)}`);
      assert(q('.acp-options-load')?.textContent === 'Asking the agent…', `loading state: ${q('.acp-options-load')?.textContent}`);

      // Text typed while the agent is being asked survives the redraw.
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agy2';
      probes[0].resolve(agentOptions());
      await flush();
      const commandAfter = /** @type {HTMLInputElement} */ (q('.acp-command-input')).value;
      assert(commandAfter === 'agy2', `command typed during the load was lost: ${JSON.stringify(commandAfter)}`);
      const rows = formHost.querySelectorAll('.acp-option-row');
      assert(rows.length === 2, `rows: ${rows.length}`);
      assert(rows[0].querySelector('.acp-option-id')?.textContent === 'model', 'first row should be model');
      assert(rows[0].querySelector('.acp-option-name')?.textContent === 'Model', "the agent's name for the option is shown");
      const pressed = [...rows[0].querySelectorAll('.acp-option-value')].map((b) => `${b.textContent}:${b.getAttribute('aria-pressed')}`);
      assert(pressed.join(' ') === 'flash:true opus:false', `model values: ${pressed.join(' ')}`);

      const opus = /** @type {HTMLElement} */ ([...rows[0].querySelectorAll('.acp-option-value')].find((b) => b.textContent === 'opus'));
      opus.focus();
      opus.click();
      const focusedText = () => (document.activeElement instanceof HTMLElement && document.activeElement.matches('.acp-option-value')
        ? document.activeElement.textContent : `not a value: ${document.activeElement?.className}`);
      assert(focusedText() === 'opus', `focus after choosing: ${focusedText()}`);
      const text = /** @type {HTMLTextAreaElement} */ (q('.acp-options-input')).value;
      assert(text === JSON.stringify({ thought_level: 'low', model: 'opus' }, null, 2), `textarea after choosing: ${text}`);
      assert(probes.length === 2, 'choosing a value should load again');
      assert(JSON.stringify(probes[1].params.options) === '{"thought_level":"low","model":"opus"}', `reload options ${JSON.stringify(probes[1].params.options)}`);

      // The choice shows at once, over the list already drawn.
      const modelValues = () => [...formHost.querySelectorAll('.acp-option-row')[0].querySelectorAll('.acp-option-value')];
      const modelPressed = () => modelValues().map((b) => `${b.textContent}:${b.getAttribute('aria-pressed')}`).join(' ');
      assert(formHost.querySelectorAll('.acp-option-row').length === 2, 'the list should stay while the agent is asked again');
      assert(modelPressed() === 'flash:false opus:true', `model values after choosing: ${modelPressed()}`);
      assert(q('.acp-options-load').getAttribute('aria-busy') === 'true', 'the list should be marked busy while the agent is asked again');

      // An answer that changes nothing leaves the form as it is, typed text included.
      const kept = formHost.querySelector('.acp-option-row');
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agy3';
      const confirmed = agentOptions();
      confirmed.options[0].currentValue = 'opus';
      probes[1].resolve(confirmed);
      await flush();
      assert(kept?.isConnected, 'an unchanged answer redrew the form');
      assert(/** @type {HTMLInputElement} */ (q('.acp-command-input')).value === 'agy3', 'text typed during the reload was lost');
      assert(!q('.acp-options-load').hasAttribute('aria-busy'), 'the busy mark should clear when the agent answers');

      // An answer that differs replaces the list.
      const flash = /** @type {HTMLElement} */ (modelValues().find((b) => b.textContent === 'flash'));
      flash.focus();
      flash.click();
      assert(probes.length === 3 && probes[2].params.command === 'agy3', `third load: ${JSON.stringify(probes[2]?.params)}`);
      probes[2].resolve({ options: [agentOptions().options[0]], rejected: { id: 'thought_level', value: 'low', message: 'not offered' } });
      await flush();
      assert(formHost.querySelectorAll('.acp-option-row').length === 1, 'a different answer should replace the list');
      assert(q('.acp-options-rejected'), 'a rejection that arrives behind the list should show');
      assert(focusedText() === 'flash', `focus after the list was replaced: ${focusedText()}`);
    } finally {
      tab.dispose();
      host.remove();
    }
  });

  await run('load options: rejection, empty list and failure', async () => {
    const { tab, ctrl, formHost, host, probes } = probeTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      const q = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (formHost.querySelector(sel));
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agy';

      q('.acp-load-options').click();
      probes[0].resolve({ ...agentOptions(), rejected: { id: 'thought_level', value: 'high', message: 'not offered' } });
      await flush();
      assert(q('.acp-options-rejected')?.textContent === 'The agent rejected “high” for thought_level: not offered', `rejection: ${q('.acp-options-rejected')?.textContent}`);
      assert(formHost.querySelectorAll('.acp-option-row').length === 2, 'the list before the rejection should still show');

      q('.acp-load-options').click();
      probes[1].resolve({ options: [] });
      await flush();
      assert(q('.acp-options-load')?.textContent === 'This agent offers no session options.', `empty: ${q('.acp-options-load')?.textContent}`);

      q('.acp-load-options').click();
      probes[2].reject(new Error('spawn failed'));
      await flush();
      assert(q('.acp-options-error')?.textContent === 'spawn failed', `failure: ${q('.acp-options-error')?.textContent}`);
    } finally {
      tab.dispose();
      host.remove();
    }
  });

  await run('load options: a stale answer is dropped and invalid JSON is not sent', async () => {
    const { tab, ctrl, formHost, host, probes } = probeTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      const q = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (formHost.querySelector(sel));
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agy';

      // A newer load supersedes an older one, which is aborted and ignored.
      q('.acp-load-options').click();
      q('.acp-load-options').click();
      assert(probes[0].signal.aborted && !probes[1].signal.aborted, 'the older load should be aborted');
      probes[0].resolve({ options: [] });
      await flush();
      assert(q('.acp-options-load')?.textContent === 'Asking the agent…', 'a superseded answer replaced the newer load');
      probes[1].resolve(agentOptions());
      await flush();
      assert(formHost.querySelectorAll('.acp-option-row').length === 2, 'the newer answer should show');

      // An answer for a form that was closed and reopened is dropped.
      q('.acp-load-options').click();
      ctrl.openForm('add');
      probes[2].resolve(agentOptions());
      await flush();
      assert(!q('.acp-options-load'), 'an answer for a closed form was drawn on the new one');

      const typed = /** @type {HTMLTextAreaElement} */ (q('.acp-options-input'));
      typed.value = '{';
      typed.dispatchEvent(new Event('input'));
      q('.acp-load-options').click();
      assert(probes.length === 3, 'invalid JSON should not start the agent');
      assert(q('.acp-options-error')?.textContent === 'Session options must be valid JSON.', `invalid JSON: ${q('.acp-options-error')?.textContent}`);
    } finally {
      tab.dispose();
      host.remove();
    }
  });

  // --- en-XA: everything the ACP agents tab draws is a translated message -----
  // The real tab with its ops stubbed and its post-save hook (which enables the
  // ACP provider on the server) replaced, so nothing reaches the real server.
  // Agent names and agent errors are digit-only data, skipped where they stand
  // alone; example commands and env keys in placeholders are not messages.

  await run('en-XA: every state of the ACP agents tab is translated', async () => {
    await underPseudoLocale('acp-settings-test', async () => {
      const originalModal = /** @type {any} */ (window).showModal;
      const host = document.createElement('div');
      const formHost = document.createElement('div');
      formHost.id = 'acp-form';
      host.appendChild(formHost);
      document.body.appendChild(host);
      const tab = new AcpTab(host);
      const ctrl = tab.controller;
      const skip = [
        '.mcp-entry-name', '.provider-info > .mcp-error-hint', '.mcp-remove-row', '.mcp-reveal-btn',
        '.acp-name-input', '.acp-command-input', '.acp-arg-input', '.acp-env-key', '.acp-options-input',
        '.acp-option-row',
      ].join(', ');
      /** @param {string} where */
      const check = (where) => { assertPseudoLocalized(formHost, { skip, where }); };
      /**
       * @param {string} selector
       * @param {string} what
       */
      const translated = (selector, what) => {
        const el = formHost.querySelector(selector);
        assert(el, `nothing drawn for ${what}`);
        assert(isPseudoLocalized(el.textContent || ''), `${what}: ${JSON.stringify(el?.textContent)}`);
      };
      const formError = (/** @type {string} */ what) => translated('.mcp-form > .mcp-error-hint', what);
      const banner = (/** @type {string} */ what) => translated(':scope > .mcp-error-hint', what);
      try {
        /** @type {any[]} */
        let items = [];
        /** @type {any} */
        let config = { global: {}, project: {}, hasProject: true };
        let failList = false;
        let failSet = false;
        /** @type {() => Promise<any>} */
        let probe = async () => ({ options: [] });
        // Non-Error rejections reach the controller's own fallback messages.
        ctrl.spec = {
          ...ctrl.spec,
          ops: {
            list: async () => { if (failList) throw 'down'; return items; },
            getConfig: async () => config,
            setConfig: async (/** @type {any} */ _scope, /** @type {any} */ map) => {
              if (failSet) throw 'refused';
              config = { ...config, global: map };
            },
            probeOptions: () => probe(),
          },
          onAfterSave: async () => {},
        };

        await ctrl.refresh();
        assert(formHost.querySelector('.mcp-empty'), 'empty state not drawn');
        check('empty list');

        // Every status; no agent has a command, so each row says so.
        items = [
          { name: '1', status: 'available', enabled: true },
          { name: '2', status: 'unavailable', error: '9' },
          { name: '3', status: 'disabled', enabled: false },
          { name: '4' },
        ];
        config = { global: { 1: {}, 2: {}, 3: { enabled: false } }, project: { 4: {} }, hasProject: true };
        await ctrl.refresh();
        assert(formHost.querySelectorAll('.mcp-row').length === 4, 'rows not drawn');
        const rowErr = formHost.querySelector('.provider-info > .mcp-error-hint');
        assert(rowErr && rowErr.textContent === '9', `an agent's own error is data, was ${JSON.stringify(rowErr?.textContent)}`);
        check('populated list');

        failList = true;
        await ctrl.refresh();
        banner('load failure');
        failList = false;
        await ctrl.refresh();

        // A refresh is held off so an action's own error is what the banner shows.
        ctrl.busy = true;
        failSet = true;
        await ctrl._setEnabled('global', '1', false);
        ctrl.render();
        banner('toggle failure');

        /** @type {any} */
        let asked = null;
        /** @type {any} */ (window).showModal = async (/** @type {any} */ options) => { asked = options; return true; };
        await ctrl._confirmDelete('global', '1');
        assert(asked, 'no delete confirm');
        for (const key of ['title', 'message', 'confirmText']) {
          assert(isPseudoLocalized(String(asked[key] || '')), `delete confirm ${key}: ${JSON.stringify(asked[key])}`);
        }
        ctrl.render();
        banner('delete failure');
        ctrl.busy = false;
        failSet = false;
        await ctrl.refresh();

        // Add form with two argument rows (the second has its own placeholder)
        // and a variable row.
        ctrl.openForm('add');
        const [addArg, addEnv] = /** @type {HTMLElement[]} */ ([...formHost.querySelectorAll('.mcp-add-row')]);
        assert(addArg && addEnv, 'add-row buttons not drawn');
        addArg.click();
        addArg.click();
        addEnv.click();
        check('add form');
        const argInputs = /** @type {HTMLInputElement[]} */ ([...formHost.querySelectorAll('.acp-arg-input')]);
        assert(argInputs.length === 2, 'two argument rows expected');
        assert(isPseudoLocalized(argInputs[1].placeholder), `second argument placeholder: ${JSON.stringify(argInputs[1].placeholder)}`);
        const iconButtons = formHost.querySelectorAll('.mcp-remove-row, .mcp-reveal-btn');
        assert(iconButtons.length === 4, `expected 4 icon buttons, found ${iconButtons.length}`);
        for (const btn of iconButtons) {
          const label = btn.getAttribute('aria-label') || '';
          assert(isPseudoLocalized(label), `icon button aria-label: ${JSON.stringify(label)}`);
        }

        const field = (/** @type {string} */ cls) => /** @type {HTMLInputElement} */ (formHost.querySelector(`.acp-${cls}`));
        for (const [name, what] of [['', 'blank name'], ['a b', 'spaced name'], ['a/b', 'slashed name'], ['1', 'duplicate name']]) {
          field('name-input').value = name;
          await ctrl._save();
          formError(what);
        }
        field('name-input').value = '9';
        field('command-input').value = '';
        await ctrl._save();
        formError('missing command');
        field('command-input').value = '5';
        field('env-key').value = '';
        field('env-value').value = '5';
        await ctrl._save();
        formError('unnamed variable');
        field('env-value').value = '';
        // The form is redrawn after each error, so the field is found afresh.
        const typeOptions = (/** @type {string} */ text) => {
          const input = field('options-input');
          input.value = text;
          input.dispatchEvent(new Event('input'));
        };
        for (const [text, what] of [['{', 'malformed options'], ['[]', 'options that are not an object'], ['{"model": 1}', 'an option that is not text']]) {
          typeOptions(text);
          await ctrl._save();
          formError(what);
        }
        typeOptions('{"model": "8"}');
        failSet = true;
        await ctrl._save();
        formError('save failure');
        check('add form with an error');
        failSet = false;
        await ctrl._save();
        assert(!ctrl.editing, 'a valid save should close the form');
        assert(config.global[9]?.options?.model === '8', `options not saved on add: ${JSON.stringify(config.global[9])}`);

        ctrl.openForm('edit', { name: '1' });
        check('edit form');

        // Every state "Load options" draws. Option ids and values are data,
        // and so are the agent's own words inside the rejection message.
        const loadOptions = async (/** @type {string} */ what) => {
          /** @type {HTMLElement} */ (formHost.querySelector('.acp-load-options')).click();
          if (what !== 'loading options') await flush();
          check(what);
        };
        probe = () => new Promise(() => {});
        await loadOptions('loading options');
        probe = async () => ({ options: [{ id: '1', name: '2', currentValue: '3', options: [{ value: '3' }, { value: '4', name: '5' }] }] });
        await loadOptions('loaded options');
        probe = async () => ({ options: [], rejected: { id: '1', value: '2', message: '3' } });
        await loadOptions('rejected option');
        translated('.acp-options-rejected', 'rejected option');
        probe = async () => ({ options: [] });
        await loadOptions('no options');
        probe = async () => { throw 'down'; };
        await loadOptions('load failure');
        translated('.acp-options-error', 'load failure');
        const typedOptions = /** @type {HTMLTextAreaElement} */ (formHost.querySelector('.acp-options-input'));
        typedOptions.value = '{';
        typedOptions.dispatchEvent(new Event('input'));
        await loadOptions('invalid options');
        translated('.acp-options-error', 'invalid options');

        // An edit that leaves the session options alone saves them unchanged.
        config = { global: { 7: { command: '5', options: { model: '8' } } }, project: {}, hasProject: true };
        items = [{ name: '7', status: 'available', enabled: true }];
        await ctrl.refresh();
        ctrl.openForm('edit', { name: '7' });
        await ctrl._save();
        assert(!ctrl.editing, 'saving the edit should close the form');
        assert(config.global[7]?.options?.model === '8', `options dropped on edit: ${JSON.stringify(config.global[7])}`);
      } finally {
        /** @type {any} */ (window).showModal = originalModal;
        tab.dispose();
        host.remove();
      }
    });
  });

  return { passed, failed, errors };
}
