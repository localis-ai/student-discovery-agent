import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductError } from '@/http/errors';

// In-memory stand-in for idempotent(): same contract (replay on same hash, 409 on other hash, nothing stored on error).
const store = vi.hoisted(() => new Map<string, { hash: string; data: unknown }>());
vi.mock('@/infrastructure/db/idempotency', () => ({
  idempotent: vi.fn(async (_db: unknown, scope: string, key: string, hash: string, status: number, work: (tx: unknown) => Promise<unknown>) => {
    const existing = store.get(`${scope}|${key}`);
    if (existing) {
      if (existing.hash !== hash) throw new ProductError(409, 'CONFLICT_IDEMPOTENCY_KEY', 'reused');
      return { status, data: existing.data, replayed: true };
    }
    const data = await work({ tx: true });
    store.set(`${scope}|${key}`, { hash, data });
    return { status, data };
  }),
}));
vi.mock('@/infrastructure/db/client', () => ({ getProductDatabase: vi.fn(() => ({ db: true })) }));
const services = vi.hoisted(() => ({
  confirmProposal: vi.fn(),
  confirmProfileReview: vi.fn(),
  skipFields: vi.fn(),
  submitForm: vi.fn(),
  submitContact: vi.fn(),
  dismissInvitation: vi.fn(),
}));
vi.mock('./proposals', () => ({
  confirmProposal: services.confirmProposal, confirmProfileReview: services.confirmProfileReview, skipFields: services.skipFields,
}));
vi.mock('./profile-edits', () => ({ submitForm: services.submitForm }));
vi.mock('./contact.service', () => ({ submitContact: services.submitContact, dismissInvitation: services.dismissInvitation }));

import { createApp } from '@/app';
import { ownerCookieValue } from '@/modules/conversations/owner';
import { handleProfileInteraction, parseProfileInteraction, profileInteractionScope } from './interactions';

const OWNER = `own_${'a'.repeat(32)}`;
const ORIGIN = 'http://localhost:3000';
const message = (part: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ schema_version: 1, expected_revision: 4, idempotency_key: 'msg-1', content: [part], ...extra });
const confirmPart = { type: 'interaction', action: 'confirm_profile', payload: { proposal_id: 'prp_1', expected_profile_revision: 2 } };

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe('parseProfileInteraction', () => {
  it.each([
    ['plain text', message({ type: 'text', text: 'hi' })],
    ['an activity interaction', message({ type: 'interaction', activity_id: 'act_1', action: 'submit_answer', payload: {} })],
    ['a body that is not JSON', '{not json'],
    ['a body without content', '{}'],
  ])('ignores %s so it is forwarded as before', (_n, body) => {
    expect(parseProfileInteraction(body)).toBeUndefined();
  });

  it('returns the action, validated payload, message key and a payload hash', () => {
    const parsed = parseProfileInteraction(message(confirmPart))!;
    expect(parsed).toMatchObject({ action: 'confirm_profile', idempotencyKey: 'msg-1', payload: confirmPart.payload });
    expect(parsed.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('hashes the payload independent of key order', () => {
    const a = parseProfileInteraction(message(confirmPart))!;
    const b = parseProfileInteraction(message({ ...confirmPart, payload: { expected_profile_revision: 2, proposal_id: 'prp_1' } }))!;
    expect(a.payloadHash).toBe(b.payloadHash);
  });

  it.each([
    ['skip_profile with 3 fields', { type: 'interaction', action: 'skip_profile', payload: { field_keys: ['a', 'b', 'c'] } }],
    ['confirm_profile without proposal', { type: 'interaction', action: 'confirm_profile', payload: { expected_profile_revision: 1 } }],
    ['an unknown payload key', { ...confirmPart, payload: { ...confirmPart.payload, owner_id: 'own_x' } }],
    ['an activity_id on a profile action', { ...confirmPart, activity_id: 'act_1' }],
    ['submit_contact with a bad age group', { type: 'interaction', action: 'submit_contact', payload: {
      phone: '0912345678', age_group: 'adult', guardian_confirmed: false, consent: { policy_version: 'v1', scopes: ['contact'] } } }],
    ['an empty form', { type: 'interaction', action: 'submit_profile_form', payload: { form_id: 'frm_1', values: {}, expected_profile_revision: 0 } }],
    ['dismiss without invitation', { type: 'interaction', action: 'dismiss_contact_invite', payload: {} }],
  ])('rejects %s with 422 VAL_INVALID_REQUEST', (_n, part) => {
    expect(() => parseProfileInteraction(message(part))).toThrow(expect.objectContaining({ status: 422, code: 'VAL_INVALID_REQUEST' }));
  });

  it('rejects a profile interaction without a valid idempotency_key', () => {
    expect(() => parseProfileInteraction(message(confirmPart, { idempotency_key: '' }))).toThrow(expect.objectContaining({ status: 422 }));
  });

  it('rejects a profile interaction next to another part', () => {
    const body = JSON.stringify({ idempotency_key: 'k', content: [{ type: 'text', text: 'x' }, confirmPart] });
    expect(() => parseProfileInteraction(body)).toThrow(expect.objectContaining({ status: 422 }));
  });

  it('accepts each of the five actions with a valid payload', () => {
    const parts = [
      confirmPart,
      { type: 'interaction', action: 'skip_profile', payload: { field_keys: ['grade'] } },
      { type: 'interaction', action: 'submit_profile_form', payload: { form_id: 'frm_1', values: { grade: '12' }, expected_profile_revision: 0 } },
      { type: 'interaction', action: 'submit_contact', payload: {
        phone: '0912345678', age_group: '16_17', guardian_confirmed: false, consent: { policy_version: 'v1', scopes: ['contact', 'profile'] } } },
      { type: 'interaction', action: 'dismiss_contact_invite', payload: { invitation_id: 'inv_1' } },
      { type: 'interaction', action: 'confirm_profile_review', payload: { proposal_ids: ['prp_1', 'prp_2'] } },
    ];
    expect(parts.map(p => parseProfileInteraction(message(p))?.action)).toEqual(
      ['confirm_profile', 'skip_profile', 'submit_profile_form', 'submit_contact', 'dismiss_contact_invite', 'confirm_profile_review']);
  });

  it.each([
    ['an empty proposal_ids', []],
    ['duplicate proposal_ids', ['prp_1', 'prp_1']],
    ['more than 20 proposal_ids', Array.from({ length: 21 }, (_, i) => `prp_${i}`)],
  ])('rejects confirm_profile_review with %s (422)', (_n, proposal_ids) => {
    expect(() => parseProfileInteraction(message({ type: 'interaction', action: 'confirm_profile_review', payload: { proposal_ids } })))
      .toThrowError(expect.objectContaining({ status: 422, code: 'VAL_INVALID_REQUEST' }));
  });
});

describe('handleProfileInteraction', () => {
  it('dispatches to the action service with the verified owner and writes once per key', async () => {
    services.confirmProposal.mockResolvedValue({ action: 'confirm_profile', fields_written: ['grade'], profile_revision: 3 });
    const interaction = parseProfileInteraction(message(confirmPart))!;
    const first = await handleProfileInteraction(OWNER, 'conv_1', interaction);
    const second = await handleProfileInteraction(OWNER, 'conv_1', interaction);
    expect(services.confirmProposal).toHaveBeenCalledTimes(1);
    expect(services.confirmProposal).toHaveBeenCalledWith({ tx: true },
      { ownerId: OWNER, conversationId: 'conv_1', idempotencyKey: 'msg-1' }, confirmPart.payload);
    expect(first).toEqual({ status: 200, data: { action: 'confirm_profile', fields_written: ['grade'], profile_revision: 3 } });
    expect(second).toMatchObject({ replayed: true, data: first.data });
  });

  it('dispatches confirm_profile_review to confirmProfileReview', async () => {
    const payload = { proposal_ids: ['prp_1', 'prp_2'] };
    services.confirmProfileReview.mockResolvedValue({ action: 'confirm_profile_review', fields_written: ['grade'], profile_revision: 3 });
    const interaction = parseProfileInteraction(message({ type: 'interaction', action: 'confirm_profile_review', payload }))!;
    await handleProfileInteraction(OWNER, 'conv_1', interaction);
    expect(services.confirmProfileReview).toHaveBeenCalledWith({ tx: true },
      { ownerId: OWNER, conversationId: 'conv_1', idempotencyKey: 'msg-1' }, payload);
    expect(services.confirmProposal).not.toHaveBeenCalled();
  });

  it('scopes idempotency by owner and conversation', () => {
    expect(profileInteractionScope(OWNER, 'conv_1')).toBe(`profile_interaction:${OWNER}:conv_1`);
  });

  it('uses an injected registry', async () => {
    const run = vi.fn().mockResolvedValue({ action: 'skip_profile', fields_written: [] });
    const interaction = parseProfileInteraction(message({ type: 'interaction', action: 'skip_profile', payload: { field_keys: ['grade'] } }))!;
    const { defaultProfileInteractionRegistry } = await import('./interactions');
    await handleProfileInteraction(OWNER, 'conv_1', interaction, {
      registry: { ...defaultProfileInteractionRegistry, skip_profile: { ...defaultProfileInteractionRegistry.skip_profile, run } },
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(services.skipFields).not.toHaveBeenCalled();
  });
});

// Limits need Postgres; tests/integration/chat-limits.test.ts covers them.
vi.mock('@/modules/conversations/chat-limit', () => ({ limitTurn: vi.fn(), limitNewConversation: vi.fn() }));

describe('POST /api/v1/conversations/:id/messages with a profile interaction', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.stubEnv('SECRET_KEY', 'test-secret-key');
    vi.stubEnv('RUNTIME_INTERNAL_URL', 'http://runtime:8000');
    vi.stubEnv('PRODUCT_RUNTIME_SIGNING_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('PRODUCT_BASE_URL', ORIGIN);
    fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ status: 201, success: true, data: {} }),
      { status: 201, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const post = (body: string) => createApp().request('/api/v1/conversations/conv_1/messages', {
    method: 'POST', body, headers: { origin: ORIGIN, cookie: `sda_owner=${ownerCookieValue(OWNER)}` },
  });

  it('writes Product, then forwards the body unchanged', async () => {
    services.confirmProposal.mockResolvedValue({ action: 'confirm_profile', fields_written: ['grade'], profile_revision: 3 });
    const body = message(confirmPart);
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(services.confirmProposal).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1].body).toBe(body);
  });

  it('on a retried message skips the write but still forwards it for the runtime to replay', async () => {
    services.confirmProposal.mockResolvedValue({ action: 'confirm_profile', fields_written: ['grade'], profile_revision: 3 });
    const body = message(confirmPart);
    await post(body);
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(services.confirmProposal).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('answers 422 for an invalid payload without writing or forwarding', async () => {
    const res = await post(message({ type: 'interaction', action: 'skip_profile', payload: { field_keys: [] } }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('VAL_INVALID_REQUEST');
    expect(services.skipFields).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers the service error and does not forward when the write fails', async () => {
    services.confirmProposal.mockRejectedValue(new ProductError(409, 'CONFLICT_STALE_PROFILE_PROPOSAL', 'stale'));
    const res = await post(message(confirmPart));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('CONFLICT_STALE_PROFILE_PROPOSAL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 401 without an owner cookie before writing', async () => {
    const res = await createApp().request('/api/v1/conversations/conv_1/messages', {
      method: 'POST', body: message(confirmPart), headers: { origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(services.confirmProposal).not.toHaveBeenCalled();
  });

  it('forwards ordinary messages without touching Product', async () => {
    const res = await post(message({ type: 'text', text: 'xin chào' }));
    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Object.values(services).every(fn => fn.mock.calls.length === 0)).toBe(true);
  });
});
