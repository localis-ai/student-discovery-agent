/**
 * What the runtime owns and Product projects into the profile: the name the student gave, the career groups they
 * picked and the personality result. Each is bound to one fixed field; the runtime never writes an arbitrary one.
 */
import type { ProductExecutor } from '@/infrastructure/db/client';
import { normalizeField, type NormalizedField } from './catalog';
import { isPlainObject, sameValue } from './profile-values';
import { applyWrites, supersedeKeys, type FieldWrite, type ProfileWriteResult } from './profile-writes';
import { getFieldRow, getProfile, getProfileRevision, lockOwnerProfile, type FieldSource } from './student-profile.repository';

export interface RuntimeCaller { ownerId: string; conversationId: string }

/** Unchanged value -> no write, current revision (the runtime calls this after every successful `set_name`). */
async function writeIfChanged(tx: ProductExecutor, caller: RuntimeCaller, key: string, normalized: NormalizedField, source: FieldSource) {
  await lockOwnerProfile(tx, caller.ownerId);
  const existing = await getFieldRow(tx, caller.ownerId, key);
  if (existing && sameValue(existing, normalized)) {
    return { fields_written: [], profile_revision: await getProfileRevision(tx, caller.ownerId) };
  }
  const result = await applyWrites(tx, {
    ownerId: caller.ownerId, actor: 'runtime_service', conversationId: caller.conversationId, writes: [{ key, normalized, source }],
  });
  await supersedeKeys(tx, caller.ownerId, [key], 'runtime_service');
  return result;
}

/** Name the student gave in the chat/assessment (`set_name` committed): source `student_form`. */
export async function recordDisplayName(tx: ProductExecutor, caller: RuntimeCaller, displayName: string): Promise<ProfileWriteResult> {
  return writeIfChanged(tx, caller, 'display_name', normalizeField('display_name', displayName), 'student_form');
}

/**
 * Majors the student picked in `select_majors`: their names, stored in the given order as
 * `interested_career_groups` (max 5, source `student_form`). The runtime matches them to its catalog first.
 */
export async function recordCareerGroups(tx: ProductExecutor, caller: RuntimeCaller, majorIds: string[]): Promise<ProfileWriteResult> {
  return writeIfChanged(tx, caller, 'interested_career_groups', normalizeField('interested_career_groups', majorIds), 'student_form');
}

/** Occupations the student ticked in `select_occupations`: names, as `interested_occupations` (max 10). */
export async function recordOccupations(tx: ProductExecutor, caller: RuntimeCaller, occupationIds: string[]): Promise<ProfileWriteResult> {
  return writeIfChanged(tx, caller, 'interested_occupations', normalizeField('interested_occupations', occupationIds), 'student_form');
}

export interface PersonalityEvent {
  result_id: string;
  result_revision: number;
  status: 'valid' | 'invalidated';
  house_id?: string;
  house_name?: string;
  strengths?: unknown[];
  /** ISO time the attempt finished; orders results (FR-PRF-07). */
  completed_at?: string;
}

interface ResultRef { result_id: string; result_revision: number; completed_at?: string }

const PERSONALITY_RESULT_KEYS = ['house', 'strengths', 'traits'] as const;

const assessment = (key: string, value: unknown): FieldWrite =>
  ({ key, normalized: normalizeField(key, value, { source: 'assessment' }), source: 'assessment' });

const timeOf = (iso: string | undefined): number | undefined => {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

/**
 * Whether a `valid` event for a different result_id may replace the stored result.
 * - both completed_at known: newer by (completed_at, then result_revision); an equal pair is not newer.
 * - stored completed_at known, incoming unknown: no (a dated result is never replaced by one that cannot prove
 *   it is newer).
 * - otherwise (stored has no completed_at, or there is none): yes, arrival order as before.
 */
export function isNewerResult(stored: ResultRef | undefined, incoming: ResultRef): boolean {
  if (!stored) return true;
  const s = timeOf(stored.completed_at);
  const i = timeOf(incoming.completed_at);
  if (s === undefined) return true;
  if (i === undefined) return false;
  if (i !== s) return i > s;
  return incoming.result_revision > stored.result_revision;
}

/**
 * Assessment result projection (FR-007, FR-PRF-07), idempotent by (result_id, result_revision): `result_ref`
 * remembers the last applied pair (plus completed_at when known) and an event with the same result_id and a
 * revision not newer is a no-op.
 * - `valid` -> house/strengths replaced from this result (missing ones cleared, traits cleared so two results
 *   never mix), `result_ref` updated, personality_status `current`. A different result_id replaces the stored one
 *   only when it is newer (see isNewerResult), so a late event for an older attempt is a no-op.
 * - `invalidated` of the current result -> house/strengths/traits cleared, status `updating`; no older result is
 *   restored. An invalidation of a result that is not the current one (or when there is none) is a no-op.
 */
export async function recordPersonality(tx: ProductExecutor, caller: RuntimeCaller, event: PersonalityEvent): Promise<ProfileWriteResult> {
  await lockOwnerProfile(tx, caller.ownerId);
  const record = await getProfile(tx, caller.ownerId);
  const unchanged = async () => ({ fields_written: [], profile_revision: record?.profile.profile_revision ?? 0 });
  const refRow = record?.fields.find((f) => f.field_key === 'result_ref');
  const stored = isPlainObject(refRow?.value) ? (refRow.value as unknown as ResultRef) : undefined;
  const sameResult = stored?.result_id === event.result_id;
  if (sameResult && stored.result_revision >= event.result_revision) return unchanged();

  const incomingAt = timeOf(event.completed_at);
  // A newer revision of the same result keeps the known completion time when the event does not repeat it.
  const completedAt = incomingAt !== undefined
    ? new Date(incomingAt).toISOString()
    : (sameResult ? stored.completed_at : undefined);
  const ref: ResultRef = { result_id: event.result_id, result_revision: event.result_revision };
  if (completedAt !== undefined) ref.completed_at = completedAt;
  if (event.status === 'invalidated') {
    if (!sameResult || record?.profile.personality_status !== 'current') return unchanged();
    return applyWrites(tx, {
      ownerId: caller.ownerId, actor: 'runtime_service', conversationId: caller.conversationId,
      writes: [assessment('result_ref', ref)],
      removals: PERSONALITY_RESULT_KEYS.map((key) => ({ key, source: 'assessment' as const })),
      personalityStatus: 'updating',
    });
  }
  if (!sameResult && !isNewerResult(stored, ref)) return unchanged();

  const writes: FieldWrite[] = [assessment('result_ref', ref)];
  const removals: { key: string; source: FieldSource }[] = [{ key: 'traits', source: 'assessment' }];
  if (event.house_id || event.house_name) {
    const house: Record<string, string> = {};
    if (event.house_id) house.house_id = event.house_id;
    if (event.house_name) house.house_name = event.house_name;
    writes.push(assessment('house', house));
  } else removals.push({ key: 'house', source: 'assessment' });
  if (event.strengths !== undefined) writes.push(assessment('strengths', event.strengths));
  else removals.push({ key: 'strengths', source: 'assessment' });
  return applyWrites(tx, {
    ownerId: caller.ownerId, actor: 'runtime_service', conversationId: caller.conversationId, writes, removals, personalityStatus: 'current',
  });
}
