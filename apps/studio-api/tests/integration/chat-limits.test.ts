import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { createApp } from '@/app';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { ownerCookieValue } from '@/modules/conversations/owner';

const ORIGIN = 'http://localhost:3000';
const owner = (letter: string) => `own_${letter.repeat(32)}`;

let pg: PostgresHandle;
let runtime: ReturnType<typeof vi.fn>;
beforeAll(async () => {
  pg = await startPostgres();
  await migrateProduct(pg.url);
});
afterAll(async () => {
  try {
    await closeProductDatabase();
  } finally {
    await pg?.stop();
  }
});
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  vi.stubEnv('PRODUCT_BASE_URL', ORIGIN);
  vi.stubEnv('RUNTIME_INTERNAL_URL', 'http://runtime:8000');
  vi.stubEnv('PRODUCT_RUNTIME_SIGNING_KEY', Buffer.alloc(32, 7).toString('base64'));
  runtime = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', runtime);
  await getProductDatabase().execute(sql`TRUNCATE product.auth_registration_limits`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const post = (path: string, who?: string) => createApp().request(`/api/v1${path}`, {
  method: 'POST',
  body: '{}',
  headers: { origin: ORIGIN, ...(who ? { cookie: `sda_owner=${ownerCookieValue(who)}` } : {}) },
});
const send = (who: string) => post('/conversations/c1/messages', who);

describe('chat limits', () => {
  it('stops one visitor after their turn limit without calling the runtime', async () => {
    vi.stubEnv('CHAT_TURNS_PER_OWNER', '3');
    for (let i = 0; i < 3; i++) expect((await send(owner('a'))).status).toBe(200);
    const blocked = await send(owner('a'));
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).error).toMatchObject({ code: 'SYS_RATE_LIMITED', retryable: true });
    expect(runtime).toHaveBeenCalledTimes(3);
    expect((await send(owner('b'))).status).toBe(200);
  });

  it('caps one address even when it keeps changing owner cookies', async () => {
    vi.stubEnv('CHAT_TURNS_PER_ADDRESS', '2');
    expect((await send(owner('a'))).status).toBe(200);
    expect((await send(owner('b'))).status).toBe(200);
    expect((await send(owner('c'))).status).toBe(429);
  });

  it('caps the turns of all visitors per day', async () => {
    vi.stubEnv('CHAT_TURNS_PER_DAY', '2');
    await send(owner('a'));
    await send(owner('b'));
    expect((await send(owner('c'))).status).toBe(429);
  });

  it('a visitor over their own limit does not use up the daily budget', async () => {
    vi.stubEnv('CHAT_TURNS_PER_OWNER', '1');
    vi.stubEnv('CHAT_TURNS_PER_DAY', '2');
    await send(owner('a'));
    for (let i = 0; i < 5; i++) expect((await send(owner('a'))).status).toBe(429);
    expect((await send(owner('b'))).status).toBe(200);
  });

  it('caps new conversations per address', async () => {
    vi.stubEnv('CHAT_CONVERSATIONS_PER_ADDRESS', '2');
    expect((await post('/conversations')).status).toBe(200);
    expect((await post('/conversations')).status).toBe(200);
    expect((await post('/conversations')).status).toBe(429);
    expect(runtime).toHaveBeenCalledTimes(2);
  });
});
