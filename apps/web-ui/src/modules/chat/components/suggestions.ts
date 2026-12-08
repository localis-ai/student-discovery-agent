/**
 * Runtime gửi gợi ý như một đoạn văn cuối của text block: "Gợi ý: A · B · C".
 * Tách đoạn đó ra để UI hiển thị thành nút bấm; không khớp thì giữ nguyên nội dung.
 */
const SUGGESTION_LINE = /^\s*Gợi ý\s*:\s*(.+?)\s*$/u;
const SEPARATOR = /\s*[·•|]\s*/u;
const MAX_SUGGESTIONS = 6;
const MAX_LABEL_LENGTH = 60;

export interface SplitSuggestions {
  body: string;
  suggestions: string[];
}

export function splitSuggestions(content: string): SplitSuggestions {
  const lines = content.replace(/\s+$/u, '').split('\n');
  const last = lines[lines.length - 1] ?? '';
  const match = SUGGESTION_LINE.exec(last);
  if (!match?.[1]) return { body: content, suggestions: [] };

  const suggestions = match[1]
    .split(SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean);
  const valid =
    suggestions.length > 0 &&
    suggestions.length <= MAX_SUGGESTIONS &&
    suggestions.every((item) => item.length <= MAX_LABEL_LENGTH);
  if (!valid) return { body: content, suggestions: [] };

  return { body: lines.slice(0, -1).join('\n').replace(/\s+$/u, ''), suggestions };
}
