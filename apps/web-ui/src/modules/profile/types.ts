import type { ProfileInput } from '@/modules/chat/components/profile-editors';

/** `GET /me/student-profile` (contracts/openapi/public/student-profile-api.yaml). */
export type FieldSource = 'student_confirmed' | 'student_form' | 'assessment';

export interface AttributeDef { key: string; label: string; kind: string; [extra: string]: unknown }

export interface ProfileField {
  field_key: string;
  label: string;
  editable: boolean;
  value: unknown;
  display: string | null;
  attributes: Record<string, unknown>;
  source: FieldSource | null;
  confirmed_at: string | null;
  input?: ProfileInput;
  attribute_defs?: AttributeDef[];
}

export interface ProfileGroup { group: string; label: string; fields: ProfileField[] }

export interface ProfileProposal {
  proposal_id: string;
  expires_at: string;
  fields: { field_key: string; label: string; value: unknown; display: string; attributes?: Record<string, unknown> }[];
}

export interface MyProfile {
  profile_revision: number;
  groups: ProfileGroup[];
  pending_proposals: ProfileProposal[];
  contact: { present: boolean; phone_masked: string | null; verification: 'unverified' | 'verified' | null };
  consent: {
    status: 'granted' | 'withdrawn' | 'none';
    policy_version: string | null;
    granted_at: string | null;
    withdrawn_at: string | null;
  };
}

export interface ProfileWrite { fields_written: string[]; profile_revision: number }
export interface PatchProfileInput {
  expected_profile_revision?: number;
  set?: Record<string, unknown>;
  clear?: string[];
}
