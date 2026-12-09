import { api } from '@/lib/api/client';
import type { MyProfile, PatchProfileInput, ProfileWrite } from '../types';

/** Idempotency keys must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`; a UUID does. */
const newKey = () => crypto.randomUUID();

export const profileApi = {
  get: () => api.get<MyProfile>('me/student-profile'),
  /** A fresh key per user action: retrying the same click is the caller's choice, never automatic. */
  patch: (input: PatchProfileInput) =>
    api.patch<ProfileWrite>('me/student-profile', { ...input, idempotency_key: newKey() }),
  confirmProposal: (proposalId: string, expectedRevision?: number) =>
    api.post<ProfileWrite>(`me/student-profile/proposals/${encodeURIComponent(proposalId)}:confirm`,
      expectedRevision === undefined ? {} : { expected_profile_revision: expectedRevision }),
  withdrawConsent: () =>
    api.post<{ consent_id: string; withdrawn_at: string }>('me/consents:withdraw', { idempotency_key: newKey() }),
};
