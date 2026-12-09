/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers read untyped JSON envelopes */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { dispatch } from '../helpers/api';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { issueAccessToken } from '@/modules/auth/tokens';
import { currentConsentPolicy } from '@/modules/student-profile/consent-policy';
import { handleProfileInteraction, parseProfileInteraction } from '@/modules/student-profile/interactions';
import { withdrawConsent } from '@/modules/student-profile/me.service';

// T060: admin outbox list + retry against a real Postgres.

let pg: PostgresHandle;
const OWNER = `own_${'c'.repeat(32)}`;

beforeAll(async () => { pg = await startPostgres(); await migrateProduct(pg.url); });
afterAll(async () => { try { await closeProductDatabase(); } finally { await pg?.stop(); } });
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  vi.stubEnv('STUDENT_REF_SECRET', 'd'.repeat(40));
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.student_contacts, product.consent_records, product.audit_events, product.idempotency_records,
    product.profile_deliveries CASCADE`);
});

const db = () => getProductDatabase();
const rows = async (query: ReturnType<typeof sql>) => (await db().execute(query)).rows as Record<string, unknown>[];

async function admin(method: string, path: string, body?: unknown) {
  const token = await issueAccessToken('admin', true);
  return dispatch(new Request(`http://localhost/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

async function grant() {
  const parsed = parseProfileInteraction(JSON.stringify({ schema_version: 1, idempotency_key: 'g1', content: [{ type: 'interaction',
    action: 'submit_contact', payload: { phone: '0901234567', age_group: '18_plus', guardian_confirmed: false,
      consent: { policy_version: currentConsentPolicy.policy_version, scopes: ['contact', 'profile'] } } }] }));
  await handleProfileInteraction(OWNER, 'conv_d_1', parsed!, { db: db() });
}
const fail = (error: string | null = 'http_500') => db().execute(sql`update product.profile_deliveries
  set status = 'failed', attempts = 7, last_error = ${error} where kind = 'profile.updated'`);
const deliveryId = async (kind = 'profile.updated') =>
  String((await rows(sql`select delivery_id from product.profile_deliveries where kind = ${kind}`))[0]!.delivery_id);

describe('admin profile deliveries (integration)', () => {
  it('lists without payload, filters by status, reports webhook_configured', async () => {
    expect((await dispatch(new Request('http://localhost/api/v1/admin/profile-deliveries'))).status).toBe(401);
    await grant();
    const res = await admin('GET', '/admin/profile-deliveries');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.webhook_configured).toBe(false);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({ kind: 'profile.updated', status: 'pending', attempts: 0, last_error: null, sent_at: null });
    expect(body.data.items[0].student_ref).toMatch(/^stu_/);
    expect(JSON.stringify(body)).not.toContain('payload');
    expect(JSON.stringify(body)).not.toContain('0901234567');
    expect((await (await admin('GET', '/admin/profile-deliveries?status=failed')).json() as any).data.items).toHaveLength(0);
    expect((await admin('GET', '/admin/profile-deliveries?status=bogus')).status).toBe(422);
  });

  it('retry: failed -> pending, attempts reset, audited; pending/sent rows refused; unknown 404', async () => {
    await grant();
    const id = await deliveryId();
    expect((await admin('POST', `/admin/profile-deliveries/${id}:retry`)).status).toBe(409);
    await fail();
    const res = await admin('POST', `/admin/profile-deliveries/${id}:retry`);
    expect(res.status).toBe(200);
    expect((await res.json() as any).data).toMatchObject({ delivery_id: id, status: 'pending', attempts: 0, last_error: null });
    expect(await rows(sql`select status, attempts from product.profile_deliveries where delivery_id = ${id}`)).toEqual([{ status: 'pending', attempts: 0 }]);
    expect(await rows(sql`select actor, action from product.audit_events where action = 'profile_delivery.requeued'`))
      .toEqual([{ actor: 'admin', action: 'profile_delivery.requeued' }]);
    expect((await admin('POST', '/admin/profile-deliveries/dlv_missing:retry')).status).toBe(404);
    expect((await admin('POST', `/admin/profile-deliveries/${id}`)).status).toBe(404);
  });

  it('retry refuses rows cancelled by a withdrawal and rows whose owner no longer consents', async () => {
    await grant();
    const id = await deliveryId();
    await db().transaction((tx) => withdrawConsent(tx, OWNER)); // cancels the pending row: failed + consent_withdrawn
    const cancelled = await admin('POST', `/admin/profile-deliveries/${id}:retry`);
    expect(cancelled.status).toBe(409);
    expect((await cancelled.json() as any).error.message).toContain('rút đồng ý');

    await fail('http_500'); // same row failing for another reason, but the latest consent is a withdraw
    const noConsent = await admin('POST', `/admin/profile-deliveries/${id}:retry`);
    expect(noConsent.status).toBe(409);
    expect(await rows(sql`select status from product.profile_deliveries where delivery_id = ${id}`)).toEqual([{ status: 'failed' }]);

    // The retraction itself may be retried while the owner is still withdrawn.
    const wid = await deliveryId('consent.withdrawn');
    await db().execute(sql`update product.profile_deliveries set status = 'failed', attempts = 7, last_error = 'http_500' where delivery_id = ${wid}`);
    expect((await admin('POST', `/admin/profile-deliveries/${wid}:retry`)).status).toBe(200);
  });
});
