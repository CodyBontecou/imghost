import { beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Auth } from '../src/auth';
import worker from '../src/index';
import { applyMigrations, createSqliteD1 } from './helpers/sqlite-d1';

const JWT_SECRET = 'test-secret';
let sqlite: DatabaseSync;
let env: any;

const storedKey = (id: string) =>
  (sqlite.prepare('SELECT api_token FROM users WHERE id = ?').get(id) as { api_token: string }).api_token;
const call = (path: string, method: string, headers: Record<string, string>) =>
  worker.fetch(new Request(`https://imghost.isolated.tech${path}`, { method, headers }), env, {} as ExecutionContext);
const session = async (id: string) => ({
  Authorization: `Bearer ${await Auth.createJWT({ sub: id, email: `${id}@example.com`, type: 'access' }, 3600, JWT_SECRET)}`,
});

beforeEach(() => {
  const created = createSqliteD1();
  sqlite = created.sqlite;
  applyMigrations(sqlite);
  env = { DB: created.d1, JWT_SECRET, IMAGES: {}, UPLOAD_TOKEN: 'legacy' };
  for (const id of ['A', 'B']) {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, created_at, api_token) VALUES (?, ?, '', 0, ?)")
      .run(id, `${id}@example.com`, `key-${id}`);
  }
});

describe('/user/api-key', () => {
  it('returns the key to a signed-in app without letting it be cached', async () => {
    const response = await call('/user/api-key', 'GET', await session('A'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ api_key: 'key-A' });
  });

  it('replaces only that account\'s key, and the old one stops working', async () => {
    const { api_key } = await (await call('/user/api-key', 'POST', await session('A'))).json() as { api_key: string };
    expect(api_key).not.toBe('key-A');
    expect(storedKey('A')).toBe(api_key);
    expect(storedKey('B')).toBe('key-B');
    expect((await call('/user', 'GET', { 'X-API-Key': 'key-A' })).status).toBe(401);
    expect((await call('/user', 'GET', { 'X-API-Key': api_key })).status).toBe(200);
  });

  it.each([
    ['no credentials', {}],
    ['an API key', { 'X-API-Key': 'key-A' }],
    ['an API key as bearer token', { Authorization: 'Bearer key-A' }],
    ['a forged session', { Authorization: 'Bearer a.b.c' }],
  ])('refuses %s', async (_name, headers) => {
    for (const method of ['GET', 'POST']) {
      expect((await call('/user/api-key', method, headers as Record<string, string>)).status).toBe(401);
    }
    expect(storedKey('A')).toBe('key-A');
  });
});
