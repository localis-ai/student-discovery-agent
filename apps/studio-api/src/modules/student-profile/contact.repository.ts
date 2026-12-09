import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { consentRecords, contactInvitations, studentContacts } from '@/infrastructure/db/schema';

export type AgeGroup = 'under_16' | '16_17' | '18_plus';
export type InvitationRow = typeof contactInvitations.$inferSelect;

const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '')}`;

/**
 * Serializes invitation claims/dismissals of one conversation for the rest of the transaction
 * (data-model "Luật claim"). Released on commit/rollback.
 */
export async function lockConversationInvitations(db: ProductExecutor, conversationId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${conversationId}))`);
}

/** One number per owner: a re-entry replaces the number and resets verification (FR-025). */
export async function upsertContact(
  db: ProductExecutor,
  input: { ownerId: string; phoneE164: string; ageGroup: AgeGroup; guardianConfirmed: boolean },
): Promise<void> {
  const values = {
    owner_id: input.ownerId,
    phone_e164: input.phoneE164,
    verification_status: 'unverified',
    verified_at: null,
    age_group: input.ageGroup,
    guardian_confirmed: input.guardianConfirmed,
  };
  await db.insert(studentContacts).values(values).onConflictDoUpdate({
    target: studentContacts.owner_id,
    set: {
      phone_e164: values.phone_e164,
      verification_status: values.verification_status,
      verified_at: null,
      age_group: values.age_group,
      guardian_confirmed: values.guardian_confirmed,
      updated_at: sql`now()`,
    },
  });
}

/** Appends an immutable `grant` (FR-026). Returns the new consent_id. */
export async function insertConsentGrant(
  db: ProductExecutor,
  input: {
    ownerId: string; policyVersion: string; scopes: string[]; ageGroup: AgeGroup; guardianConfirmed: boolean;
    source: 'chat' | 'profile_screen'; conversationId: string | null;
  },
): Promise<string> {
  const consent_id = newId('cns');
  await db.insert(consentRecords).values({
    consent_id,
    owner_id: input.ownerId,
    kind: 'grant',
    policy_version: input.policyVersion,
    scopes: input.scopes,
    age_group: input.ageGroup,
    guardian_confirmed: input.guardianConfirmed,
    source: input.source,
    conversation_id: input.conversationId,
  });
  return consent_id;
}

/** Invitations of one owner's conversation, oldest first. */
export async function listInvitations(db: ProductExecutor, ownerId: string, conversationId: string): Promise<InvitationRow[]> {
  return db.select().from(contactInvitations)
    .where(and(eq(contactInvitations.owner_id, ownerId), eq(contactInvitations.conversation_id, conversationId)))
    .orderBy(asc(contactInvitations.created_at), asc(contactInvitations.turn_index));
}

export async function insertInvitation(
  db: ProductExecutor,
  input: { ownerId: string; conversationId: string; turnIndex: number; trigger: string; proactive: boolean },
): Promise<string> {
  const invitation_id = newId('inv');
  await db.insert(contactInvitations).values({
    invitation_id,
    owner_id: input.ownerId,
    conversation_id: input.conversationId,
    turn_index: input.turnIndex,
    trigger: input.trigger,
    proactive: input.proactive,
  });
  return invitation_id;
}

export async function getInvitation(
  db: ProductExecutor, ownerId: string, conversationId: string, invitationId: string,
): Promise<InvitationRow | undefined> {
  const [row] = await db.select().from(contactInvitations).where(and(
    eq(contactInvitations.invitation_id, invitationId),
    eq(contactInvitations.owner_id, ownerId),
    eq(contactInvitations.conversation_id, conversationId),
  )).limit(1);
  return row;
}

/** Sets the outcome unless it already is `outcome`; true when a row changed. */
export async function setInvitationOutcome(
  db: ProductExecutor, invitationId: string, outcome: 'submitted' | 'dismissed',
): Promise<boolean> {
  const rows = await db.update(contactInvitations)
    .set({ outcome, resolved_at: sql`now()` })
    .where(and(eq(contactInvitations.invitation_id, invitationId), ne(contactInvitations.outcome, outcome)))
    .returning({ id: contactInvitations.invitation_id });
  return rows.length > 0;
}

export type ConsentRow = typeof consentRecords.$inferSelect;

/** The owner's newest consent record (same ordering as the export), whatever its kind. */
export async function latestConsent(db: ProductExecutor, ownerId: string): Promise<ConsentRow | undefined> {
  const [row] = await db.select().from(consentRecords).where(eq(consentRecords.owner_id, ownerId))
    .orderBy(desc(consentRecords.created_at), desc(consentRecords.consent_id)).limit(1);
  return row;
}

/** The owner's newest `grant`, to carry its policy_version into a withdraw and to show "granted_at". */
export async function latestGrant(db: ProductExecutor, ownerId: string): Promise<ConsentRow | undefined> {
  const [row] = await db.select().from(consentRecords)
    .where(and(eq(consentRecords.owner_id, ownerId), eq(consentRecords.kind, 'grant')))
    .orderBy(desc(consentRecords.created_at), desc(consentRecords.consent_id)).limit(1);
  return row;
}

/** Appends an immutable `withdraw` (FR-028, US5). Returns the new consent_id. */
export async function insertConsentWithdraw(
  db: ProductExecutor, input: { ownerId: string; policyVersion: string },
): Promise<string> {
  const consent_id = newId('cns');
  await db.insert(consentRecords).values({
    consent_id, owner_id: input.ownerId, kind: 'withdraw', policy_version: input.policyVersion,
    scopes: [], source: 'profile_screen',
  });
  return consent_id;
}

export async function getContact(db: ProductExecutor, ownerId: string): Promise<typeof studentContacts.$inferSelect | undefined> {
  const [row] = await db.select().from(studentContacts).where(eq(studentContacts.owner_id, ownerId)).limit(1);
  return row;
}
