// Entry for web/js/vendor/noble/noble.mjs: the P-256 group and the SHA-256
// family web/machine/spake2plus.js uses, and nothing else. P256Point is built
// with weierstrass() rather than taken from @noble/curves/nist.js's p256, so
// the bundle carries no ECDSA, hash-to-curve, or other curves. The constants
// are SEC 2's secp256r1, as nist.js has them; the RFC 9383 vectors in
// unit:spake2plus fail if any is wrong.
import { weierstrass } from '@noble/curves/abstract/weierstrass.js';

export const P256Point = weierstrass({
  p: BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
  n: BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
  h: BigInt(1),
  a: BigInt('0xffffffff00000001000000000000000000000000fffffffffffffffffffffffc'),
  b: BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b'),
  Gx: BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
  Gy: BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'),
});
export { sha256 } from '@noble/hashes/sha2.js';
export { hmac } from '@noble/hashes/hmac.js';
export { hkdf } from '@noble/hashes/hkdf.js';
export { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
