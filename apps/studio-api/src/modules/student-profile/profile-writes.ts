import type { ProductExecutor } from '@/infrastructure/db/client';
import type { NormalizedField } from './catalog';
import { onProfileChanged } from './hooks';
import { invalidValue, revisionConflict } from './profile-errors';
import { groupValues, mergeAttributes, normalizeStudentField } from './profile-values';
import {
  getFieldRow,
  getProfileRevision,
  insertProfileAudit,
  insertProposal,
  listOwnerPendingProposals,
  removeFieldRow,
  setPersonalityStatus,
  supersedePendingProposals,
  touchProfile,
  writeFieldRow,
  type FieldSource,
  type ProposalField,
} from './student-profile.repository';

/** Who caused a write, for `audit_events.actor`. Never an owner id or a value. */
export type ProfileActor = 'student' | 'runtime_service';

export interface FieldWrite { key: string; normalized: NormalizedField; source: FieldSource }

export interface ProfileWriteResult {
  fields_written: string[];
  profile_revision: number;
}

/**
 * The single place fields reach `student_profile_fields`: one `profile_revision` bump for the whole write,
 * one audit row per field (key, revision, source - no value), then the profile-changed hook.
 * Caller holds the owner lock and runs inside a transaction.
 */
export async function applyWrites(
  tx: ProductExecutor,
  input: {
    ownerId: string;
    actor: ProfileActor;
    conversationId?: string | null;
    proposalId?: string | null;
    writes: FieldWrite[];
    removals?: { key: string; source: FieldSource }[];
    personalityStatus?: 'current' | 'updating';
  },
): Promise<ProfileWriteResult> {
  const profile_revision = await touchProfile(tx, input.ownerId);
  const written: string[] = [];
  for (const w of input.writes) {
    const field_revision = await writeFieldRow(tx, {
      ownerId: input.ownerId,
      fieldKey: w.key,
      value: w.normalized.value,
      attributes: w.normalized.attributes,
      source: w.source,
      catalogVersion: w.normalized.catalog_version,
      proposalId: input.proposalId ?? null,
      conversationId: input.conversationId ?? null,
    });
    await insertProfileAudit(tx, {
      actor: input.actor, action: 'student_profile.field_written', ownerId: input.ownerId,
      details: { field_key: w.key, field_revision, source: w.source },
    });
    written.push(w.key);
  }
  for (const r of input.removals ?? []) {
    if (!(await removeFieldRow(tx, input.ownerId, r.key))) continue;
    await insertProfileAudit(tx, {
      actor: input.actor, action: 'student_profile.field_written', ownerId: input.ownerId,
      details: { field_key: r.key, field_revision: null, source: r.source, cleared: true },
    });
    written.push(r.key);
  }
  if (input.personalityStatus) await setPersonalityStatus(tx, input.ownerId, input.personalityStatus);
  await onProfileChanged(tx, input.ownerId);
  return { fields_written: written, profile_revision };
}

export async function auditProposal(tx: ProductExecutor, actor: ProfileActor, ownerId: string, proposal_id: string, status: string) {
  await insertProfileAudit(tx, {
    actor, action: 'student_profile.proposal_resolved', ownerId, details: { proposal_id, status },
  });
}

/**
 * Pending proposals holding any of `keys` become `superseded` (FR-006). Their other fields stay pending as a new
 * proposal (same conversation, step, expiry and base revisions): with silent capture one proposal often holds two
 * unrelated values ("Minh, lớp 11"), and a newer name must not drop the grade the student has not reviewed yet.
 */
export async function supersedeKeys(tx: ProductExecutor, ownerId: string, keys: string[], actor: ProfileActor): Promise<string[]> {
  const wanted = new Set(keys);
  const before = await listOwnerPendingProposals(tx, ownerId);
  const ids = await supersedePendingProposals(tx, ownerId, keys);
  for (const id of ids) {
    await auditProposal(tx, actor, ownerId, id, 'superseded');
    const old = before.find((p) => p.proposal_id === id);
    const rest = old ? (old.fields as ProposalField[]).filter((f) => !wanted.has(f.field_key)) : [];
    if (!old || rest.length === 0) continue;
    await insertProposal(tx, {
      ownerId, conversationId: old.conversation_id, responseId: old.response_id, targetStep: old.target_step,
      fields: rest, expiresAt: old.expires_at,
      baseFieldRevisions: Object.fromEntries(rest.map((f) => [f.field_key, old.base_field_revisions[f.field_key] ?? 0])),
    });
  }
  return ids;
}

/** `expected` absent (chat blocks carry no revision) -> no check; proposal staleness still guards confirms. */
export async function checkProfileRevision(tx: ProductExecutor, ownerId: string, expected: number | undefined): Promise<void> {
  if (expected === undefined) return;
  const actual = await getProfileRevision(tx, ownerId);
  if (actual !== expected) throw revisionConflict(expected, actual);
}

/**
 * Writes flat `values` (field keys + attribute keys) as `student_form`: shared by `submit_profile_form` (chat) and the
 * profile screen PATCH. The caller holds the owner lock. Pending proposals on the written keys become `superseded`.
 */
export async function writeFormValues(
  tx: ProductExecutor,
  input: {
    ownerId: string; actor: ProfileActor; conversationId: string | null;
    values: Record<string, unknown>; clear?: string[];
  },
): Promise<ProfileWriteResult> {
  const groups = groupValues(input.values);
  const writes: FieldWrite[] = [];
  for (const [key, g] of groups) {
    if (g.value) {
      // The form shows the field's attributes, so the submitted set replaces the stored one.
      writes.push({ key, normalized: normalizeStudentField(key, g.value.raw, g.attributes), source: 'student_form' });
      continue;
    }
    // Only attributes: they attach to the value already stored for the parent field.
    const existing = await getFieldRow(tx, input.ownerId, key);
    if (!existing) throw invalidValue('attribute_without_value', key);
    writes.push({ key, normalized: normalizeStudentField(key, existing.value, mergeAttributes(existing.attributes, g.attributes)), source: 'student_form' });
  }
  const removals: { key: string; source: FieldSource }[] = [];
  for (const key of input.clear ?? []) {
    // Clearing a value that is not stored is a no-op, not an error: the end state is what the student asked for.
    if (await getFieldRow(tx, input.ownerId, key)) removals.push({ key, source: 'student_form' });
  }
  if (writes.length === 0 && removals.length === 0) {
    return { fields_written: [], profile_revision: await getProfileRevision(tx, input.ownerId) };
  }
  const result = await applyWrites(tx, {
    ownerId: input.ownerId, actor: input.actor, conversationId: input.conversationId, writes, removals,
  });
  await supersedeKeys(tx, input.ownerId, [...writes.map((w) => w.key), ...removals.map((r) => r.key)], input.actor);
  return result;
}
