import { describe, expect, it, vi } from 'vitest';
import type { ProductExecutor } from '@/infrastructure/db/client';

const revisions = vi.hoisted(() => ({ current: {} as Record<string, number> }));
vi.mock('./student-profile.repository', () => ({
  getFieldRevisions: async (_db: unknown, _owner: string, keys: string[]) =>
    Object.fromEntries(keys.map((k) => [k, revisions.current[k] ?? 0])),
}));

import { isStale, staleFieldKeys } from './stale';

const db = {} as ProductExecutor;

describe('stale inference marker (FR-041)', () => {
  it('is fresh when every used field keeps its revision', async () => {
    revisions.current = { home_province: 2, gpa_latest: 1 };
    expect(await isStale([{ field_key: 'home_province', field_revision: 2 }, { field_key: 'gpa_latest', field_revision: 1 }], 'own_1', db)).toBe(false);
  });
  it('is stale when a used field was edited (revision moved)', async () => {
    revisions.current = { home_province: 3 };
    expect(await isStale([{ field_key: 'home_province', field_revision: 2 }], 'own_1', db)).toBe(true);
  });
  it('is stale when a used field was cleared (no row)', async () => {
    revisions.current = {};
    expect(await isStale([{ field_key: 'gpa_latest', field_revision: 1 }], 'own_1', db)).toBe(true);
  });
  it('uses nothing -> not stale; lists only the changed keys', async () => {
    expect(await isStale([], 'own_1', db)).toBe(false);
    expect(staleFieldKeys([{ field_key: 'a', field_revision: 1 }, { field_key: 'b', field_revision: 1 }], { a: 1, b: 2 })).toEqual(['b']);
  });
});
