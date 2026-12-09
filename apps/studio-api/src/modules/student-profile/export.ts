import { createHmac } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { getStudentRefEnv } from '@/config/env';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { studentProfileFields } from '@/infrastructure/db/schema';
import { catalog } from './catalog';
import type { ConsentScope } from './consent-policy';

/**
 * `student_profile.export.v1` (FR-030/FR-031/FR-035; contracts/schemas/student_profile.export.v1.schema.json).
 *
 * Eligibility: the owner's LATEST consent record is a `grant` and the owner has a contact row. Only groups listed in
 * that grant's `scopes` are exported (`contact` always).
 *
 * Window (`updatedFrom` inclusive, `updatedTo` exclusive): an owner's export `updated_at` is
 * greatest(profile.updated_at, contact.updated_at, latest consent.created_at), so a profile changes, a new number or
 * a fresh consent all move the owner into a later window.
 */
export const EXPORT_SCHEMA_VERSION = 'student_profile.export.v1';
export const EXPORT_BATCH_SIZE = 500;

export type ExportFormat = 'csv' | 'json';
export interface ExportWindow { updatedFrom?: Date; updatedTo?: Date }

interface ExportField { value: unknown; attributes?: Record<string, unknown>; source: string; confirmed_at: string }
export interface StudentProfileExport {
  schema_version: typeof EXPORT_SCHEMA_VERSION;
  student_ref: string;
  profile_revision: number;
  updated_at: string;
  consent: {
    consent_id: string; policy_version: string; scopes: ConsentScope[]; granted_at: string;
    age_group: string; guardian_confirmed: boolean;
  };
  contact: { phone: string; phone_verification: string; display_name: string | null };
  profile?: Record<string, ExportField>;
  personality?: { house_id: string; house_name: string; strengths?: string[]; completed_at: string };
  interests?: Record<string, ExportField>;
}

const PROFILE_KEYS = [
  'entry_level', 'school_name', 'class_label', 'home_province', 'gpa_latest', 'subject_scores', 'strong_subjects',
  'favorite_subjects', 'language_certificates', 'other_certificates', 'achievements', 'budget_tier',
  'study_destination', 'study_mode', 'other_constraints',
] as const;
const INTEREST_KEYS = ['interested_career_groups', 'interested_occupations', 'shortlisted_programs'] as const;

// --- student_ref ------------------------------------------------------------

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function base62(bytes: Buffer): string {
  let n = BigInt(`0x${bytes.toString('hex')}`);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)]! + out;
    n /= 62n;
  }
  return out || '0';
}

/** Stable, non-reversible reference: 'stu_' + first 24 base62 chars of HMAC-SHA256(STUDENT_REF_SECRET, owner_id). */
export function studentRef(ownerId: string): string {
  const { STUDENT_REF_SECRET } = getStudentRefEnv();
  return `stu_${base62(createHmac('sha256', STUDENT_REF_SECRET).update(ownerId).digest()).slice(0, 24)}`;
}

// --- loading -----------------------------------------------------------------

export interface EligibleRow {
  owner_id: string; consent_id: string; policy_version: string; scopes: string[]; granted_at: Date;
  age_group: string | null; guardian_confirmed: boolean | null;
  phone_e164: string; verification_status: string; contact_age_group: string; contact_guardian: boolean;
  profile_revision: number | null; personality_status: string | null; updated_at: Date;
}
export type FieldRow = Pick<typeof studentProfileFields.$inferSelect, 'owner_id' | 'field_key' | 'value' | 'attributes' | 'source' | 'confirmed_at'>;

/** Eligible owners (latest consent = grant, has contact), keyset-paged by owner_id; one owner when `ownerId` is set. */
async function loadEligible(
  db: ProductExecutor,
  opts: { ownerId?: string; after?: string; limit: number } & ExportWindow,
): Promise<EligibleRow[]> {
  const owner = opts.ownerId !== undefined ? sql`and owner_id = ${opts.ownerId}` : sql``;
  const after = opts.after !== undefined ? sql`and owner_id > ${opts.after}` : sql``;
  const from = opts.updatedFrom ? sql`and e.updated_at >= ${opts.updatedFrom.toISOString()}::timestamptz` : sql``;
  const to = opts.updatedTo ? sql`and e.updated_at < ${opts.updatedTo.toISOString()}::timestamptz` : sql``;
  const result = await db.execute(sql`
    select * from (
      select c.owner_id, c.consent_id, c.policy_version, c.scopes, c.created_at as granted_at,
             c.age_group, c.guardian_confirmed,
             ct.phone_e164, ct.verification_status, ct.age_group as contact_age_group,
             ct.guardian_confirmed as contact_guardian,
             sp.profile_revision, sp.personality_status,
             greatest(c.created_at, ct.updated_at, coalesce(sp.updated_at, c.created_at)) as updated_at
      from (
        select distinct on (owner_id) * from product.consent_records
        where true ${owner} ${after}
        order by owner_id, created_at desc, consent_id desc
      ) c
      join product.student_contacts ct on ct.owner_id = c.owner_id
      left join product.student_profiles sp on sp.owner_id = c.owner_id
      where c.kind = 'grant'
    ) e
    where true ${from} ${to}
    order by e.owner_id
    limit ${opts.limit}`);
  // db.execute returns timestamps as strings (drizzle disables pg date parsing for raw queries).
  return (result.rows as unknown as (Omit<EligibleRow, 'granted_at' | 'updated_at'> & { granted_at: string | Date; updated_at: string | Date })[])
    .map((r) => ({ ...r, granted_at: new Date(r.granted_at), updated_at: new Date(r.updated_at) }));
}

async function loadFields(db: ProductExecutor, ownerIds: string[]): Promise<Map<string, FieldRow[]>> {
  const out = new Map<string, FieldRow[]>();
  if (ownerIds.length === 0) return out;
  const rows = await db.select().from(studentProfileFields).where(inArray(studentProfileFields.owner_id, ownerIds));
  for (const row of rows) {
    const list = out.get(row.owner_id) ?? [];
    list.push(row);
    out.set(row.owner_id, list);
  }
  return out;
}

// --- assembly ----------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

function strengthText(item: unknown): string {
  if (typeof item === 'string') return item;
  if (isObject(item)) return textOf(item.name) ?? textOf(item.label) ?? textOf(item.title) ?? textOf(item.id) ?? JSON.stringify(item);
  return String(item);
}

export function toExport(row: EligibleRow, fields: FieldRow[]): StudentProfileExport {
  const byKey = new Map(fields.map((f) => [f.field_key, f]));
  const scopes = row.scopes as ConsentScope[];
  const exportField = (key: string): ExportField | undefined => {
    const f = byKey.get(key);
    if (!f) return undefined;
    const out: ExportField = { value: f.value, source: f.source, confirmed_at: f.confirmed_at.toISOString() };
    if (isObject(f.attributes) && Object.keys(f.attributes).length > 0) out.attributes = f.attributes;
    return out;
  };
  const group = (keys: readonly string[]) => {
    const out: Record<string, ExportField> = {};
    for (const key of keys) {
      const f = exportField(key);
      if (f) out[key] = f;
    }
    return out;
  };

  const displayName = byKey.get('display_name')?.value;
  const result: StudentProfileExport = {
    schema_version: EXPORT_SCHEMA_VERSION,
    student_ref: studentRef(row.owner_id),
    profile_revision: row.profile_revision ?? 1,
    updated_at: row.updated_at.toISOString(),
    consent: {
      consent_id: row.consent_id,
      policy_version: row.policy_version,
      scopes,
      granted_at: row.granted_at.toISOString(),
      age_group: row.age_group ?? row.contact_age_group,
      guardian_confirmed: row.guardian_confirmed ?? row.contact_guardian,
    },
    contact: {
      phone: row.phone_e164,
      phone_verification: row.verification_status,
      display_name: typeof displayName === 'string' ? displayName : null,
    },
  };
  if (scopes.includes('profile')) result.profile = group(PROFILE_KEYS);
  if (scopes.includes('interests')) result.interests = group(INTEREST_KEYS);
  if (scopes.includes('personality') && row.personality_status === 'current') {
    const house = byKey.get('house')?.value;
    const ref = byKey.get('result_ref')?.value;
    const houseId = isObject(house) ? textOf(house.house_id) : undefined;
    const houseName = isObject(house) ? textOf(house.house_name) : undefined;
    const completedAt = isObject(ref) ? textOf(ref.completed_at) : undefined;
    if (houseId && houseName && completedAt) {
      const strengths = byKey.get('strengths')?.value;
      result.personality = {
        house_id: houseId, house_name: houseName, completed_at: completedAt,
        ...(Array.isArray(strengths) ? { strengths: strengths.slice(0, 5).map(strengthText) } : {}),
      };
    }
  }
  return result;
}

/** The owner's export object, or null when the latest consent record is not a `grant` (or there is no contact). */
export async function buildExport(db: ProductExecutor, ownerId: string): Promise<StudentProfileExport | null> {
  const [row] = await loadEligible(db, { ownerId, limit: 1 });
  if (!row) return null;
  const fields = (await loadFields(db, [ownerId])).get(ownerId) ?? [];
  return toExport(row, fields);
}

/** Batches of exports (500 owners per query) in owner_id order. */
export async function* iterateExports(db: ProductExecutor, window: ExportWindow = {}): AsyncGenerator<StudentProfileExport[]> {
  let after: string | undefined;
  for (;;) {
    const rows = await loadEligible(db, { after, limit: EXPORT_BATCH_SIZE, ...window });
    if (rows.length === 0) return;
    const fields = await loadFields(db, rows.map((r) => r.owner_id));
    yield rows.map((r) => toExport(r, fields.get(r.owner_id) ?? []));
    if (rows.length < EXPORT_BATCH_SIZE) return;
    after = rows[rows.length - 1]!.owner_id;
  }
}

// --- CSV ---------------------------------------------------------------------

const CSV_BOM = '﻿';
const SCALAR_COLUMNS = [
  'student_ref', 'updated_at', 'display_name', 'phone', 'phone_verification', 'age_group', 'guardian_confirmed',
  'consent_granted_at', 'consent_policy_version', 'consent_scopes',
  'entry_level', 'school_name', 'class_label', 'home_province', 'home_area', 'gpa_latest', 'subject_scores',
  'strong_subjects', 'favorite_subjects', 'language_certificates', 'other_certificates', 'achievements',
  'budget_tier', 'budget_is_hard_limit', 'study_destination', 'target_provinces', 'study_mode', 'study_mode_is_hard',
  'other_constraints', 'house_name', 'strengths',
  'interested_career_groups', 'interested_occupations', 'shortlisted_programs',
] as const;
export const CSV_COLUMNS = SCALAR_COLUMNS;

const LIST_SEPARATOR = '; ';
const label = (key: string, code: unknown): string => {
  const c = String(code);
  return catalog.getField(key)?.enum_labels_vi?.[c] ?? c;
};
const province = (code: unknown) => catalog.provinceName(String(code)) ?? String(code);
const subject = (code: unknown) => catalog.subjectName(String(code)) ?? String(code);
const yesNo = (v: unknown) => (v === true ? 'có' : v === false ? 'không' : '');
const list = (v: unknown, each: (x: unknown) => string): string => (Array.isArray(v) ? v.map(each).join(LIST_SEPARATOR) : '');

function programText(p: unknown): string {
  if (typeof p === 'string') return p;
  if (isObject(p)) return textOf(p.name) ?? textOf(p.program_name) ?? textOf(p.title) ?? JSON.stringify(p);
  return String(p);
}

function certificateText(c: unknown): string {
  if (!isObject(c)) return String(c);
  const parts = [label('language_certificates', c.type)];
  if (c.score !== undefined) parts.push(String(c.score));
  return c.year !== undefined ? `${parts.join(' ')} (${c.year})` : parts.join(' ');
}

/** One CSV row's cell values by column, as plain strings (escaping happens in csvLine). */
export function csvCells(item: StudentProfileExport): Record<(typeof SCALAR_COLUMNS)[number], string> {
  const p = item.profile ?? {};
  const i = item.interests ?? {};
  const v = (key: string) => p[key]?.value;
  const attr = (key: string, name: string) => p[key]?.attributes?.[name];
  const str = (x: unknown) => (x === undefined || x === null ? '' : String(x));
  return {
    student_ref: item.student_ref,
    updated_at: item.updated_at,
    display_name: item.contact.display_name ?? '',
    phone: item.contact.phone,
    phone_verification: item.contact.phone_verification === 'verified' ? 'đã xác thực' : 'chưa xác thực',
    age_group: ({ under_16: 'dưới 16', '16_17': '16-17', '18_plus': '18 trở lên' } as Record<string, string>)[item.consent.age_group] ?? item.consent.age_group,
    guardian_confirmed: yesNo(item.consent.guardian_confirmed),
    consent_granted_at: item.consent.granted_at,
    consent_policy_version: item.consent.policy_version,
    consent_scopes: item.consent.scopes.join(LIST_SEPARATOR),
    entry_level: v('entry_level') === undefined ? '' : label('entry_level', v('entry_level')),
    school_name: str(v('school_name')),
    class_label: str(v('class_label')),
    home_province: v('home_province') === undefined ? '' : province(v('home_province')),
    home_area: str(attr('home_province', 'home_area')),
    gpa_latest: str(v('gpa_latest')),
    subject_scores: list(v('subject_scores'), (s) => (isObject(s) ? `${subject(s.subject)}: ${s.score}` : String(s))),
    strong_subjects: list(v('strong_subjects'), subject),
    favorite_subjects: list(v('favorite_subjects'), subject),
    language_certificates: list(v('language_certificates'), certificateText),
    other_certificates: list(v('other_certificates'), String),
    achievements: list(v('achievements'), String),
    budget_tier: v('budget_tier') === undefined ? '' : label('budget_tier', v('budget_tier')),
    budget_is_hard_limit: yesNo(attr('budget_tier', 'budget_is_hard_limit')),
    study_destination: v('study_destination') === undefined ? '' : label('study_destination', v('study_destination')),
    target_provinces: list(attr('study_destination', 'target_provinces'), province),
    study_mode: v('study_mode') === undefined ? '' : label('study_mode', v('study_mode')),
    study_mode_is_hard: yesNo(attr('study_mode', 'study_mode_is_hard')),
    other_constraints: str(v('other_constraints')),
    house_name: item.personality?.house_name ?? '',
    strengths: (item.personality?.strengths ?? []).join(LIST_SEPARATOR),
    interested_career_groups: list(i.interested_career_groups?.value, String),
    interested_occupations: list(i.interested_occupations?.value, String),
    shortlisted_programs: list(i.shortlisted_programs?.value, programText),
  };
}

/**
 * RFC 4180 cell. Free text starting with = + - @ (or tab/CR) is prefixed with an apostrophe so spreadsheets never
 * evaluate it as a formula; the phone column is exempt (it starts with '+').
 */
export function csvCell(raw: string, column?: string): string {
  const text = column !== 'phone' && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(cells: string[]): string {
  return `${cells.join(',')}\r\n`;
}

export const csvHeader = (): string => csvLine([...SCALAR_COLUMNS]);

export function csvRow(item: StudentProfileExport): string {
  const cells = csvCells(item);
  return csvLine(SCALAR_COLUMNS.map((c) => csvCell(cells[c], c)));
}

// --- streaming ---------------------------------------------------------------

export interface StreamExportOptions extends ExportWindow {
  format: ExportFormat;
  /** Called exactly once when the stream ends: completed, cancelled by the client, or failed (partial count). */
  onFinish?: (result: { count: number; completed: boolean }) => void | Promise<void>;
}

async function* chunks(db: ProductExecutor, opts: StreamExportOptions, counter: { count: number }): AsyncGenerator<string> {
  const encodeRow = opts.format === 'csv' ? csvRow : (item: StudentProfileExport) => JSON.stringify(item);
  yield opts.format === 'csv' ? CSV_BOM + csvHeader() : '[';
  let first = true;
  for await (const batch of iterateExports(db, opts)) {
    let out = '';
    for (const item of batch) {
      out += opts.format === 'csv' ? encodeRow(item) : `${first ? '' : ','}${encodeRow(item)}`;
      first = false;
    }
    counter.count += batch.length;
    yield out;
  }
  if (opts.format === 'json') yield ']';
}

/**
 * Streams the export in batches of 500 owners (CSV: UTF-8 BOM + header + one row per owner; JSON: one array).
 * `onFinish` always runs (also when the client aborts), with the number of owners emitted so far.
 */
export function streamExport(db: ProductExecutor, opts: StreamExportOptions): ReadableStream<Uint8Array> {
  const counter = { count: 0 };
  const iterator = chunks(db, opts, counter);
  const encoder = new TextEncoder();
  let finished = false;
  const finish = async (completed: boolean) => {
    if (finished) return;
    finished = true;
    await opts.onFinish?.({ count: counter.count, completed });
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          await finish(true);
          controller.close();
        } else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        await finish(false);
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
      await finish(false);
    },
  });
}

// --- stats -------------------------------------------------------------------

export interface ProfileStats {
  profiles: number;
  with_phone: number;
  with_consent: number;
  field_counts: Record<string, number>;
}

/** Admin dashboard counters: profile rows, owners with a phone, owners whose latest consent is a grant, per-field fills. */
export async function profileStats(db: ProductExecutor): Promise<ProfileStats> {
  const totals = await db.execute(sql`
    select
      (select count(*) from product.student_profiles)::int as profiles,
      (select count(*) from product.student_contacts)::int as with_phone,
      (select count(*) from (
         select distinct on (owner_id) kind from product.consent_records order by owner_id, created_at desc, consent_id desc
       ) l where l.kind = 'grant')::int as with_consent`);
  const fields = await db.execute(sql`
    select field_key, count(*)::int as n from product.student_profile_fields group by field_key order by field_key`);
  const field_counts: Record<string, number> = {};
  for (const r of fields.rows as unknown as { field_key: string; n: number }[]) field_counts[r.field_key] = r.n;
  const t = totals.rows[0] as unknown as { profiles: number; with_phone: number; with_consent: number };
  return { profiles: t.profiles, with_phone: t.with_phone, with_consent: t.with_consent, field_counts };
}
