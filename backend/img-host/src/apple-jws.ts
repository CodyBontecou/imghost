// Verification of Apple-signed JWS (StoreKit 2 signed transactions).
// Validates the ES256 signature against the leaf certificate in the x5c header and
// the chain up to the pinned Apple Root CA - G3, using WebCrypto only.

// Pinned Apple Root CA - G3 (SHA-256 fingerprint
// 63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179).
export const APPLE_ROOT_CA_G3_BASE64 =
  'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==';

// Apple-specific certificate extension OIDs
const OID_WWDR_INTERMEDIATE = '1.2.840.113635.100.6.2.1';
const OID_RECEIPT_SIGNING_LEAF = '1.2.840.113635.100.6.11.1';

export class JwsVerificationError extends Error {}

function fail(message: string): never {
  throw new JwsVerificationError(message);
}

interface DerNode {
  tag: number;
  hdr: number; // offset of the tag byte
  start: number; // content start
  end: number; // content end
}

function readNode(buf: Uint8Array, offset: number): DerNode {
  if (offset + 2 > buf.length) fail('Malformed certificate');
  const tag = buf[offset];
  let len = buf[offset + 1];
  let start = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 3 || start + n > buf.length) fail('Malformed certificate');
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[start + i];
    start += n;
  }
  const end = start + len;
  if (end > buf.length) fail('Malformed certificate');
  return { tag, hdr: offset, start, end };
}

function children(buf: Uint8Array, node: DerNode): DerNode[] {
  const out: DerNode[] = [];
  let off = node.start;
  while (off < node.end) {
    const c = readNode(buf, off);
    out.push(c);
    off = c.end;
  }
  return out;
}

function oidToString(buf: Uint8Array, node: DerNode | undefined): string {
  if (!node || node.tag !== 0x06 || node.end <= node.start) fail('Malformed OID');
  const bytes = buf.subarray(node.start, node.end);
  const parts: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let v = 0;
  for (let i = 1; i < bytes.length; i++) {
    v = v * 128 + (bytes[i] & 0x7f);
    if (!(bytes[i] & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

function parseTime(buf: Uint8Array, node: DerNode): number {
  const str = new TextDecoder().decode(buf.subarray(node.start, node.end));
  if (node.tag === 0x17) {
    const m = str.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) fail('Malformed certificate time');
    const yy = Number(m[1]);
    return Date.UTC(yy >= 50 ? 1900 + yy : 2000 + yy, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  if (node.tag === 0x18) {
    const m = str.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) fail('Malformed certificate time');
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  return fail('Malformed certificate time');
}

export interface ParsedCert {
  der: Uint8Array;
  tbs: Uint8Array;
  sigAlgOid: string;
  signature: Uint8Array;
  spki: Uint8Array;
  curve: 'P-256' | 'P-384';
  notBefore: number;
  notAfter: number;
  extensionOids: Set<string>;
  isCA: boolean;
}

export function parseCertificate(der: Uint8Array): ParsedCert {
  const cert = readNode(der, 0);
  if (cert.tag !== 0x30 || cert.end !== der.length) fail('Malformed certificate');
  const [tbsNode, sigAlg, sigBits] = children(der, cert);
  if (!tbsNode || !sigAlg || !sigBits || tbsNode.tag !== 0x30 || sigAlg.tag !== 0x30 || sigBits.tag !== 0x03) fail('Malformed certificate');
  const sigAlgOid = oidToString(der, children(der, sigAlg)[0]);
  if (der[sigBits.start] !== 0) fail('Malformed certificate signature'); // BIT STRING must have no unused bits

  const f = children(der, tbsNode);
  let i = 0;
  if (f[i]?.tag === 0xa0) i++; // version
  i++; // serial
  if (!f[i] || oidToString(der, children(der, f[i])[0]) !== sigAlgOid) fail('Certificate signature algorithm mismatch');
  i += 2; // signature algorithm, issuer
  const validityNode = f[i++];
  i++; // subject
  const spkiNode = f[i++];
  if (!validityNode || !spkiNode) fail('Malformed certificate');
  const validity = children(der, validityNode);
  const keyAlg = children(der, children(der, spkiNode)[0]);
  if (oidToString(der, keyAlg[0]) !== '1.2.840.10045.2.1') fail('Unsupported certificate key type');
  const curveOid = oidToString(der, keyAlg[1]);
  const curve =
    curveOid === '1.2.840.10045.3.1.7' ? 'P-256' : curveOid === '1.3.132.0.34' ? 'P-384' : fail('Unsupported certificate curve');

  const extensionOids = new Set<string>();
  let isCA = false;
  for (; i < f.length; i++) {
    if (f[i].tag !== 0xa3) continue;
    for (const ext of children(der, children(der, f[i])[0])) {
      const parts = children(der, ext);
      const oid = oidToString(der, parts[0]);
      extensionOids.add(oid);
      if (oid === '2.5.29.19') {
        const bc = children(der, readNode(der, parts[parts.length - 1].start));
        isCA = bc.length > 0 && bc[0].tag === 0x01 && der[bc[0].start] !== 0;
      }
    }
  }

  return {
    der,
    tbs: der.subarray(tbsNode.hdr, tbsNode.end),
    sigAlgOid,
    signature: der.subarray(sigBits.start + 1, sigBits.end),
    spki: der.subarray(spkiNode.hdr, spkiNode.end),
    curve,
    notBefore: parseTime(der, validity[0]),
    notAfter: parseTime(der, validity[1]),
    extensionOids,
    isCA,
  };
}

/** Convert a DER ECDSA signature to fixed-width r||s as WebCrypto expects. */
function derSignatureToRaw(sig: Uint8Array, size: number): Uint8Array {
  const seq = readNode(sig, 0);
  if (seq.tag !== 0x30 || seq.end !== sig.length) fail('Malformed signature');
  const [r, s] = children(sig, seq);
  if (!r || !s || r.tag !== 0x02 || s.tag !== 0x02 || s.end !== seq.end) fail('Malformed signature');
  const out = new Uint8Array(size * 2);
  for (const [node, off] of [[r, 0], [s, size]] as const) {
    let v = sig.subarray(node.start, node.end);
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    if (v.length > size) fail('Malformed signature');
    out.set(v, off + size - v.length);
  }
  return out;
}

export async function verifyCertSignature(cert: ParsedCert, issuer: ParsedCert): Promise<boolean> {
  const hash =
    cert.sigAlgOid === '1.2.840.10045.4.3.2' ? 'SHA-256' : cert.sigAlgOid === '1.2.840.10045.4.3.3' ? 'SHA-384' : null;
  if (!hash) return false;
  const key = await crypto.subtle.importKey('spki', issuer.spki, { name: 'ECDSA', namedCurve: issuer.curve }, false, ['verify']);
  const size = issuer.curve === 'P-256' ? 32 : 48;
  return crypto.subtle.verify({ name: 'ECDSA', hash }, key, derSignatureToRaw(cert.signature, size), cert.tbs);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function verifyChain(x5c: unknown, atTime: number, rootDer: Uint8Array): Promise<ParsedCert> {
  if (!Array.isArray(x5c) || x5c.length < 2 || x5c.length > 4 || !x5c.every((c) => typeof c === 'string')) {
    fail('Missing or invalid x5c certificate chain');
  }
  const certs = (x5c as string[]).map((c) => parseCertificate(base64ToBytes(c)));
  const root = parseCertificate(rootDer);

  // The chain must terminate in the pinned root (included or signing the last cert).
  if (bytesEqual(certs[certs.length - 1].der, rootDer)) {
    certs.pop();
  } else if (!(await verifyCertSignature(certs[certs.length - 1], root))) {
    fail('Certificate chain does not end at the Apple Root CA');
  }
  if (certs.length < 2) fail('Certificate chain too short');

  const full = [...certs, root];
  for (let i = 0; i < full.length; i++) {
    const c = full[i];
    if (atTime < c.notBefore || atTime > c.notAfter) fail('Certificate outside its validity period');
    if (i > 0 && !c.isCA) fail('Issuer certificate is not a CA');
    if (i < full.length - 1 && !(await verifyCertSignature(c, full[i + 1]))) {
      fail('Certificate signature verification failed');
    }
  }

  if (certs[0].isCA) fail('Leaf certificate must not be a CA');
  if (!certs[0].extensionOids.has(OID_RECEIPT_SIGNING_LEAF)) fail('Leaf is not an Apple receipt signing certificate');
  if (!certs[1].extensionOids.has(OID_WWDR_INTERMEDIATE)) fail('Intermediate is not the Apple WWDR certificate');
  return certs[0];
}

export interface VerifiedJws {
  payload: Record<string, any>;
}

/**
 * Verify an Apple-signed JWS and return its payload.
 * Throws JwsVerificationError if the signature or chain is not valid.
 * `now` is used to bound payload.signedDate; certificate validity is checked at signedDate.
 */
async function verifyAppleJwsInner(
  jws: string,
  now: number,
  rootDer: Uint8Array = base64ToBytes(APPLE_ROOT_CA_G3_BASE64),
): Promise<VerifiedJws> {
  const parts = typeof jws === 'string' ? jws.split('.') : [];
  if (parts.length !== 3) fail('Invalid JWS format');
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(new TextDecoder().decode(base64ToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(base64ToBytes(parts[1])));
  } catch {
    fail('Invalid JWS encoding');
  }
  if (!header || header.alg !== 'ES256') fail('Unsupported JWS algorithm');
  if (!payload || typeof payload !== 'object') fail('Invalid JWS payload');

  const signedDate = payload.signedDate;
  if (typeof signedDate !== 'number' || !Number.isFinite(signedDate) || signedDate > now + 5 * 60 * 1000) {
    fail('Invalid signedDate');
  }

  const leaf = await verifyChain(header.x5c, signedDate, rootDer);
  if (leaf.curve !== 'P-256') fail('Unexpected leaf key type');
  const sig = base64ToBytes(parts[2]);
  if (sig.length !== 64) fail('Malformed JWS signature');
  const key = await crypto.subtle.importKey('spki', leaf.spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) fail('JWS signature verification failed');
  return { payload };
}

/**
 * Verify an Apple-signed JWS and return its payload.
 * Any failure, including malformed input, surfaces as a JwsVerificationError.
 * `now` bounds payload.signedDate; certificate validity is checked at signedDate.
 */
export async function verifyAppleJws(
  jws: string,
  now: number,
  rootDer: Uint8Array = base64ToBytes(APPLE_ROOT_CA_G3_BASE64),
): Promise<VerifiedJws> {
  try {
    return await verifyAppleJwsInner(jws, now, rootDer);
  } catch (error) {
    if (error instanceof JwsVerificationError) throw error;
    throw new JwsVerificationError('JWS verification failed');
  }
}
