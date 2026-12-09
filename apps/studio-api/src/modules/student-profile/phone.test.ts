import { describe, expect, it } from 'vitest';
import { maskPhone, normalizeVnMobile } from './phone';

describe('normalizeVnMobile', () => {
  it.each([
    ['0901234567', '+84901234567'],
    ['+84901234567', '+84901234567'],
    ['84901234567', '+84901234567'],
    ['090 123 4567', '+84901234567'],
    ['0901.234.567', '+84901234567'],
    ['+84 35 123 4567', '+84351234567'],
  ])('%s -> %s', (raw, out) => expect(normalizeVnMobile(raw)).toBe(out));

  it.each(['0201234567', '090123456', '09012345678', 'abc', '', '+1 202 555 0100', '0601234567'])(
    'rejects %s',
    (raw) => expect(() => normalizeVnMobile(raw)).toThrowError(expect.objectContaining({ code: 'VAL_INVALID_PHONE' })),
  );

  it('rejects non-strings', () => {
    expect(() => normalizeVnMobile(901234567)).toThrowError(expect.objectContaining({ code: 'VAL_INVALID_PHONE' }));
  });
});

describe('maskPhone', () => {
  it('masks the middle digits', () => expect(maskPhone('+84901234567')).toBe('+8490***4567'));
});
