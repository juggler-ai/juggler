//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The pairing password's SPAKE2+ prover (web/machine/spake2plus.js): RFC 9383's
 * P-256 / SHA-256 vector step by step; Go's derivation and a whole exchange
 * from the fixture TestSpake2PlusInteropFixture writes
 * (cmd/juggler/remoteauth/spake2plus_test.go), so the browser and the server
 * provably agree byte for byte; a round trip against a verifier built here;
 * and refusal of shares that are not points of the group. Notes how long
 * PBKDF2 takes at 100,000 iterations, without asserting on it.
 * @module unit-tests/spake2plus-test
 */

import { assert } from '../utilities/test-helpers.js';
import {
  passwordContext, passwordScalars, newPasswordProver, base64ToBytes, bytesToBase64,
  __newPasswordProverForTests, __passwordStepsForTests,
} from '../../machine/spake2plus.js';
import { P256Point } from '../../js/vendor/noble/noble.mjs';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 * @property {string[]} notes Measurements, shown whether or not the suite passed.
 */

/** RFC 9383 Appendix C, P256-SHA256-HKDF-SHA256-HMAC-SHA256, hex as printed. */
const RFC = {
  context: 'SPAKE2+-P256-SHA256-HKDF-SHA256-HMAC-SHA256 Test Vectors',
  idProver: 'client',
  idVerifier: 'server',
  w0: 'bb8e1bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3',
  w1: '7e945f34d78785b8a3ef44d0df5a1a97d6b3b460409a345ca7830387a74b1dba',
  x: 'd1232c8e8693d02368976c174e2088851b8365d0d79a9eee709c6a05a2fad539',
  shareP: '04ef3bd051bf78a2234ec0df197f7828060fe9856503579bb1733009042c15c0c1'
    + 'de127727f418b5966afadfdd95a6e4591d171056b333dab97a79c7193e341727',
  shareV: '04c0f65da0d11927bdf5d560c69e1d7d939a05b0e88291887d679fcadea75810fb'
    + '5cc1ca7494db39e82ff2f50665255d76173e09986ab46742c798a9a68437b048',
  Z: '04bbfce7dd7f277819c8da21544afb7964705569bdf12fb92aa388059408d50091'
    + 'a0c5f1d3127f56813b5337f9e4e67e2ca633117a4fbd559946ab474356c41839',
  V: '0458bf27c6bca011c9ce1930e8984a797a3419797b936629a5a937cf2f11c8b951'
    + '4b82b993da8a46e664f23db7c01edc87faa530db01c2ee405230b18997f16b68',
  TT: '38000000000000005350414b45322b2d503235362d5348413235362d484b4'
    + '4462d5348413235362d484d41432d534841323536205465737420566563746f72730'
    + '600000000000000636c69656e7406000000000000007365727665724100000000000'
    + '00004886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12'
    + 'f5ff355163e43ce224e0b0e65ff02ac8e5c7be09419c785e0ca547d55a12e2d20410'
    + '000000000000004d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f9'
    + '8baa1292b4907d60aa6bfade45008a636337f5168c64d9bd36034808cd564490b1e6'
    + '56edbe7410000000000000004ef3bd051bf78a2234ec0df197f7828060fe98565035'
    + '79bb1733009042c15c0c1de127727f418b5966afadfdd95a6e4591d171056b333dab'
    + '97a79c7193e341727410000000000000004c0f65da0d11927bdf5d560c69e1d7d939'
    + 'a05b0e88291887d679fcadea75810fb5cc1ca7494db39e82ff2f50665255d76173e0'
    + '9986ab46742c798a9a68437b048410000000000000004bbfce7dd7f277819c8da215'
    + '44afb7964705569bdf12fb92aa388059408d50091a0c5f1d3127f56813b5337f9e4e'
    + '67e2ca633117a4fbd559946ab474356c4183941000000000000000458bf27c6bca01'
    + '1c9ce1930e8984a797a3419797b936629a5a937cf2f11c8b9514b82b993da8a46e66'
    + '4f23db7c01edc87faa530db01c2ee405230b18997f16b682000000000000000bb8e1'
    + 'bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3',
  kMain: '4c59e1ccf2cfb961aa31bd9434478a1089b56cd11542f53d3576fb6c2a438a29',
  kConfirmP: '871ae3f7b78445e34438fb284504240239031c39d80ac23eb5ab9be5ad6db58a',
  kConfirmV: 'ccd53c7c1fa37b64a462b40db8be101cedcf838950162902054e644b400f1680',
  confirmP: '926cc713504b9b4d76c9162ded04b5493e89109f6d89462cd33adc46fda27527',
  confirmV: '9747bcc4f8fe9f63defee53ac9b07876d907d55047e6ff2def2e7529089d3e68',
  kShared: '0c5f8ccd1413423a54f6c1fb26ff01534a87f893779c6e68666d772bfd91f3e7',
};

/**
 * @param {string} hex
 * @returns {Uint8Array} The bytes.
 */
function unhex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string} Lower-case hex.
 */
function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {string} name
 * @param {Uint8Array} got
 * @param {string} wantHex
 */
function assertHex(name, got, wantHex) {
  const gotHex = toHex(got);
  assert(gotHex === wantHex, `${name} = ${gotHex}, want ${wantHex}`);
}

/**
 * @param {() => unknown} fn
 * @returns {any} What fn threw, or null when it returned.
 */
function thrown(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

/**
 * @param {unknown} e - What finish threw.
 * @returns {boolean} Whether it is finish's wrong-password error.
 */
function isWrongPassword(e) {
  return e instanceof Error && /** @type {{wrongPassword?: boolean}} */ (e).wrongPassword === true;
}

/**
 * The fixture TestSpake2PlusInteropFixture writes, []byte fields decoded.
 * @typedef {object} Interop
 * @property {string} password - The password, as typed.
 * @property {Uint8Array} salt - PBKDF2 salt.
 * @property {number} iterations - PBKDF2 iterations.
 * @property {Uint8Array} w0 - Go's w0.
 * @property {Uint8Array} w1 - Go's w1.
 * @property {Uint8Array} L - Go's registration record, w1·G.
 * @property {string} machineId - The machine id the context names.
 * @property {Uint8Array} context - Go's PasswordContext(machineId).
 * @property {Uint8Array} x - The prover's fixed scalar.
 * @property {Uint8Array} y - The verifier's fixed scalar.
 * @property {Uint8Array} shareP - X, from x.
 * @property {Uint8Array} shareV - Y, from Go's verifier with y.
 * @property {Uint8Array} confirmV - Go's verifier's confirmation.
 * @property {Uint8Array} confirmP - The confirmation Go's verifier expects.
 * @property {Record<string, string>} raw - The fixture as read, base64 unchanged.
 */

/** @returns {Promise<Interop>} The fixture. */
async function loadInterop() {
  const res = await fetch(new URL('../fixtures/spake2plus-interop.json', import.meta.url));
  assert(res.ok, `failed to fetch spake2plus-interop.json: HTTP ${res.status}`);
  const raw = /** @type {Record<string, any>} */ (await res.json());
  /** @type {Record<string, any>} */
  const out = { raw, password: raw.password, iterations: raw.iterations, machineId: raw.machineId };
  for (const k of ['salt', 'w0', 'w1', 'L', 'context', 'x', 'y', 'shareP', 'shareV', 'confirmV', 'confirmP']) {
    out[k] = base64ToBytes(raw[k]);
  }
  return /** @type {Interop} */ (out);
}

/**
 * The verifier's side, as RFC 9383 Appendix A.2 has it, for a round trip with
 * a random x: built here from the module's own steps, so it checks the
 * prover's protocol rather than repeating it.
 * @param {Uint8Array} context
 * @param {Uint8Array} w0
 * @param {Uint8Array} L
 * @param {Uint8Array} shareP
 * @returns {{shareV: Uint8Array, confirmV: Uint8Array, confirmP: Uint8Array}} Its reply, and the confirmP it expects.
 */
export function respond(context, w0, L, shareP) {
  const steps = __passwordStepsForTests;
  const n = P256Point.Fn.ORDER;
  const big = (/** @type {Uint8Array} */ b) => BigInt(`0x${toHex(b) || '0'}`);
  const y = 1n + (big(globalThis.crypto.getRandomValues(new Uint8Array(40))) % (n - 1n));
  const w0n = big(w0);
  const Y = P256Point.BASE.multiply(y).add(steps.N.multiply(w0n));
  const shareV = Y.toBytes(false);
  const Z = P256Point.fromBytes(shareP).subtract(steps.M.multiply(w0n)).multiply(y).toBytes(false);
  const V = P256Point.fromBytes(L).multiply(y).toBytes(false);
  const keys = steps.keySchedule(steps.transcript(context, new Uint8Array(), new Uint8Array(), shareP, shareV, Z, V, w0));
  return { shareV, confirmV: steps.mac(keys.confirmV, shareP), confirmP: steps.mac(keys.confirmP, shareV) };
}

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const notes = [];

  /**
   * @param {string} label
   * @param {() => Promise<void>|void} fn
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

  const enc = new TextEncoder();

  await run('RFC 9383 P-256 vector, step by step', () => {
    const context = enc.encode(RFC.context);
    const idP = enc.encode(RFC.idProver);
    const idV = enc.encode(RFC.idVerifier);
    const w0 = unhex(RFC.w0);
    const w1 = unhex(RFC.w1);
    const prover = __newPasswordProverForTests(context, idP, idV, w0, w1, unhex(RFC.x));
    assertHex('shareP', prover.shareP, RFC.shareP);

    const steps = __passwordStepsForTests;
    const { Z, V } = steps.proverShared(w0, w1, unhex(RFC.x), unhex(RFC.shareV));
    assertHex('Z', Z, RFC.Z);
    assertHex('V', V, RFC.V);
    const tt = steps.transcript(context, idP, idV, unhex(RFC.shareP), unhex(RFC.shareV), Z, V, w0);
    assertHex('TT', tt, RFC.TT);
    const keys = steps.keySchedule(tt);
    assertHex('K_main', keys.main, RFC.kMain);
    assertHex('K_confirmP', keys.confirmP, RFC.kConfirmP);
    assertHex('K_confirmV', keys.confirmV, RFC.kConfirmV);
    assertHex('K_shared', keys.shared, RFC.kShared);

    assertHex('confirmP', prover.finish(unhex(RFC.shareV), unhex(RFC.confirmV)), RFC.confirmP);
  });

  await run('a confirmV that does not match is a wrong password', () => {
    const prover = __newPasswordProverForTests(enc.encode(RFC.context), enc.encode(RFC.idProver),
      enc.encode(RFC.idVerifier), unhex(RFC.w0), unhex(RFC.w1), unhex(RFC.x));
    const confirmV = unhex(RFC.confirmV);
    confirmV[31] = (confirmV[31] ?? 0) ^ 1;
    const e = thrown(() => prover.finish(unhex(RFC.shareV), confirmV));
    assert(isWrongPassword(e), `finish threw ${e}, want a wrongPassword error`);
  });

  /** @type {Interop|null} */
  let interop = null;
  await run('the fixture loads', async () => { interop = await loadInterop(); });
  const fx = /** @type {Interop} */ (/** @type {unknown} */ (interop));

  if (fx) {
    await run('PBKDF2 scalars match Go\'s', async () => {
      const { w0, w1 } = await passwordScalars(fx.password, fx.salt, fx.iterations);
      assert(bytesToBase64(w0) === fx.raw.w0, `w0 = ${bytesToBase64(w0)}, Go has ${fx.raw.w0}`);
      assert(bytesToBase64(w1) === fx.raw.w1, `w1 = ${bytesToBase64(w1)}, Go has ${fx.raw.w1}`);
    });

    await run('the context matches Go\'s', () => {
      assert(toHex(passwordContext(fx.machineId)) === toHex(fx.context),
        `passwordContext = ${toHex(passwordContext(fx.machineId))}, Go has ${toHex(fx.context)}`);
    });

    await run('a whole exchange matches Go\'s verifier byte for byte', () => {
      const prover = __newPasswordProverForTests(fx.context, new Uint8Array(), new Uint8Array(), fx.w0, fx.w1, fx.x);
      assert(bytesToBase64(prover.shareP) === fx.raw.shareP, `shareP = ${bytesToBase64(prover.shareP)}, Go has ${fx.raw.shareP}`);
      const confirmP = prover.finish(fx.shareV, fx.confirmV);
      assert(bytesToBase64(confirmP) === fx.raw.confirmP, `confirmP = ${bytesToBase64(confirmP)}, Go has ${fx.raw.confirmP}`);
    });

    await run('round trip: the right password confirms both ways, a wrong one does not', async () => {
      const prover = newPasswordProver(fx.context, fx.w0, fx.w1);
      assert(prover.shareP.length === 65, `shareP is ${prover.shareP.length} bytes`);
      const reply = respond(fx.context, fx.w0, fx.L, prover.shareP);
      const confirmP = prover.finish(reply.shareV, reply.confirmV);
      assert(toHex(confirmP) === toHex(reply.confirmP), 'the verifier would refuse the prover\'s confirmP');

      const wrong = await passwordScalars(`${fx.password}!`, fx.salt, fx.iterations);
      const guesser = newPasswordProver(fx.context, wrong.w0, wrong.w1);
      const refused = respond(fx.context, fx.w0, fx.L, guesser.shareP);
      const e = thrown(() => guesser.finish(refused.shareV, refused.confirmV));
      assert(isWrongPassword(e), `wrong password: finish threw ${e}`);
    });

    await run('a shareV that is not a point of the group is refused, not taken for a wrong password', () => {
      const good = unhex(RFC.shareV);
      const offCurve = good.slice();
      offCurve[64] = (offCurve[64] ?? 0) ^ 1;
      /** @type {Record<string, Uint8Array>} */
      const bad = {
        empty: new Uint8Array(),
        identity: new Uint8Array([0]),
        compressed: new Uint8Array([2 | ((good[64] ?? 0) & 1), ...good.subarray(1, 33)]),
        'off curve': offCurve,
        truncated: good.subarray(0, 64),
        'too long': new Uint8Array([...good, 0]),
      };
      for (const [name, shareV] of Object.entries(bad)) {
        const prover = newPasswordProver(fx.context, fx.w0, fx.w1);
        const e = thrown(() => prover.finish(shareV, new Uint8Array(32)));
        assert(e instanceof Error && !isWrongPassword(e), `${name}: finish threw ${e}`);
      }
    });
  }

  await run('an accented password is the same typed composed or decomposed (NFC, as Go)', async () => {
    const salt = new TextEncoder().encode('0123456789abcdef');
    const composed = await passwordScalars('caf\u00e9 cr\u00e8me', salt, 10);
    const decomposed = await passwordScalars('cafe\u0301 cre\u0300me', salt, 10);
    assert(toHex(composed.w0) === toHex(decomposed.w0) && toHex(composed.w1) === toHex(decomposed.w1),
      'the decomposed form derived other scalars');
  });

  await run('base64 round-trips every length mod 3, as Go\'s standard encoding', () => {
    for (const [bytes, want] of /** @type {[number[], string][]} */ ([
      [[], ''], [[0xff], '/w=='], [[0xff, 0xfe], '//4='], [[0xfb, 0xff, 0xbf], '+/+/'], [[1, 2, 3, 4], 'AQIDBA=='],
    ])) {
      const got = bytesToBase64(new Uint8Array(bytes));
      assert(got === want, `bytesToBase64(${bytes}) = ${got}, want ${want}`);
      assert(toHex(base64ToBytes(want)) === toHex(new Uint8Array(bytes)), `base64ToBytes(${want})`);
    }
    const big = Uint8Array.from({ length: 100000 }, (_, i) => (i * 167 + (i >> 8)) & 0xff);
    assert(toHex(base64ToBytes(bytesToBase64(big))) === toHex(big), 'a 100 KB round trip differs');
  });

  await run('passwordScalars at 100,000 iterations (measured, not asserted)', async () => {
    const start = performance.now();
    await passwordScalars('correct horse battery staple', enc.encode('0123456789abcdef'), 100000);
    notes.push(`spake2plus: passwordScalars at 100000 PBKDF2-SHA256 iterations took ${Math.round(performance.now() - start)} ms`);
  });

  return { passed, failed, errors, notes };
}
