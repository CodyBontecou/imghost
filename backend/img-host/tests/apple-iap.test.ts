import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSign, X509Certificate } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppleIAP, PRODUCT_IDS } from '../src/apple-iap';

const BUNDLE = 'com.codybontecou.imghost';
const DAY = 86_400_000;

/**
 * Fixed test time for a generated chain: the latest notBefore of its certificates plus one day,
 * well inside the 30-day validity. Nothing in these tests depends on the wall clock.
 */
function fixedTime(chainBase64: string[]): number {
  const latest = Math.max(...chainBase64.map((c) => Date.parse(new X509Certificate(Buffer.from(c, 'base64')).validFrom)));
  return latest + DAY;
}

function openssl(cwd: string, ...args: string[]) {
  execFileSync('openssl', args, { cwd, stdio: 'pipe' });
}

interface Pki { rootDer: Uint8Array; chain: string[]; leafKeyPem: string; t: number }

/** Build root(P-384) -> intermediate(P-384, WWDR OID) -> leaf(P-256, receipt OID). */
function makePki(dir: string, withOids = true): Pki {
  openssl(dir, 'ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'root.key');
  openssl(dir, 'req', '-x509', '-new', '-key', 'root.key', '-sha384', '-days', '30', '-subj', '/CN=Test Root', '-out', 'root.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE');
  openssl(dir, 'ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'int.key');
  openssl(dir, 'req', '-new', '-key', 'int.key', '-subj', '/CN=Test WWDR', '-out', 'int.csr');
  writeFileSync(join(dir, 'int.ext'), 'basicConstraints=critical,CA:TRUE\n' + (withOids ? '1.2.840.113635.100.6.2.1=ASN1:NULL\n' : ''));
  openssl(dir, 'x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-days', '30', '-sha384',
    '-extfile', 'int.ext', '-out', 'int.pem');
  openssl(dir, 'ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.key');
  openssl(dir, 'req', '-new', '-key', 'leaf.key', '-subj', '/CN=Test Leaf', '-out', 'leaf.csr');
  writeFileSync(join(dir, 'leaf.ext'), 'basicConstraints=CA:FALSE\n' + (withOids ? '1.2.840.113635.100.6.11.1=ASN1:NULL\n' : ''));
  openssl(dir, 'x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-days', '30', '-sha256',
    '-extfile', 'leaf.ext', '-out', 'leaf.pem');
  const der = (f: string) => {
    openssl(dir, 'x509', '-in', f + '.pem', '-outform', 'der', '-out', f + '.der');
    return readFileSync(join(dir, f + '.der'));
  };
  const chain = [der('leaf').toString('base64'), der('int').toString('base64'), der('root').toString('base64')];
  return {
    rootDer: new Uint8Array(der('root')),
    chain,
    leafKeyPem: readFileSync(join(dir, 'leaf.key'), 'utf8'),
    t: fixedTime(chain),
  };
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function sign(pki: Pki, payload: object, header: object = {}): string {
  const h = b64u(JSON.stringify({ alg: 'ES256', x5c: pki.chain, ...header }));
  const p = b64u(JSON.stringify(payload));
  const sig = createSign('SHA256').update(`${h}.${p}`).sign({ key: pki.leafKeyPem, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${b64u(sig)}`;
}

const payload = (over: Record<string, unknown> = {}, t = pki.t) => ({
  transactionId: '1000', originalTransactionId: '900', productId: PRODUCT_IDS.STARTER_MONTHLY,
  purchaseDate: t - 1000, expiresDate: t + 30 * DAY, type: 'Auto-Renewable Subscription',
  inAppOwnershipType: 'PURCHASED', signedDate: t, environment: 'Production', bundleId: BUNDLE, ...over,
});

let pki: Pki;
let other: Pki;
beforeAll(() => {
  pki = makePki(mkdtempSync(join(tmpdir(), 'pki-')));
  other = makePki(mkdtempSync(join(tmpdir(), 'pki-')));
});
const iap = (opts: object = {}) => new AppleIAP(BUNDLE, { rootCertDer: pki.rootDer, now: () => pki.t, ...opts });

describe('AppleIAP signed transaction verification', () => {
  it('accepts a correctly signed transaction', async () => {
    const r = await iap().verifyTransaction(sign(pki, payload()));
    expect(r.isValid).toBe(true);
    expect(r.status).toBe('active');
  });

  it('rejects a tampered payload', async () => {
    const [h, , s] = sign(pki, payload()).split('.');
    const tampered = `${h}.${b64u(JSON.stringify(payload({ productId: PRODUCT_IDS.ULTIMATE_YEARLY })))}.${s}`;
    expect((await iap().verifyTransaction(tampered)).isValid).toBe(false);
  });

  it('rejects an unsigned token', async () => {
    const h = b64u(JSON.stringify({ alg: 'none' }));
    expect((await iap().verifyTransaction(`${h}.${b64u(JSON.stringify(payload()))}.`)).isValid).toBe(false);
    const unsigned = `${b64u(JSON.stringify({ alg: 'ES256' }))}.${b64u(JSON.stringify(payload()))}.${b64u('x'.repeat(64))}`;
    expect((await iap().verifyTransaction(unsigned)).isValid).toBe(false);
  });

  it('rejects a self-signed chain that does not lead to the pinned root', async () => {
    expect((await iap().verifyTransaction(sign(other, payload({}, other.t)))).isValid).toBe(false);
  });

  it('rejects a chain without the Apple certificate extensions', async () => {
    const bare = makePki(mkdtempSync(join(tmpdir(), 'pki-')), false);
    const r = await new AppleIAP(BUNDLE, { rootCertDer: bare.rootDer, now: () => bare.t }).verifyTransaction(sign(bare, payload({}, bare.t)));
    expect(r.isValid).toBe(false);
  });

  it('rejects the wrong bundle id, unknown product and non-subscription types', async () => {
    expect((await iap().verifyTransaction(sign(pki, payload({ bundleId: 'evil.app' })))).isValid).toBe(false);
    expect((await iap().verifyTransaction(sign(pki, payload({ productId: 'imghost.free.forever' })))).isValid).toBe(false);
    expect((await iap().verifyTransaction(sign(pki, payload({ type: 'Consumable' })))).isValid).toBe(false);
  });

  it('rejects insane dates', async () => {
    expect((await iap().verifyTransaction(sign(pki, payload({ expiresDate: pki.t + 50 * 365 * DAY })))).isValid).toBe(false);
    expect((await iap().verifyTransaction(sign(pki, payload({ signedDate: pki.t + DAY })))).isValid).toBe(false);
  });

  it('accepts Sandbox only when explicitly allowed', async () => {
    const t = sign(pki, payload({ environment: 'Sandbox' }));
    expect((await iap().verifyTransaction(t)).isValid).toBe(false);
    expect((await iap({ allowSandbox: true }).verifyTransaction(t)).isValid).toBe(true);
  });

  it('rejects the real Apple root when the token is signed by a different chain', async () => {
    const r = await new AppleIAP(BUNDLE, { now: () => pki.t }).verifyTransaction(sign(pki, payload()));
    expect(r.isValid).toBe(false);
  });
});

describe('production configuration', () => {
  it('does not enable Sandbox in the committed wrangler.toml and defaults to rejecting it', () => {
    const toml = readFileSync(join(__dirname, '..', 'wrangler.toml'), 'utf8');
    expect(toml).not.toMatch(/^\s*APPLE_ALLOW_SANDBOX\s*=\s*"?true"?/m);
  });
});
