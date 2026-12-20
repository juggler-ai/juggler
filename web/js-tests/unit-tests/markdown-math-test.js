//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * LaTeX math in rendered markdown.
 *
 * Two halves, tested separately. The marked extension must claim a formula
 * before markdown's backslash escapes reach it (`\[` would otherwise render as
 * `[`, `\\` as `\`), and must leave dollar signs in ordinary prose alone. The
 * render pass, on the far side of the sanitiser, must turn each claimed formula
 * into MathML that carries nothing a message could use against the page — and
 * leave the source showing whenever it cannot.
 * @module unit-tests/markdown-math-test
 */

import { assert } from '../utilities/test-helpers.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests
 * @property {number} failed - Number of failed tests
 * @property {string[]} errors - Error messages for failed tests
 */

/** The reply from the bug report, as the model wrote it. */
const ISSUE_REPLY = String.raw`The indicator is:

\[
R\&D_{it}=
\begin{cases}
1,& RDExpense_{it}>0\\
0,& RDExpense_{it}\leq 0
\end{cases}
\]

where $i$ is the firm.`;

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const { renderAssistantContent, renderMarkdown, decorateCodeBlocks } = await import('../../sdk/lib/markdown.js');
  const { renderMath } = await import('../../sdk/lib/markdown-math.js');

  /**
   * @param {string} label - Case name
   * @param {() => void | Promise<void>} fn - Case body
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
   * Render a reply into a detached host without decorating it, so the
   * placeholders the extension leaves are what is inspected.
   * @param {string} md - Markdown source
   * @returns {HTMLElement} The host element
   */
  const parse = (md) => {
    const host = document.createElement('div');
    host.innerHTML = renderAssistantContent(md);
    return host;
  };

  /**
   * @param {HTMLElement} host - Rendered markdown
   * @returns {HTMLElement[]} Its math placeholders, in document order
   */
  const formulas = (host) => /** @type {HTMLElement[]} */ ([...host.querySelectorAll('.md-math')]);

  /**
   * Render a reply and its math, waiting for the renderer to load.
   * @param {string} md - Markdown source
   * @returns {Promise<HTMLElement>} The host element
   */
  const renderWithMath = async (md) => {
    const host = parse(md);
    await renderMath(host);
    return host;
  };

  await run('the bug report\'s display formula is claimed whole, escapes and all', () => {
    const host = parse(ISSUE_REPLY);
    const found = formulas(host);
    assert(found.length === 2, `expected the display formula and $i$, got ${found.length}`);
    const display = found[0];
    assert(display?.classList.contains('md-math-display') === true, 'the \\[ … \\] block should be display math');
    const tex = display?.textContent || '';
    for (const piece of [String.raw`R\&D_{it}`, String.raw`RDExpense_{it}>0\\`, String.raw`\leq 0`, String.raw`\begin{cases}`]) {
      assert(tex.includes(piece), `the formula lost ${JSON.stringify(piece)}: ${JSON.stringify(tex)}`);
    }
    assert(!tex.includes('\\[') && !tex.includes('\\]'), 'the delimiters are not part of the formula');
    assert(found[1]?.classList.contains('md-math-inline') === true && found[1]?.textContent === 'i',
      'the $i$ after it is inline math');
    assert(host.querySelector('p')?.textContent?.startsWith('The indicator is:') === true,
      'the prose before the formula is still a paragraph');
  });

  await run('every delimiter pair is recognised', () => {
    /** @type {Array<[md: string, kind: string, tex: string]>} */
    const cases = [
      ['$$\nx^2\n$$', 'md-math-display', 'x^2'],
      ['$$x^2$$', 'md-math-display', 'x^2'],
      [String.raw`so \(a+b\) holds`, 'md-math-inline', 'a+b'],
      [String.raw`so $e^{i\pi}+1=0$ holds`, 'md-math-inline', String.raw`e^{i\pi}+1=0`],
      [String.raw`inline display \[y=mx\] here`, 'md-math-display', 'y=mx'],
      ['inline display $$y=mx$$ here', 'md-math-display', 'y=mx'],
    ];
    for (const [md, kind, tex] of cases) {
      const found = formulas(parse(md));
      assert(found.length === 1, `${JSON.stringify(md)}: expected one formula, got ${found.length}`);
      assert(found[0]?.classList.contains(kind) === true, `${JSON.stringify(md)}: expected ${kind}`);
      assert(found[0]?.textContent?.trim() === tex, `${JSON.stringify(md)}: formula was ${JSON.stringify(found[0]?.textContent)}`);
    }
  });

  await run('a display block may hold blank lines', () => {
    const md = '$$\n\\begin{aligned}\na &= b\n\nc &= d\n\\end{aligned}\n$$\n\nAfter.';
    const host = parse(md);
    const found = formulas(host);
    assert(found.length === 1, `expected one formula, got ${found.length}`);
    assert(found[0]?.textContent?.includes('c &= d') === true, 'the rows after the blank line are part of it');
    assert(host.textContent?.includes('After.') === true, 'the text after the block still renders');
  });

  await run('dollar signs in prose stay prose', () => {
    for (const md of [
      'It costs $5 and $10.',
      'Between $ 5 and 10 $ dollars.',
      'Saved $20, then $30 more',
      'A lone $ sign.',
      String.raw`Escaped \$x\$ stays literal.`,
    ]) {
      const host = parse(md);
      assert(formulas(host).length === 0, `${JSON.stringify(md)} became math`);
      assert(host.textContent?.includes('$') === true, `${JSON.stringify(md)} lost its dollar sign`);
    }
  });

  await run('code is never math', () => {
    const span = parse('Use `$x$` or `\\[y\\]` literally.');
    assert(formulas(span).length === 0, 'a code span became math');
    assert(span.querySelector('code')?.textContent === '$x$', 'the code span changed');

    const fence = parse('```tex\n\\[\nx\n\\]\n$$y$$\n```');
    assert(formulas(fence).length === 0, 'a fenced block became math');
    assert(fence.querySelector('pre code')?.textContent?.includes('\\[') === true, 'the fence lost its backslash');
  });

  await run('markup in a formula stays text', () => {
    const host = parse('$<script>alert(1)</script>$ and $$<img src=x onerror=alert(1)>$$');
    assert(host.querySelector('script, img') === null, 'markup inside a formula became an element');
    assert(formulas(host)[0]?.textContent === '<script>alert(1)</script>', 'the formula text was changed');
  });

  await run('user messages get math too', () => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdown(String.raw`Is $\sqrt{2}$ rational?`);
    assert(formulas(host)[0]?.textContent === String.raw`\sqrt{2}`, 'the escapeXml path should claim math as well');
  });

  await run('rendering turns a formula into MathML', async () => {
    const host = await renderWithMath(ISSUE_REPLY);
    const [display, inline] = formulas(host);
    assert(display?.querySelector('math') !== null, 'the display formula did not render');
    assert(display?.querySelector('mtable') !== null, 'the cases environment should be a table');
    assert(display?.querySelector('math')?.getAttribute('display') === 'block', 'display math renders as a block');
    assert(inline?.querySelector('math') !== null, 'the inline formula did not render');
    assert(display?.dataset.mathState === 'rendered', `state was ${display?.dataset.mathState}`);
    assert(display?.dataset.tex?.includes(String.raw`R\&D_{it}`) === true, 'the source is kept on the element');
    const before = host.innerHTML;
    await renderMath(host);
    assert(host.innerHTML === before, 'rendering again changed the DOM');
  });

  await run('a formula that does not parse keeps its source', async () => {
    const host = await renderWithMath(String.raw`Broken: $\frac{1$ here.`);
    const [formula] = formulas(host);
    assert(formula?.querySelector('math') === null, 'a broken formula should not render');
    assert(formula?.dataset.mathState === 'error', `state was ${formula?.dataset.mathState}`);
    assert(formula?.textContent === String.raw`\frac{1`, 'the source should stay visible');
  });

  await run('rendered math names nothing in the page and links nowhere', async () => {
    const host = await renderWithMath(String.raw`$$\begin{align} a &= b \label{message-list} \end{align} \eqref{message-list}$$`);
    const [formula] = formulas(host);
    assert(formula?.querySelector('math') !== null, 'the formula should still render');
    assert(host.querySelector('[id]') === null, 'a \\label must not mint an element id');
    assert(host.querySelector('a, [href]') === null, 'a \\ref must not become a link');
  });

  await run('untrusted commands do not render', async () => {
    for (const tex of [String.raw`\includegraphics{x.png}`, String.raw`\style{position:fixed}{x}`, String.raw`\class{btn}{x}`,
      String.raw`\href{javascript:alert(1)}{x}`, String.raw`\color{red;position:fixed}{x}`]) {
      const host = await renderWithMath(`$${tex}$`);
      const [formula] = formulas(host);
      assert(formula !== undefined, `${tex} was not claimed as math`);
      // The source may well stay showing, as text; what must not happen is the
      // command taking effect.
      const offending = [...host.querySelectorAll('*')].find((el) =>
        el.matches('img, a, [href], .btn')
        || /position|javascript/i.test(el.getAttribute('style') || ''));
      assert(offending === undefined, `${tex} reached the output: ${offending?.outerHTML}`);
    }
  });

  await run('decorating renders math, but not while text is still streaming', async () => {
    const host = parse('Where $x^2$ grows.');
    decorateCodeBlocks(host, { highlight: false });
    await renderMath(document.createElement('div'));
    assert(host.querySelector('math') === null, 'highlight:false must leave the formula as source');
    decorateCodeBlocks(host);
    await renderMath(host);
    assert(host.querySelector('math') !== null, 'a settled pass should render it');
  });

  return { passed, failed, errors };
}
