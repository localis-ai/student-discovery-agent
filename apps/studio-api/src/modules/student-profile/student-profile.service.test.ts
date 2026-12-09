import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductExecutor } from '@/infrastructure/db/client';

const repo = vi.hoisted(() => ({
  getProfile: vi.fn(),
  hasContact: vi.fn(),
  listPendingProposals: vi.fn(),
  listSkipMarkers: vi.fn(),
}));
vi.mock('./student-profile.repository', () => repo);

import { buildSnapshot } from './student-profile.service';
import { currentConsentPolicy } from './consent-policy';

const CONSENT = {
  policy_version: currentConsentPolicy.policy_version, summary: currentConsentPolicy.summary, scopes: [...currentConsentPolicy.scopes],
};

const db = {} as ProductExecutor;
const EXPIRES = new Date('2026-12-10T00:00:00.000Z');
const field = (field_key: string, value: unknown) => ({ field_key, value });

describe('buildSnapshot', () => {
  beforeEach(() => {
    repo.getProfile.mockResolvedValue(undefined);
    repo.hasContact.mockResolvedValue(false);
    repo.listPendingProposals.mockResolvedValue([]);
    repo.listSkipMarkers.mockResolvedValue([]);
  });

  it('returns an empty snapshot for an owner with no profile', async () => {
    expect(await buildSnapshot(db, 'own_1', 'conv_1')).toEqual({
      profile_revision: 0,
      fields: {},
      skipped: [],
      pending_proposal_fields: [],
      pending_proposals: [],
      contact: { present: false },
      personality: { status: 'none' },
      consent: CONSENT,
    });
  });

  it('maps fields, skip markers, pending proposals, contact presence and personality', async () => {
    repo.getProfile.mockResolvedValue({
      profile: { profile_revision: 4, personality_status: 'current' },
      fields: [
        field('display_name', 'Lan'),
        field('home_province', 'dong_thap'),
        field('other_constraints', 'free text'),
        field('achievements', ['x']),
        field('house', { house_id: 'h1', house_name: 'Nha Lua' }),
        field('strengths', ['a', 'b']),
        field('result_ref', { id: 'r' }),
        field('not_in_catalog', 1),
      ],
    });
    repo.listSkipMarkers.mockResolvedValue(['school_name', 'class_label']);
    repo.listPendingProposals.mockResolvedValue([
      { proposal_id: 'prp_1', expires_at: EXPIRES, fields: [field('gpa_latest', 8)] },
      { proposal_id: 'prp_2', expires_at: EXPIRES, fields: [field('gpa_latest', 9), field('strong_subjects', ['toan'])] },
    ]);
    repo.hasContact.mockResolvedValue(true);

    const snap = await buildSnapshot(db, 'own_1', 'conv_1', 'career_explore');
    expect(snap).toEqual({
      profile_revision: 4,
      fields: { display_name: 'Lan', home_province: 'dong_thap' },
      skipped: ['class_label', 'school_name'],
      pending_proposal_fields: ['gpa_latest', 'strong_subjects'],
      pending_proposals: [
        { proposal_id: 'prp_1', expires_at: EXPIRES.toISOString(), fields: [expect.objectContaining({ field_key: 'gpa_latest', value: 8 })] },
        { proposal_id: 'prp_2', expires_at: EXPIRES.toISOString(),
          fields: [expect.objectContaining({ field_key: 'gpa_latest', value: 9 }), expect.objectContaining({ field_key: 'strong_subjects' })] },
      ],
      contact: { present: true },
      personality: { status: 'current', house_id: 'h1', house_name: 'Nha Lua', strengths: ['a', 'b'] },
      consent: CONSENT,
    });
    expect(repo.listSkipMarkers).toHaveBeenCalledWith(db, 'own_1', 'conv_1');
    expect(repo.listPendingProposals).toHaveBeenCalledWith(db, 'own_1', 'conv_1');
  });

  it('lists pending proposals with label, display and input', async () => {
    repo.listPendingProposals.mockResolvedValue([
      { proposal_id: 'prp_1', expires_at: EXPIRES, fields: [field('entry_level', 'thpt_grade_12')] },
    ]);
    const snap = await buildSnapshot(db, 'own_1', 'conv_1');
    expect(snap.pending_proposal_fields).toEqual(['entry_level']);
    expect(snap.pending_proposals).toEqual([
      { proposal_id: 'prp_1', expires_at: EXPIRES.toISOString(), fields: [expect.objectContaining({
        field_key: 'entry_level', value: 'thpt_grade_12', display: 'Đang học lớp 12', label: 'Trình độ hiện tại', input: expect.any(Object) })] },
    ]);
  });

  it('never serializes a phone number', async () => {
    repo.hasContact.mockResolvedValue(true);
    const json = JSON.stringify(await buildSnapshot(db, 'own_1', 'conv_1'));
    expect(json).not.toMatch(/\+84|phone/);
  });
});
