import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index';

// Run the production SQL through a minimal D1 adapter over node:sqlite.
function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      const bound = (...values: any[]) => ({
        first: async () => statement.get(...values) || null,
        all: async () => ({ results: statement.all(...values), success: true }),
        run: async () => ({ success: true, meta: { changes: Number(statement.run(...values).changes) } }),
      });
      return Object.assign(bound(), { bind: bound });
    },
  } as unknown as D1Database;
}

let sqlite: DatabaseSync;
let env: any;
let mail: string[];

const creds = { email: 'new@example.com', password: 'CorrectHorse123' };

function post(path: string, body: unknown) {
  return worker.fetch(new Request(`https://imghost.example${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
    body: JSON.stringify(body),
  }), env, {} as ExecutionContext);
}

const TOKEN_FIELDS = ['access_token', 'refresh_token', 'api_token'];

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  env = {
    DB: d1(sqlite), IMAGES: {}, JWT_SECRET: 'test-only-secret',
    AWS_ACCESS_KEY_ID: 'k', AWS_SECRET_ACCESS_KEY: 's', AWS_REGION: 'us-east-1', EMAIL_FROM: 'sender@example.com',
  };
  mail = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
    mail.push(JSON.parse(options.body as string).Content.Simple.Body.Text.Data);
    return new Response(JSON.stringify({ MessageId: 'm' }));
  }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sqlite.close();
});

describe('password registration withholds tokens until the email is verified', () => {
  it('register returns no tokens', async () => {
    const res = await post('/auth/register', creds);
    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    for (const field of TOKEN_FIELDS) expect(body).not.toHaveProperty(field);
    expect(body.verification_required).toBe(true);
    expect(body.email_verified).toBe(false);
  });

  it('login is refused with no tokens until verified, then succeeds', async () => {
    await post('/auth/register', creds);

    const blocked = await post('/auth/login', creds);
    expect(blocked.status).toBe(403);
    const blockedBody = await blocked.json() as Record<string, unknown>;
    expect(blockedBody.code).toBe('email_not_verified');
    for (const field of TOKEN_FIELDS) expect(blockedBody).not.toHaveProperty(field);

    const wrong = await post('/auth/login', { ...creds, password: 'wrong-password-1' });
    expect(wrong.status).toBe(401);

    const code = mail.at(-1)!.split('\n\n')[1];
    expect((await post('/auth/verify-email', { token: code })).status).toBe(200);

    const ok = await post('/auth/login', creds);
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as Record<string, unknown>;
    for (const field of TOKEN_FIELDS) expect(okBody[field]).toBeTruthy();
  });
});

describe('login server errors and JWT secret', () => {
  it('returns 500 with a generic message on internal errors', async () => {
    await post('/auth/register', creds);
    sqlite.exec('UPDATE users SET email_verified = 1');
    delete env.JWT_SECRET;
    const res = await post('/auth/login', creds);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });

  it('still returns 400 for a malformed body', async () => {
    const res = await worker.fetch(new Request('https://imghost.example/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    }), env, {} as ExecutionContext);
    expect(res.status).toBe(400);
  });
});
