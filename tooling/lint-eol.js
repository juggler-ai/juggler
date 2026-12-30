//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * lint-eol: every tracked text file is stored with LF and checked out with LF
 * on every platform. Run by `make lint-eol` from the repo root; exits 1 naming
 * each file that breaks it.
 *
 * A CRLF reaches a checkout without ever being committed: under a bare
 * `text=auto`, Windows writes CRLF into the working tree, so Windows CI tests
 * different bytes from every other platform, and code that reads a file of its
 * own — an embedded asset, a fetched SDK module — and splits or matches on
 * "\n" fails there alone. So this checks what git will do, not what the files
 * hold: each text file's resolved `eol` attribute (`git ls-files --eol`) must
 * be `lf`, which it can check on any platform. Files git treats as binary
 * (`-text`, or detected binary under `text=auto`) are out of scope, and only a
 * Windows batch file may ask for CRLF.
 */

import { execFileSync } from 'node:child_process';
import { log } from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Files that Windows itself requires to have CRLF line endings. */
const CRLF_ALLOWED = /\.(bat|cmd)$/i;

/**
 * The problems in `git ls-files --eol` output, one string per offending file.
 * @param {string} listing - The command's stdout, run with core.quotePath=false.
 * @returns {string[]} `path: what is wrong`, in listing order.
 */
export function eolProblems(listing) {
  const problems = [];
  for (const line of listing.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const path = line.slice(tab + 1);
    const [index = '', , ...attrs] = line.slice(0, tab).trim().split(/\s+/);
    const attr = attrs.join(' ').replace(/^attr\//, '');
    // A submodule's gitlink has no content; binary content has no line endings.
    if (index === 'i/' || index === 'i/-text' || /(^|\s)-text(\s|$)/.test(attr)) continue;
    if (index === 'i/crlf' || index === 'i/mixed') {
      problems.push(`${path}: committed with CRLF line endings (${index}) — store it with LF`);
    }
    const eol = /(?:^|\s)eol=(\S+)/.exec(attr)?.[1];
    if (eol === 'lf' || (eol === 'crlf' && CRLF_ALLOWED.test(path))) continue;
    problems.push(`${path}: checks out as ${eol ? `eol=${eol}` : 'native line endings (CRLF on Windows)'} (attr ${attr || 'unset'}) — .gitattributes must resolve it to eol=lf`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const listing = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '--eol'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const problems = eolProblems(listing);
  if (problems.length > 0) {
    log(`lint-eol: ${problems.length} file(s) would not check out with LF everywhere:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  log('✓ lint-eol: every text file checks out with LF on every platform');
}
