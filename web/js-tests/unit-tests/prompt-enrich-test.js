//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Enrich tests: the request the composer's Enrich button sends, the guard on
 * what comes back, and the button's state.
 *
 * The guard cases matter most. The rewrite lands in the draft the user is
 * about to send, so a rewrite that quietly dropped a file mention, a paste or a
 * leading command would be sent damaged by someone who trusted the button.
 * Each case below is one thing a model plausibly drops.
 * @module unit-tests/prompt-enrich-test
 */

import { assert, initializeRegistries, createTestSession, createTestConversation } from '../utilities/test-helpers.js';
import '../../js/components/composer.js';
import { activateEnrich, __setEnrichRunnerForTests } from '../../js/components/composer-enrich.js';
import {
  encodeDraft,
  decodeDraft,
  buildEnrichRequest,
  validateEnrichment,
  enrichReducer,
  ENRICH_IDLE,
  candidateQueries,
  conversationTail,
  pastePreviews,
  enrichPrompt,
} from '../../js/services/prompt-enrich.js';
import { makeToken } from '../../js/utils/paste-tokens.js';
import { MESSAGE_TYPES } from '../../sdk/lib/message.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * Give a plain fixture the Y.Map `get` accessor the model code reaches for.
 * @param {Record<string, any>} obj - The fields.
 * @returns {any} A Y.Map-like item.
 */
function ymap(obj) {
  return { ...obj, get: (/** @type {string} */ k) => obj[k] };
}

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<TestResult>} Aggregated results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Test label.
   * @param {() => (void | Promise<void>)} fn - Test body.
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

  /**
   * Assert a rewrite is refused for `reason`.
   * @param {string} original - The draft.
   * @param {string} reply - The model's answer.
   * @param {string} reason - The expected refusal.
   */
  const refused = (original, reply, reason) => {
    const v = validateEnrichment(original, reply);
    assert(!v.ok && v.reason === reason, `expected a '${reason}' refusal, got ${JSON.stringify(v)}`);
  };

  // ---------------------------------------------------------------- request

  await run('the draft comes last, after every context section', () => {
    const { prompt, system } = buildEnrichRequest('fix the thing', {
      conversation: [{ role: 'user', text: 'the composer is broken' }, { role: 'agent', text: 'Found it in composer.js' }],
      branch: 'feature/x',
      changedFiles: ['web/js/components/composer.js'],
      candidatePaths: ['web/css/components/composer.css'],
      contextFiles: ['README.md'],
      skills: [{ name: 'tdd', description: 'Test first' }],
      instructions: [{ path: 'AGENTS.md', content: 'Run make check.' }],
      memory: 'Remember this.',
      attachments: ['screenshot.png'],
      strategy: 'read-only',
    });
    assert(system.includes('never answer'), 'the system prompt is the rewrite brief');
    for (const part of ['USER: the composer is broken', 'AGENT: Found it', 'Branch: feature/x', 'web/js/components/composer.js',
      'web/css/components/composer.css', 'README.md', '$tdd — Test first', 'Run make check.', 'Remember this.', 'screenshot.png', 'Strategy: read-only']) {
      assert(prompt.includes(part), `the prompt carries ${JSON.stringify(part)}`);
    }
    const draftAt = prompt.indexOf('=== DRAFT PROMPT ===');
    assert(draftAt > prompt.indexOf('Remember this.'), 'the draft follows the context, where a model weights it most');
    assert(prompt.slice(draftAt).includes('fix the thing'), 'the draft is inside its markers');
  });

  await run('the default strategy and empty sections are left out', () => {
    const { prompt } = buildEnrichRequest('hello', { strategy: 'default', changedFiles: [], skills: [] });
    assert(!prompt.includes('Strategy:'), 'the default strategy says nothing worth the room');
    assert(!prompt.includes('=== SKILLS'), 'an empty section is not drawn');
  });

  await run('an oversized context loses its least useful sections, never the draft', () => {
    const { prompt } = buildEnrichRequest('keep me', {
      conversation: [{ role: 'user', text: 'recent ask' }],
      instructions: Array.from({ length: 3 }, (_, i) => ({ path: `A${i}.md`, content: 'x'.repeat(20000) })),
      memory: 'y'.repeat(5000),
      contextFiles: Array.from({ length: 2000 }, (_, i) => `src/some/deep/file-${i}.js`),
    });
    assert(prompt.includes('keep me'), 'the draft survives');
    assert(prompt.includes('recent ask'), 'the conversation outranks the instruction files');
    assert(!prompt.includes('=== PROJECT MEMORY'), 'memory, the last section, went first');
    assert(prompt.length <= 40000, `the prompt is held to its cap, was ${prompt.length}`);
  });

  await run('a paste travels as a placeholder and the start of its text, never the whole', () => {
    const token = makeToken(7, 50000);
    const encoded = encodeDraft(`summarise ${token} please`);
    assert(encoded.text === 'summarise [[paste-7]] please', `encoded as ${JSON.stringify(encoded.text)}`);
    assert(decodeDraft(encoded.text, encoded.pastes) === `summarise ${token} please`, 'decoding restores the token');
    const blob = `${'head '.repeat(20)}${'SECRET-TAIL '.repeat(5000)}`;
    const previews = pastePreviews(encoded.pastes, new Map([[7, { content: blob }]]));
    const { prompt } = buildEnrichRequest(encoded.text, { pastePreviews: previews });
    assert(prompt.includes('[[paste-7]] begins: head'), 'the preview names its placeholder');
    assert(prompt.length < 2000 + 4000, `the paste body stayed out, prompt was ${prompt.length} chars`);
    assert(!prompt.includes('\u2062') && !prompt.includes('\u2063'), 'no invisible delimiter reaches the model');
  });

  await run('the conversation tail keeps the end of the last reply and names the files touched', () => {
    const tail = conversationTail([
      ymap({ type: MESSAGE_TYPES.USER, content: 'look at the composer' }),
      ymap({ type: MESSAGE_TYPES.TOOL_ACTION, toolName: 'read', toolInput: { file_path: 'web/js/components/composer.js' } }),
      ymap({ type: MESSAGE_TYPES.ASSISTANT, content: `${'x'.repeat(5000)} Shall I fix the send button?` }),
    ]);
    assert(tail.map((m) => m.role).join(',') === 'user,tools,agent', `roles in order, got ${tail.map((m) => m.role)}`);
    assert(tail[1]?.text === 'read web/js/components/composer.js', `tools with their path, got ${tail[1]?.text}`);
    assert(!!tail[2]?.text.endsWith('Shall I fix the send button?') && (tail[2]?.text.length ?? 0) < 3000, 'the last reply is kept from its end');
  });

  await run('file-name searches favour identifiers and skip prose and code', () => {
    const queries = candidateQueries('please make the sendButton in composer work like `ignoredThing` with message-thread');
    assert(queries[0] === 'message-thread' || queries[0] === 'sendButton', `identifiers first, got ${queries}`);
    assert(queries.includes('composer'), `plain nouns still searched, got ${queries}`);
    assert(!queries.includes('please') && !queries.includes('make'), `common words dropped, got ${queries}`);
    assert(!queries.includes('ignoredThing'), 'code spans are not searched');
  });

  // ---------------------------------------------------------------- guard

  await run('a rewrite that keeps everything is accepted', () => {
    const v = validateEnrichment('/review check @src/a.js for the "cannot read property of undefined" crash',
      '/review check @src/a.js for the "cannot read property of undefined" crash and report the cause');
    assert(!!(v.ok && v.text?.endsWith('report the cause')), `accepted, got ${JSON.stringify(v)}`);
    assert(!v.unchanged, 'a changed rewrite is not marked unchanged');
  });

  await run('an identical answer is marked unchanged', () => {
    const v = validateEnrichment('run the tests', 'run the tests');
    assert(!!(v.ok && v.unchanged), `unchanged, got ${JSON.stringify(v)}`);
  });

  await run('a lost leading command is refused', () => {
    refused('/commit the staged work', 'Commit the staged work.', 'command');
    refused('/commit the staged work', 'Please /commit the staged work.', 'command');
  });

  await run('a lost @-mention is refused, in either spelling', () => {
    refused('fix @src/a.js now', 'Fix the bug in a.js.', 'mention');
    refused('see @"docs/my notes.md"', 'See docs/my notes.md.', 'mention');
  });

  await run('one mention of several lost, or swapped for another, is refused', () => {
    refused('compare @src/a.js with @src/b.js', 'Compare @src/a.js with b.js.', 'mention');
    refused('fix @src/a.js', 'Fix @src/b.js.', 'mention');
  });

  await run('a lost $skill is refused', () => {
    refused('use $tdd to add the parser', 'Add the parser test-first.', 'skill');
  });

  await run('a lost or doubled paste is refused', () => {
    refused('explain [[paste-3]]', 'Explain the pasted log.', 'paste');
    refused('explain [[paste-3]]', 'Explain [[paste-3]]. Quote [[paste-3]] where needed.', 'paste');
  });

  await run('changed code is refused', () => {
    refused('run this:\n```\nmake check RUN=x\n```', 'Run this:\n```\nmake check\n```', 'code');
    refused('rename `fooBar` please', 'Rename foo bar.', 'code');
  });

  await run('a lost URL is refused', () => {
    refused('read https://example.com/spec.html and summarise', 'Read the spec and summarise it.', 'url');
  });

  await run('a reworded quoted error is refused', () => {
    refused('fix "TypeError: x is not a function" on load', 'Fix the TypeError on load.', 'quote');
  });

  await run('a rewrite that balloons is refused', () => {
    refused('add a flag', 'x'.repeat(5000), 'length');
  });

  await run('an empty answer is refused', () => {
    refused('add a flag', '   ', 'empty');
  });

  await run('a preamble, a fence or quotes around the whole answer are stripped', () => {
    for (const reply of ['Here is the rewritten prompt:\nAdd a --dry-run flag.', '```\nAdd a --dry-run flag.\n```', '"Add a --dry-run flag."']) {
      const v = validateEnrichment('add a dry run flag', reply);
      assert(v.ok && v.text === 'Add a --dry-run flag.', `unwrapped ${JSON.stringify(reply)} to ${JSON.stringify(v.text)}`);
    }
  });

  await run('a first line the user wrote is not taken for a preamble', () => {
    const draft = 'Here is my plan:\n- add the flag\n- document it';
    const v = validateEnrichment(draft, 'Here is my plan:\n- Add the `--dry-run` flag.\n- Document it.');
    assert(v.ok && !!v.text?.startsWith('Here is my plan:'), `the user's own first line kept, got ${JSON.stringify(v.text)}`);
  });

  await run('a new mention is kept only when something vouches for its path', () => {
    const v = validateEnrichment('fix the composer', 'Fix @web/js/components/composer.js and @web/js/imaginary.js.',
      { knownPaths: ['web/js/components/composer.js'] });
    assert(v.ok, `accepted, got ${JSON.stringify(v)}`);
    assert(v.text === 'Fix @web/js/components/composer.js and `web/js/imaginary.js`.', `invented path demoted, got ${v.text}`);
    assert(JSON.stringify(v.demoted) === JSON.stringify(['@web/js/imaginary.js']), `demotion reported, got ${v.demoted}`);
  });

  // ---------------------------------------------------------------- whole call

  await run('a call sends the enrich model and restores paste tokens in the answer', async () => {
    const token = makeToken(2, 9000);
    /** @type {any} */
    let sent = null;
    const out = await enrichPrompt({
      text: `why does ${token} fail`,
      thread: null,
      workspaceId: '',
      gather: async () => ({ candidatePaths: ['src/a.js'] }),
      complete: async (params) => {
        sent = params;
        return { text: 'Explain why the test log in [[paste-2]] shows @src/a.js failing.' };
      },
      pathsExist: async () => new Set(),
    });
    assert(sent?.model === 'enrich', `sent model ${sent?.model}`);
    assert(sent.prompt.includes('[[paste-2]]') && !sent.prompt.includes('\u2062'), 'the model saw the placeholder, not the token');
    assert(out.ok && out.text === `Explain why the test log in ${token} shows @src/a.js failing.`, `got ${JSON.stringify(out)}`);
  });

  await run('a mention the context did not show is checked on disk before it is kept', async () => {
    /** @type {string[][]} */
    const asked = [];
    const out = await enrichPrompt({
      text: 'tidy the readme',
      thread: null,
      workspaceId: 'ws-1',
      gather: async () => ({}),
      complete: async () => ({ text: 'Tidy @README.md.' }),
      pathsExist: async (paths) => {
        asked.push(paths);
        return new Set(paths);
      },
    });
    assert(JSON.stringify(asked) === JSON.stringify([['README.md']]), `asked once about the new path, got ${JSON.stringify(asked)}`);
    assert(out.ok && out.text === 'Tidy @README.md.', `kept once it exists, got ${JSON.stringify(out)}`);
  });

  await run('a rewrite cut off at the output cap is refused, not used as far as it got', async () => {
    const out = await enrichPrompt({
      text: 'a long draft that ends with the most important ask',
      thread: null, workspaceId: '',
      gather: async () => ({}),
      complete: async () => ({ text: 'A long draft that ends with', truncated: true }),
    });
    assert(!out.ok && out.reason === 'truncated', `got ${JSON.stringify(out)}`);
  });

  await run('a failed call is an outcome carrying its status, and a cancel throws', async () => {
    const busy = Object.assign(new Error('Too many concurrent completions'), { status: 429 });
    const out = await enrichPrompt({
      text: 'x y z', thread: null, workspaceId: '',
      gather: async () => ({}),
      complete: async () => { throw busy; },
    });
    assert(!out.ok && out.reason === 'failed' && out.status === 429, `got ${JSON.stringify(out)}`);

    const controller = new AbortController();
    let threw = false;
    try {
      await enrichPrompt({
        text: 'x y z', thread: null, workspaceId: '', signal: controller.signal,
        gather: async () => ({}),
        complete: async () => {
          controller.abort();
          throw new DOMException('aborted', 'AbortError');
        },
      });
    } catch (e) {
      threw = e instanceof Error && e.name === 'AbortError';
    }
    assert(threw, 'a cancel is thrown, not reported as a failure');
  });

  // ---------------------------------------------------------------- state

  await run('the button goes working, enriched, and flips between the versions', () => {
    let s = enrichReducer(ENRICH_IDLE, { type: 'start', text: 'a' });
    assert(s.mode === 'working' && s.original === 'a', `working, got ${JSON.stringify(s)}`);
    s = enrichReducer(s, { type: 'done', text: 'A.' });
    assert(s.mode === 'enriched' && s.enriched === 'A.', `enriched, got ${JSON.stringify(s)}`);
    s = enrichReducer(s, { type: 'toggle' });
    assert(s.mode === 'original', 'toggled to the original');
    s = enrichReducer(s, { type: 'toggle' });
    assert(s.mode === 'enriched', 'and back');
  });

  await run('the textarea reporting the version on show is not an edit', () => {
    const enriched = { mode: /** @type {const} */ ('enriched'), original: 'a', enriched: 'A.' };
    assert(enrichReducer(enriched, { type: 'edit', text: 'A.' }) === enriched, 'Enrich writing its own text keeps the comparison');
    const original = { ...enriched, mode: /** @type {const} */ ('original') };
    assert(enrichReducer(original, { type: 'edit', text: 'a' }) === original, 'flipping back to the original keeps it too');
    assert(enrichReducer(enriched, { type: 'edit', text: 'A. more' }).mode === 'idle', 'a real edit ends the comparison');
  });

  await run('an undo or redo back to the other version flips the offer', () => {
    const enriched = { mode: /** @type {const} */ ('enriched'), original: 'a', enriched: 'A.' };
    const undone = enrichReducer(enriched, { type: 'edit', text: 'a' });
    assert(undone.mode === 'original', `⌘Z to the draft offers the rewrite again, got ${JSON.stringify(undone)}`);
    assert(enrichReducer(undone, { type: 'edit', text: 'A.' }).mode === 'enriched', '⇧⌘Z to the rewrite offers the original');
  });

  await run('text the box is given without an input event ends the offer', async () => {
    await initializeRegistries();
    const container = document.createElement('div');
    container.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:600px;height:600px;';
    const box = /** @type {any} */ (document.createElement('composer-box'));
    container.appendChild(box);
    document.body.appendChild(container);
    try {
      box.setupListeners();
      box.setupListeners = () => {};
      box.setText('A.');
      box._enrich = { state: { mode: 'enriched', original: 'a', enriched: 'A.' }, controller: null, flashTimer: null, noteTimer: null };
      // What a send (clearInput) and the history keys do: setText, no input.
      box.setText('');
      assert(box._enrich.state.mode === 'idle', `a cleared box offers nothing to switch back to, got ${JSON.stringify(box._enrich.state)}`);
      box._enrich.state = { mode: 'enriched', original: 'a', enriched: 'A.' };
      box.setText('an older prompt');
      assert(box._enrich.state.mode === 'idle', `a recalled prompt ends the offer, got ${JSON.stringify(box._enrich.state)}`);
      const label = box.querySelector('.composer-enrich-label')?.textContent;
      assert(label === 'Enrich', `the button offers Enrich again, got ${label}`);
    } finally {
      container.remove();
    }
  });

  await run('a rewrite carries on through a switch to another conversation, into its own draft', async () => {
    await initializeRegistries();
    const container = document.createElement('div');
    container.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:600px;height:600px;';
    document.body.appendChild(container);
    /** @type {Array<{resolve: (o: any) => void, signal: AbortSignal|undefined}>} */
    const calls = [];
    __setEnrichRunnerForTests((args) => new Promise((resolve) => calls.push({ resolve, signal: args.signal })));
    try {
      const session = await createTestSession();
      const a = await createTestConversation(session);
      const b = await createTestConversation(session);
      const bind = (/** @type {any} */ box, /** @type {any} */ conv) => {
        box.setConversation(conv);
        box.setMessageThread(conv.rootMessageThread);
      };
      const makeBox = (/** @type {any} */ conv) => {
        const box = /** @type {any} */ (document.createElement('composer-box'));
        container.appendChild(box);
        box.setSession(session);
        bind(box, conv);
        return box;
      };

      let box = makeBox(a);
      box.setText('fix it');
      box.flushDraft();
      activateEnrich(box);
      assert(calls.length === 1 && box.classList.contains('is-enriching'), 'the rewrite started');

      // A column's box rebound to another thread.
      bind(box, b);
      assert(!calls[0]?.signal?.aborted, 'a switch to another thread leaves the rewrite running');
      assert(!box.classList.contains('is-enriching') && box._enrich.state.mode === 'idle', 'the other thread\'s box is not held by it');

      // Back while it runs: the box takes it up again.
      bind(box, a);
      assert(box.classList.contains('is-enriching') && box._enrich.state.mode === 'working',
        `back on its thread the box shows it working, got ${JSON.stringify(box._enrich.state)}`);

      // A tab switch parks the tab and throws the box away.
      box.remove();
      assert(!calls[0]?.signal?.aborted, 'throwing the box away leaves the rewrite running');
      calls[0]?.resolve({ ok: true, text: 'Fix the parser.', unchanged: false, demoted: [] });
      await new Promise((r) => setTimeout(r, 0));
      assert(a.rootMessageThread.draft.text === 'Fix the parser.',
        `the rewrite landed in its thread's draft, got ${JSON.stringify(a.rootMessageThread.draft.text)}`);

      box = makeBox(a);
      assert(box.getText() === 'Fix the parser.', `the thread's next box shows the rewrite, got ${JSON.stringify(box.getText())}`);
      assert(box._enrich.state.mode === 'enriched' && box._enrich.state.original === 'fix it',
        `and offers the original back, got ${JSON.stringify(box._enrich.state)}`);
    } finally {
      __setEnrichRunnerForTests(null);
      container.remove();
    }
  });

  await run('nothing to change, a failure or a cancel returns to idle', () => {
    const working = enrichReducer(ENRICH_IDLE, { type: 'start', text: 'a' });
    assert(enrichReducer(working, { type: 'done', text: 'a' }).mode === 'idle', 'an unchanged rewrite offers Enrich again');
    assert(enrichReducer(working, { type: 'fail' }).mode === 'idle', 'a failure returns to idle');
    assert(enrichReducer(working, { type: 'cancel' }).mode === 'idle', 'a cancel returns to idle');
    assert(enrichReducer(working, { type: 'start', text: 'b' }) === working, 'a second start while working is ignored');
  });

  return { passed, failed, errors };
}
