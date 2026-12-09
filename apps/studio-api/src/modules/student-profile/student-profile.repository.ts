import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { ProductExecutor } from '@/infrastructure/db/client';
import {
  auditEvents,
  profileProposals,
  profileSkipMarkers,
  studentContacts,
  studentProfileFields,
  studentProfiles,
} from '@/infrastructure/db/schema';

export type StudentProfileRow = typeof studentProfiles.$inferSelect;
export type StudentProfileFieldRow = typeof studentProfileFields.$inferSelect;
export type ProfileProposalRow = typeof profileProposals.$inferSelect;
export type ProposalStatus = 'pending' | 'confirmed' | 'skipped' | 'expired' | 'superseded';
export type FieldSource = 'student_confirmed' | 'student_form' | 'assessment';
export type PersonalityStatus = 'none' | 'current' | 'updating';

/** One entry of `profile_proposals.fields` (already normalized). */
export interface ProposalField {
  field_key: string;
  value?: unknown;
  attributes?: Record<string, unknown>;
  evidence_text?: string;
}

export interface StudentProfileRecord {
  profile: StudentProfileRow;
  fields: StudentProfileFieldRow[];
}

export async function getProfile(db: ProductExecutor, ownerId: string): Promise<StudentProfileRecord | undefined> {
  const [profile] = await db.select().from(studentProfiles).where(eq(studentProfiles.owner_id, ownerId)).limit(1);
  if (!profile) return undefined;
  const fields = await db.select().from(studentProfileFields).where(eq(studentProfileFields.owner_id, ownerId));
  return { profile, fields };
}

/**
 * Creates the profile row on first write (revision 1) or bumps `profile_revision` by 1.
 * Returns the new revision. Call inside the same transaction as the field write.
 */
export async function touchProfile(db: ProductExecutor, ownerId: string): Promise<number> {
  const [created] = await db.insert(studentProfiles).values({ owner_id: ownerId }).onConflictDoNothing().returning();
  if (created) return created.profile_revision;
  const [bumped] = await db.update(studentProfiles)
    .set({ profile_revision: sql`${studentProfiles.profile_revision} + 1`, updated_at: sql`now()` })
    .where(eq(studentProfiles.owner_id, ownerId))
    .returning();
  return bumped!.profile_revision;
}

export interface UpsertFieldInput {
  ownerId: string;
  fieldKey: string;
  value: unknown;
  attributes?: Record<string, unknown>;
  source: FieldSource;
  catalogVersion: string;
  proposalId?: string | null;
  conversationId?: string | null;
}

/**
 * Serializes profile writes of one owner for the rest of the transaction (revision checks, proposal supersede).
 * Transaction-scoped advisory lock: released on commit/rollback.
 */
export async function lockOwnerProfile(db: ProductExecutor, ownerId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`student_profile:${ownerId}`}, 0))`);
}

/** Current `profile_revision`, 0 when the owner has no profile yet. */
export async function getProfileRevision(db: ProductExecutor, ownerId: string): Promise<number> {
  const [row] = await db.select({ rev: studentProfiles.profile_revision }).from(studentProfiles)
    .where(eq(studentProfiles.owner_id, ownerId)).limit(1);
  return row?.rev ?? 0;
}

export async function getFieldRow(db: ProductExecutor, ownerId: string, fieldKey: string): Promise<StudentProfileFieldRow | undefined> {
  const [row] = await db.select().from(studentProfileFields)
    .where(and(eq(studentProfileFields.owner_id, ownerId), eq(studentProfileFields.field_key, fieldKey))).limit(1);
  return row;
}

/**
 * Writes one field row and bumps its `field_revision`, without touching `profile_revision`.
 * The profile row must exist: call `touchProfile` once per logical write first, so a write of several fields
 * raises `profile_revision` by exactly 1. Returns the new `field_revision`.
 */
export async function writeFieldRow(db: ProductExecutor, input: UpsertFieldInput): Promise<number> {
  const values = {
    owner_id: input.ownerId,
    field_key: input.fieldKey,
    value: input.value,
    attributes: input.attributes ?? {},
    source: input.source,
    catalog_version: input.catalogVersion,
    proposal_id: input.proposalId ?? null,
    conversation_id: input.conversationId ?? null,
  };
  const [row] = await db.insert(studentProfileFields).values(values).onConflictDoUpdate({
    target: [studentProfileFields.owner_id, studentProfileFields.field_key],
    set: {
      value: values.value,
      attributes: values.attributes,
      source: values.source,
      catalog_version: values.catalog_version,
      proposal_id: values.proposal_id,
      conversation_id: values.conversation_id,
      field_revision: sql`${studentProfileFields.field_revision} + 1`,
      confirmed_at: sql`now()`,
    },
  }).returning();
  return row!.field_revision;
}

/** Deletes one field row without touching `profile_revision`; true when a row was removed. */
export async function removeFieldRow(db: ProductExecutor, ownerId: string, fieldKey: string): Promise<boolean> {
  const removed = await db.delete(studentProfileFields)
    .where(and(eq(studentProfileFields.owner_id, ownerId), eq(studentProfileFields.field_key, fieldKey)))
    .returning({ key: studentProfileFields.field_key });
  return removed.length > 0;
}

/** Writes one field: lazily creates the profile, bumps `field_revision` and `profile_revision`. Run in a transaction. */
export async function upsertField(
  db: ProductExecutor,
  input: UpsertFieldInput,
): Promise<{ profile_revision: number; field_revision: number }> {
  const profile_revision = await touchProfile(db, input.ownerId);
  const field_revision = await writeFieldRow(db, input);
  return { profile_revision, field_revision };
}

/** Deleting a value removes the row and still counts as a profile write. Returns the revision or undefined if absent. */
export async function deleteField(db: ProductExecutor, ownerId: string, fieldKey: string): Promise<number | undefined> {
  if (!(await removeFieldRow(db, ownerId, fieldKey))) return undefined;
  return touchProfile(db, ownerId);
}

export async function setPersonalityStatus(db: ProductExecutor, ownerId: string, status: PersonalityStatus): Promise<void> {
  await db.insert(studentProfiles).values({ owner_id: ownerId, personality_status: status })
    .onConflictDoUpdate({ target: studentProfiles.owner_id, set: { personality_status: status, updated_at: sql`now()` } });
}

export async function getFieldRevisions(db: ProductExecutor, ownerId: string, keys: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  if (keys.length === 0) return out;
  const rows = await db.select({ key: studentProfileFields.field_key, rev: studentProfileFields.field_revision })
    .from(studentProfileFields)
    .where(and(eq(studentProfileFields.owner_id, ownerId), inArray(studentProfileFields.field_key, keys)));
  for (const r of rows) out[r.key] = r.rev;
  return out;
}

// --- proposals -------------------------------------------------------------

export async function insertProposal(
  db: ProductExecutor,
  input: {
    ownerId: string;
    conversationId: string;
    responseId: string;
    targetStep?: string | null;
    fields: ProposalField[];
    baseFieldRevisions: Record<string, number>;
    expiresAt: Date;
    proposalId?: string;
  },
): Promise<ProfileProposalRow> {
  const [row] = await db.insert(profileProposals).values({
    proposal_id: input.proposalId ?? `prp_${randomUUID().replace(/-/g, '')}`,
    owner_id: input.ownerId,
    conversation_id: input.conversationId,
    response_id: input.responseId,
    target_step: input.targetStep ?? null,
    fields: input.fields,
    base_field_revisions: input.baseFieldRevisions,
    expires_at: input.expiresAt,
  }).returning();
  return row!;
}

export async function getProposal(db: ProductExecutor, ownerId: string, proposalId: string): Promise<ProfileProposalRow | undefined> {
  const [row] = await db.select().from(profileProposals)
    .where(and(eq(profileProposals.owner_id, ownerId), eq(profileProposals.proposal_id, proposalId))).limit(1);
  return row;
}

/** Pending proposals of a conversation that have not expired yet. */
export async function listPendingProposals(db: ProductExecutor, ownerId: string, conversationId: string): Promise<ProfileProposalRow[]> {
  return db.select().from(profileProposals).where(and(
    eq(profileProposals.owner_id, ownerId),
    eq(profileProposals.conversation_id, conversationId),
    eq(profileProposals.status, 'pending'),
    gt(profileProposals.expires_at, sql`now()`),
  ));
}

/** All of an owner's pending, unexpired proposals (every conversation), newest first - the "Hồ sơ của mình" page. */
export async function listOwnerPendingProposals(db: ProductExecutor, ownerId: string): Promise<ProfileProposalRow[]> {
  return db.select().from(profileProposals).where(and(
    eq(profileProposals.owner_id, ownerId),
    eq(profileProposals.status, 'pending'),
    gt(profileProposals.expires_at, sql`now()`),
  )).orderBy(desc(profileProposals.created_at));
}

/** Moves a still-pending proposal to `status`; returns false when it was no longer pending (lost a race). */
export async function resolveProposal(db: ProductExecutor, proposalId: string, status: Exclude<ProposalStatus, 'pending'>): Promise<boolean> {
  const rows = await db.update(profileProposals)
    .set({ status, resolved_at: sql`now()` })
    .where(and(eq(profileProposals.proposal_id, proposalId), eq(profileProposals.status, 'pending')))
    .returning({ id: profileProposals.proposal_id });
  return rows.length > 0;
}

/** Marks the owner's pending proposals that contain any of `fieldKeys` as superseded; returns their ids. */
export async function supersedePendingProposals(db: ProductExecutor, ownerId: string, fieldKeys: string[]): Promise<string[]> {
  const pending = await db.select().from(profileProposals)
    .where(and(eq(profileProposals.owner_id, ownerId), eq(profileProposals.status, 'pending')));
  const wanted = new Set(fieldKeys);
  const ids = pending
    .filter((p) => (p.fields as ProposalField[]).some((f) => wanted.has(f.field_key)))
    .map((p) => p.proposal_id);
  for (const id of ids) await resolveProposal(db, id, 'superseded');
  return ids;
}

// --- skip markers ----------------------------------------------------------

export async function addSkipMarker(db: ProductExecutor, ownerId: string, conversationId: string, fieldKey: string): Promise<void> {
  await db.insert(profileSkipMarkers)
    .values({ owner_id: ownerId, conversation_id: conversationId, field_key: fieldKey })
    .onConflictDoNothing();
}

export async function listSkipMarkers(db: ProductExecutor, ownerId: string, conversationId: string): Promise<string[]> {
  const rows = await db.select({ key: profileSkipMarkers.field_key }).from(profileSkipMarkers)
    .where(and(eq(profileSkipMarkers.owner_id, ownerId), eq(profileSkipMarkers.conversation_id, conversationId)));
  return rows.map((r) => r.key);
}

// --- contact presence (read-only here; writes belong to the contact service) ---

export async function hasContact(db: ProductExecutor, ownerId: string): Promise<boolean> {
  const [row] = await db.select({ id: studentContacts.owner_id }).from(studentContacts)
    .where(eq(studentContacts.owner_id, ownerId)).limit(1);
  return row !== undefined;
}

// --- audit -----------------------------------------------------------------

export type ProfileAuditAction =
  | 'student_profile.field_written'
  | 'student_profile.proposal_resolved'
  | 'student_contact.saved'
  | 'consent.granted'
  | 'student_profiles.exported'
  | 'profile_delivery.sent'
  | 'profile_delivery.failed'
  | 'profile_delivery.requeued'
  | 'consent.withdrawn';

/** One `product.audit_events` row about an owner's profile. `details` must never carry profile values or a full phone. */
export async function insertProfileAudit(
  db: ProductExecutor,
  event: {
    actor: string; action: ProfileAuditAction; ownerId: string; details: Record<string, unknown>;
    outcome?: 'success' | 'rejected';
  },
): Promise<void> {
  await db.insert(auditEvents).values({
    id: randomUUID(),
    at: sql`clock_timestamp()`,
    actor: event.actor,
    action: event.action,
    target_kind: 'student_profile',
    target_id: event.ownerId,
    outcome: event.outcome ?? 'success',
    details: event.details,
  });
}
