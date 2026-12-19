/** Unit test hashing PIN (WebCrypto PBKDF2) + fallback murni JS. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPin, verifyPin, isHashedPin, __test__ } from '../src/core/auth.js';

test('SHA-256 murni JS cocok dengan vektor uji standar ("abc")', () => {
  const bytes = __test__.sha256Bytes(new TextEncoder().encode('abc'));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('HMAC-SHA256 murni JS cocok dengan RFC 4231 test case 2', () => {
  const key = new TextEncoder().encode('Jefe');
  const msg = new TextEncoder().encode('what do ya want for nothing?');
  const out = __test__.hmacSha256Js(key, msg);
  const hex = Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hex, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
});

test('hashPin menghasilkan format PBKDF2 & verifyPin memvalidasi dengan benar', async () => {
  const hash = await hashPin('482913');
  assert.ok(isHashedPin(hash));
  assert.ok(!hash.includes('482913'), 'PIN plaintext tidak boleh ada dalam hash');
  assert.equal(await verifyPin('482913', hash), true);
  assert.equal(await verifyPin('482914', hash), false);
  assert.equal(await verifyPin('', hash), false);
  assert.equal(await verifyPin('482913', 'bukan-hash'), false);
  assert.equal(await verifyPin('482913', null), false);
  const hash2 = await hashPin('482913');
  assert.notEqual(hash, hash2, 'salt acak → hash berbeda');
  assert.equal(await verifyPin('482913', hash2), true);
});

test('fallback PBKDF2 murni JS cocok dengan WebCrypto (RFC 6070 style)', async () => {
  const enc = new TextEncoder();
  const salt = enc.encode('salt');
  const js = __test__.pbkdf2Js(enc.encode('password'), salt, 1000, 32);
  const key = await crypto.subtle.importKey('raw', enc.encode('password'), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' }, key, 256));
  assert.deepEqual(Array.from(js), Array.from(bits));
});
