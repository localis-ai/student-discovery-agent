import { describe, expect, it } from 'vitest';
import { activityViewSchema } from './activity';

const deepDive = {
  id: 'act_deep',
  conversation_id: 'conv1',
  type: 'personality_deep_dive',
  schema_version: 3,
  status: 'in_progress',
  revision: 1,
  display_name: 'An',
  house_id: 'house_r',
  progress: { completed: 0, total: 9 },
  current_question: {
    question_id: 'r1',
    title: 'Bạn thích sửa đồ vật?',
    options: [
      { id: '1', label: 'Hoàn toàn không' },
      { id: '2', label: 'Không lắm' },
      { id: '3', label: 'Bình thường' },
      { id: '4', label: 'Khá thích' },
      { id: '5', label: 'Rất thích' },
    ],
  },
  clarification: null,
  answers: [],
  result: null,
  is_demo: false,
};

describe('activityViewSchema', () => {
  it('đọc activity deep dive v3 có tên sẵn và house_id', () => {
    expect(activityViewSchema.parse(deepDive)).toMatchObject({
      type: 'personality_deep_dive',
      schema_version: 3,
      house_id: 'house_r',
      display_name: 'An',
      progress: { completed: 0, total: 9 },
    });
  });

  it('từ chối loại activity và phiên bản chưa hỗ trợ', () => {
    expect(activityViewSchema.safeParse({ ...deepDive, type: 'unknown' }).success).toBe(false);
    expect(activityViewSchema.safeParse({ ...deepDive, schema_version: 4 }).success).toBe(false);
  });

  it('house_id phải là chuỗi khi có mặt', () => {
    expect(activityViewSchema.safeParse({ ...deepDive, house_id: 1 }).success).toBe(false);
  });
});
