import { describe, expect, it } from 'vitest';
import { entryIssues, isCatalog, linkIssues, type CatalogRef } from '@/modules/knowledge/catalog-entry';

const sections = (...names: string[]) => names.map(name => `## ${name}\n\nNội dung.`).join('\n\n');
const MAJOR = sections('Ngành học gì', 'Phù hợp với ai');
const OCCUPATION = sections('Công việc là gì', 'Một ngày làm việc', 'Kỹ năng cần có', 'Cần học gì', 'Xu hướng', 'Ví dụ thực tế');
const major = { entry_type: 'major', entry_id: 'maj_cntt', display_name: 'Công nghệ thông tin', ihrd_offered: 'yes' };
const occupation = { entry_type: 'occupation', entry_id: 'occ_ai', display_name: 'AI Engineer', parent_ids: ['maj_cntt'] };
const messages = (issues: { message: string }[]) => issues.map(issue => issue.message).join(' | ');

describe('catalog entry validation (FR-CAR-01, FR-KNW-12)', () => {
  it('applies only to a knowledge base with the catalog fields', () => {
    expect(isCatalog([{ name: 'entry_type' }, { name: 'entry_id' }])).toBe(true);
    expect(isCatalog([{ name: 'doc_type' }])).toBe(false);
  });

  it('accepts a complete major and occupation', () => {
    expect(entryIssues(major, MAJOR)).toEqual([]);
    expect(entryIssues(occupation, OCCUPATION)).toEqual([]);
  });

  it('names the missing heading', () => {
    expect(messages(entryIssues(major, sections('Ngành học gì')))).toContain('Phù hợp với ai');
    expect(messages(entryIssues(occupation, OCCUPATION.replace('## Kỹ năng cần có', '## Khác')))).toContain('Kỹ năng cần có');
  });

  it('requires the metadata of each entry type', () => {
    expect(entryIssues({}, MAJOR).map(issue => issue.field)).toContain('entry_type');
    expect(entryIssues({ ...major, ihrd_offered: undefined }, MAJOR).map(issue => issue.field)).toEqual(['ihrd_offered']);
    expect(entryIssues({ ...occupation, parent_ids: [] }, OCCUPATION).map(issue => issue.field)).toEqual(['parent_ids']);
    expect(entryIssues({ ...occupation, entry_type: 'niche', parent_ids: ['occ_a', 'occ_b'] }, OCCUPATION)
      .map(issue => issue.field)).toEqual(['parent_ids']);
  });

  it('refuses a media link that is not https', () => {
    expect(messages(entryIssues(occupation, `${OCCUPATION}\n\n## Media\n\n- [video] [A](http://example.com)`))).toContain('https');
    expect(entryIssues(occupation, `${OCCUPATION}\n\n## Media\n\n- [video] [A](https://example.com)`)).toEqual([]);
  });

  const others: CatalogRef[] = [
    { documentId: 'maj_cntt', entryId: 'maj_cntt', entryType: 'major', active: true },
    { documentId: 'nic_cv', entryId: 'nic_cv', entryType: 'niche', active: true },
  ];

  it('keeps entry_id unique and parents at the right level', () => {
    expect(linkIssues('occ_ai', occupation, others, null)).toEqual([]);
    expect(messages(linkIssues('other', major, others, null))).toContain('maj_cntt');
    expect(messages(linkIssues('occ_ai', { ...occupation, parent_ids: ['maj_missing'] }, others, null))).toContain('maj_missing');
    expect(messages(linkIssues('occ_ai', { ...occupation, parent_ids: ['nic_cv'] }, others, null))).toContain('nic_cv');
  });

  it('does not accept an archived parent', () => {
    const archived = others.map(other => ({ ...other, active: false }));
    expect(linkIssues('occ_ai', occupation, archived, null).map(issue => issue.field)).toEqual(['parent_ids']);
  });

  it('does not let entry_id change between revisions', () => {
    expect(linkIssues('occ_ai', occupation, others, 'occ_old').map(issue => issue.field)).toEqual(['entry_id']);
  });
});
