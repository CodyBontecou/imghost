import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database';
import { AppleIAP } from '../src/apple-iap';
import { handleRestorePurchases, handleVerifyPurchase } from '../src/subscription-handlers';
import { applyMigrations, createSqliteD1 } from './helpers/sqlite-d1';

const auth = vi.hoisted(() => ({ current: '' as string, db: null as unknown }));
vi.mock('../src/request-auth', () => ({
  resolveAuthenticatedUser: async (_r: Request, _e: unknown, db: Database) => db.getUserById(auth.current),
}));

const TXN = 'orig-1';
const DAY = 86_400_000;
let sqlite: DatabaseSync;
let d1: D1Database;
let db: Database;

const sub = (u: string) =>
  sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(u) as Record<string, unknown> | undefined;
const userRow = (u: string) =>
  sqlite.prepare('SELECT subscription_tier, storage_limit_bytes FROM users WHERE id = ?').get(u) as Record<string, unknown>;
const transferCount = () =>
  Number((sqlite.prepare('SELECT COUNT(*) c FROM apple_transaction_transfers').get() as { c: number }).c);
const addUser = (id: string) =>
  sqlite
    .prepare("INSERT INTO users (id, email, password_hash, created_at, api_token) VALUES (?, ?, '', 0, ?)")
    .run(id, `${id}@example.com`, `tok-${id}`);

async function call(user: string, fn: typeof handleRestorePurchases = handleRestorePurchases) {
  auth.current = user;
  const req = new Request('https://x/s', {
    method: 'POST',
    body: JSON.stringify({ signedTransactions: ['t'], signedTransaction: 't' }),
  });
  return fn(req, { DB: d1, JWT_SECRET: 's' });
}

beforeEach(() => {
  ({ d1, sqlite } = createSqliteD1());
  applyMigrations(sqlite);
  db = new Database(d1);
  addUser('A');
  addUser('B');
  vi.spyOn(AppleIAP.prototype, 'verifyTransaction').mockResolvedValue({
    isValid: true,
    isTrialPeriod: false,
    transaction: { originalTransactionId: TXN, productId: 'imghost.pro.monthly', expiresDate: Date.now() + 30 * DAY },
  } as never);
  vi.spyOn(AppleIAP.prototype, 'getTierFromProductId').mockReturnValue('pro');
});
afterEach(() => vi.restoreAllMocks());

describe('subscription ownership (real SQL)', () => {
  it('grants a first claim', async () => {
    expect((await call('A')).status).toBe(200);
    expect(sub('A')).toMatchObject({ tier: 'pro', status: 'active', apple_original_transaction_id: TXN });
    expect(userRow('A')).toMatchObject({ subscription_tier: 'pro', storage_limit_bytes: 10_000_000_000 });
    expect(transferCount()).toBe(0);
  });

  it('same-account restore records no transfer and does not use the cap', async () => {
    await call('A');
    await call('A');
    await call('A', handleVerifyPurchase);
    expect(transferCount()).toBe(0);
    expect(sub('A')).toMatchObject({ tier: 'pro', apple_original_transaction_id: TXN });
  });

  it('moves the transaction from one account to another with exactly one transfer row', async () => {
    await call('A');
    expect((await call('B')).status).toBe(200);
    expect(sub('A')).toMatchObject({ tier: 'free', status: 'expired', apple_original_transaction_id: null });
    expect(userRow('A')).toMatchObject({ subscription_tier: 'free', storage_limit_bytes: 0 });
    expect(sub('B')).toMatchObject({ tier: 'pro', status: 'active', apple_original_transaction_id: TXN });
    expect(userRow('B')).toMatchObject({ subscription_tier: 'pro' });
    expect(transferCount()).toBe(1);
    expect(sqlite.prepare('SELECT from_user_id f, to_user_id t FROM apple_transaction_transfers').get()).toMatchObject({ f: 'A', t: 'B' });
  });

  it('refuses a move once the cap is reached and leaves both accounts unchanged', async () => {
    await call('A');
    const ins = sqlite.prepare('INSERT INTO apple_transaction_transfers VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 3; i++) ins.run(`t${i}`, TXN, 'x', 'y', Date.now() - DAY);
    const before = { a: sub('A'), b: sub('B'), ua: userRow('A'), ub: userRow('B') };
    expect((await call('B')).status).toBe(429);
    expect((await call('B', handleVerifyPurchase)).status).toBe(429);
    expect({ a: sub('A'), b: sub('B'), ua: userRow('A'), ub: userRow('B') }).toEqual(before);
    expect(transferCount()).toBe(3);
    // the current holder is never blocked by the cap
    expect((await call('A')).status).toBe(200);
    expect(transferCount()).toBe(3);
  });

  it('ignores transfers older than the window', async () => {
    await call('A');
    const ins = sqlite.prepare('INSERT INTO apple_transaction_transfers VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 3; i++) ins.run(`t${i}`, TXN, 'x', 'y', Date.now() - 40 * DAY);
    expect((await call('B')).status).toBe(200);
  });

  it('rolls the whole batch back when a statement fails', async () => {
    await call('A');
    // B already has a subscription row but the caller claims there is none -> final INSERT fails.
    await db.claimAppleSubscription('B', 'pro', 'active', 'other', 'p', Date.now() + DAY, undefined, false);
    sqlite.prepare("UPDATE subscriptions SET apple_original_transaction_id = NULL WHERE user_id = 'B'").run();
    const before = { a: sub('A'), ua: userRow('A'), ub: userRow('B') };
    await expect(
      db.claimAppleSubscription('B', 'pro', 'active', TXN, 'p', Date.now() + DAY, undefined, false, 'A')
    ).rejects.toThrow();
    expect({ a: sub('A'), ua: userRow('A'), ub: userRow('B') }).toEqual(before);
    expect(transferCount()).toBe(0);
  });

  it('allows only one holder per transaction id but many accounts without one', async () => {
    const ins = sqlite.prepare(
      "INSERT INTO subscriptions (id, user_id, tier, status, apple_original_transaction_id, created_at, updated_at) VALUES (?, ?, 'pro', 'active', ?, 0, 0)"
    );
    ins.run('s1', 'A', TXN);
    expect(() => ins.run('s2', 'B', TXN)).toThrow(/UNIQUE/i);
    addUser('C');
    addUser('D');
    ins.run('s3', 'B', null);
    ins.run('s4', 'C', null);
    ins.run('s5', 'D', null);
  });
});

describe('migration 0018 on a pre-existing database', () => {
  it('resolves shared transaction ids deterministically without deleting rows', () => {
    const { sqlite: s } = createSqliteD1();
    applyMigrations(s, (n) => n < '0018');
    for (const id of ['A', 'B', 'C', 'D', 'E'])
      s.prepare("INSERT INTO users (id, email, password_hash, created_at, subscription_tier, api_token, storage_limit_bytes) VALUES (?, ?, '', 0, 'pro', ?, 10000000000)").run(id, `${id}@e.com`, id);
    const ins = s.prepare(
      'INSERT INTO subscriptions (id, user_id, tier, status, apple_original_transaction_id, current_period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)'
    );
    // shared id X: A expired, B active (earlier end), C active (later end) -> C kept
    ins.run('sa', 'A', 'pro', 'expired', 'X', 9_000, 1);
    ins.run('sb', 'B', 'pro', 'active', 'X', 1_000, 1);
    ins.run('sc', 'C', 'pro', 'active', 'X', 2_000, 1);
    // unshared id and a null id are untouched
    ins.run('sd', 'D', 'pro', 'active', 'Y', 1_000, 1);
    ins.run('se', 'E', 'free', 'expired', null, 1_000, 1);

    applyMigrations(s, (n) => n === '0018_apple_transaction_ownership.sql');

    const row = (u: string) => s.prepare('SELECT tier, status, apple_original_transaction_id AS t FROM subscriptions WHERE user_id = ?').get(u);
    const usr = (u: string) => s.prepare('SELECT subscription_tier AS t, storage_limit_bytes AS l FROM users WHERE id = ?').get(u);
    expect(row('C')).toMatchObject({ tier: 'pro', status: 'active', t: 'X' });
    for (const u of ['A', 'B']) {
      expect(row(u)).toMatchObject({ tier: 'free', status: 'expired', t: null });
      expect(usr(u)).toMatchObject({ t: 'free', l: 0 });
    }
    expect(usr('C')).toMatchObject({ t: 'pro' });
    expect(row('D')).toMatchObject({ tier: 'pro', t: 'Y' });
    expect(usr('D')).toMatchObject({ t: 'pro' });
    expect(Number((s.prepare('SELECT COUNT(*) c FROM subscriptions').get() as { c: number }).c)).toBe(5);
    expect(Number((s.prepare('SELECT COUNT(*) c FROM users').get() as { c: number }).c)).toBe(5);
    expect(() => s.prepare("UPDATE subscriptions SET apple_original_transaction_id = 'X' WHERE user_id = 'D'").run()).toThrow(/UNIQUE/i);
  });
});
