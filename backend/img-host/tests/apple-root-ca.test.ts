import { createHash, X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { APPLE_ROOT_CA_G3_BASE64 } from '../src/apple-jws';

// SHA-256 fingerprint of Apple Root CA - G3, as computed from the certificate published at
// https://www.apple.com/certificateauthority/AppleRootCA-G3.cer
const APPLE_ROOT_CA_G3_SHA256 =
  '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179';

describe('pinned Apple Root CA - G3', () => {
  const der = Buffer.from(APPLE_ROOT_CA_G3_BASE64, 'base64');
  const cert = new X509Certificate(der);

  it('has the published SHA-256 fingerprint', () => {
    expect(createHash('sha256').update(der).digest('hex')).toBe(APPLE_ROOT_CA_G3_SHA256);
    expect(cert.fingerprint256.replace(/:/g, '').toLowerCase()).toBe(APPLE_ROOT_CA_G3_SHA256);
  });

  it('is Apple Root CA - G3 with a P-384 key', () => {
    expect(cert.subject).toContain('CN=Apple Root CA - G3');
    expect(cert.subject).toContain('O=Apple Inc.');
    expect(cert.issuer).toBe(cert.subject); // self-signed
    expect(cert.ca).toBe(true);
    expect(cert.publicKey.asymmetricKeyType).toBe('ec');
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe('secp384r1');
    expect(cert.verify(cert.publicKey)).toBe(true);
  });
});
