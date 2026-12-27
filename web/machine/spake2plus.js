//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The browser's side of pairing by password: the Prover of SPAKE2+ (RFC 9383,
 * ciphersuite P256-SHA256-HKDF-SHA256-HMAC-SHA256), the twin of the server's
 * Verifier in cmd/juggler/remoteauth/spake2plus.go — see the comment there for
 * the scheme. The device shows it knows the password without sending it, or
 * anything a listener or a fake machine could test guesses against offline.
 *
 * Everything is computed in JavaScript (the vendored `@noble/curves` and
 * `@noble/hashes`), not by `crypto.subtle`: a pairing page reached over plain
 * HTTP on the LAN is not a secure context, and has no `crypto.subtle` at all.
 * `crypto.getRandomValues` is there in any context.
 *
 * w0 and w1 come from PBKDF2-HMAC-SHA256 over the machine's salt and iteration
 * count; idProver and idVerifier are empty, and the Context names the machine
 * (passwordContext). unit:spake2plus checks this module against the RFC's
 * vectors and against the Go side byte for byte.
 * @module machine/spake2plus
 */

import { P256Point, sha256, hmac, hkdf, pbkdf2Async } from '../js/vendor/noble/noble.mjs';

/** @typedef {InstanceType<typeof P256Point>} Point */

/**
 * The client's side of one exchange, after it has made shareP.
 * @typedef {object} PasswordProver
 * @property {Uint8Array} shareP - X = x·G + w0·M, 65 bytes of uncompressed SEC1, for the server.
 * @property {(shareV: Uint8Array, confirmV: Uint8Array) => Uint8Array} finish - Takes the server's
 *   shareV and confirmV and returns confirmP for it. Throws when shareV is not a point of the
 *   group or confirmV is malformed; throws an Error with `wrongPassword: true` when confirmV does
 *   not match, which with a well-formed exchange means the password was wrong.
 */

/**
 * The key schedule of one transcript (RFC 9383 §3.4).
 * @typedef {object} PasswordKeys
 * @property {Uint8Array} main - K_main = SHA-256(TT).
 * @property {Uint8Array} confirmP - K_confirmP.
 * @property {Uint8Array} confirmV - K_confirmV.
 * @property {Uint8Array} shared - K_shared.
 */

/** What every Context begins with, so the exchange can be for nothing else. */
const CONTEXT_PREFIX = 'juggler pairing password v1\n';

/** PBKDF2 bytes per scalar: n's 32 plus 8, so reducing mod n leaves a bias under 2^-64. */
const SCALAR_SOURCE_BYTES = 40;

/** Yield to the page at least this often (ms) while PBKDF2 runs. */
const PBKDF2_TICK_MS = 10;

const ORDER = P256Point.Fn.ORDER;
const EMPTY = new Uint8Array(0);
const utf8 = new TextEncoder();

/** RFC 9383 §4's M and N for P-256: points no one knows the discrete logs of. */
const M = P256Point.fromHex('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f');
const N = P256Point.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49');

/**
 * The most PBKDF2 iterations the page derives with: the count is the
 * machine's, so without a limit a broken or hostile one could keep the page
 * hashing for as long as it liked. remoteauth.PasswordIterationsLimit is the
 * same.
 */
const PASSWORD_ITERATIONS_LIMIT = 1_000_000;

/**
 * The SPAKE2+ Context for pairing with a machine.
 * @param {string} machineId - The machine's id.
 * @returns {Uint8Array} "juggler pairing password v1\n" + machineId, UTF-8.
 */
export function passwordContext(machineId) {
  return utf8.encode(CONTEXT_PREFIX + machineId);
}

/**
 * The prover's secrets from the password: w0s||w1s = PBKDF2-HMAC-SHA256(password,
 * salt, iterations, 80 bytes), 40 bytes each; w0 = w0s mod n, w1 = w1s mod n.
 * Runs in slices, yielding to the page between them. The password is used as
 * the UTF-8 bytes of its NFC form, as the server does.
 * @param {string} password - As typed.
 * @param {Uint8Array} salt - The machine's salt.
 * @param {number} iterations - The machine's iteration count, 1 to
 *   PASSWORD_ITERATIONS_LIMIT.
 * @returns {Promise<{w0: Uint8Array, w1: Uint8Array}>} Each 32 bytes big-endian.
 */
export async function passwordScalars(password, salt, iterations) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PASSWORD_ITERATIONS_LIMIT) {
    throw new Error(`PBKDF2 iterations ${iterations}, need a whole number from 1 to ${PASSWORD_ITERATIONS_LIMIT}`);
  }
  // NFC, so a letter typed composed on one keyboard and decomposed on another
  // is the same password.
  const out = await pbkdf2Async(sha256, password.normalize('NFC'), salt,
    { c: iterations, dkLen: 2 * SCALAR_SOURCE_BYTES, asyncTick: PBKDF2_TICK_MS });
  return {
    w0: scalarToBytes(bytesToBigInt(out.subarray(0, SCALAR_SOURCE_BYTES)) % ORDER),
    w1: scalarToBytes(bytesToBigInt(out.subarray(SCALAR_SOURCE_BYTES)) % ORDER),
  };
}

/**
 * Start the client side of an exchange with a fresh random x.
 * @param {Uint8Array} context - passwordContext(machineId).
 * @param {Uint8Array} w0 - From passwordScalars.
 * @param {Uint8Array} w1 - From passwordScalars.
 * @returns {PasswordProver} shareP to send, and finish for the reply.
 */
export function newPasswordProver(context, w0, w1) {
  return makeProver(context, EMPTY, EMPTY, w0, w1, randomScalar());
}

/**
 * newPasswordProver with the identities and x given, for the RFC's vectors.
 * @param {Uint8Array} context
 * @param {Uint8Array} idProver
 * @param {Uint8Array} idVerifier
 * @param {Uint8Array} w0
 * @param {Uint8Array} w1
 * @param {Uint8Array} x - 32 bytes big-endian.
 * @returns {PasswordProver} As newPasswordProver.
 */
export function __newPasswordProverForTests(context, idProver, idVerifier, w0, w1, x) {
  return makeProver(context, idProver, idVerifier, w0, w1, readScalar('x', x));
}

/**
 * @param {Uint8Array} context
 * @param {Uint8Array} idProver
 * @param {Uint8Array} idVerifier
 * @param {Uint8Array} w0
 * @param {Uint8Array} w1
 * @param {bigint} x
 * @returns {PasswordProver} The prover.
 */
function makeProver(context, idProver, idVerifier, w0, w1, x) {
  const w0n = readScalar('w0', w0);
  readScalar('w1', w1);
  const shareP = encodePoint('shareP', P256Point.BASE.multiply(x).add(times(M, w0n)));
  return {
    shareP,
    finish(shareV, confirmV) {
      if (confirmV.length !== sha256.outputLen) {
        throw new Error(`confirmV is ${confirmV.length} bytes, want ${sha256.outputLen}`);
      }
      const { Z, V } = proverShared(w0, w1, x, shareV);
      const keys = keySchedule(transcript(context, idProver, idVerifier, shareP, shareV, Z, V, w0));
      if (!equalBytes(mac(keys.confirmV, shareP), confirmV)) {
        throw Object.assign(new Error('the server did not confirm the password'), { wrongPassword: true });
      }
      return mac(keys.confirmP, shareV);
    },
  };
}

/**
 * The prover's Z = x·(Y - w0·N) and V = w1·(Y - w0·N), each 65 bytes. The
 * cofactor h is 1.
 * @param {Uint8Array} w0
 * @param {Uint8Array} w1
 * @param {bigint|Uint8Array} x
 * @param {Uint8Array} shareV - Y, as the server sent it.
 * @returns {{Z: Uint8Array, V: Uint8Array}} The shared points.
 */
function proverShared(w0, w1, x, shareV) {
  const yG = decodePoint('shareV', shareV).subtract(times(N, readScalar('w0', w0)));
  const xn = typeof x === 'bigint' ? x : readScalar('x', x);
  return {
    Z: encodePoint('Z', times(yG, xn)),
    V: encodePoint('V', times(yG, readScalar('w1', w1))),
  };
}

/**
 * TT (RFC 9383 §3.3): each field preceded by its length as 8 bytes
 * little-endian, M and N uncompressed.
 * @param {Uint8Array} context
 * @param {Uint8Array} idProver
 * @param {Uint8Array} idVerifier
 * @param {Uint8Array} shareP
 * @param {Uint8Array} shareV
 * @param {Uint8Array} Z
 * @param {Uint8Array} V
 * @param {Uint8Array} w0
 * @returns {Uint8Array} The transcript.
 */
function transcript(context, idProver, idVerifier, shareP, shareV, Z, V, w0) {
  const fields = [context, idProver, idVerifier, M.toBytes(false), N.toBytes(false), shareP, shareV, Z, V, w0];
  const tt = new Uint8Array(fields.reduce((sum, f) => sum + 8 + f.length, 0));
  const view = new DataView(tt.buffer);
  let at = 0;
  for (const f of fields) {
    view.setBigUint64(at, BigInt(f.length), true);
    tt.set(f, at + 8);
    at += 8 + f.length;
  }
  return tt;
}

/**
 * K_main = SHA-256(TT); K_confirmP || K_confirmV = HKDF(nil, K_main,
 * "ConfirmationKeys"), 32 bytes each; K_shared = HKDF(nil, K_main, "SharedKey").
 * @param {Uint8Array} tt
 * @returns {PasswordKeys} The keys.
 */
function keySchedule(tt) {
  const main = sha256(tt);
  const confirm = hkdf(sha256, main, undefined, utf8.encode('ConfirmationKeys'), 2 * sha256.outputLen);
  return {
    main,
    confirmP: confirm.slice(0, sha256.outputLen),
    confirmV: confirm.slice(sha256.outputLen),
    shared: hkdf(sha256, main, undefined, utf8.encode('SharedKey'), sha256.outputLen),
  };
}

/**
 * @param {Uint8Array} key
 * @param {Uint8Array} msg
 * @returns {Uint8Array} HMAC-SHA256(key, msg).
 */
function mac(key, msg) {
  return hmac(sha256, key, msg);
}

/** The module's own steps and constants, for the RFC's vectors and a verifier built in the test. */
export const __passwordStepsForTests = { M, N, proverShared, transcript, keySchedule, mac };

/**
 * Read a point the server sent: exactly 65 bytes of uncompressed SEC1, on the
 * curve, and not the identity. P-256's cofactor is 1, so a point on the curve
 * is in the prime-order group.
 * @param {string} name - For the error.
 * @param {Uint8Array} bytes
 * @returns {Point} The point.
 */
function decodePoint(name, bytes) {
  if (bytes.length !== 65 || bytes[0] !== 4) {
    throw new Error(`${name} is not an uncompressed P-256 point (${bytes.length} bytes)`);
  }
  let point;
  try {
    point = P256Point.fromBytes(bytes);
  } catch (e) {
    throw new Error(`${name} is not a point of P-256`, { cause: e });
  }
  if (point.is0()) throw new Error(`${name} is the identity point`);
  return point;
}

/**
 * @param {string} name - For the error.
 * @param {Point} point
 * @returns {Uint8Array} 65 bytes of uncompressed SEC1.
 */
function encodePoint(name, point) {
  if (point.is0()) throw new Error(`${name} is the identity point`);
  return point.toBytes(false);
}

/**
 * k·P, where k may be 0 (noble's constant-time multiply takes [1, n-1]).
 * @param {Point} point
 * @param {bigint} k - In [0, n-1].
 * @returns {Point} The product.
 */
function times(point, k) {
  return k === 0n ? P256Point.ZERO : point.multiply(k);
}

/**
 * A scalar as both sides put it in the transcript: 32 bytes big-endian below n.
 * @param {string} name - For the error.
 * @param {Uint8Array} bytes
 * @returns {bigint} Its value.
 */
function readScalar(name, bytes) {
  if (bytes.length !== 32) throw new Error(`${name} is ${bytes.length} bytes, want 32`);
  const value = bytesToBigInt(bytes);
  if (value >= ORDER) throw new Error(`${name} is not reduced mod n`);
  return value;
}

/** @returns {bigint} Uniform in [1, n-1], by rejection. */
function randomScalar() {
  for (;;) {
    const k = bytesToBigInt(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    if (k > 0n && k < ORDER) return k;
  }
}

/**
 * @param {Uint8Array} bytes - Big-endian.
 * @returns {bigint} Its value.
 */
function bytesToBigInt(bytes) {
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  return value;
}

/**
 * @param {bigint} value - In [0, n-1].
 * @returns {Uint8Array} 32 bytes big-endian.
 */
function scalarToBytes(value) {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * Compare in time that depends only on the lengths.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean} Whether they are equal.
 */
function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Standard padded base64, as Go's JSON encodes []byte.
 * @param {Uint8Array} bytes
 * @returns {string} The base64.
 */
export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Decode standard padded base64, as Go's JSON encodes []byte. Throws on
 * anything else.
 * @param {string} base64
 * @returns {Uint8Array} The bytes.
 */
export function base64ToBytes(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
