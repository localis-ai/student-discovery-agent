import { ProductError } from '@/http/errors';
// Static JSON imports are inlined by esbuild at build time, so the runtime image needs no contracts/ directory.
import profileFieldsJson from '../../../../../contracts/catalogs/profile-fields.v1.json';
import provincesJson from '../../../../../contracts/catalogs/provinces.vn-2025.json';
import subjectsJson from '../../../../../contracts/catalogs/subjects.v1.json';

export interface AttributeDef {
  key: string;
  kind: string;
  label_vi?: string;
  max_length?: number;
  max_items?: number;
  applies_when?: string;
}
export interface FieldDef {
  key: string;
  group: string;
  kind: string;
  label_vi?: string;
  enum?: string[];
  enum_labels_vi?: Record<string, string>;
  min_length?: number;
  max_length?: number;
  max_items?: number;
  min?: number;
  max?: number;
  decimals?: number;
  ordered?: boolean;
  attributes?: AttributeDef[];
  read_only?: boolean;
  ask_kind?: string;
}
export interface ProfileFieldsCatalog { version: string; fields: FieldDef[] }
export interface ProvincesCatalog {
  version: string;
  provinces: { code: string; name: string; aliases?: string[] }[];
  legacy_map?: { name: string; aliases?: string[]; code: string }[];
}
export interface SubjectsCatalog { version: string; subjects: { code: string; name_vi: string; aliases?: string[] }[] }

export interface NormalizedField {
  value: unknown;
  attributes: Record<string, unknown>;
  catalog_version: string;
}
export interface NormalizeOptions {
  /** Write source; personality fields are accepted only from `assessment`. */
  source?: string;
  /** Raw attribute values (e.g. `home_area`, `budget_is_hard_limit`). */
  attributes?: unknown;
}

/** Lowercase, strip diacritics (đ -> d), collapse punctuation/whitespace. */
export function fold(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const PROVINCE_PREFIX = /^(tinh|thanh pho|tp)\s+/;

export function createCatalog(data: {
  fields: ProfileFieldsCatalog;
  provinces: ProvincesCatalog;
  subjects: SubjectsCatalog;
}) {
  const fieldByKey = new Map(data.fields.fields.map((f) => [f.key, f]));

  const provinceIndex = new Map<string, string>();
  const addProvince = (term: string, code: string, overwrite: boolean) => {
    const k = fold(term);
    if (k && (overwrite || !provinceIndex.has(k))) provinceIndex.set(k, code);
  };
  // Current provinces take precedence over legacy names when a term collides.
  for (const p of data.provinces.legacy_map ?? []) {
    addProvince(p.name, p.code, true);
    for (const a of p.aliases ?? []) addProvince(a, p.code, true);
  }
  for (const p of data.provinces.provinces) {
    addProvince(p.code, p.code, true);
    addProvince(p.name, p.code, true);
    for (const a of p.aliases ?? []) addProvince(a, p.code, true);
  }

  const subjectIndex = new Map<string, string>();
  for (const s of data.subjects.subjects) {
    for (const term of [s.code, s.name_vi, ...(s.aliases ?? [])]) subjectIndex.set(fold(term), s.code);
  }

  const fail = (field_key: string, reason: string): never => {
    throw new ProductError(422, 'VAL_INVALID_PROFILE_VALUE', `Invalid value for profile field ${field_key}: ${reason}`, false, {
      field_key,
      reason,
    });
  };

  function str(key: string, raw: unknown, def: { min_length?: number; max_length?: number }): string {
    if (typeof raw !== 'string') return fail(key, 'expected string');
    const v = raw.trim().replace(/\s+/g, ' ');
    if (v.length < (def.min_length ?? 1)) return fail(key, 'too short');
    if (def.max_length !== undefined && v.length > def.max_length) return fail(key, 'too long');
    return v;
  }

  function enumValue(key: string, raw: unknown, def: FieldDef | AttributeDef & FieldDef): string {
    if (typeof raw !== 'string') return fail(key, 'expected string');
    const wanted = fold(raw);
    for (const code of def.enum ?? []) {
      if (fold(code) === wanted || (def.enum_labels_vi?.[code] !== undefined && fold(def.enum_labels_vi[code]) === wanted)) {
        return code;
      }
    }
    return fail(key, 'not an allowed option');
  }

  function province(key: string, raw: unknown): string {
    if (typeof raw !== 'string') return fail(key, 'expected string');
    const folded = fold(raw);
    const hit = provinceIndex.get(folded) ?? provinceIndex.get(folded.replace(PROVINCE_PREFIX, ''));
    return hit ?? fail(key, 'unknown province');
  }

  function subject(key: string, raw: unknown): string {
    if (typeof raw !== 'string') return fail(key, 'expected string');
    return subjectIndex.get(fold(raw)) ?? fail(key, 'unknown subject');
  }

  function score(key: string, raw: unknown, def: { min?: number; max?: number; decimals?: number }): number {
    let n: number;
    if (typeof raw === 'number') n = raw;
    else if (typeof raw === 'string' && /^\s*\d+([.,]\d+)?\s*$/.test(raw)) n = Number(raw.trim().replace(',', '.'));
    else return fail(key, 'expected number');
    if (!Number.isFinite(n)) return fail(key, 'expected number');
    const factor = 10 ** (def.decimals ?? 1);
    const rounded = Math.round(n * factor) / factor;
    if (rounded < (def.min ?? 0) || rounded > (def.max ?? 10)) return fail(key, 'score out of range');
    return rounded;
  }

  function list(key: string, raw: unknown, def: { max_items?: number }, item: (r: unknown) => unknown): unknown[] {
    if (!Array.isArray(raw)) return fail(key, 'expected list');
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const r of raw) {
      const v = item(r);
      const id = JSON.stringify(v);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(v);
      }
    }
    if (out.length === 0) return fail(key, 'empty list');
    if (def.max_items !== undefined && out.length > def.max_items) return fail(key, 'too many items');
    return out;
  }

  const record = (key: string, raw: unknown): Record<string, unknown> =>
    raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : fail(key, 'expected object');

  function normalizeValue(def: FieldDef, raw: unknown, source: string | undefined): unknown {
    const key = def.key;
    switch (def.kind) {
      case 'string':
        return str(key, raw, def);
      case 'enum':
        return enumValue(key, raw, def);
      case 'province':
        return province(key, raw);
      case 'score':
        return score(key, raw, def);
      case 'subject_list':
        return list(key, raw, def, (r) => subject(key, r));
      case 'text_list':
        return list(key, raw, def, (r) => str(key, r, { max_length: def.max_length }));
      case 'career_group_list':
      case 'occupation_list':
        return list(key, raw, def, (r) => str(key, r, { max_length: 100 }));
      case 'program_list':
        return list(key, raw, def, (r) => (typeof r === 'string' ? str(key, r, { max_length: 200 }) : record(key, r)));
      case 'subject_scores': {
        const items = list(key, raw, {}, (r) => {
          const o = record(key, r);
          return { subject: subject(key, o.subject), score: score(key, o.score, def) };
        }) as { subject: string; score: number }[];
        // One score per subject: later entries replace earlier ones.
        const bySubject = new Map(items.map((i) => [i.subject, i]));
        const out = [...bySubject.values()];
        if (def.max_items !== undefined && out.length > def.max_items) return fail(key, 'too many items');
        return out;
      }
      case 'certificate_list':
        return list(key, raw, def, (r) => {
          const o = record(key, r);
          const out: Record<string, unknown> = { type: enumValue(key, o.type, def) };
          if (o.score !== undefined && o.score !== null) {
            const n = typeof o.score === 'string' ? Number(o.score.replace(',', '.')) : o.score;
            if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1000) return fail(key, 'invalid certificate score');
            out.score = n;
          }
          if (o.year !== undefined && o.year !== null) {
            const y = Number(o.year);
            if (!Number.isInteger(y) || y < 1990 || y > new Date().getFullYear() + 1) return fail(key, 'invalid certificate year');
            out.year = y;
          }
          return out;
        });
      case 'personality':
        if (source !== 'assessment') return fail(key, 'personality fields are written by the assessment only');
        return raw;
      default:
        return fail(key, `unsupported field kind ${def.kind}`);
    }
  }

  function normalizeAttributes(def: FieldDef, value: unknown, raw: unknown): Record<string, unknown> {
    if (raw === undefined || raw === null) return {};
    const input = record(def.key, raw);
    const defs = new Map((def.attributes ?? []).map((a) => [a.key, a]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      const a = defs.get(k);
      if (!a) return fail(def.key, `unknown attribute ${k}`);
      if (v === undefined || v === null) continue;
      if (a.applies_when !== undefined && a.applies_when !== value) continue;
      if (a.kind === 'boolean') {
        if (typeof v !== 'boolean') return fail(def.key, `attribute ${k} must be boolean`);
        out[k] = v;
      } else if (a.kind === 'province') {
        out[k] = list(def.key, Array.isArray(v) ? v : [v], a, (r) => province(def.key, r));
      } else {
        out[k] = str(def.key, v, a);
      }
    }
    return out;
  }

  function normalizeField(key: string, raw: unknown, opts: NormalizeOptions = {}): NormalizedField {
    const def = fieldByKey.get(key);
    if (!def) return fail(key, 'unknown profile field');
    const value = normalizeValue(def, raw, opts.source);
    const attributes = normalizeAttributes(def, value, opts.attributes);
    const catalog_version = def.kind === 'province' || (def.attributes ?? []).some((a) => a.kind === 'province')
      ? data.provinces.version
      : def.kind === 'subject_list' || def.kind === 'subject_scores'
        ? data.subjects.version
        : data.fields.version;
    return { value, attributes, catalog_version };
  }

  const provinceNames = new Map(data.provinces.provinces.map((p) => [p.code, p.name]));
  const subjectNames = new Map(data.subjects.subjects.map((s) => [s.code, s.name_vi]));

  return {
    version: data.fields.version,
    fields: data.fields.fields,
    getField: (key: string) => fieldByKey.get(key),
    hasField: (key: string) => fieldByKey.has(key),
    normalizeField,
    /** Current Vietnamese name of a normalized province code. */
    provinceName: (code: string) => provinceNames.get(code),
    /** Vietnamese name of a normalized subject code. */
    subjectName: (code: string) => subjectNames.get(code),
    subjects: data.subjects.subjects.map((s) => ({ code: s.code, name_vi: s.name_vi })),
  };
}

export type ProfileCatalog = ReturnType<typeof createCatalog>;

export const catalog: ProfileCatalog = createCatalog({
  fields: profileFieldsJson as ProfileFieldsCatalog,
  provinces: provincesJson as ProvincesCatalog,
  subjects: subjectsJson as SubjectsCatalog,
});

export const normalizeField = catalog.normalizeField;
