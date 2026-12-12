import { z } from 'zod';
import { ProductError } from '@/http/errors';
import { getProductDatabase, type ProductDatabase } from '@/infrastructure/db/client';
import { idempotent, type IdempotentResult } from '@/infrastructure/db/idempotency';
import { computeContentHash } from '@/shared/canonical';
import { dismissInvitation, submitContact } from './contact.service';
import {
  confirmProfilePayload,
  confirmProfileReviewPayload,
  dismissContactInvitePayload,
  isProfileAction,
  PROFILE_ACTIONS,
  skipProfilePayload,
  submitContactPayload,
  submitProfileFormPayload,
  type ConfirmProfilePayload,
  type ConfirmProfileReviewPayload,
  type DismissContactInvitePayload,
  type ProfileAction,
  type ProfileInteractionContext,
  type ProfileInteractionHandler,
  type ProfileInteractionOutcome,
  type SkipProfilePayload,
  type SubmitContactPayload,
  type SubmitProfileFormPayload,
} from './interaction.schemas';
import { kickDispatcher } from './outbox-runner';
import { submitForm } from './profile-edits';
import { confirmProfileReview, confirmProposal, skipFields } from './student-profile.service';

/**
 * Product half of a profile chat turn (research R3): handleCreateMessage detects one of the five profile actions,
 * writes Product here inside the message's idempotency transaction, then forwards the unchanged body to the runtime.
 *
 * Ownership: every write is keyed by the owner from the verified sda_owner cookie, so a student naming someone
 * else's conversation can only touch their own rows. The runtime still checks conversation ownership when the
 * turn is forwarded. The idempotency scope includes the owner so a reused (conversation, key) pair from another
 * owner can neither replay nor block this owner's record.
 */

interface PayloadOf {
  confirm_profile: ConfirmProfilePayload;
  confirm_profile_review: ConfirmProfileReviewPayload;
  skip_profile: SkipProfilePayload;
  submit_profile_form: SubmitProfileFormPayload;
  submit_contact: SubmitContactPayload;
  dismiss_contact_invite: DismissContactInvitePayload;
}

export type { ProfileInteractionHandler };

/** One entry per action: how its payload is validated and which service writes it. */
export type ProfileInteractionRegistry = {
  [A in ProfileAction]: { schema: z.ZodType<PayloadOf[A], z.ZodTypeDef, unknown>; run: ProfileInteractionHandler<PayloadOf[A]> };
};

export const defaultProfileInteractionRegistry: ProfileInteractionRegistry = {
  confirm_profile: { schema: confirmProfilePayload, run: (tx, ctx, p) => confirmProposal(tx, ctx, p) },
  confirm_profile_review: { schema: confirmProfileReviewPayload, run: (tx, ctx, p) => confirmProfileReview(tx, ctx, p) },
  skip_profile: { schema: skipProfilePayload, run: (tx, ctx, p) => skipFields(tx, ctx, p) },
  submit_profile_form: { schema: submitProfileFormPayload, run: (tx, ctx, p) => submitForm(tx, ctx, p) },
  submit_contact: { schema: submitContactPayload, run: (tx, ctx, p) => submitContact(tx, ctx, p) },
  dismiss_contact_invite: { schema: dismissContactInvitePayload, run: (tx, ctx, p) => dismissInvitation(tx, ctx, p) },
};

export type ProfileInteraction = {
  [A in ProfileAction]: { action: A; payload: PayloadOf[A]; idempotencyKey: string; payloadHash: string };
}[ProfileAction];

const idempotencyKey = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const envelope = z.object({ idempotency_key: idempotencyKey, content: z.array(z.unknown()).length(1) }).passthrough();
const part = z.object({ type: z.literal('interaction'), action: z.enum(PROFILE_ACTIONS), payload: z.unknown() }).strict();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function invalid(issues: z.ZodIssue[], prefix: (string | number)[] = []): ProductError {
  return new ProductError(422, 'VAL_INVALID_REQUEST', 'Invalid profile interaction', false, {
    kind: 'validation',
    issues: issues.map(i => ({ path: [...prefix, ...i.path].join('.'), code: i.code, message: i.message, rule_id: null })),
  });
}

/**
 * Parse a message body once. Not a profile interaction (including bodies that are not JSON) -> undefined and the
 * caller forwards as before, leaving validation to the runtime. A profile interaction that fails validation -> 422.
 * The body string itself is never modified: it is forwarded byte-for-byte and its hash is signed.
 */
export function parseProfileInteraction(
  body: string, registry: ProfileInteractionRegistry = defaultProfileInteractionRegistry,
): ProfileInteraction | undefined {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isObject(json) || !Array.isArray(json.content)) return undefined;
  if (!json.content.some(p => isObject(p) && p.type === 'interaction' && isProfileAction(p.action))) return undefined;

  const outer = envelope.safeParse(json);
  if (!outer.success) throw invalid(outer.error.issues);
  const inner = part.safeParse(outer.data.content[0]);
  if (!inner.success) throw invalid(inner.error.issues, ['content', 0]);
  const { action } = inner.data;
  const payload = registry[action].schema.safeParse(inner.data.payload);
  if (!payload.success) throw invalid(payload.error.issues, ['content', 0, 'payload']);

  let payloadHash: string;
  try {
    payloadHash = computeContentHash({ action, payload: payload.data });
  } catch {
    // Lone surrogates or other values RFC 8785 cannot encode.
    throw invalid([{ code: 'custom', path: [], message: 'payload is not canonical JSON' }], ['content', 0, 'payload']);
  }
  return { action, payload: payload.data, idempotencyKey: outer.data.idempotency_key, payloadHash } as ProfileInteraction;
}

export interface ProfileInteractionDeps {
  db?: ProductDatabase;
  registry?: ProfileInteractionRegistry;
}

export const profileInteractionScope = (ownerId: string, conversationId: string) =>
  `profile_interaction:${ownerId}:${conversationId}`;

/**
 * Write the interaction once per (owner, conversation, idempotency_key). A retried message with the same payload
 * replays the stored outcome without writing again (`replayed: true`); the caller still forwards it, because the
 * runtime has its own message idempotency and answers a retried turn itself. Same key, other payload -> 409.
 * Service errors (4xx) roll the transaction back and propagate, so the turn is not forwarded.
 */
export async function handleProfileInteraction(
  ownerId: string,
  conversationId: string,
  interaction: ProfileInteraction,
  deps: ProfileInteractionDeps = {},
): Promise<IdempotentResult<ProfileInteractionOutcome>> {
  const registry = deps.registry ?? defaultProfileInteractionRegistry;
  const db = deps.db ?? getProductDatabase();
  const ctx: ProfileInteractionContext = { ownerId, conversationId, idempotencyKey: interaction.idempotencyKey };
  const entry = registry[interaction.action] as ProfileInteractionRegistry[ProfileAction];
  const run = entry.run as ProfileInteractionHandler<unknown>;
  const result = await idempotent(
    db, profileInteractionScope(ownerId, conversationId), interaction.idempotencyKey, interaction.payloadHash, 200,
    tx => run(tx, ctx, interaction.payload),
  );
  // Committed: a write may have queued a partner delivery (no-op when the dispatcher is not running).
  if (!result.replayed) kickDispatcher();
  return result;
}
