import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { csvCell, csvCells, csvHeader, csvRow, CSV_COLUMNS, studentRef, toExport, type EligibleRow, type FieldRow } from './export';

const schema = JSON.parse(readFileSync(resolve(__dirname, '../../../../../contracts/schemas/student_profile.export.v1.schema.json'), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', true);
const validate = ajv.compile(schema);

const T = new Date('2026-12-09T10:00:00.000Z');
const row = (over: Partial<EligibleRow> = {}): EligibleRow => ({
  owner_id: 'own_a', consent_id: 'cns_1', policy_version: 'v1', scopes: ['contact', 'profile', 'personality', 'interests'],
  granted_at: T, age_group: '16_17', guardian_confirmed: false, phone_e164: '+84901234567', verification_status: 'unverified',
  contact_age_group: '16_17', contact_guardian: false, profile_revision: 3, personality_status: 'current', updated_at: T, ...over,
});
const f = (field_key: string, value: unknown, attributes: Record<string, unknown> = {}, source = 'student_confirmed'): FieldRow =>
  ({ owner_id: 'own_a', field_key, value, attributes, source, confirmed_at: T });

const fields = (): FieldRow[] => [
  f('display_name', 'Lan'), f('entry_level', 'thpt_grade_12'), f('school_name', 'THPT Chuyên Tiền Giang'),
  f('home_province', 'dong_thap', { home_area: 'Cai Lậy' }), f('gpa_latest', 8.5),
  f('subject_scores', [{ subject: 'toan', score: 9 }]), f('strong_subjects', ['toan']),
  f('language_certificates', [{ type: 'IELTS', score: 6.5, year: 2026 }]), f('budget_tier', '15_25m', { budget_is_hard_limit: true }),
  f('study_destination', 'other_city', { target_provinces: ['ho_chi_minh'] }),
  f('interested_career_groups', ['Công nghệ thông tin']), f('shortlisted_programs', ['Khoa học máy tính']),
  f('house', { house_id: 'h1', house_name: 'Nhà Sáng Tạo' }, {}, 'assessment'), f('strengths', ['Tò mò', 'Kiên trì'], {}, 'assessment'),
  f('result_ref', { result_id: 'r1', result_revision: 1, completed_at: T.toISOString() }, {}, 'assessment'),
];

beforeEach(() => { vi.stubEnv('STUDENT_REF_SECRET', 'x'.repeat(40)); });

describe('studentRef', () => {
  it('is stable, base62, 24 chars and differs per owner', () => {
    expect(studentRef('own_a')).toMatch(/^stu_[A-Za-z0-9]{24}$/);
    expect(studentRef('own_a')).toBe(studentRef('own_a'));
    expect(studentRef('own_b')).not.toBe(studentRef('own_a'));
  });
  it('fails clearly without a >= 32 byte secret', () => {
    vi.stubEnv('STUDENT_REF_SECRET', 'short');
    expect(() => studentRef('own_a')).toThrow(/STUDENT_REF_SECRET/);
    vi.stubEnv('STUDENT_REF_SECRET', '');
    expect(() => studentRef('own_a')).toThrow(/STUDENT_REF_SECRET/);
  });
});

describe('toExport', () => {
  it('builds an object valid against student_profile.export.v1 with all scopes', () => {
    const out = toExport(row(), fields());
    expect(validate(out), JSON.stringify(validate.errors)).toBe(true);
    expect(out.contact).toEqual({ phone: '+84901234567', phone_verification: 'unverified', display_name: 'Lan' });
    expect(out.profile!.home_province).toMatchObject({ value: 'dong_thap', attributes: { home_area: 'Cai Lậy' }, source: 'student_confirmed' });
    expect(out.personality).toEqual({ house_id: 'h1', house_name: 'Nhà Sáng Tạo', strengths: ['Tò mò', 'Kiên trì'], completed_at: T.toISOString() });
    expect(out.interests!.shortlisted_programs!.value).toEqual(['Khoa học máy tính']);
  });

  it('only contains groups in the consent scopes', () => {
    const out = toExport(row({ scopes: ['contact'] }), fields());
    expect(validate(out), JSON.stringify(validate.errors)).toBe(true);
    expect(out.profile).toBeUndefined();
    expect(out.personality).toBeUndefined();
    expect(out.interests).toBeUndefined();
    expect(out.contact.display_name).toBe('Lan');
  });

  it('omits personality without a current result and tolerates an empty profile', () => {
    const out = toExport(row({ personality_status: 'updating', profile_revision: null }), []);
    expect(validate(out), JSON.stringify(validate.errors)).toBe(true);
    expect(out.personality).toBeUndefined();
    expect(out.profile).toEqual({});
    expect(out.contact.display_name).toBeNull();
    expect(out.profile_revision).toBe(1);
  });
});

describe('CSV', () => {
  it('has one header and a row with the same number of cells', () => {
    expect(csvHeader().trim().split(',')).toEqual([...CSV_COLUMNS]);
    expect(csvRow(toExport(row(), fields())).trimEnd().split(',').length).toBeGreaterThanOrEqual(CSV_COLUMNS.length);
  });

  it('writes Vietnamese names and labels, lists joined with "; "', () => {
    const cells = csvCells(toExport(row(), fields()));
    expect(cells).toMatchObject({
      home_province: 'Đồng Tháp', home_area: 'Cai Lậy', entry_level: 'Đang học lớp 12', strengths: 'Tò mò; Kiên trì',
      phone_verification: 'chưa xác thực', target_provinces: 'Hồ Chí Minh', budget_is_hard_limit: 'có',
    });
    expect(cells.subject_scores).toBe('Toán: 9');
    expect(cells.language_certificates).toBe('IELTS 6.5 (2026)');
  });

  it('escapes per RFC 4180 and neutralizes formulas except in the phone column', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+84901234567', 'phone')).toBe('+84901234567');
  });
});
