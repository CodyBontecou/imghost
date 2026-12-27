import { execFileSync } from 'node:child_process';
import { createSign, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  APPLE_ROOT_CA_G3_BASE64,
  JwsVerificationError,
  parseCertificate,
  verifyAppleJws,
  verifyCertSignature,
} from '../src/apple-jws';

const DAY = 86_400_000;

/**
 * Fixed test time for a generated chain: the latest notBefore of its certificates plus one day,
 * well inside the 30-day validity. Nothing in these tests depends on the wall clock.
 */
function fixedTime(chainBase64: string[]): number {
  const latest = Math.max(...chainBase64.map((c) => Date.parse(new X509Certificate(Buffer.from(c, 'base64')).validFrom)));
  return latest + DAY;
}
const WWDR_OID = '1.2.840.113635.100.6.2.1';
const LEAF_OID = '1.2.840.113635.100.6.11.1';

function ossl(cwd: string, ...args: string[]) {
  execFileSync('openssl', args, { cwd, stdio: 'pipe' });
}

interface Opts {
  intCurve?: 'secp384r1' | 'prime256v1';
  leafCurve?: 'secp384r1' | 'prime256v1';
  leafExt?: string[]; // extension lines for the leaf
  intExt?: string[];
}
interface Pki { rootDer: Uint8Array; leaf: string; int: string; root: string; leafKeyPem: string; t: number }

function makePki(o: Opts = {}): Pki {
  const d = mkdtempSync(join(tmpdir(), 'pki-'));
  const intCurve = o.intCurve ?? 'secp384r1';
  const leafCurve = o.leafCurve ?? 'prime256v1';
  ossl(d, 'ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'root.key');
  ossl(d, 'req', '-x509', '-new', '-key', 'root.key', '-sha384', '-days', '30', '-subj', '/CN=R', '-out', 'root.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE');
  ossl(d, 'ecparam', '-name', intCurve, '-genkey', '-noout', '-out', 'int.key');
  ossl(d, 'req', '-new', '-key', 'int.key', '-subj', '/CN=I', '-out', 'int.csr');
  writeFileSync(join(d, 'int.ext'), (o.intExt ?? ['basicConstraints=critical,CA:TRUE', `${WWDR_OID}=ASN1:NULL`]).join('\n') + '\n');
  ossl(d, 'x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-days', '30', '-sha384',
    '-extfile', 'int.ext', '-out', 'int.pem');
  ossl(d, 'ecparam', '-name', leafCurve, '-genkey', '-noout', '-out', 'leaf.key');
  ossl(d, 'req', '-new', '-key', 'leaf.key', '-subj', '/CN=L', '-out', 'leaf.csr');
  writeFileSync(join(d, 'leaf.ext'), (o.leafExt ?? ['basicConstraints=CA:FALSE', `${LEAF_OID}=ASN1:NULL`]).join('\n') + '\n');
  ossl(d, 'x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-days', '30',
    intCurve === 'secp384r1' ? '-sha384' : '-sha256', '-extfile', 'leaf.ext', '-out', 'leaf.pem');
  const der = (f: string) => {
    ossl(d, 'x509', '-in', f + '.pem', '-outform', 'der', '-out', f + '.der');
    return readFileSync(join(d, f + '.der'));
  };
  const root = der('root');
  const rootB64 = root.toString('base64');
  const intB64 = der('int').toString('base64');
  const leafB64 = der('leaf').toString('base64');
  return {
    rootDer: new Uint8Array(root), root: rootB64, int: intB64, leaf: leafB64,
    leafKeyPem: readFileSync(join(d, 'leaf.key'), 'utf8'),
    t: fixedTime([leafB64, intB64, rootB64]),
  };
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const payload = (t: number) => ({ transactionId: '1', signedDate: t });

function sign(pki: Pki, x5c: string[]): string {
  const h = b64u(JSON.stringify({ alg: 'ES256', x5c }));
  const p = b64u(JSON.stringify(payload(pki.t)));
  const sig = createSign('SHA256').update(`${h}.${p}`).sign({ key: pki.leafKeyPem, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${b64u(sig)}`;
}
const ok = (pki: Pki, x5c = [pki.leaf, pki.int, pki.root]) => verifyAppleJws(sign(pki, x5c), pki.t, pki.rootDer);
const rejects = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(JwsVerificationError);

describe('certificate shapes', () => {
  it('accepts chains with and without the root included', async () => {
    const pki = makePki();
    await expect(ok(pki)).resolves.toBeTruthy();
    await expect(ok(pki, [pki.leaf, pki.int])).resolves.toBeTruthy();
  });

  it('finds the Apple OIDs when they are not the first extension, and with long-form lengths', async () => {
    const sans = Array.from({ length: 40 }, (_, i) => `DNS:host-${i}.example.com`).join(',');
    const pki = makePki({
      leafExt: ['basicConstraints=CA:FALSE', 'keyUsage=digitalSignature', `subjectAltName=${sans}`, 'subjectKeyIdentifier=hash', `${LEAF_OID}=ASN1:NULL`],
      intExt: ['keyUsage=keyCertSign', 'subjectKeyIdentifier=hash', 'basicConstraints=critical,CA:TRUE', `${WWDR_OID}=ASN1:NULL`],
    });
    // The leaf's TBS exceeds 255 bytes, so it uses the 0x82 long-form length.
    const leafDer = Buffer.from(pki.leaf, 'base64');
    expect(leafDer[1]).toBe(0x82);
    const parsed = parseCertificate(new Uint8Array(leafDer));
    expect(parsed.extensionOids.has(LEAF_OID)).toBe(true);
    expect(parsed.extensionOids.size).toBeGreaterThan(3);
    await expect(ok(pki)).resolves.toBeTruthy();
  });

  it('accepts a certificate with no optional extensions at all (parser) but rejects it as a receipt leaf', async () => {
    const pki = makePki({ leafExt: ['basicConstraints=CA:FALSE'] });
    expect(parseCertificate(new Uint8Array(Buffer.from(pki.leaf, 'base64'))).extensionOids.has(LEAF_OID)).toBe(false);
    await rejects(ok(pki));
  });

  it('supports P-256 and P-384 intermediates', async () => {
    await expect(ok(makePki({ intCurve: 'prime256v1' }))).resolves.toBeTruthy();
    await expect(ok(makePki({ intCurve: 'secp384r1' }))).resolves.toBeTruthy();
    expect(parseCertificate(new Uint8Array(Buffer.from(makePki({ intCurve: 'prime256v1' }).leaf, 'base64'))).curve).toBe('P-256');
  });

  it('rejects a P-384 leaf key (receipt leaves are P-256)', async () => {
    await rejects(ok(makePki({ leafCurve: 'secp384r1' })));
  });

  it('rejects a leaf with CA:true', async () => {
    await rejects(ok(makePki({ leafExt: ['basicConstraints=critical,CA:TRUE', `${LEAF_OID}=ASN1:NULL`] })));
  });

  it('rejects an intermediate that is not a CA', async () => {
    // openssl refuses to sign a leaf under a non-CA only with -CA checks off, which -req does not enforce
    await rejects(ok(makePki({ intExt: ['basicConstraints=CA:FALSE', `${WWDR_OID}=ASN1:NULL`] })));
  });
});

describe('malformed input', () => {
  let pki: Pki;
  beforeAll(() => { pki = makePki(); });

  it('rejects truncated certificate DER at every sampled length', async () => {
    const der = Buffer.from(pki.leaf, 'base64');
    for (const n of [0, 1, 2, 3, 10, 50, Math.floor(der.length / 2), der.length - 1]) {
      await rejects(ok(pki, [der.subarray(0, n).toString('base64'), pki.int, pki.root]));
    }
  });

  it('rejects garbage and bit-flipped DER', async () => {
    for (let i = 0; i < 20; i++) {
      await rejects(ok(pki, [randomBytes(300).toString('base64'), pki.int, pki.root]));
    }
    const der = Buffer.from(pki.int, 'base64');
    for (let i = 0; i < der.length; i++) {
      const bad = Buffer.from(der);
      bad[i] ^= 0xff;
      await rejects(ok(pki, [pki.leaf, bad.toString('base64'), pki.root]));
    }
  });

  it('rejects non-base64 and non-string x5c entries and a missing x5c', async () => {
    await rejects(ok(pki, ['!!!not base64!!!', pki.int]));
    await rejects(ok(pki, [123 as unknown as string, pki.int]));
    const h = b64u(JSON.stringify({ alg: 'ES256' }));
    await rejects(verifyAppleJws(`${h}.${b64u(JSON.stringify(payload(pki.t)))}.${b64u('x'.repeat(64))}`, pki.t, pki.rootDer));
  });

  it('rejects chains that are too long, too short or in the wrong order', async () => {
    await rejects(ok(pki, [pki.leaf])); // too short
    await rejects(ok(pki, [pki.leaf, pki.root])); // missing intermediate
    await rejects(ok(pki, [pki.leaf, pki.int, pki.root, pki.root, pki.root])); // too long
    await rejects(ok(pki, [pki.int, pki.leaf, pki.root])); // wrong order
    await rejects(ok(pki, [pki.root, pki.int, pki.leaf])); // reversed
    await rejects(ok(pki, [pki.leaf, pki.leaf, pki.root])); // leaf repeated
  });
});

describe('real Apple certificates parsed by the same parser', () => {
  const root = new Uint8Array(Buffer.from(APPLE_ROOT_CA_G3_BASE64, 'base64'));
  const wwdr = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'AppleWWDRCAG6.cer')));

  it('Apple Root CA G3 verifies its own signature', async () => {
    const c = parseCertificate(root);
    expect(c.curve).toBe('P-384');
    expect(c.isCA).toBe(true);
    expect(await verifyCertSignature(c, c)).toBe(true);
  });

  it('Apple WWDR G6 intermediate is signed by the pinned root and carries the WWDR OID', async () => {
    const r = parseCertificate(root);
    const w = parseCertificate(wwdr);
    expect(w.curve).toBe('P-384');
    expect(w.isCA).toBe(true);
    expect(w.extensionOids.has(WWDR_OID)).toBe(true);
    expect(await verifyCertSignature(w, r)).toBe(true);
    expect(await verifyCertSignature(r, w)).toBe(false);
  });
});
