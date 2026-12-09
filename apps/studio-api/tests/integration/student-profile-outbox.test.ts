import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import type { ProfileWebhookEnv } from '@/config/env';
import { currentConsentPolicy } from '@/modules/student-profile/consent-policy';
import { handleProfileInteraction, parseProfileInteraction } from '@/modules/student-profile/interactions';
import { dispatch, enqueueConsentWithdrawn, type DispatchDeps } from '@/modules/student-profile/outbox';
import { recordDisplayName } from '@/modules/student-profile/student-profile.service';
import { consentRecords } from '@/infrastructure/db/schema';

// T059 (integration): outbox enqueue in the write transaction + dispatcher against a real Postgres and a local
// node:http receiver. Time is driven by the dispatcher's injected clock, never by waiting.

let pg: PostgresHandle;
let receiver: Server;
let url: string;

const SECRET = 'whsec_integration_0123456789abcdef0123';
const OWNER = `own_${'d'.repeat(32)}`;
const CONV = 'conv_outbox_1';

interface Received { headers: IncomingHttpHeaders; body: string }
let received: Received[] = [];
let responses: number[] = [];
let delayMs = 0;

beforeAll(async () => {
  pg = await startPostgres();
  await migrateProduct(pg.url);
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const status = responses.shift() ?? 200;
      setTimeout(() => { res.writeHead(status, { 'content-type': 'application/json' }).end('{"echo":"never stored"}'); }, delayMs);
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
  try { await closeProductDatabase(); } finally { await pg?.stop(); }
});

beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  vi.stubEnv('STUDENT_REF_SECRET', 's'.repeat(40));
  received = [];
  responses = [];
  delayMs = 0;
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.student_contacts, product.consent_records, product.contact_invitations, product.audit_events,
    product.idempotency_records, product.profile_deliveries CASCADE`);
});

const db = () => getProductDatabase();
const config = (): ProfileWebhookEnv => ({ enabled: true, url, keyId: 'k1', secret: SECRET });
const run = (over: Partial<DispatchDeps> = {}) => dispatch({ db: db(), config: config(), ...over });
const rows = async (query: ReturnType<typeof sql>) => (await db().execute(query)).rows as Record<string, unknown>[];
const deliveries = () => rows(sql`select delivery_id, kind, status, attempts, last_error, profile_revision, next_attempt_at, sent_at
  from product.profile_deliveries order by created_at`);

async function grant(key = 'msg-grant') {
  const parsed = parseProfileInteraction(JSON.stringify({
    schema_version: 1, idempotency_key: key, content: [{ type: 'interaction', action: 'submit_contact', payload: {
      phone: '0901234567', age_group: '18_plus', guardian_confirmed: false,
      consent: { policy_version: currentConsentPolicy.policy_version, scopes: ['contact', 'profile'] },
    } }],
  }));
  if (!parsed) throw new Error('not a profile interaction');
  return handleProfileInteraction(OWNER, CONV, parsed, { db: db() });
}

const writeName = (name: string) => db().transaction((tx) => recordDisplayName(tx, { ownerId: OWNER, conversationId: CONV }, name));

function verify(r: Received): boolean {
  const ts = String(r.headers['x-sda-timestamp']);
  const expected = Buffer.from(`v1=${createHmac('sha256', SECRET).update(`${ts}.${r.body}`).digest('hex')}`);
  const actual = Buffer.from(String(r.headers['x-sda-signature']));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

describe('student profile outbox (integration)', () => {
  it('consent grant -> one delivery, sent with a valid signature in one dispatch call', async () => {
    await grant();
    const [queued] = await deliveries();
    expect(queued).toMatchObject({ kind: 'profile.updated', status: 'pending', attempts: 0, profile_revision: 1 });

    expect(await run()).toMatchObject({ claimed: 1, sent: 1, failed: 0, retried: 0 });
    expect(received).toHaveLength(1);
    const [req] = received;
    expect(verify(req!)).toBe(true);
    expect(req!.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8', 'idempotency-key': queued!.delivery_id,
      'x-sda-event': 'profile.updated', 'x-sda-key-id': 'k1',
    });
    expect(Math.abs(Number(req!.headers['x-sda-timestamp']) - Date.now() / 1000)).toBeLessThan(30);
    const body = JSON.parse(req!.body);
    expect(body).toMatchObject({ event: 'profile.updated', delivery_id: queued!.delivery_id });
    expect(body.data).toMatchObject({ schema_version: 'student_profile.export.v1', profile_revision: 1,
      contact: { phone: '+84901234567' } });
    expect(body.data.student_ref).toMatch(/^stu_/);
    expect(body.occurred_at).toBe(body.data.updated_at);

    const [sent] = await deliveries();
    expect(sent).toMatchObject({ status: 'sent', attempts: 1, last_error: null });
    expect(sent!.sent_at).not.toBeNull();
    expect(await rows(sql`select action, outcome, details->>'delivery_id' as id from product.audit_events
      where action like 'profile_delivery.%'`)).toEqual([{ action: 'profile_delivery.sent', outcome: 'success', id: queued!.delivery_id }]);
    // Nothing left to send.
    expect(await run()).toMatchObject({ claimed: 0 });
  });

  it('503 x3 then 200: retried on schedule with the same Idempotency-Key and body, final sent', async () => {
    await grant();
    responses = [503, 503, 503, 200];
    const t0 = Date.now();
    const at = (ms: number) => () => new Date(t0 + ms);

    expect(await run({ now: at(0) })).toMatchObject({ retried: 1 });
    let [row] = await deliveries();
    expect(row).toMatchObject({ status: 'pending', attempts: 1, last_error: 'http_503' });
    const next1 = new Date(String(row!.next_attempt_at)).getTime() - t0;
    expect(next1).toBeGreaterThanOrEqual(54_000);
    expect(next1).toBeLessThanOrEqual(66_000);
    // Not due yet.
    expect(await run({ now: at(30_000) })).toMatchObject({ claimed: 0 });

    expect(await run({ now: at(2 * 60_000) })).toMatchObject({ retried: 1 });
    [row] = await deliveries();
    const next2 = new Date(String(row!.next_attempt_at)).getTime() - (t0 + 2 * 60_000);
    expect(next2).toBeGreaterThanOrEqual(270_000);
    expect(next2).toBeLessThanOrEqual(330_000);

    expect(await run({ now: at(10 * 60_000) })).toMatchObject({ retried: 1 });
    expect(await run({ now: at(30 * 60_000) })).toMatchObject({ sent: 1 });

    [row] = await deliveries();
    expect(row).toMatchObject({ status: 'sent', attempts: 4, last_error: null });
    expect(received).toHaveLength(4);
    expect(new Set(received.map((r) => r.headers['idempotency-key']))).toEqual(new Set([row!.delivery_id]));
    expect(new Set(received.map((r) => r.body)).size).toBe(1);
    expect(received.every(verify)).toBe(true);
  });

  it('exhausting the schedule (7 attempts) marks the delivery failed', async () => {
    await grant();
    responses = Array(7).fill(500);
    const t0 = Date.now();
    for (let i = 0; i < 7; i++) await run({ now: () => new Date(t0 + i * 2 * 86_400_000) });
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'failed', attempts: 7, last_error: 'http_500' });
    expect(received).toHaveLength(7);
  });

  it('400 -> failed immediately, audited, never retried', async () => {
    await grant();
    responses = [400];
    expect(await run()).toMatchObject({ failed: 1 });
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'failed', attempts: 1, last_error: 'http_400' });
    expect(await run({ now: () => new Date(Date.now() + 7 * 86_400_000) })).toMatchObject({ claimed: 0 });
    expect(received).toHaveLength(1);
    expect(await rows(sql`select action, outcome, details->>'last_error' as err from product.audit_events
      where action like 'profile_delivery.%'`)).toEqual([{ action: 'profile_delivery.failed', outcome: 'rejected', err: 'http_400' }]);
  });

  it('a rolled-back profile write leaves no delivery; the committed one queues it', async () => {
    await grant();
    await db().execute(sql`delete from product.profile_deliveries`);
    await expect(db().transaction(async (tx) => {
      await recordDisplayName(tx, { ownerId: OWNER, conversationId: CONV }, 'Lan');
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await deliveries()).toEqual([]);

    await writeName('Lan');
    expect(await deliveries()).toHaveLength(1);
  });

  it('no consent -> profile writes queue nothing', async () => {
    await writeName('Lan');
    await writeName('Lan Anh');
    expect(await deliveries()).toEqual([]);
    expect(await run()).toMatchObject({ claimed: 0 });
    expect(received).toEqual([]);
  });

  it('writes within 10 s coalesce into the pending row at the latest revision', async () => {
    await grant();
    await writeName('Lan');
    await writeName('Lan Anh');
    const all = await deliveries();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: 'pending', attempts: 0, profile_revision: 3 });
    await run();
    expect(JSON.parse(received[0]!.body).data).toMatchObject({ profile_revision: 3, contact: { display_name: 'Lan Anh' } });

    // Already sent -> the next write gets its own row with a higher revision (scenario 2).
    await writeName('Lan Chi');
    const after = await deliveries();
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ status: 'pending', profile_revision: 4 });
  });

  it('two concurrent dispatch() calls send each delivery once', async () => {
    await grant();
    delayMs = 200;
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.sent + b.sent).toBe(1);
    expect(a.claimed + b.claimed).toBe(1);
    expect(received).toHaveLength(1);
    expect((await deliveries())[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('disabled webhook sends nothing and leaves deliveries pending', async () => {
    await grant();
    expect(await run({ config: { enabled: false } })).toMatchObject({ claimed: 0 });
    expect((await deliveries())[0]).toMatchObject({ status: 'pending', attempts: 0 });
    expect(received).toEqual([]);
  });

  it('consent withdrawal cancels unsent profile data and queues consent.withdrawn', async () => {
    await grant();
    const withdrawn = await db().transaction(async (tx) => {
      await tx.insert(consentRecords).values({
        consent_id: 'cns_withdraw_1', owner_id: OWNER, kind: 'withdraw', policy_version: currentConsentPolicy.policy_version,
        scopes: [], source: 'profile_screen',
      });
      return enqueueConsentWithdrawn(tx, OWNER, 'cns_withdraw_1');
    });
    const all = await deliveries();
    expect(all.map((d) => [d.kind, d.status, d.last_error])).toEqual([
      ['profile.updated', 'failed', 'consent_withdrawn'],
      ['consent.withdrawn', 'pending', null],
    ]);
    // Later profile writes no longer queue anything (latest consent is a withdraw).
    await writeName('Lan');
    expect(await deliveries()).toHaveLength(2);

    await run();
    expect(received).toHaveLength(1);
    const body = JSON.parse(received[0]!.body);
    expect(received[0]!.headers['x-sda-event']).toBe('consent.withdrawn');
    expect(body).toMatchObject({ event: 'consent.withdrawn', delivery_id: withdrawn,
      data: { consent_id: 'cns_withdraw_1' } });
    expect(body.data.student_ref).toMatch(/^stu_/);
    expect(Object.keys(body.data).sort()).toEqual(['consent_id', 'student_ref', 'withdrawn_at']);
    expect(verify(received[0]!)).toBe(true);
  });
});
