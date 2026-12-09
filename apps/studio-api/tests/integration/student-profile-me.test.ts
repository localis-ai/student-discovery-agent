/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers read untyped JSON envelopes */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { dispatch } from '../helpers/api';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { ownerCookieValue } from '@/modules/conversations/owner';
import { currentConsentPolicy } from '@/modules/student-profile/consent-policy';
import { buildExport } from '@/modules/student-profile/export';
import { handleProfileInteraction, parseProfileInteraction } from '@/modules/student-profile/interactions';
import { createProposal } from '@/modules/student-profile/student-profile.service';

// T062: the student's own profile screen API against a real Postgres (no runtime, no webhook).

let pg: PostgresHandle;
const OWNER = `own_${'a'.repeat(32)}`;
const OTHER = `own_${'b'.repeat(32)}`;
const CONV = 'conv_me_1';

beforeAll(async () => { pg = await startPostgres(); await migrateProduct(pg.url); });
afterAll(async () => { try { await closeProductDatabase(); } finally { await pg?.stop(); } });
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  vi.stubEnv('STUDENT_REF_SECRET', 'm'.repeat(40));
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.student_contacts, product.consent_records, product.contact_invitations, product.audit_events,
    product.idempotency_records, product.profile_deliveries, product.profile_proposals CASCADE`);
});

const db = () => getProductDatabase();
const rows = async (query: ReturnType<typeof sql>) => (await db().execute(query)).rows as Record<string, unknown>[];

function call(method: string, path: string, owner: string | undefined, body?: unknown, headers: Record<string, string> = {}) {
  return dispatch(new Request(`http://localhost/api/v1${path}`, {
    method,
    headers: {
      'content-type': 'application/json', origin: 'http://localhost',
      ...(owner ? { cookie: `sda_owner=${ownerCookieValue(owner)}` } : {}), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

async function interact(owner: string, key: string, action: string, payload: unknown) {
  const parsed = parseProfileInteraction(JSON.stringify({ schema_version: 1, idempotency_key: key, content: [{ type: 'interaction', action, payload }] }));
  if (!parsed) throw new Error('not a profile interaction');
  return handleProfileInteraction(owner, CONV, parsed, { db: db() });
}

async function seed(owner = OWNER) {
  await interact(owner, `grant-${owner}`, 'submit_contact', {
    phone: '0901234567', age_group: '18_plus', guardian_confirmed: false,
    consent: { policy_version: currentConsentPolicy.policy_version, scopes: ['contact', 'profile'] },
  });
  await interact(owner, `form-${owner}`, 'submit_profile_form', { form_id: 'frm_1', values: { home_province: 'Tiền Giang', display_name: 'Lan' } });
}

describe('student profile screen API (integration)', () => {
  it('GET: groups with label/value/display/source, masked contact, consent granted; 404 without profile', async () => {
    expect((await call('GET', '/me/student-profile', OWNER)).status).toBe(404);
    expect((await call('GET', '/me/student-profile', undefined)).status).toBe(401);
    await seed();
    await db().transaction((tx) => createProposal(tx, { ownerId: OWNER, conversationId: CONV, fields: [{ field_key: 'gpa_latest', value: 8.5 }] }));

    const res = await call('GET', '/me/student-profile', OWNER);
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: any };
    expect(data.profile_revision).toBeGreaterThanOrEqual(1);
    const personal = data.groups.find((g: any) => g.group === 'personal');
    expect(personal.label).toBe('Thông tin cá nhân');
    const province = personal.fields.find((f: any) => f.field_key === 'home_province');
    expect(province).toMatchObject({ label: 'Tỉnh/thành quê quán', value: 'dong_thap', display: 'Đồng Tháp', source: 'student_form', editable: true });
    expect(typeof province.confirmed_at).toBe('string');
    expect(province.input.kind).toBe('province');
    const empty = data.groups.find((g: any) => g.group === 'academic').fields.find((f: any) => f.field_key === 'gpa_latest');
    expect(empty).toMatchObject({ value: null, display: null, source: null });
    expect(data.groups.find((g: any) => g.group === 'personality')).toBeUndefined();
    expect(data.pending_proposals).toHaveLength(1);
    expect(data.pending_proposals[0].fields[0]).toMatchObject({ field_key: 'gpa_latest', display: '8.5' });
    expect(data.contact).toEqual({ present: true, phone_masked: '+8490***4567', verification: 'unverified' });
    expect(data.consent).toMatchObject({ status: 'granted', policy_version: currentConsentPolicy.policy_version });
    expect(JSON.stringify(data)).not.toContain('+84901234567');
  });

  it('PATCH: changes a value and bumps the revision; export shows it; idempotent replay; revision conflict; clear', async () => {
    await seed();
    const before = (await (await call('GET', '/me/student-profile', OWNER)).json() as any).data.profile_revision as number;

    const res = await call('PATCH', '/me/student-profile', OWNER, {
      expected_profile_revision: before, idempotency_key: 'patch-1', set: { home_province: 'Vĩnh Long' },
    });
    expect(res.status).toBe(200);
    const { data } = await res.json() as any;
    expect(data).toMatchObject({ fields_written: ['home_province'], profile_revision: before + 1 });
    expect(await rows(sql`select value, source from product.student_profile_fields where owner_id = ${OWNER} and field_key = 'home_province'`))
      .toEqual([{ value: 'vinh_long', source: 'student_form' }]);
    expect((await buildExport(db(), OWNER))!.profile!.home_province!.value).toBe('vinh_long');

    const replay = await call('PATCH', '/me/student-profile', OWNER, {
      expected_profile_revision: before, idempotency_key: 'patch-1', set: { home_province: 'Vĩnh Long' },
    });
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).data.profile_revision).toBe(before + 1);
    expect((await call('PATCH', '/me/student-profile', OWNER, { idempotency_key: 'patch-1', set: { home_province: 'An Giang' } })).status).toBe(409);

    const stale = await call('PATCH', '/me/student-profile', OWNER, { expected_profile_revision: before, idempotency_key: 'patch-2', set: { display_name: 'Mai' } });
    expect(stale.status).toBe(409);
    expect((await stale.json() as any).error.code).toBe('CONFLICT_REVISION');

    const cleared = await call('PATCH', '/me/student-profile', OWNER, { idempotency_key: 'patch-3', clear: ['home_province'] });
    expect(cleared.status).toBe(200);
    expect((await cleared.json() as any).data.fields_written).toEqual(['home_province']);
    expect(await rows(sql`select 1 from product.student_profile_fields where owner_id = ${OWNER} and field_key = 'home_province'`)).toHaveLength(0);
  });

  it('PATCH: personality keys rejected with 422 VAL_INVALID_REQUEST; cross-site rejected', async () => {
    await seed();
    const res = await call('PATCH', '/me/student-profile', OWNER, { idempotency_key: 'patch-p', set: { house: 'x' } });
    expect(res.status).toBe(422);
    const body = await res.json() as any;
    expect(body.error.code).toBe('VAL_INVALID_REQUEST');
    expect(body.error.message).toContain('tính cách');
    expect((await call('PATCH', '/me/student-profile', OWNER, { idempotency_key: 'patch-q', clear: ['strengths'] })).status).toBe(422);
    const cross = await call('PATCH', '/me/student-profile', OWNER, { idempotency_key: 'patch-c', set: { display_name: 'X' } }, { origin: 'http://evil.example' });
    expect(cross.status).toBe(403);
  });

  it('confirm proposal: writes the proposed value as student_confirmed; a second confirm is 409; other owner 404', async () => {
    await seed();
    const created = await db().transaction((tx) => createProposal(tx, { ownerId: OWNER, conversationId: CONV, fields: [{ field_key: 'gpa_latest', value: 8.5 }] }));
    const id = (created as { proposal_id: string }).proposal_id;
    expect((await call('POST', `/me/student-profile/proposals/${id}:confirm`, OTHER, {})).status).toBe(404);
    const ok = await call('POST', `/me/student-profile/proposals/${id}:confirm`, OWNER, {});
    expect(ok.status).toBe(200);
    expect(await rows(sql`select value, source from product.student_profile_fields where owner_id = ${OWNER} and field_key = 'gpa_latest'`))
      .toEqual([{ value: 8.5, source: 'student_confirmed' }]);
    expect((await call('POST', `/me/student-profile/proposals/${id}:confirm`, OWNER, {})).status).toBe(409);
  });

  it('withdraw: consent.withdrawn queued, pending profile rows cancelled, export excludes the owner; second withdraw 409', async () => {
    await seed();
    expect(await buildExport(db(), OWNER)).not.toBeNull();
    const res = await call('POST', '/me/consents:withdraw', OWNER, { idempotency_key: 'wd-1' });
    expect(res.status).toBe(200);
    const { data } = await res.json() as any;
    expect(data.consent_id).toMatch(/^cns_/);
    expect(await buildExport(db(), OWNER)).toBeNull();
    expect(await rows(sql`select kind, status, last_error from product.profile_deliveries order by kind`)).toEqual([
      { kind: 'consent.withdrawn', status: 'pending', last_error: null },
      { kind: 'profile.updated', status: 'failed', last_error: 'consent_withdrawn' },
    ]);
    expect(await rows(sql`select kind, source from product.consent_records where owner_id = ${OWNER} order by kind`))
      .toEqual([{ kind: 'grant', source: 'chat' }, { kind: 'withdraw', source: 'profile_screen' }]);

    const replay = await call('POST', '/me/consents:withdraw', OWNER, { idempotency_key: 'wd-1' });
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).data.consent_id).toBe(data.consent_id);
    const again = await call('POST', '/me/consents:withdraw', OWNER, { idempotency_key: 'wd-2' });
    expect(again.status).toBe(409);
    expect((await again.json() as any).error.message).toContain('chưa chia sẻ');

    const view = (await (await call('GET', '/me/student-profile', OWNER)).json() as any).data;
    expect(view.consent.status).toBe('withdrawn');
  });

  it('GET: an owner with only pending proposals sees them (200), with an empty profile', async () => {
    await db().transaction((tx) => createProposal(tx, { ownerId: OTHER, conversationId: CONV, fields: [{ field_key: 'gpa_latest', value: 8.5 }] }));
    const res = await call('GET', '/me/student-profile', OTHER);
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: any };
    expect(data.profile_revision).toBe(0);
    expect(data.pending_proposals).toEqual([expect.objectContaining({ fields: [expect.objectContaining({ field_key: 'gpa_latest', value: 8.5 })] })]);
  });

  it('another owner never sees this profile (404) and cannot withdraw it', async () => {
    await seed();
    expect((await call('GET', '/me/student-profile', OTHER)).status).toBe(404);
    expect((await call('POST', '/me/consents:withdraw', OTHER, { idempotency_key: 'wd-x' })).status).toBe(409);
    expect(await buildExport(db(), OWNER)).not.toBeNull();
  });
});
