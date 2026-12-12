import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { handleProfileInteraction, parseProfileInteraction } from '@/modules/student-profile/interactions';
import { createProposal } from '@/modules/student-profile/student-profile.service';
import { recordPersonality } from '@/modules/student-profile/runtime-projections';
import { buildSnapshot } from '@/modules/student-profile/snapshot';
import { getProfile } from '@/modules/student-profile/student-profile.repository';

// T028: US1 write path against a real Postgres (testcontainers), through the same idempotent interaction
// handler the chat route uses.

let pg: PostgresHandle;

const OWNER = `own_${'a'.repeat(32)}`;
const OTHER = `own_${'b'.repeat(32)}`;
const CONV = 'conv_it_1';

beforeAll(async () => { pg = await startPostgres(); await migrateProduct(pg.url); });
afterAll(async () => { try { await closeProductDatabase(); } finally { await pg?.stop(); } });
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.profile_proposals, product.profile_skip_markers, product.audit_events, product.idempotency_records CASCADE`);
});

const db = () => getProductDatabase();

async function propose(fields: { field_key: string; value?: unknown; attributes?: unknown }[], ownerId = OWNER) {
  const r = await db().transaction(tx => createProposal(tx, { ownerId, conversationId: CONV, responseId: 'rsp_1', fields }));
  if (!('proposal_id' in r)) throw new Error('expected a proposal');
  return r;
}

function interaction(action: string, payload: unknown, key: string) {
  const parsed = parseProfileInteraction(JSON.stringify({
    schema_version: 1, idempotency_key: key, content: [{ type: 'interaction', action, payload }],
  }));
  if (!parsed) throw new Error('not a profile interaction');
  return parsed;
}

const confirm = (proposal_id: string, expected_profile_revision: number, key: string, ownerId = OWNER, values?: unknown) =>
  handleProfileInteraction(ownerId, CONV, interaction('confirm_profile', { proposal_id, expected_profile_revision, ...(values ? { values } : {}) }, key), { db: db() });

const revision = async (ownerId = OWNER) => (await getProfile(db(), ownerId))?.profile.profile_revision ?? 0;

describe('student profile US1 (integration)', () => {
  it('a proposal normalizes values but does not change the profile', async () => {
    const p = await propose([{ field_key: 'home_province', value: 'Tiền Giang' }, { field_key: 'entry_level', value: 'Đang học lớp 11' }]);
    expect(p.fields[0]).toMatchObject({ value: 'dong_thap', display: 'Đồng Tháp' });
    expect(await getProfile(db(), OWNER)).toBeUndefined();
    const snap = await buildSnapshot(db(), OWNER, CONV);
    expect(snap.pending_proposal_fields).toEqual(['entry_level', 'home_province']);
    expect(snap.profile_revision).toBe(0);
  });

  it('confirm raises the revision by exactly 1 and a retried message does not write again', async () => {
    const p = await propose([{ field_key: 'home_province', value: 'Tiền Giang' }, { field_key: 'gpa_latest', value: '8,5' }]);
    const first = await confirm(p.proposal_id, 0, 'msg-1');
    expect(first.data).toEqual({ action: 'confirm_profile', fields_written: ['home_province', 'gpa_latest'], profile_revision: 1 });
    expect(await revision()).toBe(1);

    const replay = await confirm(p.proposal_id, 0, 'msg-1');
    expect(replay.replayed).toBe(true);
    expect(await revision()).toBe(1);

    const record = await getProfile(db(), OWNER);
    expect(record!.fields.find(f => f.field_key === 'home_province')).toMatchObject({ value: 'dong_thap', source: 'student_confirmed' });
    const audits = await db().execute(sql`select action, details from product.audit_events order by at`);
    expect(audits.rows.map(r => r.action)).toEqual([
      'student_profile.proposal_resolved', 'student_profile.field_written', 'student_profile.field_written',
    ]);
    expect(JSON.stringify(audits.rows)).not.toContain('dong_thap');
  });

  it('a superseded or resolved proposal is 409 stale, a wrong expected revision is 409 CONFLICT_REVISION', async () => {
    const old = await propose([{ field_key: 'gpa_latest', value: 7 }]);
    await db().transaction(tx => recordPersonality(tx, { ownerId: OWNER, conversationId: CONV },
      { result_id: 'res_1', result_revision: 1, status: 'valid', house_id: 'h1' }));
    const newer = await propose([{ field_key: 'gpa_latest', value: 8 }]);
    await confirm(newer.proposal_id, 1, 'msg-a');

    await expect(confirm(old.proposal_id, 2, 'msg-b')).rejects.toMatchObject({ status: 409, code: 'CONFLICT_STALE_PROFILE_PROPOSAL' });
    await expect(confirm(newer.proposal_id, 2, 'msg-c')).rejects.toMatchObject({ status: 409, code: 'CONFLICT_STALE_PROFILE_PROPOSAL' });
    const again = await propose([{ field_key: 'school_name', value: 'THPT A' }]);
    await expect(confirm(again.proposal_id, 1, 'msg-d')).rejects.toMatchObject({ status: 409, code: 'CONFLICT_REVISION' });
    expect(await revision()).toBe(2);
  });

  it('gpa_latest = 11 is rejected with 422', async () => {
    await expect(propose([{ field_key: 'gpa_latest', value: 11 }])).rejects.toMatchObject({ status: 422, code: 'VAL_INVALID_PROFILE_VALUE' });
    await expect(handleProfileInteraction(OWNER, CONV, interaction('submit_profile_form',
      { form_id: 'frm_1', values: { gpa_latest: 11 }, expected_profile_revision: 0 }, 'msg-f'), { db: db() }))
      .rejects.toMatchObject({ status: 422, code: 'VAL_INVALID_PROFILE_VALUE' });
    expect(await revision()).toBe(0);
  });

  it('another owner cannot confirm (404) and does not see the proposal', async () => {
    const p = await propose([{ field_key: 'gpa_latest', value: 8 }]);
    await expect(confirm(p.proposal_id, 0, 'msg-x', OTHER)).rejects.toMatchObject({ status: 404 });
    expect((await buildSnapshot(db(), OTHER, CONV)).pending_proposal_fields).toEqual([]);
    expect(await revision(OTHER)).toBe(0);
  });

  it('skip records a per-conversation marker', async () => {
    const p = await propose([{ field_key: 'budget_tier', value: 'undecided' }]);
    await handleProfileInteraction(OWNER, CONV, interaction('skip_profile',
      { proposal_id: p.proposal_id, field_keys: ['budget_tier'] }, 'msg-s'), { db: db() });
    const snap = await buildSnapshot(db(), OWNER, CONV);
    expect(snap.skipped).toEqual(['budget_tier']);
    expect(snap.pending_proposal_fields).toEqual([]);
  });
});
