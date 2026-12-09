import { ProductError } from '@/http/errors';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { catalog as defaultCatalog, type FieldDef } from './catalog';
import { getContact, insertConsentWithdraw, latestConsent, latestGrant } from './contact.repository';
import { enqueueConsentWithdrawn } from './outbox';
import { maskPhone } from './phone';
import { describeField, displayValue, isStudentEditable, type FieldDescription } from './presentation';
import {
  getProfile,
  insertProfileAudit,
  listOwnerPendingProposals,
  lockOwnerProfile,
  type FieldSource,
  type ProposalField,
} from './student-profile.repository';

/**
 * Student-facing views and the consent withdrawal of the "Hồ sơ của mình" screen (US5, FR-040..FR-042). Everything is
 * keyed by the owner from the verified sda_owner cookie, so another owner's data can never be read or touched.
 */

const GROUPS = [
  { group: 'personal', label: 'Thông tin cá nhân' },
  { group: 'academic', label: 'Học tập' },
  { group: 'career', label: 'Nghề nghiệp quan tâm' },
  { group: 'university', label: 'Trường và chương trình' },
  { group: 'constraints', label: 'Điều kiện và mong muốn' },
  { group: 'personality', label: 'Tính cách' },
] as const;

/** Personality fields shown read-only; `traits` and `result_ref` are internal bookkeeping. */
const SHOWN_PERSONALITY = new Set(['house', 'strengths']);

export interface MeFieldView {
  field_key: string;
  label: string;
  editable: boolean;
  /** null when the student has not given this field yet. */
  value: unknown;
  display: string | null;
  attributes: Record<string, unknown>;
  source: FieldSource | null;
  confirmed_at: string | null;
  /** Present for editable fields: how the UI edits the value and its attributes. */
  input?: FieldDescription['input'];
  attribute_defs?: FieldDescription['attributes'];
}

export interface MeProposalView {
  proposal_id: string;
  expires_at: string;
  fields: { field_key: string; label: string; value: unknown; display: string; attributes?: Record<string, unknown> }[];
}

export interface MeProfileView {
  profile_revision: number;
  groups: { group: string; label: string; fields: MeFieldView[] }[];
  pending_proposals: MeProposalView[];
  contact: { present: boolean; phone_masked: string | null; verification: 'unverified' | 'verified' | null };
  consent: { status: 'granted' | 'withdrawn' | 'none'; policy_version: string | null; granted_at: string | null; withdrawn_at: string | null };
}

const asObject = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function personalityDisplay(key: string, value: unknown): string {
  if (key === 'house') {
    const h = asObject(value);
    if (h) return String(h.house_name ?? h.name ?? h.house_id ?? h.id ?? '');
    return typeof value === 'string' ? value : '';
  }
  const list = Array.isArray(value) ? value : [value];
  return list.map((i) => {
    const o = asObject(i);
    return typeof i === 'string' ? i : String(o?.name ?? o?.label ?? o?.title ?? o?.id ?? '');
  }).filter(Boolean).join(', ');
}

function editableDescription(def: FieldDef): Pick<MeFieldView, 'input' | 'attribute_defs'> | undefined {
  try {
    const d = describeField(def.key);
    return { input: d.input, ...(d.attributes ? { attribute_defs: d.attributes } : {}) };
  } catch {
    return undefined; // a kind the editors do not support: shown read-only
  }
}

/**
 * The owner's whole profile by group (every student-editable field, filled or not, so the student can also add a
 * value), pending proposals of every conversation, masked contact and consent state. 404 when the owner has no
 * profile, no contact and no pending proposal (no existence leak). Values the chat captured silently are pending
 * proposals before any field is written, so they alone make the screen exist.
 */
export async function getMyProfile(db: ProductExecutor, ownerId: string): Promise<MeProfileView> {
  const [record, contact, consent, grant, proposals] = await Promise.all([
    getProfile(db, ownerId), getContact(db, ownerId), latestConsent(db, ownerId), latestGrant(db, ownerId),
    listOwnerPendingProposals(db, ownerId),
  ]);
  if (!record && !contact && proposals.length === 0) throw new ProductError(404, 'RES_NOT_FOUND', 'Student profile not found');

  const stored = new Map((record?.fields ?? []).map((f) => [f.field_key, f]));
  const groups = GROUPS.map(({ group, label }) => {
    const fields: MeFieldView[] = [];
    for (const def of defaultCatalog.fields.filter((f) => f.group === group)) {
      const row = stored.get(def.key);
      const editable = isStudentEditable(def);
      if (!editable && (!SHOWN_PERSONALITY.has(def.key) || !row)) continue;
      const description = editable ? editableDescription(def) : undefined;
      const field: MeFieldView = {
        field_key: def.key,
        label: def.label_vi ?? def.key,
        editable: editable && description !== undefined,
        value: row?.value ?? null,
        display: row ? (editable ? displayValue(def.key, row.value) : personalityDisplay(def.key, row.value)) : null,
        attributes: row?.attributes ?? {},
        source: (row?.source as FieldSource | undefined) ?? null,
        confirmed_at: row ? row.confirmed_at.toISOString() : null,
        ...(description ?? {}),
      };
      fields.push(field);
    }
    return { group, label, fields };
  }).filter((g) => g.fields.length > 0);

  const pending_proposals: MeProposalView[] = proposals.map((p) => ({
    proposal_id: p.proposal_id,
    expires_at: p.expires_at.toISOString(),
    fields: (p.fields as ProposalField[]).map((f) => {
      const view: MeProposalView['fields'][number] = {
        field_key: f.field_key,
        label: defaultCatalog.getField(f.field_key)?.label_vi ?? f.field_key,
        value: f.value ?? null,
        display: displayValue(f.field_key, f.value),
      };
      if (f.attributes && Object.keys(f.attributes).length) view.attributes = f.attributes;
      return view;
    }),
  }));

  const status = consent ? (consent.kind === 'grant' ? 'granted' : 'withdrawn') : 'none';
  return {
    profile_revision: record?.profile.profile_revision ?? 0,
    groups,
    pending_proposals,
    contact: {
      present: contact !== undefined,
      phone_masked: contact ? maskPhone(contact.phone_e164) : null,
      verification: contact ? (contact.verification_status === 'verified' ? 'verified' : 'unverified') : null,
    },
    consent: {
      status,
      policy_version: consent?.policy_version ?? null,
      granted_at: grant ? grant.created_at.toISOString() : null,
      withdrawn_at: consent?.kind === 'withdraw' ? consent.created_at.toISOString() : null,
    },
  };
}

export interface WithdrawResult { consent_id: string; withdrawn_at: string }

/**
 * Withdraws the owner's consent (FR-028) inside the caller's transaction: appends a `withdraw` record, then queues
 * `consent.withdrawn` (which also cancels the owner's unsent `profile.updated` rows). Latest record not a `grant`
 * -> 409 with a friendly message. The caller kicks the dispatcher after commit.
 */
export async function withdrawConsent(tx: ProductExecutor, ownerId: string): Promise<WithdrawResult> {
  await lockOwnerProfile(tx, ownerId);
  const latest = await latestConsent(tx, ownerId);
  if (!latest || latest.kind !== 'grant') {
    throw new ProductError(409, 'CONFLICT_INVALID_STATE',
      'Hiện bạn chưa chia sẻ thông tin liên hệ nên không có gì để rút lại nhé.', false, { reason: 'no_active_consent' });
  }
  const consentId = await insertConsentWithdraw(tx, { ownerId, policyVersion: latest.policy_version });
  await enqueueConsentWithdrawn(tx, ownerId, consentId);
  await insertProfileAudit(tx, { actor: 'student', action: 'consent.withdrawn', ownerId, details: { consent_id: consentId } });
  const withdrawn = await latestConsent(tx, ownerId);
  return { consent_id: consentId, withdrawn_at: (withdrawn ?? latest).created_at.toISOString() };
}
