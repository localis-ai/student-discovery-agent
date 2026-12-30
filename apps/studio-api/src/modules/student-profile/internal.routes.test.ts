import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductError } from '@/http/errors';

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  buildSnapshot: vi.fn(),
  createProposal: vi.fn(),
  recordDisplayName: vi.fn(),
  recordCareerGroups: vi.fn(),
  recordOccupations: vi.fn(),
  recordPersonality: vi.fn(),
  claimInvitation: vi.fn(),
  tx: { tag: 'tx' },
  db: { tag: 'db', transaction: vi.fn() },
}));
vi.mock('@/modules/agent/delivery-auth', () => ({ verifyStudentProfileRequest: mocks.verify, verifyDeliveryRequest: vi.fn() }));
vi.mock('./snapshot', () => ({ buildSnapshot: mocks.buildSnapshot }));
vi.mock('./proposals', () => ({ createProposal: mocks.createProposal }));
vi.mock('./runtime-projections', () => ({
  recordDisplayName: mocks.recordDisplayName,
  recordCareerGroups: mocks.recordCareerGroups,
  recordOccupations: mocks.recordOccupations,
  recordPersonality: mocks.recordPersonality,
}));
vi.mock('./contact.service', () => ({ claimInvitation: mocks.claimInvitation }));
vi.mock('@/infrastructure/db/client', () => ({ getProductDatabase: vi.fn(() => mocks.db) }));

import { createApp } from '@/app';

const OWNER = `own_${'d'.repeat(32)}`;
const SNAPSHOT = {
  profile_revision: 3, fields: { grade: '12' }, skipped: [], pending_proposal_fields: [], pending_proposals: [],
  contact: { present: false }, personality: { status: 'none' },
};

describe('GET /api/v1/internal/student-profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockResolvedValue({ ownerId: OWNER, conversationId: 'conv_1' });
    mocks.buildSnapshot.mockResolvedValue(SNAPSHOT);
  });

  it('returns the snapshot of the verified owner and conversation', async () => {
    const res = await createApp().request('/api/v1/internal/student-profile?step=career_explore');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(SNAPSHOT);
    expect(mocks.verify).toHaveBeenCalledWith(expect.any(Request), '');
    expect(mocks.buildSnapshot).toHaveBeenCalledWith(mocks.db, OWNER, 'conv_1', 'career_explore');
  });

  it('works without a step', async () => {
    const res = await createApp().request('/api/v1/internal/student-profile');
    expect(res.status).toBe(200);
    expect(mocks.buildSnapshot).toHaveBeenCalledWith(mocks.db, OWNER, 'conv_1', undefined);
  });

  it.each([
    ['an unknown query parameter', '?owner_id=own_x'],
    ['a malformed step', '?step=Bad Step'],
  ])('rejects %s with 422', async (_n, query) => {
    const res = await createApp().request(`/api/v1/internal/student-profile${query}`);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('VAL_INVALID_REQUEST');
    expect(mocks.buildSnapshot).not.toHaveBeenCalled();
  });

  it('passes verifier errors through before reading anything', async () => {
    mocks.verify.mockRejectedValue(new ProductError(403, 'AUTHZ_FORBIDDEN', 'nope'));
    const res = await createApp().request('/api/v1/internal/student-profile');
    expect(res.status).toBe(403);
    expect(mocks.buildSnapshot).not.toHaveBeenCalled();
  });
});

describe('internal student-profile writes', () => {
  const call = (method: string, path: string, body: unknown) => createApp().request(`/api/v1/internal/student-profile${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockResolvedValue({ ownerId: OWNER, conversationId: 'conv_1' });
    mocks.db.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(mocks.tx));
  });

  it('POST /proposals verifies the signed raw body and creates the proposal in a transaction', async () => {
    mocks.createProposal.mockResolvedValue({ proposal_id: 'prp_1', fields: [] });
    const body = { response_id: 'rsp_1', target_step: 'university_match', fields: [{ field_key: 'gpa_latest', value: 8 }] };
    const res = await call('POST', '/proposals', body);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ proposal_id: 'prp_1', fields: [] });
    expect(mocks.verify).toHaveBeenCalledWith(expect.any(Request), JSON.stringify(body));
    expect(mocks.createProposal).toHaveBeenCalledWith(mocks.tx, {
      ownerId: OWNER, conversationId: 'conv_1', responseId: 'rsp_1', targetStep: 'university_match',
      fields: [{ field_key: 'gpa_latest', value: 8, attributes: undefined }],
    });
  });

  it('POST /proposals accepts a form request with a null response_id', async () => {
    mocks.createProposal.mockResolvedValue({ form_id: 'frm_1', fields: [] });
    const res = await call('POST', '/proposals', { response_id: null, fields: [{ field_key: 'budget_tier' }] });
    expect(res.status).toBe(200);
    expect(mocks.createProposal).toHaveBeenCalledWith(mocks.tx, expect.objectContaining({ responseId: null, targetStep: null }));
  });

  it('POST /proposals returns the domain 422 as an error body', async () => {
    mocks.createProposal.mockRejectedValue(new ProductError(422, 'VAL_INVALID_PROFILE_VALUE', 'bad', false, { field_key: 'gpa_latest', reason: 'score out of range' }));
    const res = await call('POST', '/proposals', { response_id: 'rsp_1', fields: [{ field_key: 'gpa_latest', value: 11 }] });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ code: 'VAL_INVALID_PROFILE_VALUE', details: { field_key: 'gpa_latest' } });
  });

  it.each([
    ['an owner in the body', '/proposals', { owner_id: 'own_x', response_id: 'r', fields: [{ field_key: 'gpa_latest', value: 8 }] }],
    ['no fields', '/proposals', { response_id: 'r', fields: [] }],
    ['a bad target step', '/proposals', { response_id: 'r', target_step: 'x', fields: [{ field_key: 'gpa_latest', value: 8 }] }],
    ['a body that is not JSON', '/proposals', '{nope'],
  ])('POST rejects %s with 422 VAL_INVALID_REQUEST', async (_n, path, body) => {
    const res = await call('POST', path, body);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('VAL_INVALID_REQUEST');
    expect(mocks.createProposal).not.toHaveBeenCalled();
  });

  it('PUT /display-name records the name for the verified caller', async () => {
    mocks.recordDisplayName.mockResolvedValue({ fields_written: ['display_name'], profile_revision: 2 });
    const res = await call('PUT', '/display-name', { display_name: 'Lan' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.profile_revision).toBe(2);
    expect(mocks.recordDisplayName).toHaveBeenCalledWith(mocks.tx, { ownerId: OWNER, conversationId: 'conv_1' }, 'Lan');
  });

  it('PUT /career-occupations keeps the order', async () => {
    mocks.recordOccupations.mockResolvedValue({ fields_written: [], profile_revision: 1 });
    await call('PUT', '/career-occupations', { occupation_ids: ['AI Engineer', 'Data Engineer'] });
    expect(mocks.recordOccupations).toHaveBeenCalledWith(mocks.tx, expect.anything(), ['AI Engineer', 'Data Engineer']);
    const res = await call('PUT', '/career-occupations', { occupation_ids: [] });
    expect(res.status).toBe(422);
  });

  it('PUT /career-groups keeps the order', async () => {
    mocks.recordCareerGroups.mockResolvedValue({ fields_written: [], profile_revision: 1 });
    await call('PUT', '/career-groups', { major_ids: ['b', 'a'] });
    expect(mocks.recordCareerGroups).toHaveBeenCalledWith(mocks.tx, expect.anything(), ['b', 'a']);
    const res = await call('PUT', '/career-groups', { major_ids: [''] });
    expect(res.status).toBe(422);
  });

  it('PUT /personality validates the event', async () => {
    mocks.recordPersonality.mockResolvedValue({ fields_written: ['result_ref'], profile_revision: 3 });
    const event = { result_id: 'res_1', result_revision: 2, status: 'valid', house_id: 'h1', strengths: ['a'] };
    expect((await call('PUT', '/personality', event)).status).toBe(200);
    expect(mocks.recordPersonality).toHaveBeenCalledWith(mocks.tx, expect.anything(), event);
    expect((await call('PUT', '/personality', { ...event, status: 'gone' })).status).toBe(422);
  });

  it('PUT /personality accepts an ISO completed_at and rejects a malformed one', async () => {
    mocks.recordPersonality.mockResolvedValue({ fields_written: [], profile_revision: 3 });
    const event = { result_id: 'res_1', result_revision: 2, status: 'valid', completed_at: '2026-12-09T10:00:00+07:00' };
    expect((await call('PUT', '/personality', event)).status).toBe(200);
    expect(mocks.recordPersonality).toHaveBeenCalledWith(mocks.tx, expect.anything(), event);
    expect((await call('PUT', '/personality', { ...event, completed_at: 'yesterday' })).status).toBe(422);
  });

  it('passes verifier errors through before writing anything', async () => {
    mocks.verify.mockRejectedValue(new ProductError(403, 'AUTHZ_FORBIDDEN', 'nope'));
    const res = await call('PUT', '/display-name', { display_name: 'Lan' });
    expect(res.status).toBe(403);
    expect(mocks.db.transaction).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/internal/contact-invitations:claim', () => {
  const claim = (body: unknown) => createApp().request('/api/v1/internal/contact-invitations:claim', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockResolvedValue({ ownerId: OWNER, conversationId: 'conv_1' });
    mocks.db.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(mocks.tx));
  });

  it('claims for the verified owner and conversation in a transaction', async () => {
    mocks.claimInvitation.mockResolvedValue({ allowed: true, invitation_id: 'inv_1' });
    const res = await claim({ turn_index: 4, trigger: 'assessment_completed' });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ allowed: true, invitation_id: 'inv_1' });
    expect(mocks.claimInvitation).toHaveBeenCalledWith(mocks.tx, OWNER, 'conv_1', 4, 'assessment_completed');
  });

  it('returns a refusal as 200 data and passes unknown triggers to the rules', async () => {
    mocks.claimInvitation.mockResolvedValue({ allowed: false, reason: 'invalid_trigger' });
    const res = await claim({ turn_index: 4, trigger: 'weather_chat' });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ allowed: false, reason: 'invalid_trigger' });
  });

  it.each([
    ['a negative turn_index', { turn_index: -1, trigger: 'fee_answered' }],
    ['a fractional turn_index', { turn_index: 1.5, trigger: 'fee_answered' }],
    ['a missing trigger', { turn_index: 3 }],
    ['an owner in the body', { turn_index: 3, trigger: 'fee_answered', owner_id: 'own_x' }],
  ])('rejects %s with 422', async (_n, body) => {
    const res = await claim(body);
    expect(res.status).toBe(422);
    expect(mocks.claimInvitation).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/me/consent-policy', () => {
  it('serves the current policy without an owner, cacheable', async () => {
    const res = await createApp().request('/api/v1/me/consent-policy');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const data = (await res.json()).data;
    expect(data).toMatchObject({ policy_version: 'draft-2026-12', draft: true, scopes: ['contact', 'profile', 'personality', 'interests'] });
    expect(data.summary.length).toBeGreaterThan(0);
    expect(data.text_markdown).toContain('16');
  });
});
