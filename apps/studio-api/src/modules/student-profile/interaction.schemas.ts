import { z } from 'zod';
import type { ProductExecutor } from '@/infrastructure/db/client';

/**
 * Chat interactions that write the Product profile before the turn reaches the runtime (research R3,
 * contracts/api.md §1). Payload shapes only: values are normalized and checked by the per-action services.
 */
export const PROFILE_ACTIONS = [
  'confirm_profile', 'skip_profile', 'submit_profile_form', 'submit_contact', 'dismiss_contact_invite',
  'confirm_profile_review',
] as const;
export type ProfileAction = (typeof PROFILE_ACTIONS)[number];

export const isProfileAction = (action: unknown): action is ProfileAction =>
  typeof action === 'string' && (PROFILE_ACTIONS as readonly string[]).includes(action);

const opaqueId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
// Bounded so one message cannot carry an arbitrary map; forms and proposals hold a handful of fields.
const fieldValues = z.record(fieldKey, z.unknown()).refine(v => Object.keys(v).length <= 20, 'at most 20 fields');

export const confirmProfilePayload = z.object({
  proposal_id: opaqueId,
  values: fieldValues.optional(),
  // Optional: chat blocks carry no revision; when absent only the proposal staleness checks apply.
  expected_profile_revision: revision.optional(),
}).strict();

export const confirmProfileReviewPayload = z.object({
  proposal_ids: z.array(opaqueId).min(1).max(20).refine(ids => new Set(ids).size === ids.length, 'duplicate proposal_id'),
  values: fieldValues.optional(),
  expected_profile_revision: revision.optional(),
}).strict();

export const skipProfilePayload = z.object({
  proposal_id: opaqueId.optional(),
  field_keys: z.array(fieldKey).min(1).max(2),
}).strict();

export const submitProfileFormPayload = z.object({
  form_id: opaqueId,
  values: fieldValues.refine(v => Object.keys(v).length > 0, 'at least one field'),
  // Optional: chat blocks carry no revision; when absent only the proposal staleness checks apply.
  expected_profile_revision: revision.optional(),
}).strict();

export const submitContactPayload = z.object({
  invitation_id: opaqueId.optional(),
  phone: z.string().min(1).max(32),
  age_group: z.enum(['under_16', '16_17', '18_plus']),
  guardian_confirmed: z.boolean(),
  consent: z.object({
    policy_version: z.string().min(1).max(64),
    scopes: z.array(z.enum(['contact', 'profile', 'personality', 'interests'])).min(1).max(4),
  }).strict(),
}).strict();

export const dismissContactInvitePayload = z.object({ invitation_id: opaqueId }).strict();

export type ConfirmProfilePayload = z.infer<typeof confirmProfilePayload>;
export type ConfirmProfileReviewPayload = z.infer<typeof confirmProfileReviewPayload>;
export type SkipProfilePayload = z.infer<typeof skipProfilePayload>;
export type SubmitProfileFormPayload = z.infer<typeof submitProfileFormPayload>;
export type SubmitContactPayload = z.infer<typeof submitContactPayload>;
export type DismissContactInvitePayload = z.infer<typeof dismissContactInvitePayload>;

/** Who and where: the owner is the verified sda_owner cookie, never anything in the payload. */
export interface ProfileInteractionContext {
  ownerId: string;
  conversationId: string;
  /** The message's idempotency_key, reused for the Product write. */
  idempotencyKey: string;
}

/** Stored as the idempotency record body and replayed on a retried message. */
export interface ProfileInteractionOutcome {
  action: ProfileAction;
  fields_written: string[];
  profile_revision?: number;
}

/** Writes one action inside the message's idempotency transaction. */
export type ProfileInteractionHandler<P> = (
  tx: ProductExecutor, ctx: ProfileInteractionContext, payload: P,
) => Promise<ProfileInteractionOutcome>;
