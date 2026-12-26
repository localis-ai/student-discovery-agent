import type { ProductDatabase } from '@/infrastructure/db/client';
import { ProductError } from '@/http/errors';
import { clientAddress, consumeLimits } from './rate-limit';

export { setTrustedPeer } from './rate-limit';

export async function limitRegistration(db: ProductDatabase, req: Request, email: string): Promise<void> {
  const seconds = 15 * 60;
  const allowed = await consumeLimits(db, [
    { key: `peer:${await clientAddress(req)}`, max: 20, seconds },
    { key: `email:${email.toLowerCase()}`, max: 5, seconds },
  ]);
  if (!allowed) throw new ProductError(429, 'AUTH_RATE_LIMITED', 'Too many registration attempts; try again later');
}
