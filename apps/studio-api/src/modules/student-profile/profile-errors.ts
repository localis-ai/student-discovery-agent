import { ProductError } from '@/http/errors';

export const invalidValue = (reason: string, field_key?: string) =>
  new ProductError(422, 'VAL_INVALID_PROFILE_VALUE', `Invalid profile write: ${reason}`, false,
    field_key === undefined ? { reason } : { field_key, reason });

export const staleProposal = (proposal_id: string, reason: string) =>
  new ProductError(409, 'CONFLICT_STALE_PROFILE_PROPOSAL', 'Profile proposal is no longer valid', false, {
    kind: 'stale_profile_proposal', proposal_id, reason,
  });

export const revisionConflict = (expected: number, actual: number) =>
  new ProductError(409, 'CONFLICT_REVISION', 'Profile revision conflict', false, {
    kind: 'revision_conflict', expected, actual, profile_revision: actual,
  });

export const proposalNotFound = () => new ProductError(404, 'RES_NOT_FOUND', 'Profile proposal not found');
