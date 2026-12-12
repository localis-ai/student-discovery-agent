import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductExecutor } from '@/infrastructure/db/client';

/** In-memory stand-in for student-profile.repository: same contracts, one owner store per test. */
const mem = vi.hoisted(() => {
  interface Field { owner_id: string; field_key: string; value: unknown; attributes: Record<string, unknown>; source: string;
    field_revision: number; catalog_version: string; proposal_id: string | null; conversation_id: string | null }
  interface Proposal { proposal_id: string; owner_id: string; conversation_id: string; response_id: string; target_step: string | null;
    fields: { field_key: string; value?: unknown; attributes?: Record<string, unknown> }[]; base_field_revisions: Record<string, number>;
    status: string; expires_at: Date }
  const state = {
    profiles: new Map<string, { owner_id: string; profile_revision: number; personality_status: string }>(),
    fields: new Map<string, Field>(),
    proposals: new Map<string, Proposal>(),
    skips: new Set<string>(),
    audits: [] as { actor: string; action: string; ownerId: string; details: Record<string, unknown> }[],
    seq: 0,
  };
  const fk = (o: string, k: string) => `${o}|${k}`;
  const repo = {
    lockOwnerProfile: vi.fn(async () => {}),
    getProfileRevision: async (_db: unknown, o: string) => state.profiles.get(o)?.profile_revision ?? 0,
    getProfile: async (_db: unknown, o: string) => {
      const profile = state.profiles.get(o);
      return profile ? { profile, fields: [...state.fields.values()].filter((f) => f.owner_id === o) } : undefined;
    },
    getFieldRow: async (_db: unknown, o: string, k: string) => state.fields.get(fk(o, k)),
    getFieldRevisions: async (_db: unknown, o: string, keys: string[]) =>
      Object.fromEntries(keys.map((k) => [k, state.fields.get(fk(o, k))?.field_revision ?? 0])),
    touchProfile: async (_db: unknown, o: string) => {
      const p = state.profiles.get(o);
      if (!p) { state.profiles.set(o, { owner_id: o, profile_revision: 1, personality_status: 'none' }); return 1; }
      p.profile_revision += 1;
      return p.profile_revision;
    },
    writeFieldRow: async (_db: unknown, i: { ownerId: string; fieldKey: string; value: unknown; attributes?: Record<string, unknown>;
      source: string; catalogVersion: string; proposalId?: string | null; conversationId?: string | null }) => {
      if (!state.profiles.has(i.ownerId)) throw new Error('FK: profile missing');
      const prev = state.fields.get(fk(i.ownerId, i.fieldKey));
      const row: Field = { owner_id: i.ownerId, field_key: i.fieldKey, value: i.value, attributes: i.attributes ?? {}, source: i.source,
        field_revision: (prev?.field_revision ?? 0) + 1, catalog_version: i.catalogVersion, proposal_id: i.proposalId ?? null,
        conversation_id: i.conversationId ?? null };
      state.fields.set(fk(i.ownerId, i.fieldKey), row);
      return row.field_revision;
    },
    removeFieldRow: async (_db: unknown, o: string, k: string) => state.fields.delete(fk(o, k)),
    setPersonalityStatus: async (_db: unknown, o: string, s: string) => { state.profiles.get(o)!.personality_status = s; },
    insertProposal: async (_db: unknown, i: { ownerId: string; conversationId: string; responseId: string; targetStep?: string | null;
      fields: Proposal['fields']; baseFieldRevisions: Record<string, number>; expiresAt: Date }) => {
      const row: Proposal = { proposal_id: `prp_${++state.seq}`, owner_id: i.ownerId, conversation_id: i.conversationId,
        response_id: i.responseId, target_step: i.targetStep ?? null, fields: i.fields, base_field_revisions: i.baseFieldRevisions,
        status: 'pending', expires_at: i.expiresAt };
      state.proposals.set(row.proposal_id, row);
      return row;
    },
    getProposal: async (_db: unknown, o: string, id: string) => {
      const p = state.proposals.get(id);
      return p && p.owner_id === o ? p : undefined;
    },
    resolveProposal: async (_db: unknown, id: string, status: string) => {
      const p = state.proposals.get(id);
      if (!p || p.status !== 'pending') return false;
      p.status = status;
      return true;
    },
    supersedePendingProposals: async (_db: unknown, o: string, keys: string[]) => {
      const ids = [...state.proposals.values()]
        .filter((p) => p.owner_id === o && p.status === 'pending' && p.fields.some((f) => keys.includes(f.field_key)))
        .map((p) => p.proposal_id);
      for (const id of ids) state.proposals.get(id)!.status = 'superseded';
      return ids;
    },
    addSkipMarker: async (_db: unknown, o: string, c: string, k: string) => { state.skips.add(`${o}|${c}|${k}`); },
    insertProfileAudit: async (_db: unknown, e: { actor: string; action: string; ownerId: string; details: Record<string, unknown> }) => {
      state.audits.push(e);
    },
    hasContact: async () => false,
    listPendingProposals: async () => [],
    listOwnerPendingProposals: async (_db: unknown, o: string) =>
      [...state.proposals.values()].filter((p) => p.owner_id === o && p.status === 'pending' && p.expires_at.getTime() > Date.now()).reverse(),
    listSkipMarkers: async () => [],
  };
  const reset = () => {
    state.profiles.clear(); state.fields.clear(); state.proposals.clear(); state.skips.clear(); state.audits.length = 0; state.seq = 0;
  };
  return { state, repo, reset };
});
vi.mock('./student-profile.repository', () => mem.repo);
const hooks = vi.hoisted(() => ({ onProfileChanged: vi.fn(async () => {}) }));
vi.mock('./hooks', () => hooks);

import {
  confirmProfileReview,
  confirmProposal,
  createProposal,
  skipFields,
} from './student-profile.service';
import { submitForm } from './profile-edits';
import { recordCareerGroups, recordDisplayName, recordPersonality } from './runtime-projections';

const tx = {} as ProductExecutor;
const OWNER = 'own_a';
const ctx = { ownerId: OWNER, conversationId: 'conv_1', idempotencyKey: 'k1' };
const caller = { ownerId: OWNER, conversationId: 'conv_1' };
const { state } = mem;

const propose = (fields: { field_key: string; value?: unknown; attributes?: unknown }[]) =>
  createProposal(tx, { ownerId: OWNER, conversationId: 'conv_1', responseId: 'rsp_1', fields });

async function proposalId(fields: { field_key: string; value?: unknown; attributes?: unknown }[]) {
  const r = await propose(fields);
  if (!('proposal_id' in r)) throw new Error('expected a proposal');
  return r.proposal_id;
}

const field = (k: string) => state.fields.get(`${OWNER}|${k}`);
const revision = () => state.profiles.get(OWNER)?.profile_revision ?? 0;

beforeEach(() => {
  mem.reset();
  vi.clearAllMocks();
});

describe('createProposal', () => {
  it('normalizes values and stores a pending proposal without touching the profile', async () => {
    const r = await propose([
      { field_key: 'entry_level', value: 'thpt_grade_11' },
      { field_key: 'home_province', value: 'Tiền Giang', attributes: { home_area: 'Cái Bè' } },
    ]);
    expect(r).toEqual({
      proposal_id: 'prp_1',
      fields: [
        expect.objectContaining({ field_key: 'entry_level', label: 'Trình độ hiện tại', value: 'thpt_grade_11', display: 'Đang học lớp 11',
          input: expect.objectContaining({ kind: 'enum' }) }),
        { field_key: 'home_province', label: 'Tỉnh/thành quê quán', value: 'dong_thap', display: 'Đồng Tháp',
          attributes: { home_area: 'Cái Bè' }, input: { kind: 'province' } },
      ],
    });
    const stored = state.proposals.get('prp_1')!;
    expect(stored.base_field_revisions).toEqual({ entry_level: 0, home_province: 0 });
    expect(stored.status).toBe('pending');
    const ttl = stored.expires_at.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23.9 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3600_000);
    expect(state.profiles.size).toBe(0);
    expect(hooks.onProfileChanged).not.toHaveBeenCalled();
  });

  it('records current field revisions as the base', async () => {
    await submitForm(tx, ctx, { form_id: 'frm_1', values: { gpa_latest: 7 }, expected_profile_revision: 0 });
    await submitForm(tx, ctx, { form_id: 'frm_1', values: { gpa_latest: 8 }, expected_profile_revision: 1 });
    await propose([{ field_key: 'gpa_latest', value: '8,5' }]);
    expect(state.proposals.get('prp_1')!.base_field_revisions).toEqual({ gpa_latest: 2 });
  });

  it('supersedes an older pending proposal that shares a field', async () => {
    await propose([{ field_key: 'gpa_latest', value: 8 }, { field_key: 'school_name', value: 'THPT A' }]);
    await propose([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    await propose([{ field_key: 'gpa_latest', value: 9 }]);
    expect([...state.proposals.values()].map((p) => p.status)).toEqual(['superseded', 'pending', 'pending', 'pending']);
    expect(state.audits).toContainEqual(expect.objectContaining({
      action: 'student_profile.proposal_resolved', details: { proposal_id: 'prp_1', status: 'superseded' } }));
  });

  it('keeps the other fields of a superseded proposal pending, with their base revisions and expiry', async () => {
    await propose([{ field_key: 'gpa_latest', value: 8 }, { field_key: 'school_name', value: 'THPT A' }]);
    await propose([{ field_key: 'gpa_latest', value: 9 }]);
    const rest = state.proposals.get('prp_2')!;
    expect(rest).toMatchObject({ status: 'pending', conversation_id: 'conv_1', fields: [{ field_key: 'school_name', value: 'THPT A' }],
      base_field_revisions: { school_name: 0 }, expires_at: state.proposals.get('prp_1')!.expires_at });
    expect(state.proposals.get('prp_3')!.fields).toEqual([{ field_key: 'gpa_latest', value: 9 }]);
  });

  it('keeps a pending proposal when the same value is proposed again, proposing only what is new', async () => {
    await propose([{ field_key: 'entry_level', value: 'thpt_grade_12' }, { field_key: 'home_province', value: 'Quảng Ninh' }]);
    const r = await propose([{ field_key: 'entry_level', value: 'thpt_grade_12' }, { field_key: 'favorite_subjects', value: ['Tin học'] }]);
    expect(r).toMatchObject({ proposal_id: 'prp_2', fields: [expect.objectContaining({ field_key: 'favorite_subjects' })] });
    expect((r as { fields: unknown[] }).fields).toHaveLength(1);
    expect([...state.proposals.values()].map((p) => p.status)).toEqual(['pending', 'pending']);
  });

  it('answers with the pending proposal when nothing proposed is new', async () => {
    await propose([{ field_key: 'entry_level', value: 'thpt_grade_12' }, { field_key: 'home_province', value: 'Quảng Ninh' }]);
    const r = await propose([{ field_key: 'home_province', value: 'quang ninh' }]);
    expect(r).toMatchObject({ proposal_id: 'prp_1' });
    expect(state.proposals.size).toBe(1);
    expect(state.proposals.get('prp_1')!.status).toBe('pending');
  });

  it.each([
    ['more than 2 fields', [{ field_key: 'gpa_latest', value: 8 }, { field_key: 'school_name', value: 'A' }, { field_key: 'class_label', value: '11A' }], 'too_many_fields'],
    ['a duplicate field', [{ field_key: 'gpa_latest', value: 8 }, { field_key: 'gpa_latest', value: 9 }], 'duplicate_field'],
    ['a personality field', [{ field_key: 'house', value: 'x' }], 'personality fields are written by the assessment only'],
    ['a score out of range', [{ field_key: 'gpa_latest', value: 11 }], 'score out of range'],
    ['an unknown field', [{ field_key: 'income', value: 1 }], 'unknown profile field'],
    ['values mixed with form fields', [{ field_key: 'gpa_latest', value: 8 }, { field_key: 'budget_tier' }], 'mixed_values_and_form'],
  ])('rejects %s with 422 VAL_INVALID_PROFILE_VALUE', async (_n, fields, reason) => {
    await expect(propose(fields)).rejects.toMatchObject({
      status: 422, code: 'VAL_INVALID_PROFILE_VALUE', details: expect.objectContaining({ reason }) });
    expect(state.proposals.size).toBe(0);
  });

  it('returns a form definition without storing anything when fields have no value', async () => {
    const r = await propose([{ field_key: 'budget_tier' }, { field_key: 'gpa_latest' }]);
    expect(r).toMatchObject({
      form_id: expect.stringMatching(/^frm_[0-9a-f]{32}$/),
      fields: [
        { field_key: 'budget_tier', label: 'Học phí dự kiến mỗi năm', input: { kind: 'enum' },
          attributes: [{ key: 'budget_is_hard_limit', label: 'Đây là giới hạn cứng', kind: 'boolean' }] },
        { field_key: 'gpa_latest', input: { kind: 'score', min: 0, max: 10 } },
      ],
    });
    expect(state.proposals.size).toBe(0);
  });
});

describe('confirmProposal', () => {
  it('writes proposed values as student_confirmed, bumps the revision once and audits without values', async () => {
    const id = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_11' }, { field_key: 'home_province', value: 'Tiền Giang' }]);
    const out = await confirmProposal(tx, ctx, { proposal_id: id, expected_profile_revision: 0 });
    expect(out).toEqual({ action: 'confirm_profile', fields_written: ['entry_level', 'home_province'], profile_revision: 1 });
    expect(field('home_province')).toMatchObject({ value: 'dong_thap', source: 'student_confirmed', proposal_id: id,
      conversation_id: 'conv_1', field_revision: 1, catalog_version: 'provinces.vn-2025' });
    expect(state.proposals.get(id)!.status).toBe('confirmed');
    const written = state.audits.filter((a) => a.action === 'student_profile.field_written');
    expect(written.map((a) => a.details)).toEqual([
      { field_key: 'entry_level', field_revision: 1, source: 'student_confirmed' },
      { field_key: 'home_province', field_revision: 1, source: 'student_confirmed' },
    ]);
    expect(JSON.stringify(state.audits)).not.toMatch(/dong_thap|thpt_grade_11/);
    expect(state.audits).toContainEqual(expect.objectContaining({ details: { proposal_id: id, status: 'confirmed' } }));
    expect(hooks.onProfileChanged).toHaveBeenCalledOnce();
  });

  it('uses student_form only for the fields the student edited to another value', async () => {
    const id = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_11' }, { field_key: 'gpa_latest', value: 8 }]);
    await confirmProposal(tx, ctx, { proposal_id: id, values: { entry_level: 'Đang học lớp 11', gpa_latest: '8,5' }, expected_profile_revision: 0 });
    expect(field('entry_level')).toMatchObject({ value: 'thpt_grade_11', source: 'student_confirmed' });
    expect(field('gpa_latest')).toMatchObject({ value: 8.5, source: 'student_form' });
    expect(revision()).toBe(1);
  });

  it('accepts flat attribute edits of a proposed field and works without an expected revision', async () => {
    const id = await proposalId([{ field_key: 'home_province', value: 'dong_thap', attributes: { home_area: 'Cái Bè' } }]);
    await confirmProposal(tx, ctx, { proposal_id: id, values: { home_area: 'Cao Lãnh' } });
    expect(field('home_province')).toMatchObject({ value: 'dong_thap', attributes: { home_area: 'Cao Lãnh' }, source: 'student_form' });
  });

  it('rejects an attribute whose field is not in the proposal', async () => {
    const id = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    await expect(confirmProposal(tx, ctx, { proposal_id: id, values: { budget_is_hard_limit: true } }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'budget_tier', reason: 'not_in_proposal' } });
  });

  it('is 404 for another owner\'s proposal', async () => {
    const id = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    await expect(confirmProposal(tx, { ...ctx, ownerId: 'own_b' }, { proposal_id: id, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 404, code: 'RES_NOT_FOUND' });
  });

  it('is stale (409) when the field changed after the proposal', async () => {
    const id = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    await submitForm(tx, ctx, { form_id: 'frm_1', values: { school_name: 'THPT A' }, expected_profile_revision: 0 });
    // A form write on another field keeps the proposal valid; only the profile revision moves.
    await expect(confirmProposal(tx, ctx, { proposal_id: id, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_REVISION', details: { expected: 0, actual: 1 } });
    state.fields.set(`${OWNER}|gpa_latest`, { ...field('school_name')!, field_key: 'gpa_latest', value: 9, field_revision: 1 });
    await expect(confirmProposal(tx, ctx, { proposal_id: id, expected_profile_revision: 1 }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_STALE_PROFILE_PROPOSAL', details: { reason: 'field_changed' } });
  });

  it('is stale when superseded, already confirmed or expired (and marks the expired one)', async () => {
    const first = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    const second = await proposalId([{ field_key: 'gpa_latest', value: 9 }]);
    await expect(confirmProposal(tx, ctx, { proposal_id: first, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_STALE_PROFILE_PROPOSAL', details: { reason: 'superseded' } });
    await confirmProposal(tx, ctx, { proposal_id: second, expected_profile_revision: 0 });
    await expect(confirmProposal(tx, ctx, { proposal_id: second, expected_profile_revision: 1 }))
      .rejects.toMatchObject({ status: 409, details: { reason: 'confirmed' } });

    const old = await proposalId([{ field_key: 'school_name', value: 'A' }]);
    state.proposals.get(old)!.expires_at = new Date(Date.now() - 1);
    await expect(confirmProposal(tx, ctx, { proposal_id: old, expected_profile_revision: 1 }))
      .rejects.toMatchObject({ status: 409, details: { reason: 'expired' } });
    expect(state.proposals.get(old)!.status).toBe('expired');
  });

  it('rejects edits of fields outside the proposal and invalid edits', async () => {
    const id = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    await expect(confirmProposal(tx, ctx, { proposal_id: id, values: { school_name: 'A' }, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'school_name', reason: 'not_in_proposal' } });
    await expect(confirmProposal(tx, ctx, { proposal_id: id, values: { gpa_latest: 11 }, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 422, code: 'VAL_INVALID_PROFILE_VALUE', details: { field_key: 'gpa_latest' } });
  });
});

describe('confirmProfileReview', () => {
  it('confirms every proposal at once; an edited field is student_form, the rest student_confirmed', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    const b = await proposalId([{ field_key: 'home_province', value: 'Huế' }]);
    const out = await confirmProfileReview(tx, ctx, { proposal_ids: [a, b], values: { home_province: 'Hà Tĩnh' } });
    expect(out).toEqual({ action: 'confirm_profile_review', fields_written: ['entry_level', 'home_province'], profile_revision: 2 });
    expect(field('entry_level')).toMatchObject({ source: 'student_confirmed' });
    expect(field('home_province')).toMatchObject({ source: 'student_form' });
    expect(state.proposals.get(a)!.status).toBe('confirmed');
    expect(state.proposals.get(b)!.status).toBe('confirmed');
  });

  it('one stale proposal rejects the whole review and writes nothing', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    const b = await proposalId([{ field_key: 'home_province', value: 'Huế' }]);
    state.proposals.get(b)!.expires_at = new Date(Date.now() - 1);
    await expect(confirmProfileReview(tx, ctx, { proposal_ids: [a, b] }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_STALE_PROFILE_PROPOSAL', details: { reason: 'expired' } });
    expect(field('entry_level')).toBeUndefined();
    expect(state.proposals.get(a)!.status).toBe('pending');
    expect(state.proposals.get(b)!.status).toBe('pending');
    expect(revision()).toBe(0);
  });

  it('a value for a field in none of the proposals is rejected before any write', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    await expect(confirmProfileReview(tx, ctx, { proposal_ids: [a], values: { gpa_latest: 9 } }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'gpa_latest', reason: 'not_in_proposal' } });
    expect(field('entry_level')).toBeUndefined();
  });

  it('is 404 for another owner proposal and honours expected_profile_revision', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    await expect(confirmProfileReview(tx, { ...ctx, ownerId: 'own_b' }, { proposal_ids: [a] })).rejects.toMatchObject({ status: 404 });
    await expect(confirmProfileReview(tx, ctx, { proposal_ids: [a], expected_profile_revision: 5 }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_REVISION' });
  });

  it('skips a proposal superseded after the card was shown and confirms the rest', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    const b = await proposalId([{ field_key: 'favorite_subjects', value: ['Tin học'] }]);
    await propose([{ field_key: 'favorite_subjects', value: ['Toán'] }]);
    const out = await confirmProfileReview(tx, ctx, { proposal_ids: [a, b] });
    expect(out).toMatchObject({ action: 'confirm_profile_review', fields_written: ['entry_level'] });
    expect(field('favorite_subjects')).toBeUndefined();
    expect(state.proposals.get('prp_3')!.status).toBe('pending');
  });

  it('writes what the student typed for a field whose proposal was superseded', async () => {
    const a = await proposalId([{ field_key: 'display_name', value: 'Quan' }]);
    await propose([{ field_key: 'display_name', value: 'Quân' }]);
    const out = await confirmProfileReview(tx, ctx, { proposal_ids: [a], values: { display_name: 'Trần Minh Quân' } });
    expect(out).toMatchObject({ fields_written: ['display_name'] });
    expect(field('display_name')).toMatchObject({ value: 'Trần Minh Quân', source: 'student_form' });
    expect(state.proposals.get('prp_2')!.status).toBe('superseded');
  });

  it('writes nothing when every proposal was superseded and nothing was edited', async () => {
    const a = await proposalId([{ field_key: 'entry_level', value: 'thpt_grade_12' }]);
    await propose([{ field_key: 'entry_level', value: 'thpt_grade_11' }]);
    const out = await confirmProfileReview(tx, ctx, { proposal_ids: [a] });
    expect(out).toEqual({ action: 'confirm_profile_review', fields_written: [], profile_revision: 0 });
  });
});

describe('skipFields', () => {
  it('records skip markers and moves the proposal to skipped without a profile write', async () => {
    const id = await proposalId([{ field_key: 'gpa_latest', value: 8 }]);
    const out = await skipFields(tx, ctx, { proposal_id: id, field_keys: ['gpa_latest'] });
    expect(out).toEqual({ action: 'skip_profile', fields_written: [], profile_revision: 0 });
    expect(state.proposals.get(id)!.status).toBe('skipped');
    expect([...state.skips]).toEqual([`${OWNER}|conv_1|gpa_latest`]);
    expect(hooks.onProfileChanged).not.toHaveBeenCalled();
  });

  it('works without a proposal and rejects unknown fields', async () => {
    await skipFields(tx, ctx, { field_keys: ['budget_tier'] });
    expect(state.skips.size).toBe(1);
    await expect(skipFields(tx, ctx, { field_keys: ['income'] })).rejects.toMatchObject({ status: 422 });
  });

  it('is 404 for an unknown proposal', async () => {
    await expect(skipFields(tx, ctx, { proposal_id: 'prp_x', field_keys: ['gpa_latest'] })).rejects.toMatchObject({ status: 404 });
  });
});

describe('submitForm', () => {
  it('normalizes and writes every value as student_form', async () => {
    const out = await submitForm(tx, ctx, {
      form_id: 'frm_1', values: { gpa_latest: '7,8', budget_tier: 'Dưới 15 triệu/năm', budget_is_hard_limit: true },
      expected_profile_revision: 0,
    });
    expect(out).toEqual({ action: 'submit_profile_form', fields_written: ['gpa_latest', 'budget_tier'], profile_revision: 1 });
    expect(field('gpa_latest')).toMatchObject({ value: 7.8, source: 'student_form', proposal_id: null });
    expect(field('budget_tier')).toMatchObject({ value: 'under_15m', attributes: { budget_is_hard_limit: true } });
  });

  it('maps flat attributes to their field: with the field, or onto its stored value', async () => {
    await submitForm(tx, ctx, { form_id: 'f', values: { study_destination: 'other_city', target_provinces: ['ha_noi', 'Tiền Giang'] } });
    expect(field('study_destination')).toMatchObject({ value: 'other_city', attributes: { target_provinces: ['ha_noi', 'dong_thap'] } });
    await submitForm(tx, ctx, { form_id: 'f', values: { budget_tier: '15_25m' } });
    await submitForm(tx, ctx, { form_id: 'f', values: { budget_is_hard_limit: true } });
    expect(field('budget_tier')).toMatchObject({ value: '15_25m', attributes: { budget_is_hard_limit: true }, field_revision: 2 });
    await expect(submitForm(tx, ctx, { form_id: 'f', values: { study_mode_is_hard: true } }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'study_mode', reason: 'attribute_without_value' } });
    await expect(submitForm(tx, ctx, { form_id: 'f', values: { income: 1 } }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'income' } });
  });

  it('checks the expected revision and rejects personality fields', async () => {
    await expect(submitForm(tx, ctx, { form_id: 'f', values: { gpa_latest: 8 }, expected_profile_revision: 3 }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT_REVISION', details: { expected: 3, actual: 0 } });
    await expect(submitForm(tx, ctx, { form_id: 'f', values: { house: 'x' }, expected_profile_revision: 0 }))
      .rejects.toMatchObject({ status: 422, details: { field_key: 'house' } });
    expect(state.fields.size).toBe(0);
  });
});

describe('runtime projections', () => {
  it('records the display name once (same name again is a no-op)', async () => {
    expect(await recordDisplayName(tx, caller, '  Lan  ')).toEqual({ fields_written: ['display_name'], profile_revision: 1 });
    expect(field('display_name')).toMatchObject({ value: 'Lan', source: 'student_form' });
    expect(await recordDisplayName(tx, caller, 'Lan')).toEqual({ fields_written: [], profile_revision: 1 });
    expect(state.audits.map((a) => a.actor)).toEqual(['runtime_service']);
  });

  it('a name from the assessment keeps the grade proposed with the old name pending', async () => {
    await propose([{ field_key: 'display_name', value: 'Minh' }, { field_key: 'entry_level', value: 'thpt_grade_11' }]);
    await recordDisplayName(tx, caller, 'Minh Anh');
    expect(state.proposals.get('prp_1')!.status).toBe('superseded');
    expect(state.proposals.get('prp_2')).toMatchObject({ status: 'pending', fields: [{ field_key: 'entry_level', value: 'thpt_grade_11' }] });
  });

  it('records career groups in order as student_confirmed, max 5', async () => {
    await recordCareerGroups(tx, caller, ['it', 'design', 'it']);
    expect(field('interested_career_groups')).toMatchObject({ value: ['it', 'design'], source: 'student_confirmed' });
    await expect(recordCareerGroups(tx, caller, ['a', 'b', 'c', 'd', 'e', 'f'])).rejects.toMatchObject({ status: 422 });
  });

  it('projects personality idempotently and never restores an invalidated result', async () => {
    const valid = { result_id: 'res_1', result_revision: 1, status: 'valid' as const, house_id: 'h1', house_name: 'Nhà Lửa', strengths: ['a'] };
    expect(await recordPersonality(tx, caller, valid)).toMatchObject({ profile_revision: 1 });
    expect(field('house')).toMatchObject({ value: { house_id: 'h1', house_name: 'Nhà Lửa' }, source: 'assessment' });
    expect(field('result_ref')!.value).toEqual({ result_id: 'res_1', result_revision: 1 });
    expect(state.profiles.get(OWNER)!.personality_status).toBe('current');

    expect(await recordPersonality(tx, caller, valid)).toEqual({ fields_written: [], profile_revision: 1 });

    await recordPersonality(tx, caller, { result_id: 'res_1', result_revision: 2, status: 'invalidated' });
    expect(state.profiles.get(OWNER)!.personality_status).toBe('updating');
    expect(field('house')).toBeUndefined();
    expect(field('strengths')).toBeUndefined();

    // A replay of the old valid revision does not bring it back.
    expect(await recordPersonality(tx, caller, valid)).toEqual({ fields_written: [], profile_revision: 2 });
    expect(state.profiles.get(OWNER)!.personality_status).toBe('updating');

    await recordPersonality(tx, caller, { result_id: 'res_2', result_revision: 1, status: 'valid', house_id: 'h2' });
    expect(state.profiles.get(OWNER)!.personality_status).toBe('current');
    expect(field('house')!.value).toEqual({ house_id: 'h2' });
  });

  describe('ordering by completed_at (FR-PRF-07)', () => {
    const ev = (result_id: string, completed_at?: string, house_id = result_id, result_revision = 1) =>
      ({ result_id, result_revision, status: 'valid' as const, house_id, ...(completed_at ? { completed_at } : {}) });

    it('a late valid event for an older result does not overwrite the newer one', async () => {
      await recordPersonality(tx, caller, ev('res_new', '2026-12-09T10:00:00Z'));
      expect(await recordPersonality(tx, caller, ev('res_old', '2026-12-09T09:00:00Z'))).toEqual({ fields_written: [], profile_revision: 1 });
      expect(field('house')!.value).toEqual({ house_id: 'res_new' });
      expect(field('result_ref')!.value).toEqual({ result_id: 'res_new', result_revision: 1, completed_at: '2026-12-09T10:00:00.000Z' });
    });

    it('a newer completed_at replaces; equal completed_at falls back to result_revision', async () => {
      await recordPersonality(tx, caller, ev('res_a', '2026-12-09T09:00:00+07:00'));
      await recordPersonality(tx, caller, ev('res_b', '2026-12-09T03:00:00Z'));
      expect(field('house')!.value).toEqual({ house_id: 'res_b' });
      expect(await recordPersonality(tx, caller, ev('res_c', '2026-12-09T03:00:00Z', 'res_c', 1))).toMatchObject({ fields_written: [] });
      await recordPersonality(tx, caller, ev('res_d', '2026-12-09T03:00:00Z', 'res_d', 2));
      expect(field('house')!.value).toEqual({ house_id: 'res_d' });
    });

    it('without completed_at: arrival order, but never over a result whose completed_at is known', async () => {
      await recordPersonality(tx, caller, ev('res_1'));
      await recordPersonality(tx, caller, ev('res_2'));
      expect(field('house')!.value).toEqual({ house_id: 'res_2' });
      await recordPersonality(tx, caller, ev('res_3', '2026-12-09T10:00:00Z'));
      expect(field('house')!.value).toEqual({ house_id: 'res_3' });
      expect(await recordPersonality(tx, caller, ev('res_4'))).toMatchObject({ fields_written: [] });
      expect(field('house')!.value).toEqual({ house_id: 'res_3' });
    });

    it('a newer revision of the same result keeps its known completed_at', async () => {
      await recordPersonality(tx, caller, ev('res_1', '2026-12-09T10:00:00Z'));
      await recordPersonality(tx, caller, ev('res_1', undefined, 'h9', 2));
      expect(field('result_ref')!.value).toEqual({ result_id: 'res_1', result_revision: 2, completed_at: '2026-12-09T10:00:00.000Z' });
      expect(field('house')!.value).toEqual({ house_id: 'h9' });
    });
  });

  it('ignores an invalidation of a result that is not current', async () => {
    expect(await recordPersonality(tx, caller, { result_id: 'res_9', result_revision: 1, status: 'invalidated' }))
      .toEqual({ fields_written: [], profile_revision: 0 });
    await recordPersonality(tx, caller, { result_id: 'res_2', result_revision: 1, status: 'valid', house_id: 'h2' });
    await recordPersonality(tx, caller, { result_id: 'res_1', result_revision: 5, status: 'invalidated' });
    expect(state.profiles.get(OWNER)!.personality_status).toBe('current');
  });
});
