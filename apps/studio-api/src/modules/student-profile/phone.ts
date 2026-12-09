import { ProductError } from '@/http/errors';

const MOBILE = /^\+84[35789]\d{8}$/;

/** Normalizes a Vietnamese mobile number (0xxxxxxxxx, +84..., 84...) to E.164, or throws VAL_INVALID_PHONE. */
export function normalizeVnMobile(raw: unknown): string {
  // The contact form shows `message` to the student as is: keep it friendly; machine detail goes in `details`.
  const invalid = () => new ProductError(422, 'VAL_INVALID_PHONE',
    'Số điện thoại chưa đúng, bạn kiểm tra lại giúp mình nhé (số di động Việt Nam 10 số).', false, { reason: 'invalid_vn_mobile' });
  if (typeof raw !== 'string') throw invalid();
  const compact = raw.replace(/[\s.\-()]/g, '');
  if (!/^\+?\d+$/.test(compact)) throw invalid();
  let e164: string;
  if (compact.startsWith('+84')) e164 = compact;
  else if (compact.startsWith('84')) e164 = `+${compact}`;
  else if (compact.startsWith('0')) e164 = `+84${compact.slice(1)}`;
  else throw invalid();
  if (!MOBILE.test(e164)) throw invalid();
  return e164;
}

/** '+84901234567' -> '+8490***4567' (never log or audit the full number). */
export function maskPhone(e164: string): string {
  return e164.length < 8 ? '***' : `${e164.slice(0, 5)}***${e164.slice(-4)}`;
}
