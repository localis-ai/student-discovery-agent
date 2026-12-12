import type { ProductExecutor } from '@/infrastructure/db/client';
import { catalog as defaultCatalog, type ProfileCatalog } from './catalog';
import { consentSnapshot } from './consent-policy';
import { proposedFieldView, type PendingProposalView } from './presentation';
import { getProfile, hasContact, listPendingProposals, listSkipMarkers, type ProposalField } from './student-profile.repository';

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
