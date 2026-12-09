import { getProductDatabase, type ProductExecutor } from '@/infrastructure/db/client';
import { getFieldRevisions } from './student-profile.repository';

/**
 * FR-041 (minimal): a stored inference (school suggestion, report) remembers which profile fields it used and their
 * `field_revision`. It is stale ("cần cập nhật") once any of them changed or was cleared since. The pilot stores no
 * inference yet, so nothing calls this; the label is a Deferred item in the plan.
 */
export interface UsedField { field_key: string; field_revision: number }

/** Pure: keys whose current revision differs from the used one. A cleared field has no row (revision 0) and counts as changed. */
export function staleFieldKeys(used: UsedField[], current: Record<string, number>): string[] {
  return used.filter((u) => (current[u.field_key] ?? 0) !== u.field_revision).map((u) => u.field_key);
}

export async function isStale(
  usedFields: UsedField[], ownerId: string, db: ProductExecutor = getProductDatabase(),
): Promise<boolean> {
  if (usedFields.length === 0) return false;
  const current = await getFieldRevisions(db, ownerId, usedFields.map((u) => u.field_key));
  return staleFieldKeys(usedFields, current).length > 0;
}
