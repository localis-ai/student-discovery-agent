import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPostgres, type PostgresHandle } from '../helpers/postgres';
import { migrateProduct } from '@/infrastructure/db/migrate';
import { closeProductDatabase, getProductDatabase } from '@/infrastructure/db/client';
import { handleProfileInteraction, parseProfileInteraction } from '@/modules/student-profile/interactions';
import { claimInvitation } from '@/modules/student-profile/contact.service';
import { currentConsentPolicy } from '@/modules/student-profile/consent-policy';
import { recordPersonality } from '@/modules/student-profile/student-profile.service';
import { buildSnapshot } from '@/modules/student-profile/snapshot';
import { getProfile } from '@/modules/student-profile/student-profile.repository';

// T042: US2 contact capture and invitation claims against a real Postgres (testcontainers).

let pg: PostgresHandle;

const OWNER = `own_${'c'.repeat(32)}`;
const CONV = 'conv_contact_1';
const POLICY = currentConsentPolicy.policy_version;

beforeAll(async () => { pg = await startPostgres(); await migrateProduct(pg.url); });
afterAll(async () => { try { await closeProductDatabase(); } finally { await pg?.stop(); } });
beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', pg.url);
  vi.stubEnv('SECRET_KEY', 'integration-test-secret');
  // A consent grant queues a partner delivery built from the export (student_ref needs this key).
  vi.stubEnv('STUDENT_REF_SECRET', 's'.repeat(40));
  await getProductDatabase().execute(sql`TRUNCATE product.student_profiles, product.student_profile_fields,
    product.student_contacts, product.consent_records, product.contact_invitations, product.audit_events,
    product.idempotency_records CASCADE`);
});

const db = () => getProductDatabase();

function interaction(action: string, payload: unknown, key: string) {
  const parsed = parseProfileInteraction(JSON.stringify({
    schema_version: 1, idempotency_key: key, content: [{ type: 'interaction', action, payload }],
  }));
  if (!parsed) throw new Error('not a profile interaction');
  return parsed;
}

const contactPayload = (over: Record<string, unknown> = {}) => ({
  phone: '0901234567', age_group: '16_17', guardian_confirmed: false,
  consent: { policy_version: POLICY, scopes: ['contact', 'profile'] }, ...over,
});

const submit = (key: string, over: Record<string, unknown> = {}, conv = CONV) =>
  handleProfileInteraction(OWNER, conv, interaction('submit_contact', contactPayload(over), key), { db: db() });

const claim = (turn: number, trigger = 'assessment_completed') =>
  db().transaction(tx => claimInvitation(tx, OWNER, CONV, turn, trigger));

const rows = async (query: ReturnType<typeof sql>) => (await db().execute(query)).rows as Record<string, unknown>[];

describe('student profile US2 contact (integration)', () => {
  it('stores the normalized unverified number, a consent grant and bumps the revision once; replay does not write', async () => {
    const first = await submit('msg-1');
    expect(first.data).toEqual({ action: 'submit_contact', fields_written: ['contact'], profile_revision: 1 });
    const replay = await submit('msg-1');
    expect(replay.replayed).toBe(true);

    expect(await rows(sql`select phone_e164, verification_status, age_group from product.student_contacts`))
      .toEqual([{ phone_e164: '+84901234567', verification_status: 'unverified', age_group: '16_17' }]);
    const consents = await rows(sql`select kind, policy_version, scopes, source, conversation_id from product.consent_records`);
    expect(consents).toEqual([{ kind: 'grant', policy_version: POLICY, scopes: ['contact', 'profile'], source: 'chat', conversation_id: CONV }]);
    expect((await getProfile(db(), OWNER))!.profile.profile_revision).toBe(1);
    expect((await buildSnapshot(db(), OWNER, CONV)).contact).toEqual({ present: true });
  });

  it('a re-submit replaces the number and adds a new consent grant; audits never hold the full phone', async () => {
    await submit('msg-1');
    const second = await submit('msg-2', { phone: '+84 35 123 4567', age_group: '18_plus' });
    expect(second.data).toMatchObject({ profile_revision: 2 });
    expect(await rows(sql`select phone_e164, age_group from product.student_contacts`))
      .toEqual([{ phone_e164: '+84351234567', age_group: '18_plus' }]);
    expect(await rows(sql`select count(*)::int as n from product.consent_records where kind = 'grant'`)).toEqual([{ n: 2 }]);

    const audits = await rows(sql`select action, details from product.audit_events order by at`);
    expect(audits.map(a => a.action)).toEqual(['student_contact.saved', 'consent.granted', 'student_contact.saved', 'consent.granted']);
    const text = JSON.stringify(audits);
    for (const full of ['+84901234567', '0901234567', '901234567', '+84351234567', '351234567']) expect(text).not.toContain(full);
    expect(audits[2]!.details).toMatchObject({ phone_masked: '+8435***4567' });
  });

  it.each([
    ['under_16 without guardian', { age_group: 'under_16', guardian_confirmed: false }, 'VAL_CONSENT_REQUIRED'],
    ['a stale policy_version', { consent: { policy_version: 'draft-2020-01', scopes: ['contact'] } }, 'VAL_CONSENT_REQUIRED'],
    ['no contact scope', { consent: { policy_version: POLICY, scopes: ['profile', 'interests'] } }, 'VAL_CONSENT_REQUIRED'],
    ['an invalid phone', { phone: '0201234567' }, 'VAL_INVALID_PHONE'],
  ])('%s -> 422 %s and nothing is stored', async (_n, over, code) => {
    await expect(submit('msg-bad', over)).rejects.toMatchObject({ status: 422, code });
    expect(await rows(sql`select count(*)::int as n from product.student_contacts`)).toEqual([{ n: 0 }]);
    expect(await rows(sql`select count(*)::int as n from product.consent_records`)).toEqual([{ n: 0 }]);
    expect(await getProfile(db(), OWNER)).toBeUndefined();
  });

  it('under_16 with guardian confirmation is stored', async () => {
    await submit('msg-1', { age_group: 'under_16', guardian_confirmed: true });
    expect(await rows(sql`select age_group, guardian_confirmed from product.student_contacts`))
      .toEqual([{ age_group: 'under_16', guardian_confirmed: true }]);
  });

  it('marks the own invitation submitted and ignores one from another conversation', async () => {
    const c = await claim(3);
    if (!c.allowed) throw new Error('expected allowed');
    const other = await db().transaction(tx => claimInvitation(tx, OWNER, 'conv_other', 3, 'assessment_completed'));
    if (!other.allowed) throw new Error('expected allowed');
    await submit('msg-1', { invitation_id: c.invitation_id });
    await submit('msg-2', { invitation_id: other.invitation_id });
    const outcomes = await rows(sql`select conversation_id, outcome from product.contact_invitations order by conversation_id`);
    expect(outcomes).toEqual([{ conversation_id: CONV, outcome: 'submitted' }, { conversation_id: 'conv_other', outcome: 'shown' }]);
  });
});

describe('contact invitation claims (integration)', () => {
  it('applies the limit under concurrency: two parallel claims, only one more proactive invitation', async () => {
    expect(await claim(2)).toMatchObject({ allowed: true });
    // Two pool connections. The first claim keeps its transaction open after claiming; without the advisory lock
    // the second one would see only 1 proactive invitation and insert another before the first commits.
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const first = db().transaction(async tx => {
      const r = await claimInvitation(tx, OWNER, CONV, 10, 'fee_answered');
      await gate;
      return r;
    });
    await new Promise(r => setTimeout(r, 150));
    const second = db().transaction(tx => claimInvitation(tx, OWNER, CONV, 20, 'school_suggested'));
    await new Promise(r => setTimeout(r, 300));
    release();
    const results = await Promise.all([first, second]);
    expect(results[0]).toMatchObject({ allowed: true });
    expect(results.filter(r => r.allowed)).toHaveLength(1);
    expect(results.find(r => !r.allowed)).toMatchObject({ reason: 'limit_reached' });
    expect(await rows(sql`select count(*)::int as n from product.contact_invitations where proactive`)).toEqual([{ n: 2 }]);
  });

  it('dismiss blocks later proactive claims but not student_requested; retried claim returns the same id', async () => {
    const c = await claim(3);
    if (!c.allowed) throw new Error('expected allowed');
    expect(await claim(3)).toEqual(c);
    await handleProfileInteraction(OWNER, CONV, interaction('dismiss_contact_invite', { invitation_id: c.invitation_id }, 'msg-d'), { db: db() });
    await handleProfileInteraction(OWNER, CONV, interaction('dismiss_contact_invite', { invitation_id: c.invitation_id }, 'msg-d2'), { db: db() });
    expect(await claim(20, 'fee_answered')).toEqual({ allowed: false, reason: 'dismissed' });
    const requested = await claim(21, 'student_requested');
    expect(requested).toMatchObject({ allowed: true });
    expect(await rows(sql`select proactive, outcome from product.contact_invitations order by turn_index`))
      .toEqual([{ proactive: true, outcome: 'dismissed' }, { proactive: false, outcome: 'shown' }]);
  });

  it('dismissing an invitation of another conversation is 404', async () => {
    const c = await db().transaction(tx => claimInvitation(tx, OWNER, 'conv_other', 3, 'assessment_completed'));
    if (!c.allowed) throw new Error('expected allowed');
    await expect(handleProfileInteraction(OWNER, CONV, interaction('dismiss_contact_invite', { invitation_id: c.invitation_id }, 'msg-x'), { db: db() }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('no proactive invitation once a contact exists', async () => {
    await submit('msg-1');
    expect(await claim(5)).toEqual({ allowed: false, reason: 'has_contact' });
  });
});

describe('personality ordering (integration)', () => {
  it('a late valid event for an older result does not overwrite the newer one', async () => {
    const caller = { ownerId: OWNER, conversationId: CONV };
    await db().transaction(tx => recordPersonality(tx, caller,
      { result_id: 'res_new', result_revision: 1, status: 'valid', house_id: 'h_new', completed_at: '2026-12-09T10:00:00Z' }));
    const late = await db().transaction(tx => recordPersonality(tx, caller,
      { result_id: 'res_old', result_revision: 3, status: 'valid', house_id: 'h_old', completed_at: '2026-12-09T09:00:00Z' }));
    expect(late.fields_written).toEqual([]);
    const house = (await getProfile(db(), OWNER))!.fields.find(f => f.field_key === 'house');
    expect(house!.value).toEqual({ house_id: 'h_new' });
  });
});
