import { randomUUID } from 'node:crypto';
import { ProductError } from '@/http/errors';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { canonicalJson } from '@/shared/canonical';
import type {
  ConfirmProfilePayload,
  ConfirmProfileReviewPayload,
  ProfileInteractionContext,
  ProfileInteractionHandler,
  SkipProfilePayload,
  SubmitProfileFormPayload,
} from './interaction.schemas';
import { catalog as defaultCatalog, normalizeField, type NormalizedField, type ProfileCatalog } from './catalog';
import { consentSnapshot } from './consent-policy';
import { onProfileChanged } from './hooks';
import { describeField, displayValue, isStudentEditable, type FieldDescription, type ProfileInput } from './presentation';
import {
  addSkipMarker,
  getFieldRevisions,
  getFieldRow,
  getProfile,
  getProfileRevision,
  getProposal,
  hasContact,
  insertProfileAudit,
  insertProposal,
  listOwnerPendingProposals,
  listPendingProposals,
  listSkipMarkers,
  lockOwnerProfile,
  removeFieldRow,
  resolveProposal,
  setPersonalityStatus,
  supersedePendingProposals,
  touchProfile,
  writeFieldRow,
  type FieldSource,
  type ProfileProposalRow as ProposalRow,
  type ProposalField,
} from './student-profile.repository';

export interface PersonalitySnapshot {
  status: string;
  house_id?: string;
  house_name?: string;
  strengths?: unknown;
}

export interface StudentProfileSnapshot {
  profile_revision: number;
  fields: Record<string, unknown>;
  skipped: string[];
  pending_proposal_fields: string[];
  /** The owner's pending proposals in this conversation, in full, so the runtime can build a profile_review block. */
  pending_proposals: PendingProposalView[];
  contact: { present: boolean };
  personality: PersonalitySnapshot;
  /** Current consent policy, so the runtime can fill a contact_form block (`policy`) without another call. */
  consent: { policy_version: string; summary: string; scopes: string[] };
}

/**
 * Fields never sent to the runtime in a snapshot. `other_constraints` is free text and `achievements`
 * is personal history; no workflow step currently consumes them, so the `step` argument does not unlock
 * them. Contact data (phone) is not a profile field and is only ever reported as `contact.present`.
 */
const SNAPSHOT_EXCLUDED_KEYS = new Set(['other_constraints', 'achievements']);

const asString = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function personalityFrom(status: string, byKey: Map<string, unknown>): PersonalitySnapshot {
  const out: PersonalitySnapshot = { status };
  const house = byKey.get('house');
  if (typeof house === 'string') out.house_id = house;
  else if (house && typeof house === 'object') {
    const h = house as Record<string, unknown>;
    const id = asString(h.house_id) ?? asString(h.id);
    const name = asString(h.house_name) ?? asString(h.name);
    if (id) out.house_id = id;
    if (name) out.house_name = name;
  }
  if (byKey.has('strengths')) out.strengths = byKey.get('strengths');
  return out;
}

/** Runtime-facing view of an owner's profile for one conversation. Never contains the phone number. */
export async function buildSnapshot(
  db: ProductExecutor,
  ownerId: string,
  conversationId: string,
  _step?: string,
  catalog: ProfileCatalog = defaultCatalog,
): Promise<StudentProfileSnapshot> {
  const [record, skipped, pending, contactPresent] = await Promise.all([
    getProfile(db, ownerId),
    listSkipMarkers(db, ownerId, conversationId),
    listPendingProposals(db, ownerId, conversationId),
    hasContact(db, ownerId),
  ]);

  const byKey = new Map((record?.fields ?? []).map((f) => [f.field_key, f.value]));
  const fields: Record<string, unknown> = {};
  for (const [key, value] of byKey) {
    const def = catalog.getField(key);
    if (!def || def.group === 'personality' || SNAPSHOT_EXCLUDED_KEYS.has(key)) continue;
    fields[key] = value;
  }

  const pendingKeys = new Set<string>();
  for (const p of pending) for (const f of p.fields as ProposalField[]) pendingKeys.add(f.field_key);

  return {
    profile_revision: record?.profile.profile_revision ?? 0,
    fields,
    skipped: [...skipped].sort(),
    pending_proposal_fields: [...pendingKeys].sort(),
    pending_proposals: pending.map((p) => ({
      proposal_id: p.proposal_id,
      expires_at: p.expires_at.toISOString(),
      fields: (p.fields as ProposalField[]).map(proposedFieldView),
    })),
    contact: { present: contactPresent },
    personality: personalityFrom(record?.profile.personality_status ?? 'none', byKey),
    consent: consentSnapshot(),
  };
}

// --- errors ------------------------------------------------------------------

const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PROPOSAL_FIELDS = 2;

const invalidValue = (reason: string, field_key?: string) =>
  new ProductError(422, 'VAL_INVALID_PROFILE_VALUE', `Invalid profile write: ${reason}`, false,
    field_key === undefined ? { reason } : { field_key, reason });

const staleProposal = (proposal_id: string, reason: string) =>
  new ProductError(409, 'CONFLICT_STALE_PROFILE_PROPOSAL', 'Profile proposal is no longer valid', false, {
    kind: 'stale_profile_proposal', proposal_id, reason,
  });

const revisionConflict = (expected: number, actual: number) =>
  new ProductError(409, 'CONFLICT_REVISION', 'Profile revision conflict', false, {
    kind: 'revision_conflict', expected, actual, profile_revision: actual,
  });

const proposalNotFound = () => new ProductError(404, 'RES_NOT_FOUND', 'Profile proposal not found');

// --- shared write path ---------------------------------------------------------

/** Who caused a write, for `audit_events.actor`. Never an owner id or a value. */
export type ProfileActor = 'student' | 'runtime_service';

interface FieldWrite { key: string; normalized: NormalizedField; source: FieldSource }

export interface ProfileWriteResult {
  fields_written: string[];
  profile_revision: number;
}

/**
 * The single place fields reach `student_profile_fields`: one `profile_revision` bump for the whole write,
 * one audit row per field (key, revision, source - no value), then the profile-changed hook.
 * Caller holds the owner lock and runs inside a transaction.
 */
async function applyWrites(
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

async function auditProposal(tx: ProductExecutor, actor: ProfileActor, ownerId: string, proposal_id: string, status: string) {
  await insertProfileAudit(tx, {
    actor, action: 'student_profile.proposal_resolved', ownerId, details: { proposal_id, status },
  });
}

/**
 * Pending proposals holding any of `keys` become `superseded` (FR-006). Their other fields stay pending as a new
 * proposal (same conversation, step, expiry and base revisions): with silent capture one proposal often holds two
 * unrelated values ("Minh, lớp 11"), and a newer name must not drop the grade the student has not reviewed yet.
 */
async function supersedeKeys(tx: ProductExecutor, ownerId: string, keys: string[], actor: ProfileActor): Promise<string[]> {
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
async function checkProfileRevision(tx: ProductExecutor, ownerId: string, expected: number | undefined): Promise<void> {
  if (expected === undefined) return;
  const actual = await getProfileRevision(tx, ownerId);
  if (actual !== expected) throw revisionConflict(expected, actual);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Attribute key (e.g. `budget_is_hard_limit`) -> its parent field key (`budget_tier`), from the catalog. */
const ATTRIBUTE_PARENT = new Map(
  defaultCatalog.fields.flatMap((f) => (f.attributes ?? []).map((a) => [a.key, f.key] as const)),
);

interface ValueGroup {
  /** Present when the field's own key was submitted. */
  value?: { raw: unknown };
  /** Attribute keys submitted for this field (flat in `values`). */
  attributes?: Record<string, unknown>;
}

/**
 * `values` is flat: field keys carry the value, attribute keys carry an attribute of their parent field
 * (`{budget_tier: "15_25m", budget_is_hard_limit: true}`). Groups them by parent field key. A key that is
 * neither a field nor an attribute -> 422 unknown profile field.
 */
function groupValues(values: Record<string, unknown>): Map<string, ValueGroup> {
  const out = new Map<string, ValueGroup>();
  const group = (k: string) => out.get(k) ?? (out.set(k, {}), out.get(k)!);
  for (const [key, raw] of Object.entries(values)) {
    if (defaultCatalog.hasField(key)) group(key).value = { raw };
    else {
      const parent = ATTRIBUTE_PARENT.get(key);
      if (!parent) throw invalidValue('unknown profile field', key);
      const g = group(parent);
      g.attributes = { ...(g.attributes ?? {}), [key]: raw };
    }
  }
  return out;
}

/** Attributes for the write: submitted ones override the `base` ones (proposal or stored value). */
const mergeAttributes = (base: unknown, submitted?: Record<string, unknown>) =>
  submitted === undefined ? base : { ...(isPlainObject(base) ? base : {}), ...submitted };

/** Student-editable field normalized; unknown or personality field -> 422 with its field_key. */
function normalizeStudentField(key: string, value: unknown, attributes: unknown): NormalizedField {
  describeField(key);
  return normalizeField(key, value, { attributes });
}

const sameValue = (a: { value: unknown; attributes?: unknown }, b: { value: unknown; attributes?: unknown }) =>
  canonicalJson({ v: a.value, a: a.attributes ?? {} }) === canonicalJson({ v: b.value, a: b.attributes ?? {} });

// --- T024: proposals and forms -----------------------------------------------------

export interface ProposalFieldInput {
  field_key: string;
  value?: unknown;
  attributes?: unknown;
  evidence_text?: string;
}

export interface CreateProposalInput {
  ownerId: string;
  conversationId: string;
  /** Turn that proposed; empty string when the runtime has none (legacy accept path). */
  responseId?: string | null;
  targetStep?: string | null;
  fields: ProposalFieldInput[];
}

export interface ProposedFieldView {
  field_key: string;
  label: string;
  value: unknown;
  display: string;
  attributes?: Record<string, unknown>;
  input: ProfileInput;
}

export interface PendingProposalView {
  proposal_id: string;
  expires_at: string;
  fields: ProposedFieldView[];
}

function proposedFieldView(f: ProposalField): ProposedFieldView {
  const d = describeField(f.field_key);
  const view: ProposedFieldView = {
    field_key: f.field_key, label: d.label, value: f.value, display: displayValue(f.field_key, f.value), input: d.input,
  };
  if (f.attributes) view.attributes = f.attributes;
  return view;
}

export type CreateProposalResult =
  | { proposal_id: string; fields: ProposedFieldView[] }
  | { form_id: string; fields: FieldDescription[] };

const hasValue = (f: ProposalFieldInput) => f.value !== undefined && f.value !== null;

/**
 * Turns values the model extracted into a pending proposal the student confirms (FR-005): 1..2 fields, each
 * normalized against the catalog; the profile itself is not touched. Fields without a value ask for a form
 * instead (`profile_form`): no row is stored, the later submit is validated by field key.
 * Older pending proposals of the owner that contain any of the same keys become `superseded` (FR-006). A value
 * already waiting in a pending proposal is not proposed again: the model re-reads earlier messages every turn, and
 * re-proposing would supersede the proposal a profile_review card may be showing. When nothing is new, the
 * pending proposal holding the first value is the answer.
 */
export async function createProposal(tx: ProductExecutor, input: CreateProposalInput): Promise<CreateProposalResult> {
  const { fields } = input;
  if (fields.length === 0) throw invalidValue('no_fields');
  if (fields.length > MAX_PROPOSAL_FIELDS) throw invalidValue('too_many_fields');
  const keys = fields.map((f) => f.field_key);
  if (new Set(keys).size !== keys.length) throw invalidValue('duplicate_field');

  const withValue = fields.filter(hasValue).length;
  if (withValue === 0) {
    return { form_id: `frm_${randomUUID().replace(/-/g, '')}`, fields: keys.map((k) => describeField(k)) };
  }
  if (withValue !== fields.length) throw invalidValue('mixed_values_and_form');

  const normalized = fields.map((f) => ({ f, n: normalizeStudentField(f.field_key, f.value, f.attributes) }));

  await lockOwnerProfile(tx, input.ownerId);
  const pending = await listOwnerPendingProposals(tx, input.ownerId);
  const waiting = ({ f, n }: (typeof normalized)[number]) => pending.find((p) => (p.fields as ProposalField[])
    .some((q) => q.field_key === f.field_key && sameValue(n, { value: q.value, attributes: q.attributes })));
  const fresh = normalized.filter((x) => !waiting(x));
  if (fresh.length === 0) {
    const existing = waiting(normalized[0]!)!;
    return { proposal_id: existing.proposal_id, fields: (existing.fields as ProposalField[]).map(proposedFieldView) };
  }
  const freshKeys = fresh.map(({ f }) => f.field_key);
  const baseFieldRevisions = await getFieldRevisions(tx, input.ownerId, freshKeys);
  await supersedeKeys(tx, input.ownerId, freshKeys, 'runtime_service');
  const stored: ProposalField[] = fresh.map(({ f, n }) => {
    const entry: ProposalField = { field_key: f.field_key, value: n.value };
    if (Object.keys(n.attributes).length) entry.attributes = n.attributes;
    if (typeof f.evidence_text === 'string' && f.evidence_text) entry.evidence_text = f.evidence_text;
    return entry;
  });
  const row = await insertProposal(tx, {
    ownerId: input.ownerId,
    conversationId: input.conversationId,
    responseId: input.responseId ?? '',
    targetStep: input.targetStep ?? null,
    fields: stored,
    baseFieldRevisions,
    expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
  });

  return {
    proposal_id: row.proposal_id,
    fields: stored.map(proposedFieldView),
  };
}

// --- T025: chat interactions -----------------------------------------------------------

interface CheckedProposal { proposal: ProposalRow; writes: FieldWrite[]; keys: string[] }

/** Own, pending, unexpired and based on the current field revisions; else 404 / 409. Writes nothing unless `markExpired`. */
async function loadPendingProposal(
  tx: ProductExecutor, ctx: ProfileInteractionContext, proposalId: string, opts: { markExpired: boolean },
): Promise<{ proposal: ProposalRow; keys: string[] }> {
  const proposal = await getProposal(tx, ctx.ownerId, proposalId);
  if (!proposal) throw proposalNotFound();
  if (proposal.status !== 'pending') throw staleProposal(proposal.proposal_id, proposal.status);
  if (proposal.expires_at.getTime() <= Date.now()) {
    // Rolled back with the 409 when run inside the interaction transaction; reads already treat an expired
    // pending proposal as not pending (listPendingProposals filters on expires_at). A review writes nothing
    // before all its proposals are checked, so it does not mark.
    if (opts.markExpired) await resolveProposal(tx, proposal.proposal_id, 'expired');
    throw staleProposal(proposal.proposal_id, 'expired');
  }
  const keys = (proposal.fields as ProposalField[]).map((f) => f.field_key);
  const base = proposal.base_field_revisions;
  const current = await getFieldRevisions(tx, ctx.ownerId, keys);
  if (keys.some((k) => (base[k] ?? 0) !== current[k])) throw staleProposal(proposal.proposal_id, 'field_changed');
  return { proposal, keys };
}

/** `edits` holds only what the student changed; it may name fields of other proposals, which are ignored here. */
function buildProposalWrites(proposal: ProposalRow, edits: Map<string, ValueGroup>): FieldWrite[] {
  return (proposal.fields as ProposalField[]).map((p) => {
    const edit = edits.get(p.field_key);
    if (!edit) {
      return { key: p.field_key, normalized: normalizeStudentField(p.field_key, p.value, p.attributes), source: 'student_confirmed' };
    }
    const raw = edit.value ? edit.value.raw : p.value;
    const normalized = normalizeStudentField(p.field_key, raw, mergeAttributes(p.attributes, edit.attributes));
    const unchanged = sameValue(normalized, { value: p.value, attributes: p.attributes });
    return { key: p.field_key, normalized, source: unchanged ? 'student_confirmed' : 'student_form' };
  });
}

async function commitProposal(tx: ProductExecutor, ctx: ProfileInteractionContext, c: CheckedProposal): Promise<ProfileWriteResult> {
  const id = c.proposal.proposal_id;
  if (!(await resolveProposal(tx, id, 'confirmed'))) throw staleProposal(id, 'resolved');
  await auditProposal(tx, 'student', ctx.ownerId, id, 'confirmed');
  const result = await applyWrites(tx, {
    ownerId: ctx.ownerId, actor: 'student', conversationId: ctx.conversationId, proposalId: id, writes: c.writes,
  });
  // Any other pending proposal on these keys was based on the old revisions and can never be confirmed now.
  await supersedeKeys(tx, ctx.ownerId, c.keys, 'student');
  return result;
}

/**
 * `confirm_profile`: the proposal must be the owner's (else 404), still pending, unexpired and based on the
 * current field revisions (else 409 CONFLICT_STALE_PROFILE_PROPOSAL); `expected_profile_revision`, when sent,
 * must match (else 409 CONFLICT_REVISION). A field keeps `student_confirmed` when its final value equals the proposal,
 * `student_form` when the student edited it through `values`.
 */
export const confirmProposal: ProfileInteractionHandler<ConfirmProfilePayload> = async (tx, ctx, payload) => {
  await lockOwnerProfile(tx, ctx.ownerId);
  const { proposal, keys } = await loadPendingProposal(tx, ctx, payload.proposal_id, { markExpired: true });
  await checkProfileRevision(tx, ctx.ownerId, payload.expected_profile_revision);

  // `values` holds only what the student changed: a field value and/or attributes of a proposed field.
  const edits = groupValues(payload.values ?? {});
  for (const k of edits.keys()) if (!keys.includes(k)) throw invalidValue('not_in_proposal', k);

  const result = await commitProposal(tx, ctx, { proposal, keys, writes: buildProposalWrites(proposal, edits) });
  return { action: 'confirm_profile', ...result };
};

/**
 * `confirm_profile_review`: confirms every listed proposal at once, all or nothing. Every proposal and every edit
 * is checked before the first write, so a stale proposal rejects the whole review (409) with nothing written.
 * An edit (`values`) must belong to one of the listed proposals (else 422 not_in_proposal).
 * A proposal superseded after the card was shown (a newer value arrived in the same or a later turn) is skipped,
 * not a conflict: its value is not written and the newer proposal stays pending. What the student typed for one of
 * its fields is still written, as `student_form`.
 */
export const confirmProfileReview: ProfileInteractionHandler<ConfirmProfileReviewPayload> = async (tx, ctx, payload) => {
  await lockOwnerProfile(tx, ctx.ownerId);
  await checkProfileRevision(tx, ctx.ownerId, payload.expected_profile_revision);
  const edits = groupValues(payload.values ?? {});
  const checked: CheckedProposal[] = [];
  const replaced = new Set<string>();
  for (const id of payload.proposal_ids) {
    const found = await getProposal(tx, ctx.ownerId, id);
    if (found?.status === 'superseded') {
      for (const f of found.fields as ProposalField[]) replaced.add(f.field_key);
      continue;
    }
    const { proposal, keys } = await loadPendingProposal(tx, ctx, id, { markExpired: false });
    checked.push({ proposal, keys, writes: buildProposalWrites(proposal, edits) });
  }
  const covered = new Set(checked.flatMap((c) => c.keys));
  const typed: Record<string, unknown> = {};
  for (const [k, g] of edits) {
    if (covered.has(k)) continue;
    if (!replaced.has(k)) throw invalidValue('not_in_proposal', k);
    if (g.value) Object.assign(typed, { [k]: g.value.raw }, g.attributes ?? {});
  }

  const written: string[] = [];
  let profile_revision: number | null = null;
  for (const c of checked) {
    const result = await commitProposal(tx, ctx, c);
    written.push(...result.fields_written);
    profile_revision = result.profile_revision;
  }
  if (Object.keys(typed).length) {
    const result = await writeFormValues(tx, { ownerId: ctx.ownerId, actor: 'student', conversationId: ctx.conversationId, values: typed });
    written.push(...result.fields_written);
    profile_revision = result.profile_revision;
  }
  return {
    action: 'confirm_profile_review', fields_written: written,
    profile_revision: profile_revision ?? await getProfileRevision(tx, ctx.ownerId),
  };
};

/**
 * `skip_profile` ("Để sau"): records a skip marker per (owner, conversation, field) so the field is not asked
 * again in this conversation (FR-013) and moves the named proposal, if still pending, to `skipped`.
 * Never changes the profile, so it needs no revision check.
 */
export const skipFields: ProfileInteractionHandler<SkipProfilePayload> = async (tx, ctx, payload) => {
  for (const k of payload.field_keys) if (!defaultCatalog.hasField(k)) throw invalidValue('unknown profile field', k);
  await lockOwnerProfile(tx, ctx.ownerId);
  if (payload.proposal_id !== undefined) {
    const proposal = await getProposal(tx, ctx.ownerId, payload.proposal_id);
    if (!proposal) throw proposalNotFound();
    if (proposal.status === 'pending' && (await resolveProposal(tx, proposal.proposal_id, 'skipped'))) {
      await auditProposal(tx, 'student', ctx.ownerId, proposal.proposal_id, 'skipped');
    }
  }
  for (const k of payload.field_keys) await addSkipMarker(tx, ctx.ownerId, ctx.conversationId, k);
  return { action: 'skip_profile', fields_written: [], profile_revision: await getProfileRevision(tx, ctx.ownerId) };
};

/**
 * Writes flat `values` (field keys + attribute keys) as `student_form`: shared by `submit_profile_form` (chat) and the
 * profile screen PATCH. The caller holds the owner lock. Pending proposals on the written keys become `superseded`.
 */
async function writeFormValues(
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

/**
 * `submit_profile_form`: the student typed the values (source `student_form`). Forms have no stored row; the
 * submit is validated by field key (student-editable catalog fields only) and every value is normalized.
 * Attribute keys sit flat in `values` next to their field; an attribute without its field in the same submit
 * attaches to the stored value (422 attribute_without_value when there is none).
 */
export const submitForm: ProfileInteractionHandler<SubmitProfileFormPayload> = async (tx, ctx, payload) => {
  groupValues(payload.values); // unknown keys fail before the lock
  await lockOwnerProfile(tx, ctx.ownerId);
  await checkProfileRevision(tx, ctx.ownerId, payload.expected_profile_revision);
  const result = await writeFormValues(tx, { ownerId: ctx.ownerId, actor: 'student', conversationId: ctx.conversationId, values: payload.values });
  return { action: 'submit_profile_form', ...result };
};

export interface PatchProfileInput {
  expected_profile_revision?: number;
  set?: Record<string, unknown>;
  clear?: string[];
}

const NOT_EDITABLE_MESSAGE = 'Phần tính cách được tạo từ bài trắc nghiệm nên bạn không sửa hoặc xóa trực tiếp được nhé.';

/**
 * Profile screen edit (US5, FR-040): `set` values (attributes flat, as in chat forms) and `clear` keys, source
 * `student_form`, one revision bump. Personality keys -> 422 VAL_INVALID_REQUEST with a friendly message; unknown keys ->
 * 422 VAL_INVALID_PROFILE_VALUE; a key both set and cleared -> 422. Revision mismatch -> 409 CONFLICT_REVISION.
 */
export async function patchProfile(tx: ProductExecutor, ownerId: string, input: PatchProfileInput): Promise<ProfileWriteResult> {
  const set = input.set ?? {};
  const clear = input.clear ?? [];
  if (Object.keys(set).length === 0 && clear.length === 0) {
    throw new ProductError(422, 'VAL_INVALID_REQUEST', 'Bạn chưa thay đổi gì để lưu.', false, { reason: 'empty_patch' });
  }
  const notEditable = (key: string) => {
    const def = defaultCatalog.getField(key);
    return def !== undefined && !isStudentEditable(def);
  };
  for (const key of [...Object.keys(set), ...clear]) {
    if (notEditable(key)) {
      throw new ProductError(422, 'VAL_INVALID_REQUEST', NOT_EDITABLE_MESSAGE, false, { field_key: key, reason: 'personality_read_only' });
    }
  }
  for (const key of clear) if (!defaultCatalog.hasField(key)) throw invalidValue('unknown profile field', key);
  const setParents = new Set(groupValues(set).keys());
  for (const key of clear) {
    if (setParents.has(key)) throw invalidValue('set_and_clear', key);
  }
  await lockOwnerProfile(tx, ownerId);
  await checkProfileRevision(tx, ownerId, input.expected_profile_revision);
  return writeFormValues(tx, { ownerId, actor: 'student', conversationId: null, values: set, clear });
}

// --- T027: runtime projections (internal routes) ------------------------------------------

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
 * Career groups the student picked in `select_majors`: stored in the given order as `interested_career_groups`
 * (max 5, source `student_confirmed`). There is no career-group catalog yet, so ids are opaque non-empty strings.
 */
export async function recordCareerGroups(tx: ProductExecutor, caller: RuntimeCaller, majorIds: string[]): Promise<ProfileWriteResult> {
  return writeIfChanged(tx, caller, 'interested_career_groups', normalizeField('interested_career_groups', majorIds), 'student_confirmed');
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
