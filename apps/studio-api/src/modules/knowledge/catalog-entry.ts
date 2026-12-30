/**
 * Write-time checks of the career catalogue (major -> occupation -> niche, FR-CAR-01, FR-KNW-12).
 * A knowledge base is a catalogue when it has the `entry_type` and `entry_id` fields; entries are then edited in
 * Studio like any document, so new majors and occupations need no code change.
 */
import type { MetadataIssue } from '@/modules/knowledge/metadata';

export const ENTRY_TYPES = ['major', 'occupation', 'niche'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

const HEADINGS: Record<EntryType, readonly string[]> = {
  major: ['Ngành học gì', 'Phù hợp với ai'],
  occupation: ['Công việc là gì', 'Một ngày làm việc', 'Kỹ năng cần có', 'Cần học gì', 'Xu hướng', 'Ví dụ thực tế'],
  niche: ['Công việc là gì', 'Một ngày làm việc', 'Kỹ năng cần có', 'Cần học gì', 'Xu hướng', 'Ví dụ thực tế'],
};
const PARENT_TYPE: Record<EntryType, EntryType | null> = { major: null, occupation: 'major', niche: 'occupation' };

export interface CatalogRef {
  documentId: string;
  entryId: string;
  entryType: string;
  /** An archived entry still owns its entry_id but cannot be a parent. */
  active: boolean;
}

export function isCatalog(fields: ReadonlyArray<{ name: string }>): boolean {
  return ['entry_type', 'entry_id'].every(name => fields.some(field => field.name === name));
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
const typeOf = (value: unknown): EntryType | null => ENTRY_TYPES.find(type => type === value) ?? null;

/** The `## ` sections of a body, by heading. */
function sections(body: string): Map<string, string> {
  const parts = body.normalize('NFC').split(/^##[ \t]+(.+?)[ \t]*$/m);
  const found = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) found.set(parts[i]!, parts[i + 1]!.trim());
  return found;
}

/** Checks that need only this entry: its metadata, headings and media links. */
export function entryIssues(metadata: Record<string, unknown>, body: string): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  const add = (field: string, message: string) => issues.push({ field, message });
  const type = typeOf(metadata.entry_type);
  if (!type) add('entry_type', `entry_type phải là một trong: ${ENTRY_TYPES.join(', ')}`);
  for (const name of ['entry_id', 'display_name']) if (!text(metadata[name])) add(name, `Thiếu ${name}`);
  if (!type) return issues;

  const parents = list(metadata.parent_ids);
  if (type === 'major') {
    if (parents.length > 0) add('parent_ids', 'Ngành không có parent_ids');
    if (metadata.ihrd_offered !== 'yes' && metadata.ihrd_offered !== 'no') add('ihrd_offered', 'ihrd_offered phải là yes hoặc no');
  } else if (type === 'occupation' && parents.length === 0) {
    add('parent_ids', 'Nghề cần ít nhất một ngành cha');
  } else if (type === 'niche' && parents.length !== 1) {
    add('parent_ids', 'Ngách cần đúng một nghề cha');
  }

  const found = sections(body);
  for (const heading of HEADINGS[type]) if (!found.get(heading)) add('body', `Thiếu mục "## ${heading}"`);
  if (/\bhttp:\/\//i.test(found.get('Media') ?? '')) add('body', 'Link trong mục Media phải dùng https');
  return issues;
}

/** Checks against the other entries of the same knowledge base. */
export function linkIssues(
  documentId: string, metadata: Record<string, unknown>, others: readonly CatalogRef[], previousEntryId: string | null,
): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  const add = (field: string, message: string) => issues.push({ field, message });
  const entryId = text(metadata.entry_id);
  if (previousEntryId && entryId !== previousEntryId) add('entry_id', `Không được đổi entry_id (đang là ${previousEntryId})`);
  const taken = others.find(other => other.entryId === entryId && other.documentId !== documentId);
  if (taken) add('entry_id', `entry_id ${entryId} đã dùng ở tài liệu ${taken.documentId}`);

  const type = typeOf(metadata.entry_type);
  const parentType = type && PARENT_TYPE[type];
  if (parentType) {
    for (const parent of list(metadata.parent_ids)) {
      if (!others.some(other => other.active && other.entryId === parent && other.entryType === parentType)) {
        add('parent_ids', `${parent} không phải một mục ${parentType} đang có trong catalog`);
      }
    }
  }
  return issues;
}
