import { describe, expect, it } from 'vitest';
import { catalog } from './catalog';
import { describeField, displayValue } from './presentation';

describe('describeField', () => {
  it('gives enum fields their catalog options with Vietnamese labels', () => {
    const d = describeField('entry_level');
    expect(d.label).toBe('Trình độ hiện tại');
    expect(d.input.kind).toBe('enum');
    expect(d.input.options).toContainEqual({ value: 'thpt_grade_11', label: 'Đang học lớp 11' });
    expect(d.attributes).toBeUndefined();
  });

  it('describes a province field without options and lists its attributes', () => {
    expect(describeField('home_province')).toEqual({
      field_key: 'home_province',
      label: 'Tỉnh/thành quê quán',
      input: { kind: 'province' },
      attributes: [{ key: 'home_area', label: 'Khu vực (phường/xã, tên quen gọi)', kind: 'string' }],
    });
  });

  it('describes scores with their range and budget with its hard-limit attribute', () => {
    expect(describeField('gpa_latest').input).toEqual({ kind: 'score', min: 0, max: 10, decimals: 1 });
    const budget = describeField('budget_tier');
    expect(budget.input.options).toHaveLength(5);
    expect(budget.attributes).toEqual([{ key: 'budget_is_hard_limit', label: 'Đây là giới hạn cứng', kind: 'boolean' }]);
  });

  it('maps every student-editable catalog kind to a block input kind', () => {
    const allowed = ['enum', 'multi_enum', 'province', 'subject_list', 'score', 'subject_scores', 'text', 'certificate_list'];
    for (const f of catalog.fields.filter((f) => f.group !== 'personality')) {
      expect(allowed).toContain(describeField(f.key).input.kind);
    }
  });

  it.each(['house', 'result_ref', 'nope'])('rejects %s with 422 VAL_INVALID_PROFILE_VALUE', (key) => {
    expect(() => describeField(key)).toThrow(expect.objectContaining({
      status: 422, code: 'VAL_INVALID_PROFILE_VALUE', details: expect.objectContaining({ field_key: key }),
    }));
  });
});

describe('displayValue', () => {
  it.each([
    ['entry_level', 'thpt_grade_11', 'Đang học lớp 11'],
    ['home_province', 'dong_thap', 'Đồng Tháp'],
    ['gpa_latest', 8.5, '8.5'],
    ['gpa_latest', 8, '8'],
    ['strong_subjects', ['toan', 'ngu_van'], 'Toán, Ngữ văn'],
    ['subject_scores', [{ subject: 'toan', score: 9 }], 'Toán: 9'],
    ['language_certificates', [{ type: 'IELTS', score: 6.5, year: 2025 }], 'IELTS 6.5 (2025)'],
    ['display_name', 'Lan', 'Lan'],
    ['achievements', ['HSG tỉnh', 'Robocon'], 'HSG tỉnh, Robocon'],
    ['budget_tier', '15_25m', '15–25 triệu/năm'],
  ])('%s %j -> %s', (key, value, text) => {
    expect(displayValue(key, value)).toBe(text);
  });
});
