import { ProductError } from '@/http/errors';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { currentConsentPolicy, type ConsentPolicy } from './consent-policy';
import {
  getInvitation,
  insertConsentGrant,
  listInvitations,
  insertInvitation,
  lockConversationInvitations,
  setInvitationOutcome,
  upsertContact,
  type AgeGroup,
  type InvitationRow,
} from './contact.repository';
import { onProfileChanged } from './hooks';
import type {
  DismissContactInvitePayload,
  ProfileInteractionHandler,
  SubmitContactPayload,
} from './interaction.schemas';
import { maskPhone, normalizeVnMobile } from './phone';
import { getProfileRevision, hasContact, insertProfileAudit, lockOwnerProfile, touchProfile } from './student-profile.repository';

// Contact form and invitation outcomes (contracts/api.md §1, §4; FR-020..FR-027). The chat actions run inside the
// message's idempotency transaction and are keyed by the verified owner; claims run in the internal route's tx.

// --- submit_contact ---------------------------------------------------------------

// The contact form shows `message` to the student verbatim: short, friendly Vietnamese. Machine detail in `details`.
const CONSENT_MESSAGES = {
  stale_policy: 'Nội dung đồng ý vừa được cập nhật, bạn xem lại và tích đồng ý giúp mình nhé.',
  missing_contact_scope: 'Bạn cần đồng ý chia sẻ thông tin liên hệ để tư vấn viên gọi lại nhé.',
  scope_not_offered: 'Bạn cần đồng ý chia sẻ thông tin liên hệ để tư vấn viên gọi lại nhé.',
  guardian_required: 'Bạn dưới 16 tuổi nên cần xác nhận đã có bố mẹ/người giám hộ đồng ý nhé.',
} as const;
export type ConsentRefusal = keyof typeof CONSENT_MESSAGES;

const consentRequired = (reason: ConsentRefusal, extra: Record<string, unknown> = {}) =>
  new ProductError(422, 'VAL_CONSENT_REQUIRED', CONSENT_MESSAGES[reason], false, { reason, ...extra });

export interface ValidContactSubmission {
  phoneE164: string;
  ageGroup: AgeGroup;
  guardianConfirmed: boolean;
  policyVersion: string;
  /** Deduplicated, in the policy's order. */
  scopes: string[];
}

/**
 * Checks a contact form against the current policy, in form order: phone (422 VAL_INVALID_PHONE), then consent
 * (422 VAL_CONSENT_REQUIRED: stale policy_version, no `contact` scope, a scope the policy does not offer,
 * under_16 without guardian_confirmed).
 */
export function validateContactSubmission(
  payload: SubmitContactPayload, policy: ConsentPolicy = currentConsentPolicy,
): ValidContactSubmission {
  const phoneE164 = normalizeVnMobile(payload.phone);
  const { policy_version, scopes } = payload.consent;
  if (policy_version !== policy.policy_version) {
    throw consentRequired('stale_policy', { current_policy_version: policy.policy_version });
  }
  if (!scopes.includes('contact')) throw consentRequired('missing_contact_scope');
  const offered = policy.scopes as readonly string[];
  if (scopes.some((s) => !offered.includes(s))) throw consentRequired('scope_not_offered');
  if (payload.age_group === 'under_16' && payload.guardian_confirmed !== true) throw consentRequired('guardian_required');
  return {
    phoneE164,
    ageGroup: payload.age_group,
    guardianConfirmed: payload.guardian_confirmed,
    policyVersion: policy_version,
    scopes: offered.filter((s) => (scopes as readonly string[]).includes(s)),
  };
}

/**
 * `submit_contact`: in the caller's transaction and under the owner lock - upsert the one contact row (unverified),
 * append a consent `grant`, raise profile_revision once, mark the invitation `submitted` when it belongs to this
 * owner and conversation (any other invitation_id is ignored, not an error), audit with the phone masked, then
 * the profile-changed hook. Idempotency (a retried message) is handled by the interaction layer.
 */
export async function submitContactWith(
  tx: ProductExecutor,
  ctx: { ownerId: string; conversationId: string },
  payload: SubmitContactPayload,
  policy: ConsentPolicy = currentConsentPolicy,
) {
  const valid = validateContactSubmission(payload, policy);
  await lockOwnerProfile(tx, ctx.ownerId);
  await upsertContact(tx, {
    ownerId: ctx.ownerId, phoneE164: valid.phoneE164, ageGroup: valid.ageGroup, guardianConfirmed: valid.guardianConfirmed,
  });
  const consentId = await insertConsentGrant(tx, {
    ownerId: ctx.ownerId, policyVersion: valid.policyVersion, scopes: valid.scopes, ageGroup: valid.ageGroup,
    guardianConfirmed: valid.guardianConfirmed, source: 'chat', conversationId: ctx.conversationId,
  });
  const profile_revision = await touchProfile(tx, ctx.ownerId);

  let invitationId: string | null = null;
  if (payload.invitation_id !== undefined) {
    const invitation = await getInvitation(tx, ctx.ownerId, ctx.conversationId, payload.invitation_id);
    if (invitation) {
      invitationId = invitation.invitation_id;
      await setInvitationOutcome(tx, invitationId, 'submitted');
    }
  }

  await insertProfileAudit(tx, {
    actor: 'student', action: 'student_contact.saved', ownerId: ctx.ownerId,
    details: {
      phone_masked: maskPhone(valid.phoneE164), verification_status: 'unverified', age_group: valid.ageGroup,
      guardian_confirmed: valid.guardianConfirmed, invitation_id: invitationId, profile_revision,
    },
  });
  await insertProfileAudit(tx, {
    actor: 'student', action: 'consent.granted', ownerId: ctx.ownerId,
    details: { consent_id: consentId, policy_version: valid.policyVersion, scopes: valid.scopes, source: 'chat' },
  });
  await onProfileChanged(tx, ctx.ownerId);
  return { action: 'submit_contact' as const, fields_written: ['contact'], profile_revision };
}

export const submitContact: ProfileInteractionHandler<SubmitContactPayload> = (tx, ctx, payload) =>
  submitContactWith(tx, ctx, payload);

// --- dismiss_contact_invite ---------------------------------------------------------

const invitationNotFound = () => new ProductError(404, 'RES_NOT_FOUND', 'Contact invitation not found');

/**
 * `dismiss_contact_invite` ("Để sau"): the invitation must belong to this owner and conversation (else 404).
 * Sets `dismissed`, which blocks every later proactive invitation in the conversation (FR-021). Idempotent; an
 * already submitted invitation is left as is. Never changes the profile.
 */
export const dismissInvitation: ProfileInteractionHandler<DismissContactInvitePayload> = async (tx, ctx, payload) => {
  await lockConversationInvitations(tx, ctx.conversationId);
  const invitation = await getInvitation(tx, ctx.ownerId, ctx.conversationId, payload.invitation_id);
  if (!invitation) throw invitationNotFound();
  if (invitation.outcome !== 'submitted') await setInvitationOutcome(tx, invitation.invitation_id, 'dismissed');
  return { action: 'dismiss_contact_invite', fields_written: [], profile_revision: await getProfileRevision(tx, ctx.ownerId) };
};

// --- claim (internal, runtime) ---------------------------------------------------------

export const PROACTIVE_TRIGGERS = ['assessment_completed', 'school_suggested', 'fee_answered', 'repeated_interest'] as const;
export const STUDENT_REQUESTED = 'student_requested';
export const MAX_PROACTIVE_PER_CONVERSATION = 2;
export const MIN_TURNS_BETWEEN_PROACTIVE = 5;

export type ClaimRefusal = 'first_turn' | 'has_contact' | 'limit_reached' | 'too_soon' | 'dismissed' | 'invalid_trigger';

export type ClaimDecision =
  | { allowed: true; proactive: boolean }
  | { allowed: false; reason: ClaimRefusal };

/**
 * FR-021/FR-022 as a pure rule over the conversation's invitations. `student_requested` is always allowed and does
 * not count (proactive=false). A proactive trigger is refused, in this order: unknown trigger, turn_index <= 1,
 * contact already stored, any invitation of the conversation dismissed, >= 2 proactive invitations, the last
 * proactive one fewer than 5 turns ago.
 */
export function decideClaim(input: {
  turnIndex: number;
  trigger: string;
  hasContact: boolean;
  invitations: Pick<InvitationRow, 'proactive' | 'outcome' | 'turn_index'>[];
}): ClaimDecision {
  if (input.trigger === STUDENT_REQUESTED) return { allowed: true, proactive: false };
  if (!(PROACTIVE_TRIGGERS as readonly string[]).includes(input.trigger)) return { allowed: false, reason: 'invalid_trigger' };
  if (input.turnIndex <= 1) return { allowed: false, reason: 'first_turn' };
  if (input.hasContact) return { allowed: false, reason: 'has_contact' };
  if (input.invitations.some((i) => i.outcome === 'dismissed')) return { allowed: false, reason: 'dismissed' };
  const proactive = input.invitations.filter((i) => i.proactive);
  if (proactive.length >= MAX_PROACTIVE_PER_CONVERSATION) return { allowed: false, reason: 'limit_reached' };
  if (proactive.length > 0) {
    const last = Math.max(...proactive.map((i) => i.turn_index));
    if (input.turnIndex - last < MIN_TURNS_BETWEEN_PROACTIVE) return { allowed: false, reason: 'too_soon' };
  }
  return { allowed: true, proactive: true };
}

export type ClaimResult = { allowed: true; invitation_id: string } | { allowed: false; reason: ClaimRefusal };

/**
 * Checks and records an invitation in one transaction under `pg_advisory_xact_lock(hashtext(conversation_id))`, so
 * two concurrent claims of a conversation see each other. Allowed -> a `contact_invitations` row (`shown`).
 * A retried claim for the same (turn_index, trigger) returns the invitation already recorded for it.
 */
export async function claimInvitation(
  tx: ProductExecutor,
  ownerId: string,
  conversationId: string,
  turnIndex: number,
  trigger: string,
): Promise<ClaimResult> {
  await lockConversationInvitations(tx, conversationId);
  const invitations = await listInvitations(tx, ownerId, conversationId);
  const retried = invitations.find((i) => i.turn_index === turnIndex && i.trigger === trigger);
  if (retried) return { allowed: true, invitation_id: retried.invitation_id };
  const decision = decideClaim({ turnIndex, trigger, hasContact: await hasContact(tx, ownerId), invitations });
  if (!decision.allowed) return decision;
  const invitation_id = await insertInvitation(tx, {
    ownerId, conversationId, turnIndex, trigger, proactive: decision.proactive,
  });
  return { allowed: true, invitation_id };
}
