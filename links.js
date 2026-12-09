'use strict';

window.classroomLinks = (() => {
  const curve = {name: 'ECDSA', namedCurve: 'P-256'};
  // PKCS#8 wrapping an RFC 5915 ECPrivateKey with its optional public point omitted.
  const scalarPrefix = Uint8Array.of(
    0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48,
    0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03,
    0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20
  );
  const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

  function invalidKey() { return new Error('Некорректный ключ преподавателя.'); }

  function encode(bytes) {
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  function decode(value) {
    if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidKey();
    const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));
    if (encode(bytes) !== value) throw invalidKey();
    return bytes;
  }

  function decodeScalar(token) {
    if (typeof token !== 'string' || token.length !== 43) throw invalidKey();
    const bytes = decode(token);
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    const scalar = BigInt('0x' + hex);
    if (scalar === 0n || scalar >= order) throw invalidKey();
    return bytes;
  }

  async function fromTeacherFragment(token) {
    const scalar = decodeScalar(token);
    const shortDer = Uint8Array.of(...scalarPrefix, ...scalar);
    const imported = await crypto.subtle.importKey('pkcs8', shortDer, curve, true, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', imported);
    const point = Uint8Array.of(4, ...decode(jwk.x), ...decode(jwk.y));
    // Re-import both coordinates so the exported PKCS#8 includes the public point.
    const fullKey = await crypto.subtle.importKey('jwk', jwk, curve, true, ['sign']);
    const der = await crypto.subtle.exportKey('pkcs8', fullKey);
    return {id: encode(point), key: encode(new Uint8Array(der))};
  }

  async function compressTeacherKey(pkcs8) {
    const der = decode(pkcs8);
    const imported = await crypto.subtle.importKey('pkcs8', der, curve, true, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', imported);
    decodeScalar(jwk.d);
    return jwk.d;
  }

  return {fromTeacherFragment, compressTeacherKey};
})();
