//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Cases for lint-eol. Run by `make lint-eol` before the check itself; throws
 * (exit 1) on the first case that disagrees. Each line is in the shape
 * `git ls-files --eol` prints.
 */

import assert from 'node:assert/strict';
import { log } from 'node:console';
import { eolProblems } from './lint-eol.js';

/**
 * The paths eolProblems names for one listing line.
 * @param {string} line - One `git ls-files --eol` line.
 * @returns {string[]} The offending paths, once per problem.
 */
function flagged(line) {
  return eolProblems(`${line}\n`).map((p) => p.slice(0, p.indexOf(': ')));
}

// Passes: LF everywhere, binary, opted out, a submodule, an allowed batch file.
for (const line of [
  'i/lf    w/lf    attr/text=auto eol=lf \tweb/sdk/soundscape-kit.js',
  'i/lf    w/lf    attr/text eol=lf      \tcmd/juggler/app/ext.go',
  'i/none  w/none  attr/text=auto eol=lf \ttests/empty.txt',
  'i/-text w/-text attr/text=auto eol=lf \tassets/icons/juggler-icon.png',
  'i/-text w/-text attr/text=auto        \tassets/icons/flat-logo.png',
  'i/none  w/none  attr/-text            \tcmd/juggler/webui/wails_runtime.js',
  'i/mixed w/mixed attr/-text            \tcmd/juggler/term/testdata/a.scrollback',
  'i/      w/      attr/text=auto        \t3rdparty/wails',
  'i/lf    w/crlf  attr/text eol=crlf    \tpackaging/windows/run.cmd',
  'i/lf    w/lf    attr/text=auto eol=lf \tdocs/notes with spaces.md',
]) {
  assert.deepEqual(flagged(line), [], `clean: ${line}`);
}

// Fails: native endings (the Windows CRLF checkout), an explicit CRLF outside
// batch files, an unset attribute, and CRLF committed to the index.
for (const [line, want] of /** @type {const} */ ([
  ['i/lf    w/lf    attr/text=auto        \tweb/sdk/soundscape-kit.js', ['web/sdk/soundscape-kit.js']],
  ['i/lf    w/crlf  attr/text eol=crlf    \tweb/app.js', ['web/app.js']],
  ['i/lf    w/lf    attr/                 \tREADME', ['README']],
  ['i/none  w/none  attr/text=auto        \tweb/empty.js', ['web/empty.js']],
  ['i/crlf  w/crlf  attr/text=auto eol=lf \tweb/legacy.js', ['web/legacy.js']],
  ['i/crlf  w/crlf  attr/text eol=crlf    \tpackaging/windows/run.cmd', ['packaging/windows/run.cmd']],
  ['i/mixed w/mixed attr/text=auto        \tweb/half.js', ['web/half.js', 'web/half.js']],
])) {
  assert.deepEqual(flagged(line), want, `flagged: ${line}`);
}

// The message names the endings Windows would get.
assert.match(eolProblems('i/lf    w/lf    attr/text=auto        \ta.js\n')[0] ?? '', /CRLF on Windows/);

log('✓ lint-eol cases');
