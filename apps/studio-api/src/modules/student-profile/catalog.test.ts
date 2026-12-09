import { describe, expect, it } from 'vitest';
import { catalog as realCatalog, createCatalog, fold, type ProfileFieldsCatalog } from './catalog';

const fields: ProfileFieldsCatalog = {
  version: 'profile-fields.v1',
  fields: [
    { key: 'display_name', group: 'personal', kind: 'string', min_length: 1, max_length: 10 },
    { key: 'entry_level', group: 'personal', kind: 'enum', enum: ['thpt_grade_11', 'cao_dang'], enum_labels_vi: { thpt_grade_11: 'Đang học lớp 11', cao_dang: 'Cao đẳng' } },
    { key: 'home_province', group: 'personal', kind: 'province', attributes: [{ key: 'home_area', kind: 'string', max_length: 10 }] },
    { key: 'house', group: 'personality', kind: 'personality', read_only: true },
    { key: 'gpa_latest', group: 'academic', kind: 'score', min: 0, max: 10, decimals: 1 },
    { key: 'subject_scores', group: 'academic', kind: 'subject_scores', max_items: 2, min: 0, max: 10, decimals: 1 },
    { key: 'strong_subjects', group: 'academic', kind: 'subject_list', max_items: 2 },
    { key: 'language_certificates', group: 'academic', kind: 'certificate_list', enum: ['IELTS', 'other'], enum_labels_vi: { IELTS: 'IELTS', other: 'Khác' } },
    { key: 'interested_career_groups', group: 'career', kind: 'career_group_list', max_items: 3, ordered: true },
    { key: 'budget_tier', group: 'constraints', kind: 'enum', enum: ['under_15m'], attributes: [{ key: 'budget_is_hard_limit', kind: 'boolean' }] },
    { key: 'study_destination', group: 'constraints', kind: 'enum', enum: ['home_province', 'other_city'], attributes: [{ key: 'target_provinces', kind: 'province', max_items: 2, applies_when: 'other_city' }] },
  ],
};
const c = createCatalog({
  fields,
  provinces: {
    version: 'provinces.test',
    provinces: [
      { code: 'dong_thap', name: 'Đồng Tháp', aliases: ['dong thap'] },
      { code: 'ha_noi', name: 'Hà Nội', aliases: ['hn'] },
    ],
    legacy_map: [{ name: 'Tiền Giang', aliases: ['tien giang'], code: 'dong_thap' }],
  },
  subjects: {
    version: 'subjects.test',
    subjects: [
      { code: 'toan', name_vi: 'Toán', aliases: ['math'] },
      { code: 'ngu_van', name_vi: 'Ngữ văn', aliases: ['van'] },
      { code: 'vat_ly', name_vi: 'Vật lý', aliases: ['ly'] },
    ],
  },
});
const bad = (fn: () => unknown, field_key?: string) =>
  expect(fn).toThrowError(expect.objectContaining({ code: 'VAL_INVALID_PROFILE_VALUE', ...(field_key ? { details: expect.objectContaining({ field_key }) } : {}) }));

describe('fold', () => {
  it('strips diacritics and đ', () => expect(fold('  Đồng  Tháp!')).toBe('dong thap'));
});

describe('normalizeField', () => {
  it('rejects unknown keys with details.field_key', () => bad(() => c.normalizeField('religion', 'x'), 'religion'));

  it('string: trims and bounds length', () => {
    expect(c.normalizeField('display_name', '  Lan  ')).toEqual({ value: 'Lan', attributes: {}, catalog_version: 'profile-fields.v1' });
    bad(() => c.normalizeField('display_name', '   '));
    bad(() => c.normalizeField('display_name', 'a'.repeat(11)));
    bad(() => c.normalizeField('display_name', 5));
  });

  it('enum: accepts code or label case/diacritics-insensitive', () => {
    expect(c.normalizeField('entry_level', 'thpt_grade_11').value).toBe('thpt_grade_11');
    expect(c.normalizeField('entry_level', 'dang hoc LOP 11').value).toBe('thpt_grade_11');
    expect(c.normalizeField('entry_level', 'Cao đẳng').value).toBe('cao_dang');
    bad(() => c.normalizeField('entry_level', 'tien si'));
  });

  it('province: code, name, alias, legacy name; unknown is an error', () => {
    for (const raw of ['dong_thap', 'Đồng Tháp', 'dong thap', 'Tiền Giang', 'tinh tien giang', 'hn']) {
      expect(['dong_thap', 'ha_noi']).toContain(c.normalizeField('home_province', raw).value);
    }
    expect(c.normalizeField('home_province', 'Tiền Giang')).toEqual({ value: 'dong_thap', attributes: {}, catalog_version: 'provinces.test' });
    bad(() => c.normalizeField('home_province', 'Atlantis'), 'home_province');
  });

  it('attributes: validated against the field definition', () => {
    expect(c.normalizeField('home_province', 'Hà Nội', { attributes: { home_area: ' Cầu Giấy ' } }).attributes).toEqual({ home_area: 'Cầu Giấy' });
    expect(c.normalizeField('budget_tier', 'under_15m', { attributes: { budget_is_hard_limit: true } }).attributes).toEqual({ budget_is_hard_limit: true });
    bad(() => c.normalizeField('budget_tier', 'under_15m', { attributes: { budget_is_hard_limit: 'yes' } }));
    bad(() => c.normalizeField('budget_tier', 'under_15m', { attributes: { nope: 1 } }));
    expect(c.normalizeField('study_destination', 'other_city', { attributes: { target_provinces: ['Tiền Giang', 'hn'] } }).attributes)
      .toEqual({ target_provinces: ['dong_thap', 'ha_noi'] });
    expect(c.normalizeField('study_destination', 'home_province', { attributes: { target_provinces: ['hn'] } }).attributes).toEqual({});
  });

  it('score: number or comma string, rounded to 1 decimal, bounded', () => {
    expect(c.normalizeField('gpa_latest', '8,5').value).toBe(8.5);
    expect(c.normalizeField('gpa_latest', 8.46).value).toBe(8.5);
    expect(c.normalizeField('gpa_latest', 0).value).toBe(0);
    expect(c.normalizeField('gpa_latest', 10).value).toBe(10);
    bad(() => c.normalizeField('gpa_latest', 11), 'gpa_latest');
    bad(() => c.normalizeField('gpa_latest', -1));
    bad(() => c.normalizeField('gpa_latest', 'tam'));
    bad(() => c.normalizeField('gpa_latest', NaN));
  });

  it('subject_list: maps names/aliases, dedupes, enforces max_items', () => {
    expect(c.normalizeField('strong_subjects', ['Toán', 'math', 'Văn']).value).toEqual(['toan', 'ngu_van']);
    bad(() => c.normalizeField('strong_subjects', ['toan', 'van', 'ly']));
    bad(() => c.normalizeField('strong_subjects', ['hoa thuat']));
    bad(() => c.normalizeField('strong_subjects', []));
  });

  it('subject_scores: maps subject and rounds score', () => {
    expect(c.normalizeField('subject_scores', [{ subject: 'Toán', score: '9,25' }, { subject: 'Văn', score: 7 }]).value)
      .toEqual([{ subject: 'toan', score: 9.3 }, { subject: 'ngu_van', score: 7 }]);
    bad(() => c.normalizeField('subject_scores', [{ subject: 'Toán', score: 12 }]));
    bad(() => c.normalizeField('subject_scores', [{ subject: 'toan', score: 1 }, { subject: 'van', score: 1 }, { subject: 'ly', score: 1 }]));
  });

  it('certificate_list: type via code/label, optional score/year', () => {
    expect(c.normalizeField('language_certificates', [{ type: 'ielts', score: '6,5', year: 2025 }, { type: 'khac' }]).value)
      .toEqual([{ type: 'IELTS', score: 6.5, year: 2025 }, { type: 'other' }]);
    bad(() => c.normalizeField('language_certificates', [{ type: 'HSK' }]));
    bad(() => c.normalizeField('language_certificates', [{ type: 'IELTS', year: 1800 }]));
  });

  it('ordered list keeps order and dedupes', () => {
    expect(c.normalizeField('interested_career_groups', ['b', 'a', 'b']).value).toEqual(['b', 'a']);
  });

  it('personality fields require source=assessment', () => {
    bad(() => c.normalizeField('house', 'x'), 'house');
    bad(() => c.normalizeField('house', 'x', { source: 'student_form' }));
    expect(c.normalizeField('house', { house_id: 'h1' }, { source: 'assessment' }).value).toEqual({ house_id: 'h1' });
  });
});

describe('real catalog files', () => {
  it('load and normalize the legacy province example', () => {
    expect(realCatalog.hasField('home_province')).toBe(true);
    expect(realCatalog.normalizeField('home_province', 'Tiền Giang').value).toBe('dong_thap');
    expect(realCatalog.normalizeField('gpa_latest', '8,5').value).toBe(8.5);
    bad(() => realCatalog.normalizeField('gpa_latest', 11));
    bad(() => realCatalog.normalizeField('religion', 'x'));
  });
});
