import type { ProductDatabase } from '@/infrastructure/db/client';
import { ProductError } from '@/http/errors';
import { clearLimit, clientAddress, consumeLimits } from './rate-limit';

const SECONDS = 15 * 60;

/**
 * Counts the attempt before the password is checked, so parallel guesses cannot slip through.
 * Returns the call that forgets this account's attempts after a successful login.
 */
export async function limitLogin(db: ProductDatabase, req: Request, account: string): Promise<() => Promise<void>> {
  const address = await clientAddress(req);
  const own = `login-pair:${address}:${account.toLowerCase()}`;
  const total = `login-account:${account.toLowerCase()}`;
  const allowed = await consumeLimits(db, [
    { key: `login-peer:${address}`, max: 100, seconds: SECONDS },
    { key: own, max: 10, seconds: SECONDS },
    { key: total, max: 50, seconds: SECONDS },
  ]);
  if (!allowed) throw new ProductError(429, 'AUTH_RATE_LIMITED', 'Too many login attempts; try again later');
  return async () => {
    await clearLimit(db, own);
    await clearLimit(db, total);
  };
}
