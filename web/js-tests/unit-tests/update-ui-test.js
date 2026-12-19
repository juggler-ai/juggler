//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Unit tests: the header update button and the update dialog draw their text
 * in the UI language.
 *
 * Both are driven with stand-in view-models: the button's two sources are set
 * on the instance (its seeding and frame-throttled render are replaced, so
 * nothing is fetched and no frame is awaited), and the dialog is opened
 * directly with each model. The updater itself is never reached.
 * @module unit-tests/update-ui-test
 */

import { assert } from '../utilities/test-helpers.js';
import '../../js/components/update-button.js';
import '../../js/components/update-notice.js';
import { underPseudoLocale, shownStrings } from '../utilities/pseudo-locale.js';
import { isPseudoLocalized } from '../../sdk/lib/i18n.js';

/**
 * A view-model for the dialog, with every field the merged model carries.
 * @param {object} over - Fields that differ from an idle, absent updater.
 * @returns {any} The view-model.
 */
function vmOf(over) {
  return {
    present: false,
    updaterState: null,
    pct: null,
    error: null,
    errorStage: null,
    currentVersion: '',
    targetVersion: '',
    appVersion: null,
    appManagedServer: true,
    notice: null,
    serverUpdateAvailable: true,
    upToDate: false,
    ...over,
  };
}

/** An external download link whose label the manifest leaves out. */
const LINK = { url: 'https://juggler.studio/' };

/** Where the app says this release can be downloaded by hand. */
const DOWNLOAD = 'https://github.com/juggler-ai/juggler/releases/latest';

/**
 * Every dialog state, with the selector for what it draws as data.
 * @type {Array<{where: string, vm: any, skip?: string}>}
 */
const NOTICE_STATES = [
  { where: 'up to date, version known', vm: vmOf({ upToDate: true, currentVersion: '9.8.7', serverUpdateAvailable: false }) },
  { where: 'up to date, version unknown', vm: vmOf({ upToDate: true, serverUpdateAvailable: false }) },
  { where: 'available, version known', vm: vmOf({ targetVersion: '9.8.7', notice: { id: '1', actions: [LINK] } }) },
  { where: 'available, version unknown', vm: vmOf({ notice: { id: '2', actions: [LINK] } }) },
  { where: 'available, required', vm: vmOf({ notice: { id: '3', severity: 'required' } }) },
  { where: 'manifest title', vm: vmOf({ notice: { id: '4', title: '1.2.3' } }), skip: '.update-notice__title' },
  {
    where: 'outside server',
    vm: vmOf({ present: true, updaterState: 'available', appManagedServer: false, appVersion: '9.8.7', currentVersion: '9.8.6', targetVersion: '9.8.7' }),
  },
  ...['check', 'download', 'verify', 'install', 'restart', null].flatMap((errorStage) => [
    { where: `error ${errorStage}`, vm: vmOf({ present: true, updaterState: 'error', errorStage, error: '42', notice: { id: '5', actions: [LINK] } }), skip: '.update-notice__status-detail' },
    { where: `error ${errorStage}, no detail`, vm: vmOf({ present: true, updaterState: 'error', errorStage }) },
  ]),
  { where: 'error, download by hand', vm: vmOf({ present: true, updaterState: 'error', errorStage: 'restart', targetVersion: '9.8.7', downloadURL: DOWNLOAD }) },
  { where: 'error, download by hand, version unknown', vm: vmOf({ present: true, updaterState: 'error', errorStage: 'restart', downloadURL: DOWNLOAD }) },
  { where: 'downloading 42%', vm: vmOf({ present: true, updaterState: 'downloading', pct: 42, targetVersion: '9.8.7' }) },
  { where: 'downloading, no percent', vm: vmOf({ present: true, updaterState: 'downloading' }) },
  { where: 'verifying', vm: vmOf({ present: true, updaterState: 'verifying' }) },
  { where: 'installing', vm: vmOf({ present: true, updaterState: 'installing' }) },
  { where: 'ready', vm: vmOf({ present: true, updaterState: 'ready', targetVersion: '9.8.7' }) },
  { where: 'cancelling', vm: vmOf({ present: true, updaterState: 'verifying', cancelling: true }) },
  { where: 'idle updater', vm: vmOf({ present: true, updaterState: 'idle' }) },
  // The package manager's name is data, so digits stand in for it here.
  { where: 'managed install', vm: vmOf({ managedBy: '42', targetVersion: '9.8.7', notice: { id: '6', actions: [LINK] } }) },
  { where: 'build from source', vm: vmOf({ currentVersion: '9.8.6-dev', targetVersion: '9.8.7', notice: { id: '7', html: '<p>9</p>', actions: [LINK] } }) },
];

/**
 * Every button state: the server notice alone, then each updater state.
 * @type {Array<{where: string, server: any, updater: any}>}
 */
const BUTTON_STATES = [
  { where: 'server notice', server: { updateAvailable: true, latestVersion: '9.8.7' }, updater: { present: false } },
  { where: 'available', server: {}, updater: { present: true, state: 'available', version: '9.8.7' } },
  { where: 'downloading', server: {}, updater: { present: true, state: 'downloading', written: 42, total: 100 } },
  { where: 'verifying', server: {}, updater: { present: true, state: 'verifying' } },
  { where: 'installing', server: {}, updater: { present: true, state: 'installing' } },
  { where: 'ready', server: {}, updater: { present: true, state: 'ready' } },
  { where: 'error, detail', server: {}, updater: { present: true, state: 'error', error: '42' } },
  { where: 'error, no detail', server: {}, updater: { present: true, state: 'error' } },
];

/**
 * A stand-in machine feed, up, saying build is installed in the machine
 * server's place ('' for none). Setting `installedBuild` and calling `push()`
 * plays the feed changing.
 * @param {string} [build]
 * @returns {any} The feed.
 */
function standInFeed(build = '') {
  /** @type {Set<() => void>} */
  const listeners = new Set();
  return {
    available: true,
    installedBuild: build,
    subscribe(/** @type {() => void} */ fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    push() { for (const fn of listeners) fn(); },
  };
}

/**
 * An <update-button> that draws only when told to: no seeding, no scheduled
 * frame, no proactive kick and no dialog to keep in step.
 * @param {any} [feed] - The machine feed it reads; one with nothing installed by default.
 * @returns {any} The connected button.
 */
function quietButton(feed = standInFeed()) {
  const el = /** @type {any} */ (document.createElement('update-button'));
  el._feed = feed;
  el._seedServer = async () => {};
  el._seedUpdater = async () => {};
  el._scheduleRender = () => {};
  el._dialog = () => null;
  el._autoKicked = true;
  document.body.appendChild(el);
  return el;
}

/**
 * Draw the button in one state.
 * @param {any} el - A {@link quietButton}.
 * @param {{server: any, updater: any}} state
 */
function drawButton(el, state) {
  el._server = state.server;
  el._updater = state.updater;
  el.render();
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>|void} fn
   */
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${name}: ${/** @type {any} */ (e)?.message || e}\n${/** @type {any} */ (e)?.stack || ''}`);
    }
  };

  await test('English wording is unchanged', () => {
    const btn = quietButton();
    const notice = /** @type {any} */ (document.createElement('update-notice'));
    document.body.appendChild(notice);
    try {
      drawButton(btn, { server: {}, updater: { present: true, state: 'ready' } });
      const label = btn.querySelector('.update-btn__label').textContent;
      assert(label === 'Update & restart...', `ready label: ${JSON.stringify(label)}`);
      drawButton(btn, { server: {}, updater: { present: true, state: 'error' } });
      const title = btn.querySelector('.update-btn').title;
      assert(title === 'Update failed — click for details', `error title: ${JSON.stringify(title)}`);
      drawButton(btn, { server: {}, updater: { present: true, state: 'error', error: 'disk full' } });
      assert(btn.querySelector('.update-btn').title === 'disk full', 'the updater\'s own error is shown as given');

      notice.open(vmOf({ present: true, updaterState: 'downloading', pct: 41.6 }));
      const progress = notice.querySelector('.update-notice__status-text').textContent;
      assert(progress === 'Downloading update… 42%', `progress: ${JSON.stringify(progress)}`);
      notice.close();
      notice.open(vmOf({ present: true, updaterState: 'available', appManagedServer: false, appVersion: 'v2.0.0', currentVersion: 'v1.0.0' }));
      const skew = notice.querySelector('.update-notice__skew').textContent;
      assert(skew === "You're connected to a Juggler server started outside the app (v1.0.0). "
        + "Updating the app won't update that server — restart it to update.", `skew: ${JSON.stringify(skew)}`);
      notice.close();
      notice.open(vmOf({ present: true, updaterState: 'ready' }));
      const restart = [...notice.querySelectorAll('.update-notice__footer > .btn')].map((b) => b.textContent);
      assert(JSON.stringify(restart) === JSON.stringify(['Later', 'Discard update', 'Update & restart']), `ready buttons: ${JSON.stringify(restart)}`);
      notice.close();
      notice.open(vmOf({ notice: { id: 'm', title: 'Juggler 2 is here', actions: [{ label: 'Get it', url: 'https://juggler.studio/' }] } }));
      assert(notice.querySelector('.update-notice__title').textContent === 'Juggler 2 is here', 'the manifest title is drawn as given');
      const labels = [...notice.querySelectorAll('.update-notice__footer > .btn')].map((b) => b.textContent);
      assert(labels.includes('Get it'), `the manifest's action label is drawn as given: ${JSON.stringify(labels)}`);
    } finally {
      notice.close();
      notice.remove();
      btn.remove();
    }
  });

  // The way out when the updater itself is what broke: whatever went wrong while
  // updating, the failure leads with downloading the release by hand (a check
  // that never reached the server updated nothing), and an app that finds,
  // on launch, that its last update never finished has the dialog opened on it.
  await test('a failed update leads with the manual download', () => {
    const btn = quietButton();
    const notice = /** @type {any} */ (document.createElement('update-notice'));
    document.body.appendChild(notice);
    try {
      for (const errorStage of ['restart', 'download', null]) {
        notice.open(vmOf({ present: true, updaterState: 'error', errorStage, error: 'x', targetVersion: '9.8.7', downloadURL: DOWNLOAD }));
        const buttons = [...notice.querySelectorAll('.update-notice__footer > .btn')];
        const labels = buttons.map((b) => b.textContent);
        assert(JSON.stringify(labels) === JSON.stringify(['Later', 'Retry', 'Download Juggler 9.8.7']),
          `error ${errorStage} buttons: ${JSON.stringify(labels)}`);
        assert(buttons[2].classList.contains('btn-primary') && !buttons[1].classList.contains('btn-primary'),
          `the download, not Retry, is the primary action (error ${errorStage})`);
        notice.close();
      }

      // A check that couldn't reach the update server updated nothing, and a
      // download from the same network fares no better: Retry leads, with the
      // manifest's own links beside it, as without an updater link.
      notice.open(vmOf({ present: true, updaterState: 'error', errorStage: 'check', error: 'x', targetVersion: '9.8.7', downloadURL: DOWNLOAD, notice: { id: '5', actions: [LINK] } }));
      const checkButtons = [...notice.querySelectorAll('.update-notice__footer > .btn')];
      const checkLabels = checkButtons.map((b) => b.textContent);
      assert(JSON.stringify(checkLabels) === JSON.stringify(['Later', 'Open', 'Retry']) && checkButtons[2].classList.contains('btn-primary'),
        `error check buttons: ${JSON.stringify(checkLabels)}`);
      notice.close();

      // The model carries the app's download link through.
      btn._server = {};
      btn._updater = { present: true, state: 'error', errorStage: 'restart', version: '9.8.7', downloadURL: DOWNLOAD };
      assert(btn._viewModel().downloadURL === DOWNLOAD, `downloadURL reaches the model: ${JSON.stringify(btn._viewModel().downloadURL)}`);

      // A snapshot the app marks openDialog opens the dialog on arrival; others don't.
      /** @type {any[]} */
      const opened = [];
      btn._dialog = () => ({ isOpen: () => false, open: (/** @type {any} */ vm) => opened.push(vm), refresh: () => {} });
      btn._takeUpdater({ present: true, state: 'error', errorStage: 'restart', version: '9.8.7', downloadURL: DOWNLOAD });
      assert(opened.length === 0, 'an ordinary error snapshot opened the dialog');
      btn._takeUpdater({ present: true, state: 'error', errorStage: 'restart', version: '9.8.7', downloadURL: DOWNLOAD, openDialog: true });
      assert(opened.length === 1 && opened[0].downloadURL === DOWNLOAD, `openDialog opened it with the link: ${JSON.stringify(opened)}`);
    } finally {
      notice.close();
      notice.remove();
      btn.remove();
    }
  });

  // An update under way can be stopped, and one downloaded can be thrown away;
  // a cancel finishing a step it can't interrupt says so, and once it has
  // landed the release is simply on offer again.
  await test('an update can be cancelled, and the dialog follows the cancel', async () => {
    const notice = /** @type {any} */ (document.createElement('update-notice'));
    document.body.appendChild(notice);
    const labels = () => [...notice.querySelectorAll('.update-notice__footer > .btn')]
      .map((b) => `${b.textContent}${/** @type {HTMLButtonElement} */ (b).disabled ? ' (disabled)' : ''}`);
    try {
      for (const updaterState of ['downloading', 'verifying', 'installing']) {
        notice.open(vmOf({ present: true, updaterState }));
        assert(JSON.stringify(labels()) === JSON.stringify(['Later', 'Cancel update', 'Updating… (disabled)']),
          `${updaterState} buttons: ${JSON.stringify(labels())}`);
        notice.close();
      }

      // A click that hasn't reached the app yet has nothing to cancel.
      notice.open(vmOf({ present: true, updaterState: 'available' }));
      notice._doInstall();
      assert(!labels().includes('Cancel update'), `the optimistic in-flight shape offers a cancel: ${JSON.stringify(labels())}`);
      notice.refresh(vmOf({ present: true, updaterState: 'downloading' }));
      assert(labels().includes('Cancel update'), `the real download offers no cancel: ${JSON.stringify(labels())}`);

      notice.refresh(vmOf({ present: true, updaterState: 'verifying', cancelling: true }));
      assert(JSON.stringify(labels()) === JSON.stringify(['Later', 'Cancelling… (disabled)']),
        `cancelling buttons: ${JSON.stringify(labels())}`);

      // There is no native host here, so the cancel lands at once; the app's
      // next snapshot offers the release again.
      await notice._doCancel();
      notice.refresh(vmOf({ present: true, updaterState: 'available' }));
      assert(JSON.stringify(labels()) === JSON.stringify(['Later', 'Update now']),
        `after the cancel: ${JSON.stringify(labels())}`);
    } finally {
      notice.close();
      notice.remove();
    }
  });

  await test('a managed install points at its package manager and offers no install', () => {
    const btn = quietButton();
    const notice = /** @type {any} */ (document.createElement('update-notice'));
    document.body.appendChild(notice);
    try {
      // Even with an updater that thinks it could install, the server's word wins.
      btn._updater = { present: true, state: 'available', version: '9.8.7' };
      btn._server = { updateAvailable: true, latestVersion: '9.8.7', managedBy: 'Nix' };
      const vm = btn._viewModel();
      assert(vm.managedBy === 'Nix', `managedBy reaches the model: ${JSON.stringify(vm.managedBy)}`);
      assert(vm.present === false && vm.updaterState === null, `the updater is set aside: ${JSON.stringify(vm)}`);
      btn.render();
      assert(!btn.hidden, 'the button still says an update exists');

      notice.open(vmOf({
        managedBy: 'Nix',
        targetVersion: '9.8.7',
        notice: { id: 'm', severity: 'required', html: '<p><a href="https://x/">Download</a></p>', actions: [LINK] },
      }));
      const managed = notice.querySelector('.update-notice__managed');
      assert(managed && managed.textContent === 'Juggler is updated through Nix. Update it there to get this version.',
        `managed line: ${JSON.stringify(managed && managed.textContent)}`);
      assert(!notice.querySelector('.update-notice__body a'), 'the manifest\'s own download prose is not shown');
      const labels = [...notice.querySelectorAll('.update-notice__footer > .btn')].map((b) => b.textContent);
      assert(JSON.stringify(labels) === JSON.stringify(['OK']), `managed buttons: ${JSON.stringify(labels)}`);
    } finally {
      notice.close();
      notice.remove();
      btn.remove();
    }
  });

  // A window the app offers no relaunch — a remote one, which its control
  // endpoint refuses — offers the machine server's, once another build is
  // installed in that server's place, and relaunches it rather than the app.
  // The app's own offer, where there is one, comes first.
  await test('a window with no app offer offers the machine server\'s relaunch', async () => {
    const feed = standInFeed();
    const btn = quietButton(feed);
    /** @type {string[]} */
    const asked = [];
    btn._relaunchMachine = async () => { asked.push('machine'); return true; };
    try {
      drawButton(btn, { server: {}, updater: { present: false } });
      assert(btn.hidden, 'the button shows with nothing installed');

      feed.installedBuild = '9.8.7-dev (built 2026-12-19 10:00:00)';
      feed.push();
      btn.render();
      assert(!btn.hidden && btn.querySelector('.update-btn__label').textContent === 'Relaunch',
        `the server's installed build offers no relaunch: ${btn.hidden} ${btn.querySelector('.update-btn__label').textContent}`);
      assert(btn.querySelector('.update-btn').title === 'Juggler 9.8.7-dev (built 2026-12-19 10:00:00) is installed. Relaunch to use it.',
        `title: ${JSON.stringify(btn.querySelector('.update-btn').title)}`);
      btn.querySelector('.update-btn').click();
      await Promise.resolve();
      assert(JSON.stringify(asked) === '["machine"]', `the click relaunched: ${JSON.stringify(asked)}`);

      // While it relaunches, a second click asks nothing; once the feed says
      // the server runs the installed build, the button is idle again.
      btn.querySelector('.update-btn').click();
      await Promise.resolve();
      assert(asked.length === 1, `a second click asked again: ${JSON.stringify(asked)}`);
      feed.installedBuild = '';
      feed.push();
      btn.render();
      assert(btn.hidden && !btn._relaunching, 'the relaunched server left the button offering');

      // A feed that is down offers nothing, whatever it last said.
      feed.installedBuild = '9.8.7';
      feed.available = false;
      btn.render();
      assert(btn.hidden, 'a feed that is down offered a relaunch');

      // With the app's offer too, the click is the app's: there is no native
      // host here, so it comes to nothing, but it never reaches the server.
      feed.available = true;
      btn._relaunch = { app: true, server: true, version: '9.8.7' };
      btn.render();
      btn.querySelector('.update-btn').click();
      await Promise.resolve();
      await Promise.resolve();
      assert(asked.length === 1, `the app's offer relaunched the server: ${JSON.stringify(asked)}`);
    } finally {
      btn.remove();
    }
  });

  await test('en-XA: everything the button and dialog say is translated', async () => {
    /** @type {string[]} */
    const shown = [];
    const btn = quietButton();
    const notice = /** @type {any} */ (document.createElement('update-notice'));
    document.body.appendChild(notice);
    try {
      await underPseudoLocale('test-update-ui', () => {
        // A fresh button draws its template under the locale too.
        btn.remove();
        document.body.appendChild(btn);
        for (const state of BUTTON_STATES) {
          drawButton(btn, state);
          // The percentage stands alone in its own span: a number, not a message.
          // The updater's own error, as the title, is its text, not ours.
          const title = btn.querySelector('.update-btn').title;
          if (state.updater.error) assert(title === state.updater.error, `the updater's error is the title: ${JSON.stringify(title)}`);
          shown.push(...shownStrings(btn, '.update-btn__pct')
            .filter((s) => !state.updater.error || s !== state.updater.error)
            .map((s) => `button ${state.where}: ${s}`));
        }
        for (const { where, vm, skip } of NOTICE_STATES) {
          notice.open(vm);
          const strings = shownStrings(notice, skip);
          assert(strings.length >= 2, `the dialog drew its text (${where}), got ${JSON.stringify(strings)}`);
          shown.push(...strings.map((s) => `dialog ${where}: ${s}`));
          notice.close();
        }
      });
    } finally {
      notice.close();
      notice.remove();
      btn.remove();
    }
    const raw = shown.filter((s) => !isPseudoLocalized(s.slice(s.indexOf(': ') + 2)));
    assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
  });

  return { passed, failed, errors };
}
