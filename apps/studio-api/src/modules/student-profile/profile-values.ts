import { canonicalJson } from '@/shared/canonical';
import { catalog as defaultCatalog, normalizeField, type NormalizedField } from './catalog';
import { invalidValue } from './profile-errors';
import { describeField } from './presentation';

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Attribute key (e.g. `budget_is_hard_limit`) -> its parent field key (`budget_tier`), from the catalog. */
const ATTRIBUTE_PARENT = new Map(
  defaultCatalog.fields.flatMap((f) => (f.attributes ?? []).map((a) => [a.key, f.key] as const)),
);

export interface ValueGroup {
  /** Present when the field's own key was submitted. */
  value?: { raw: unknown };
  /** Attribute keys submitted for this field (flat in `values`). */
  attributes?: Record<string, unknown>;
}

/**
 * `values` is flat: field keys carry the value, attribute keys carry an attribute of their parent field
 * (`{budget_tier: "15_25m", budget_is_hard_limit: true}`). Groups them by parent field key. A key that is
 * neither a field nor an attribute -> 422 unknown profile field.
 */
export function groupValues(values: Record<string, unknown>): Map<string, ValueGroup> {
  const out = new Map<string, ValueGroup>();
  const group = (k: string) => out.get(k) ?? (out.set(k, {}), out.get(k)!);
  for (const [key, raw] of Object.entries(values)) {
    if (defaultCatalog.hasField(key)) group(key).value = { raw };
    else {
      const parent = ATTRIBUTE_PARENT.get(key);
      if (!parent) throw invalidValue('unknown profile field', key);
      const g = group(parent);
      g.attributes = { ...(g.attributes ?? {}), [key]: raw };
    }
  }
  return out;
}

/** Attributes for the write: submitted ones override the `base` ones (proposal or stored value). */
export const mergeAttributes = (base: unknown, submitted?: Record<string, unknown>) =>
  submitted === undefined ? base : { ...(isPlainObject(base) ? base : {}), ...submitted };

/** Student-editable field normalized; unknown or personality field -> 422 with its field_key. */
export function normalizeStudentField(key: string, value: unknown, attributes: unknown): NormalizedField {
  describeField(key);
  return normalizeField(key, value, { attributes });
}

export const sameValue = (a: { value: unknown; attributes?: unknown }, b: { value: unknown; attributes?: unknown }) =>
  canonicalJson({ v: a.value, a: a.attributes ?? {} }) === canonicalJson({ v: b.value, a: b.attributes ?? {} });
