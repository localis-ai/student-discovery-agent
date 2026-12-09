import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { dispatch } from '../helpers/api';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { issueAccessToken } from '@/modules/auth/tokens';
import { consentRecords } from '@/infrastructure/db/schema';
import { buildExport } from '@/modules/student-profile/export';

// T051-T053: admin export of consented profiles (CSV + JSON) against a real Postgres.

let pg: PostgresHandle;
const schema = JSON.parse(readFileSync(resolve(__dirname, '../../../../contracts/schemas/student_profile.export.v1.schema.json'), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', true);
const validate = ajv.compile(schema);

beforeAll(async () => { pg = await startPostgres(); await migrateProduct(pg.url); });
afterAll(async () => { try { await closeProductDatabase(); } finally { await pg?.stop(); } });
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  vi.stubEnv('STUDENT_REF_SECRET', 'r'.repeat(40));
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.student_contacts, product.consent_records, product.audit_events CASCADE`);
});

const db = () => getProductDatabase();

async function seed(owner: string, phone: string, name: string, opts: { withdrawn?: boolean } = {}) {
  await db().execute(sql`insert into product.student_profiles (owner_id, profile_revision) values (${owner}, 2)`);
  await db().execute(sql`insert into product.student_contacts (owner_id, phone_e164, age_group) values (${owner}, ${phone}, '18_plus')`);
  await db().execute(sql`insert into product.student_profile_fields (owner_id, field_key, value, source, catalog_version) values
    (${owner}, 'display_name', ${JSON.stringify(name)}::jsonb, 'student_form', 'v1'),
    (${owner}, 'home_province', '"dong_thap"'::jsonb, 'student_confirmed', 'v1'),
    (${owner}, 'other_constraints', ${JSON.stringify('Muốn học gần nhà, "có học bổng"; =cmd')}::jsonb, 'student_confirmed', 'v1')`);
  await db().insert(consentRecords).values({
    consent_id: `cns_g_${owner}`, owner_id: owner, kind: 'grant', policy_version: 'v1', scopes: ['contact', 'profile'],
    age_group: '18_plus', guardian_confirmed: false, source: 'chat', created_at: new Date(Date.now() - 60_000),
  });
  if (opts.withdrawn) {
    await db().insert(consentRecords).values({
      consent_id: `cns_w_${owner}`, owner_id: owner, kind: 'withdraw', policy_version: 'v1', scopes: [], source: 'profile_screen',
    });
  }
}

const get = async (path: string, token?: string) =>
  dispatch(new Request(`http://localhost/api/v1${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));

describe('student profile export (integration)', () => {
  it('CSV: BOM, header + one row per consented owner, Vietnamese intact; withdrawn owner excluded; audited', async () => {
    await seed('own_1', '+84901234567', 'Nguyễn Thị Lan');
    await seed('own_2', '+84351234567', 'Trần Đức Anh');
    await seed('own_3', '+84971234567', 'Đã Rút', { withdrawn: true });
    const admin = await issueAccessToken('admin', true);

    const res = await get('/admin/student-profiles/export?format=csv', admin);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="ho-so-hoc-sinh-\d{8}\.csv"$/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    const lines = text.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[0]!.startsWith('student_ref,updated_at,display_name,phone')).toBe(true);
    expect(text).toContain('Nguyễn Thị Lan');
    expect(text).toContain('Trần Đức Anh');
    expect(text).toContain('Đồng Tháp');
    expect(text).toContain('"Muốn học gần nhà, ""có học bổng""; =cmd"');
    expect(text).not.toContain('Đã Rút');
    expect(text).not.toContain('+84971234567');

    const audit = (await db().execute(sql`select actor, action, details from product.audit_events`)).rows;
    expect(audit).toEqual([{ actor: 'admin', action: 'student_profiles.exported',
      details: { format: 'csv', updated_from: null, updated_to: null, count: 2, completed: true } }]);
  });

  it('JSON: array of items valid against student_profile.export.v1, only profile scope present', async () => {
    await seed('own_1', '+84901234567', 'Nguyễn Thị Lan');
    await seed('own_2', '+84351234567', 'Trần Đức Anh');
    await seed('own_3', '+84971234567', 'Đã Rút', { withdrawn: true });
    const admin = await issueAccessToken('admin', true);

    const res = await get('/admin/student-profiles/export?format=json', admin);
    expect(res.headers.get('content-disposition')).toMatch(/\.json"$/);
    const items = await res.json() as { consent: { scopes: string[] }; personality?: unknown; interests?: unknown; profile: { home_province: { value: string } }; contact: { display_name: string }; student_ref: string }[];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
      expect(item.consent.scopes).toEqual(['contact', 'profile']);
      expect(item.personality).toBeUndefined();
      expect(item.interests).toBeUndefined();
      expect(item.profile.home_province.value).toBe('dong_thap');
    }
    expect(await buildExport(db(), 'own_3')).toBeNull();
    expect((await buildExport(db(), 'own_1'))!.student_ref).toBe(items.find(i => i.contact.display_name === 'Nguyễn Thị Lan')!.student_ref);
  });

  it('filters by updated window (date-only updated_to is inclusive of that day)', async () => {
    await seed('own_1', '+84901234567', 'Nguyễn Thị Lan');
    const admin = await issueAccessToken('admin', true);
    const today = new Date().toISOString().slice(0, 10);
    expect(await (await get(`/admin/student-profiles/export?format=json&updated_from=${today}&updated_to=${today}`, admin)).json()).toHaveLength(1);
    expect(await (await get('/admin/student-profiles/export?format=json&updated_to=2020-01-01', admin)).json()).toHaveLength(0);
    expect((await get('/admin/student-profiles/export?format=json&updated_from=nope', admin)).status).toBe(422);
    expect((await get('/admin/student-profiles/export?format=xml', admin)).status).toBe(422);
  });

  it('stats count profiles, phones, current consents and field fills', async () => {
    await seed('own_1', '+84901234567', 'A');
    await seed('own_3', '+84971234567', 'C', { withdrawn: true });
    const admin = await issueAccessToken('admin', true);
    const res = await get('/admin/student-profiles/stats', admin);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({
      profiles: 2, with_phone: 2, with_consent: 1,
      field_counts: { display_name: 2, home_province: 2, other_constraints: 2 },
    });
  });

  it('requires an admin', async () => {
    const user = await issueAccessToken('123', false);
    for (const path of ['/admin/student-profiles/export', '/admin/student-profiles/stats']) {
      expect((await get(path)).status).toBe(401);
      expect((await get(path, user)).status).toBe(403);
    }
    expect(await db().execute(sql`select 1 from product.audit_events`).then(r => r.rows)).toEqual([]);
  });
});
