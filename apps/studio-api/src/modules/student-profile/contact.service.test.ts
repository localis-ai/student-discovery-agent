import { describe, expect, it } from 'vitest';
import { currentConsentPolicy } from './consent-policy';
import { decideClaim, validateContactSubmission } from './contact.service';
import type { SubmitContactPayload } from './interaction.schemas';

type Inv = { proactive: boolean; outcome: string; turn_index: number };
const shown = (turn_index: number, proactive = true): Inv => ({ proactive, outcome: 'shown', turn_index });
const decide = (turnIndex: number, trigger = 'assessment_completed', invitations: Inv[] = [], hasContact = false) =>
  decideClaim({ turnIndex, trigger, hasContact, invitations });

describe('decideClaim (FR-021/FR-022)', () => {
  it.each(['assessment_completed', 'school_suggested', 'fee_answered', 'repeated_interest'])(
    'allows proactive %s on a fresh conversation after turn 1', (trigger) => {
      expect(decide(2, trigger)).toEqual({ allowed: true, proactive: true });
    },
  );

  it('refuses an unknown trigger', () => expect(decide(5, 'weather')).toEqual({ allowed: false, reason: 'invalid_trigger' }));

  it.each([0, 1])('refuses turn_index %i (first turn)', (t) => expect(decide(t)).toEqual({ allowed: false, reason: 'first_turn' }));

  it('refuses when a contact already exists', () =>
    expect(decide(5, 'fee_answered', [], true)).toEqual({ allowed: false, reason: 'has_contact' }));

  it('refuses after any dismissed invitation in the conversation', () => {
    expect(decide(30, 'fee_answered', [{ proactive: true, outcome: 'dismissed', turn_index: 2 }]))
      .toEqual({ allowed: false, reason: 'dismissed' });
    expect(decide(30, 'fee_answered', [{ proactive: false, outcome: 'dismissed', turn_index: 2 }]))
      .toEqual({ allowed: false, reason: 'dismissed' });
  });

  it('refuses a third proactive invitation', () =>
    expect(decide(40, 'fee_answered', [shown(2), shown(10)])).toEqual({ allowed: false, reason: 'limit_reached' }));

  it('does not count student_requested invitations toward the limit or spacing', () => {
    expect(decide(12, 'fee_answered', [shown(2), shown(10, false), shown(11, false)])).toEqual({ allowed: true, proactive: true });
  });

  it('refuses fewer than 5 turns after the last proactive one and allows exactly 5', () => {
    expect(decide(6, 'fee_answered', [shown(2)])).toEqual({ allowed: false, reason: 'too_soon' });
    expect(decide(7, 'fee_answered', [shown(2)])).toEqual({ allowed: true, proactive: true });
  });

  it('student_requested is always allowed and not proactive', () => {
    const dismissed = { proactive: true, outcome: 'dismissed', turn_index: 2 };
    expect(decide(0, 'student_requested', [dismissed, shown(3), shown(9)], true)).toEqual({ allowed: true, proactive: false });
  });
});

const payload = (over: Partial<SubmitContactPayload> = {}): SubmitContactPayload => ({
  phone: '090 123 4567', age_group: '16_17', guardian_confirmed: false,
  consent: { policy_version: currentConsentPolicy.policy_version, scopes: ['profile', 'contact', 'contact'] },
  ...over,
});

describe('validateContactSubmission', () => {
  it('normalizes the phone and orders/deduplicates scopes', () => {
    expect(validateContactSubmission(payload())).toEqual({
      phoneE164: '+84901234567', ageGroup: '16_17', guardianConfirmed: false,
      policyVersion: currentConsentPolicy.policy_version, scopes: ['contact', 'profile'],
    });
  });

  it('rejects an invalid phone with a friendly VAL_INVALID_PHONE', () => {
    expect(() => validateContactSubmission(payload({ phone: '0201234567' })))
      .toThrowError(expect.objectContaining({ status: 422, code: 'VAL_INVALID_PHONE', message: expect.stringContaining('Số điện thoại chưa đúng') }));
  });

  it.each([
    ['a stale policy', { consent: { policy_version: 'v0', scopes: ['contact'] } }, 'stale_policy'],
    ['no contact scope', { consent: { policy_version: currentConsentPolicy.policy_version, scopes: ['profile'] } }, 'missing_contact_scope'],
    ['under_16 without guardian', { age_group: 'under_16', guardian_confirmed: false }, 'guardian_required'],
  ] as const)('rejects %s with VAL_CONSENT_REQUIRED', (_n, over, reason) => {
    expect(() => validateContactSubmission(payload(over as Partial<SubmitContactPayload>)))
      .toThrowError(expect.objectContaining({ status: 422, code: 'VAL_CONSENT_REQUIRED', details: expect.objectContaining({ reason }) }));
  });

  it('accepts under_16 with guardian confirmation', () => {
    expect(validateContactSubmission(payload({ age_group: 'under_16', guardian_confirmed: true })).guardianConfirmed).toBe(true);
  });

  it('rejects a scope the policy does not offer', () => {
    const policy = { ...currentConsentPolicy, scopes: ['contact' as const] };
    expect(() => validateContactSubmission(payload(), policy))
      .toThrowError(expect.objectContaining({ code: 'VAL_CONSENT_REQUIRED', details: expect.objectContaining({ reason: 'scope_not_offered' }) }));
  });
});
