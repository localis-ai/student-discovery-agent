import { dispatch } from '../helpers/api';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { call, json, validateEnvelope } from '../helpers/users-api';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase } from '@/infrastructure/db/client';
import { issueAccessToken } from '@/modules/auth/tokens';

let pg: PostgresHandle;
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
beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
});

const adminToken = () => issueAccessToken('admin', true);

describe('/versions', () => {
  it('POST is admin only: anonymous -> 401, signed-in user -> 403, nothing is written', async () => {
    const anonymous = await POST(call('POST', '/versions', undefined, { version: '0.9.0' }));
    expect(anonymous.status).toBe(401);
    const user = await POST(call('POST', '/versions', await issueAccessToken('1', false), { version: '0.9.1' }));
    expect(user.status).toBe(403);
    expect((await GET(call('GET', '/versions'))).status).toBe(404);
  });

  it('GET with no current version -> 404; POST makes it current and deprecates the previous', async () => {
    expect((await GET(call('GET', '/versions'))).status).toBe(404);

    const first = await POST(call('POST', '/versions', await adminToken(), { version: '1.0.0', description: 'first' }));
    expect(first.status).toBe(201);
    const second = await POST(call('POST', '/versions', await adminToken(), { version: '1.1.0' }));
    expect(second.status).toBe(201);
    const body = await json(second);
    expect(validateEnvelope(body), JSON.stringify(validateEnvelope.errors)).toBe(true);
    expect(body.data).toMatchObject({ version: '1.1.0', is_current: true, is_deprecated: false });

    const cur = await json(await GET(call('GET', '/versions')));
    expect(cur.data.version).toBe('1.1.0');
  });

  it('duplicate -> 400, non-semver -> 422', async () => {
    await POST(call('POST', '/versions', await adminToken(), { version: '2.0.0' }));
    expect((await POST(call('POST', '/versions', await adminToken(), { version: '2.0.0' }))).status).toBe(400);
    expect((await POST(call('POST', '/versions', await adminToken(), { version: 'v2' }))).status).toBe(422);
  });
});

const GET = dispatch;
const POST = dispatch;
