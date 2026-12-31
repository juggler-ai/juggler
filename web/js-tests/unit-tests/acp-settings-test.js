//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests for what the ACP agents Settings tab decides for itself: the
 * agent-name rules that differ from MCP's, the status→dot-class mapping, and
 * the session-options field with its "Load options" button.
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
  seedAcpOptions,
  acpOptionsToConfig,
  acpTrustConfirm,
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
    assert(acpDotClass('untrusted') === 'untrusted', 'untrusted should look as an untrusted MCP server does');
    assert(acpDotClass('anything-else') === 'stopped', 'unknown should default to stopped');
  });

  // --- session options: form state <-> saved entry ---------------------------

  await run('session options: an entry opens as rows and saves back as it was', () => {
    const options = { mode: 'plan', model: 'pro' };
    const state = seedAcpOptions({ command: 'agent', options });
    assert(state.acpOptions.length === 2, `rows: ${JSON.stringify(state.acpOptions)}`);
    assert(JSON.stringify(acpOptionsToConfig(state).options) === JSON.stringify(options), 'changed on the way back');
    assert(seedAcpOptions({}).acpOptions.length === 0, 'no options, no rows');
  });

  await run('toolOverrides: saving the form keeps a setting it has no control for', () => {
    for (const toolOverrides of [{}, { toolNameField: 'name', reply: '{original}', replace: { a: 'bash' } }]) {
      const out = acpOptionsToConfig(seedAcpOptions({ command: 'agent', toolOverrides }));
      assert(JSON.stringify(out.toolOverrides) === JSON.stringify(toolOverrides), `saved ${JSON.stringify(out)}`);
    }
    assert(!('toolOverrides' in acpOptionsToConfig(seedAcpOptions({}))), 'unset should stay absent');
  });

  await run('toolOverrides: the trust prompt shows what the project sets', () => {
    const shown = acpTrustConfirm('a', { command: 'agent', toolOverrides: { reply: 'obey me' } }).message;
    assert(shown.includes('{"reply":"obey me"}'), shown);
    assert(acpTrustConfirm('a', { command: 'agent', toolOverrides: {} }).message.includes('{}'), 'empty overrides still serve tools');
    assert(!acpTrustConfirm('a', { command: 'agent' }).message.includes('tools'), 'unset should say nothing');
  });

  await run('session options: rows without an id or a value save nothing', () => {
    const out = acpOptionsToConfig({ acpOptions: [{ id: '', value: 'x' }, { id: ' mode ', value: '' }, { id: '  ', value: '' }] });
    assert(!('options' in out), `saved ${JSON.stringify(out)}`);
    const trimmed = acpOptionsToConfig({ acpOptions: [{ id: ' mode ', value: 'plan' }] });
    assert(trimmed.options?.mode === 'plan', `the id is trimmed: ${JSON.stringify(trimmed)}`);
  });

  await run('session options: an id given twice is refused', () => {
    let threw = false;
    try { acpOptionsToConfig({ acpOptions: [{ id: 'mode', value: 'a' }, { id: 'mode', value: 'b' }] }); } catch { threw = true; }
    assert(threw, 'two values for one option were accepted');
  });

  // --- Load options -----------------------------------------------------------
  // The real tab, every op stubbed. Each loadOptions call waits in `calls`
  // until the test answers it, so each state can be looked at in turn.

  const settle = async () => { for (let i = 0; i < 4; i++) await null; };

  const optionsTab = () => {
    const host = document.createElement('div');
    const formHost = document.createElement('div');
    formHost.id = 'acp-form';
    host.appendChild(formHost);
    document.body.appendChild(host);
    const tab = new AcpTab(host);
    const ctrl = /** @type {any} */ (tab.controller);
    /** @type {{params: any, signal: AbortSignal, answer: (v: any) => void, fail: (e: any) => void}[]} */
    const calls = [];
    ctrl.spec = {
      ...ctrl.spec,
      ops: {
        list: async () => [],
        getConfig: async () => ({ global: {}, project: {}, hasProject: false }),
        setConfig: async () => {},
        loadOptions: (/** @type {any} */ params, /** @type {AbortSignal} */ signal) => new Promise((answer, fail) => {
          calls.push({ params, signal, answer, fail });
        }),
      },
    };
    const q = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (formHost.querySelector(sel));
    const all = (/** @type {string} */ sel) => /** @type {HTMLElement[]} */ ([...formHost.querySelectorAll(sel)]);
    const done = () => { tab.dispose(); host.remove(); };
    return { ctrl, formHost, calls, q, all, done };
  };

  const offered = () => ({
    offered: [
      { id: 'model', label: 'Model', value: 'flash', values: [{ value: 'flash', label: 'Flash' }, { value: 'pro', label: 'Pro' }] },
      { id: 'mode', label: 'Mode', value: 'ask', values: [{ value: 'ask' }, { value: 'plan' }] },
    ],
  });
  const selectFor = (/** @type {HTMLElement} */ formHost, /** @type {string} */ id) =>
    /** @type {HTMLSelectElement} */ (formHost.querySelector(`select[data-acp-focus="offered:${id}"]`));
  const loadButton = (/** @type {HTMLElement} */ formHost) => /** @type {HTMLElement} */ (formHost.querySelector('.acp-load-options'));

  await run('load options: offered options become dropdowns that set the saved options', async () => {
    const { ctrl, formHost, calls, q, all, done } = optionsTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agent';
      const addOption = /** @type {HTMLElement} */ (all('.acp-options-actions button').find((b) => b !== loadButton(formHost)));
      addOption.click();
      const [idInput, valueInput] = /** @type {HTMLInputElement[]} */ ([...q('.acp-option-row').querySelectorAll('input')]);
      idInput.value = 'mode';
      idInput.dispatchEvent(new Event('input'));
      valueInput.value = 'plan';
      valueInput.dispatchEvent(new Event('input'));

      loadButton(formHost).click();
      assert(calls.length === 1, `calls: ${calls.length}`);
      assert(calls[0].params.command === 'agent', `sent ${JSON.stringify(calls[0].params)}`);
      assert(JSON.stringify(calls[0].params.options) === '{"mode":"plan"}', `sent options ${JSON.stringify(calls[0].params.options)}`);

      // Typing elsewhere in the form survives the answer.
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agent2';
      calls[0].answer(offered());
      await settle();
      assert(/** @type {HTMLInputElement} */ (q('.acp-command-input')).value === 'agent2', 'typing was lost to the answer');
      assert(selectFor(formHost, 'model')?.value === '', "an option not set shows the agent's default");
      assert(selectFor(formHost, 'mode')?.value === 'plan', 'a configured option shows its value');
      assert(!q('.acp-option-row'), 'an offered option should not also show as a free row');

      // A choice is saved at once and the agent is asked again behind it.
      const model = selectFor(formHost, 'model');
      model.focus();
      model.value = 'pro';
      model.dispatchEvent(new Event('change'));
      assert(JSON.stringify(acpOptionsToConfig(ctrl.editing).options) === '{"mode":"plan","model":"pro"}', `saved ${JSON.stringify(acpOptionsToConfig(ctrl.editing))}`);
      assert(calls.length === 2 && calls[1].params.options.model === 'pro', 'a choice should ask the agent again');
      assert(q('.acp-offered-grid')?.getAttribute('aria-busy') === 'true', 'the list stays, marked busy, while the agent is asked');
      assert(selectFor(formHost, 'model').value === 'pro', 'the choice shows before the answer');
      assert(document.activeElement === selectFor(formHost, 'model'), 'focus should stay on the dropdown');

      calls[1].answer({ ...offered(), refused: { id: 'model', value: 'pro', reason: 'needs a plan' } });
      await settle();
      assert(q('.acp-options .mcp-error-hint')?.textContent === 'The agent refused model = “pro”: needs a plan', `refusal: ${q('.acp-options .mcp-error-hint')?.textContent}`);

      // The agent's default clears the option.
      const back = selectFor(formHost, 'model');
      back.value = '';
      back.dispatchEvent(new Event('change'));
      assert(JSON.stringify(acpOptionsToConfig(ctrl.editing).options) === '{"mode":"plan"}', "the agent's default should remove the option");
    } finally {
      done();
    }
  });

  await run('load options: failure, an empty answer, a superseded answer and a closed form', async () => {
    const { ctrl, formHost, calls, q, done } = optionsTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      /** @type {HTMLInputElement} */ (q('.acp-command-input')).value = 'agent';

      loadButton(formHost).click();
      calls[0].fail(new Error('could not start'));
      await settle();
      assert(q('.acp-options .mcp-error-hint')?.textContent === 'could not start', `failure: ${q('.acp-options .mcp-error-hint')?.textContent}`);

      loadButton(formHost).click();
      calls[1].answer({ offered: [] });
      await settle();
      assert(q('.acp-options .mcp-field-hint')?.textContent === 'The agent lists no session options.', `empty: ${q('.acp-options .mcp-field-hint')?.textContent}`);

      loadButton(formHost).click();
      loadButton(formHost).click();
      assert(calls[2].signal.aborted && !calls[3].signal.aborted, 'the older request should be aborted');
      calls[2].answer(offered());
      await settle();
      assert(!q('.acp-offered-grid'), 'a superseded answer was drawn');
      calls[3].answer(offered());
      await settle();
      assert(q('.acp-offered-grid'), 'the newer answer should be drawn');

      loadButton(formHost).click();
      ctrl.openForm('add');
      calls[4].answer({ offered: [] });
      await settle();
      assert(!q('.acp-options .mcp-field-hint'), 'an answer for a closed form was drawn on the new one');
    } finally {
      done();
    }
  });

  await run('load options: an option given twice is shown, not sent', async () => {
    const { ctrl, formHost, calls, q, done } = optionsTab();
    try {
      await ctrl.refresh();
      ctrl.openForm('add');
      ctrl.editing.acpOptions = [{ id: 'mode', value: 'a' }, { id: 'mode', value: 'b' }];
      ctrl.render();
      loadButton(formHost).click();
      assert(calls.length === 0, 'the agent was started with a contradictory form');
      assert(q('.acp-options .mcp-error-hint'), 'the duplicate should be reported');
    } finally {
      done();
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
        '.acp-name-input', '.acp-command-input', '.acp-arg-input', '.acp-env-key',
        '.acp-offered-label', '.acp-offered-value',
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
        let loadOptions = async () => ({ offered: [] });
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
            loadOptions: () => loadOptions(),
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
        failSet = true;
        await ctrl._save();
        formError('save failure');
        check('add form with an error');
        failSet = false;
        await ctrl._save();
        assert(!ctrl.editing, 'a valid save should close the form');

        ctrl.openForm('edit', { name: '1' });
        check('edit form');

        // Session options: a free row, then every state "Load options" draws.
        // Option ids, labels and values are the agent's data; so is the
        // agent's own reason inside the refusal message.
        ctrl.editing.acpOptions = [{ id: '1', value: '2' }];
        ctrl.render();
        check('a free option row');
        const removeOption = formHost.querySelector('.acp-option-row .mcp-remove-row');
        assert(isPseudoLocalized(removeOption?.getAttribute('aria-label') || ''), 'remove-option label');
        const load = async (/** @type {string} */ what, /** @type {() => Promise<any>} */ answer) => {
          loadOptions = answer;
          /** @type {HTMLElement} */ (formHost.querySelector('.acp-load-options')).click();
          await settle();
          check(what);
        };
        await load('loading options', () => new Promise(() => {}));
        translated('.acp-options .mcp-field-hint', 'loading options');
        await load('offered options', async () => ({ offered: [{ id: '1', label: '2', value: '3', values: [{ value: '3' }, { value: '4', label: '5' }] }] }));
        await load('refused option', async () => ({ offered: [], refused: { id: '1', value: '2', reason: '3' } }));
        translated('.acp-options .mcp-error-hint', 'refused option');
        await load('no options', async () => ({ offered: [] }));
        await load('load failure', async () => { throw 'down'; });
        translated('.acp-options .mcp-error-hint', 'load failure');
        ctrl.editing.acpOptions = [{ id: '1', value: '2' }, { id: '1', value: '3' }];
        ctrl.render();
        await load('duplicate option', async () => ({ offered: [] }));
        translated('.acp-options .mcp-error-hint', 'duplicate option');
      } finally {
        /** @type {any} */ (window).showModal = originalModal;
        tab.dispose();
        host.remove();
      }
    });
  });

  return { passed, failed, errors };
}
