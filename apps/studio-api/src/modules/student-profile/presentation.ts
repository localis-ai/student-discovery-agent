import { ProductError } from '@/http/errors';
import { catalog as defaultCatalog, type FieldDef, type ProfileCatalog } from './catalog';
import type { ProposalField } from './student-profile.repository';

/**
 * How a profile field is shown in the chat blocks `profile_confirmation` / `profile_form`
 * (specs/002-student-profile-capture/contracts/chat-blocks.md): Vietnamese label, the input the UI edits it with,
 * and a human-readable rendering of a normalized value. Pure; reads only the catalogs.
 */

export type ProfileInputKind =
  | 'enum' | 'multi_enum' | 'province' | 'subject_list' | 'score' | 'subject_scores' | 'text' | 'certificate_list';

export interface ProfileInputOption { value: string; label: string }

export interface ProfileInput {
  kind: ProfileInputKind;
  options?: ProfileInputOption[];
  min?: number;
  max?: number;
  decimals?: number;
  max_items?: number;
  max_length?: number;
  /** `text` input that takes several entries (text_list, career/occupation/program lists). */
  multiple?: boolean;
}

export interface ProfileFormAttribute { key: string; label: string; kind: string }

export interface FieldDescription {
  field_key: string;
  label: string;
  input: ProfileInput;
  /** Editable attributes (e.g. `budget_is_hard_limit`); absent when the field has none. */
  attributes?: ProfileFormAttribute[];
}

const invalid = (field_key: string, reason: string) =>
  new ProductError(422, 'VAL_INVALID_PROFILE_VALUE', `Profile field ${field_key} cannot be asked: ${reason}`, false, {
    field_key,
    reason,
  });

/** Personality fields come only from the assessment; the student never edits them in chat. */
export function isStudentEditable(def: FieldDef): boolean {
  return def.group !== 'personality' && def.kind !== 'personality' && def.read_only !== true;
}

const enumOptions = (def: FieldDef): ProfileInputOption[] =>
  (def.enum ?? []).map((value) => ({ value, label: def.enum_labels_vi?.[value] ?? value }));

function inputFor(def: FieldDef, catalog: ProfileCatalog): ProfileInput {
  const subjectOptions = () => catalog.subjects.map((s) => ({ value: s.code, label: s.name_vi }));
  const withMax = <T extends ProfileInput>(input: T): T =>
    def.max_items !== undefined ? { ...input, max_items: def.max_items } : input;
  switch (def.kind) {
    case 'enum':
      return { kind: 'enum', options: enumOptions(def) };
    case 'province':
      return { kind: 'province' };
    case 'score':
      return { kind: 'score', min: def.min ?? 0, max: def.max ?? 10, decimals: def.decimals ?? 1 };
    case 'subject_list':
      return withMax({ kind: 'subject_list', options: subjectOptions() });
    case 'subject_scores':
      return withMax({ kind: 'subject_scores', options: subjectOptions(), min: def.min ?? 0, max: def.max ?? 10, decimals: def.decimals ?? 1 });
    case 'certificate_list':
      return { kind: 'certificate_list', options: enumOptions(def) };
    case 'string':
      return def.max_length !== undefined ? { kind: 'text', max_length: def.max_length } : { kind: 'text' };
    case 'text_list':
    case 'career_group_list':
    case 'occupation_list':
    case 'program_list': {
      const input: ProfileInput = withMax({ kind: 'text', multiple: true });
      return def.max_length !== undefined ? { ...input, max_length: def.max_length } : input;
    }
    default:
      throw invalid(def.key, `unsupported field kind ${def.kind}`);
  }
}

/** Label, input and attribute definitions of a student-editable field. Unknown or personality field -> 422. */
export function describeField(fieldKey: string, catalog: ProfileCatalog = defaultCatalog): FieldDescription {
  const def = catalog.getField(fieldKey);
  if (!def) throw invalid(fieldKey, 'unknown profile field');
  if (!isStudentEditable(def)) throw invalid(fieldKey, 'personality fields are written by the assessment only');
  const out: FieldDescription = { field_key: def.key, label: def.label_vi ?? def.key, input: inputFor(def, catalog) };
  if (def.attributes?.length) {
    out.attributes = def.attributes.map((a) => ({ key: a.key, label: a.label_vi ?? a.key, kind: a.kind }));
  }
  return out;
}

/** `8.5` -> "8.5", `8` -> "8". Dot decimal, as in the score input. */
const formatNumber = (n: number) => String(Math.round(n * 100) / 100);

function itemText(item: unknown): string {
  if (typeof item === 'string') return item;
  if (typeof item === 'number') return formatNumber(item);
  if (item && typeof item === 'object') {
    const o = item as Record<string, unknown>;
    for (const k of ['name', 'program_name', 'title', 'label', 'program_id', 'id']) {
      if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    }
  }
  return '';
}

const joinItems = (items: string[]) => items.filter(Boolean).join(', ');

/**
 * Vietnamese human string for a normalized value: enum label, province name, list joined by ", ",
 * score as "8.5". Attributes are shown separately by the client and are not part of `display`.
 */
export function displayValue(fieldKey: string, value: unknown, catalog: ProfileCatalog = defaultCatalog): string {
  const def = catalog.getField(fieldKey);
  if (!def) return itemText(value);
  const list = Array.isArray(value) ? value : [value];
  switch (def.kind) {
    case 'enum':
      return typeof value === 'string' ? def.enum_labels_vi?.[value] ?? value : '';
    case 'province':
      return typeof value === 'string' ? catalog.provinceName(value) ?? value : '';
    case 'score':
      return typeof value === 'number' ? formatNumber(value) : itemText(value);
    case 'subject_list':
      return joinItems(list.map((s) => (typeof s === 'string' ? catalog.subjectName(s) ?? s : '')));
    case 'subject_scores':
      return joinItems(list.map((item) => {
        if (!item || typeof item !== 'object') return '';
        const { subject, score } = item as { subject?: unknown; score?: unknown };
        const name = typeof subject === 'string' ? catalog.subjectName(subject) ?? subject : '';
        return name && typeof score === 'number' ? `${name}: ${formatNumber(score)}` : name;
      }));
    case 'certificate_list':
      return joinItems(list.map((item) => {
        if (!item || typeof item !== 'object') return '';
        const { type, score, year } = item as { type?: unknown; score?: unknown; year?: unknown };
        if (typeof type !== 'string') return '';
        let text = def.enum_labels_vi?.[type] ?? type;
        if (typeof score === 'number') text += ` ${formatNumber(score)}`;
        if (typeof year === 'number') text += ` (${year})`;
        return text;
      }));
    default:
      return joinItems(list.map(itemText));
  }
}

// --- proposals as the student sees them ---

export interface ProposedFieldView {
  field_key: string;
  label: string;
  value: unknown;
  display: string;
  attributes?: Record<string, unknown>;
  input: ProfileInput;
}

export interface PendingProposalView {
  proposal_id: string;
  expires_at: string;
  fields: ProposedFieldView[];
}

export function proposedFieldView(f: ProposalField): ProposedFieldView {
  const d = describeField(f.field_key);
  const view: ProposedFieldView = {
    field_key: f.field_key, label: d.label, value: f.value, display: displayValue(f.field_key, f.value), input: d.input,
  };
  if (f.attributes) view.attributes = f.attributes;
  return view;
}
