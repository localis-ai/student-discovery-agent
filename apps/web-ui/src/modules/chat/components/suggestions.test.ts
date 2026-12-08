import { describe, expect, it } from 'vitest';
import { splitSuggestions } from './suggestions';

describe('splitSuggestions', () => {
  it('tách dòng gợi ý cuối thành danh sách', () => {
    const result = splitSuggestions('Chào bạn!\n\nGợi ý: Học phí các trường · Cơ hội việc làm · Chọn ngành phù hợp');
    expect(result.body).toBe('Chào bạn!');
    expect(result.suggestions).toEqual(['Học phí các trường', 'Cơ hội việc làm', 'Chọn ngành phù hợp']);
  });

  it('giữ nguyên khi không có dòng gợi ý', () => {
    const text = 'Học phí ngành Kế toán là 40 triệu.';
    expect(splitSuggestions(text)).toEqual({ body: text, suggestions: [] });
  });

  it('không tách khi "Gợi ý:" nằm giữa nội dung', () => {
    const text = 'Gợi ý: đọc kỹ\nrồi hãy chọn';
    expect(splitSuggestions(text).suggestions).toEqual([]);
  });

  it('bỏ qua dòng gợi ý quá dài hoặc quá nhiều mục', () => {
    const long = `Gợi ý: ${'a'.repeat(80)}`;
    expect(splitSuggestions(long).suggestions).toEqual([]);
    expect(splitSuggestions('Gợi ý: 1 · 2 · 3 · 4 · 5 · 6 · 7').suggestions).toEqual([]);
  });
});
