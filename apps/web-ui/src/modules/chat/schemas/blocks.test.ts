import { describe, expect, it } from 'vitest';
import { parseBlock, progressLabel } from './blocks';
import { DEMO_CARD_DATA, FIXTURE_QUESTIONS } from '../fixtures';

const questionBlock = {
  block_id: 'block_1',
  type: 'assessment_question',
  schema_version: 1,
  activity_id: 'act_1',
  question_id: 'q1',
  title: FIXTURE_QUESTIONS[0]!.title,
  options: FIXTURE_QUESTIONS[0]!.options,
  progress: { completed: 0, total: 6 },
};

describe('parseBlock', () => {
  it('nhận câu hỏi deep dive v3 và giữ tiến độ chín câu', () => {
    expect(
      parseBlock({ ...questionBlock, schema_version: 3, progress: { completed: 0, total: 9 } }),
    ).toMatchObject({
      kind: 'known',
      block: { schema_version: 3, progress: { completed: 0, total: 9 } },
    });
    expect(parseBlock({ ...questionBlock, schema_version: 4 }).kind).toBe('unsupported');
  });

  it.each([
    [0, 'Câu 1/9'],
    [8, 'Câu 9/9'],
    [9, 'Câu 9/9'],
  ])('nhãn deep dive tại %i câu đã trả lời', (completed, expected) => {
    expect(
      progressLabel({ completed: completed as number, total: 9 }, 'personality_deep_dive'),
    ).toBe(expected);
  });

  it('nhận đúng bốn loại block hợp lệ', () => {
    const text = parseBlock({
      block_id: 'b1',
      type: 'text',
      schema_version: 1,
      content: 'Xin chào',
    });
    const question = parseBlock(questionBlock);
    const clarification = parseBlock({
      block_id: 'b3',
      type: 'assessment_clarification',
      schema_version: 1,
      activity_id: 'act_1',
      proposal_id: 'prop_1',
      question_id: 'q1',
      activity_revision: 2,
      title: 'Bạn muốn chọn?',
      candidates: [{ id: 'cand_1', option_id: 'q1_a', label: 'Điều phối' }],
      progress: { completed: 0, total: 6 },
    });
    const card = parseBlock({
      block_id: 'b4',
      type: 'personality_card',
      schema_version: 1,
      activity_id: 'act_1',
      result_id: 'res_1',
      result_revision: 1,
      data: DEMO_CARD_DATA,
    });

    expect([text, question, clarification, card].map((b) => b.kind)).toEqual([
      'known',
      'known',
      'known',
      'known',
    ]);
  });

  it('block có type lạ thành unsupported và giữ block_id để hiển thị', () => {
    const result = parseBlock({ block_id: 'b9', type: 'chart', schema_version: 1 });
    expect(result).toEqual({ kind: 'unsupported', blockId: 'b9', type: 'chart' });
  });

  it('version không hỗ trợ thành unsupported', () => {
    const result = parseBlock({ block_id: 'b1', type: 'text', schema_version: 2, content: 'x' });
    expect(result.kind).toBe('unsupported');
  });

  it('question có ít hơn 2 lựa chọn bị coi là không tương thích', () => {
    const result = parseBlock({ ...questionBlock, options: [{ id: 'q1_a', label: 'Một' }] });
    expect(result.kind).toBe('unsupported');
  });

  it('progress sai kiểu bị coi là không tương thích', () => {
    const result = parseBlock({ ...questionBlock, progress: { completed: -1, total: 6 } });
    expect(result.kind).toBe('unsupported');
  });

  it('nhận câu hỏi adaptive v2 khi tổng số câu chưa chốt', () => {
    const progress = { completed: 2, min_total: 12, max_total: 15, total: null, phase: 'baseline' };
    const result = parseBlock({ ...questionBlock, schema_version: 2, progress });
    expect(result.kind).toBe('known');
    expect(progressLabel(progress)).toBe('Câu 3');
    expect(progressLabel({ completed: 3, total: 6 })).toBe('Tiến độ 3/6');
  });

  it('nhãn tiến độ không vượt quá mức tối thiểu khi số câu chưa chốt', () => {
    expect(progressLabel({ completed: 13, total: null, min_total: 12, max_total: 15 })).toBe(
      'Câu 14',
    );
    expect(progressLabel({ completed: 4, total: null, min_total: 10, max_total: 10 })).toBe(
      'Tiến độ 4/10',
    );
  });

  it('nhận block markdown của Agent', () => {
    const result = parseBlock({
      block_id: 'b1',
      type: 'markdown',
      schema_version: 1,
      content: '- a\n- b',
    });
    expect(result.kind === 'known' && result.block.type === 'markdown').toBe(true);
  });

  it('block không phải câu hỏi vẫn chỉ nhận schema_version 1', () => {
    const result = parseBlock({ block_id: 'b1', type: 'text', schema_version: 2, content: 'x' });
    expect(result.kind).toBe('unsupported');
  });

  it('giữ markup trong nội dung như text, không làm mất dữ liệu', () => {
    const markup = '<img src=x onerror=alert(1)>';
    const result = parseBlock({ block_id: 'b1', type: 'text', schema_version: 1, content: markup });
    expect(result.kind === 'known' && result.block.type === 'text' && result.block.content).toBe(
      markup,
    );
  });
});

describe('parseBlock: block hồ sơ/liên hệ', () => {
  const base = { schema_version: 1 };
  const options = [{ value: 'thpt_grade_10', label: 'Lớp 10' }];

  it('nhận profile_confirmation', () => {
    const r = parseBlock({
      ...base,
      block_id: 'blk_1',
      type: 'profile_confirmation',
      proposal_id: 'prp_1',
      fields: [
        {
          field_key: 'entry_level',
          label: 'Trình độ',
          value: 'thpt_grade_11',
          display: 'Đang học lớp 11',
          input: { kind: 'enum', options },
        },
        {
          field_key: 'home_province',
          label: 'Tỉnh',
          value: 'dong_thap',
          display: 'Đồng Tháp',
          attributes: { home_area: 'Cao Lãnh' },
          input: { kind: 'province' },
        },
      ],
      actions: ['confirm', 'edit', 'skip'],
    });
    expect(r.kind).toBe('known');
  });

  it('nhận profile_form và từ chối input.kind lạ', () => {
    const form = {
      ...base,
      block_id: 'blk_2',
      type: 'profile_form',
      form_id: 'frm_1',
      reason: 'để gợi ý',
      fields: [
        {
          field_key: 'budget_tier',
          label: 'Học phí',
          input: { kind: 'enum', options },
          attributes: [{ key: 'budget_is_hard_limit', label: 'Mức tối đa', kind: 'boolean' }],
        },
      ],
      actions: ['submit', 'skip'],
    };
    expect(parseBlock(form).kind).toBe('known');
    const bad = { ...form, fields: [{ ...form.fields[0], input: { kind: 'slider' } }] };
    expect(parseBlock(bad)).toEqual({
      kind: 'unsupported',
      blockId: 'blk_2',
      type: 'profile_form',
    });
  });

  it('nhận contact_invite', () => {
    const r = parseBlock({
      ...base,
      block_id: 'blk_3',
      type: 'contact_invite',
      invitation_id: 'inv_1',
      benefit: 'Tư vấn',
      actions: ['open_form', 'dismiss'],
    });
    expect(r.kind).toBe('known');
  });

  it('nhận contact_form (prefill tùy chọn) và từ chối age_group lạ', () => {
    const form = {
      ...base,
      block_id: 'blk_4',
      type: 'contact_form',
      invitation_id: 'inv_1',
      prefill_phone: '0901234567',
      policy: { policy_version: '2026-12-01', summary: 'x', scopes: ['contact', 'profile'] },
      age_groups: ['under_16', '16_17', '18_plus'],
    };
    expect(parseBlock(form).kind).toBe('known');
    const minimal: Partial<typeof form> = { ...form };
    delete minimal.prefill_phone;
    delete minimal.invitation_id;
    expect(parseBlock(minimal).kind).toBe('known');
    expect(parseBlock({ ...form, age_groups: ['teen'] }).kind).toBe('unsupported');
  });
});
