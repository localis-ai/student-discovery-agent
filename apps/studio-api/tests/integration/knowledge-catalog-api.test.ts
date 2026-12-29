import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeKnowledgePool } from '@/infrastructure/db/knowledge-client';
import { issueAccessToken } from '@/modules/auth/tokens';
import { startKnowledgePostgres, stubKnowledgeEnv, type KnowledgeDbHandle } from '../helpers/knowledge-db';
import { api, createField, createKb } from '../helpers/knowledge-api';

let db: KnowledgeDbHandle;
let admin: string;

beforeAll(async () => { db = await startKnowledgePostgres(); });
afterAll(async () => {
  try { await closeKnowledgePool(); } finally { await db?.stop(); }
});
beforeEach(async () => {
  vi.unstubAllEnvs();
  stubKnowledgeEnv(db);
  admin = await issueAccessToken('admin', true);
});

const FIELDS = [
  ['entry_type', 'string'], ['entry_id', 'string'], ['parent_ids', 'string_list'], ['display_name', 'string'],
  ['aliases', 'string_list'], ['house_ids', 'string_list'], ['ihrd_offered', 'string'],
  ['related_major_ids', 'string_list'], ['sort_order', 'number'],
] as const;

const csv = readFileSync(resolve(__dirname, '../../../../infra/local-releases/catalog/import.csv'), 'utf8');

async function catalogKb() {
  const id = await createKb(admin);
  for (const [name, type] of FIELDS) await createField(admin, id, { name, type, filterable: true });
  return id;
}

const preview = async (kbId: string, content: string) => (await api('POST', `/admin/knowledge-bases/${kbId}/imports/preview`, admin, {
  kind: 'csv', content,
  mapping: {
    document_id: 'document_id', title: 'title', body: 'body',
    metadata: Object.fromEntries(FIELDS.map(([name]) => [name, name])),
  },
})).body.data.rows as Array<{ row: number; action: string; errors: string[]; document_id: string; expected_revision: number; payload: unknown }>;

const commit = async (kbId: string, rows: Awaited<ReturnType<typeof preview>>) =>
  (await api('POST', `/admin/knowledge-bases/${kbId}/imports`, admin, {
    idempotency_key: `catalog-${kbId}`,
    rows: rows.map(({ row, document_id, expected_revision, payload }) => ({ row, document_id, expected_revision, payload })),
  })).body.data;

describe('career catalogue knowledge base', () => {
  it('imports the whole draft catalogue, parents before children, then enforces the rules on edits', async () => {
    const kbId = await catalogKb();
    const rows = await preview(kbId, csv);
    expect(rows.filter(row => row.action !== 'create').map(row => `${row.document_id}: ${row.errors.join('; ')}`)).toEqual([]);
    const report = await commit(kbId, rows);
    expect(report).toMatchObject({ created: rows.length, failed: 0, conflict: 0 });

    const url = `/admin/knowledge-bases/${kbId}/documents/occ_ai_engineer`;
    const { latest, revision } = (await api('GET', url, admin)).body.data;
    const save = (body: string, metadata: Record<string, unknown>) => api('PUT', url, admin, {
      title: latest.title, body, source_url: null, metadata, expected_revision: revision,
    });

    const noHeading = await save(latest.body.replace('## Kỹ năng cần có', '## Khác'), latest.metadata);
    expect(noHeading.status).toBe(422);
    expect(JSON.stringify(noHeading.body)).toContain('Kỹ năng cần có');
    expect((await save(latest.body, { ...latest.metadata, entry_id: 'occ_other' })).status).toBe(422);
    expect((await save(latest.body, { ...latest.metadata, parent_ids: ['nic_nlp_llm'] })).status).toBe(422);
    expect((await save(`${latest.body}\n\nThêm.`, latest.metadata)).status).toBe(200);
  });

  it('rejects only the row whose parent does not exist', async () => {
    const kbId = await catalogKb();
    const rows = await preview(kbId, csv.replaceAll('occ_ai_engineer,Computer', 'occ_missing,Computer')
      .replace(/(nic_computer_vision,[\s\S]*?niche,nic_computer_vision,)occ_ai_engineer/, '$1occ_missing'));
    const invalid = rows.filter(row => row.action === 'invalid');
    expect(invalid.map(row => row.document_id)).toEqual(['nic_computer_vision']);
    expect(invalid[0]!.errors.join()).toContain('occ_missing');
  });
});
