import type { ProductExecutor } from '@/infrastructure/db/client';
import { enqueueProfileUpdate } from './outbox';

/**
 * The single after-write hook: called once after every successful profile/contact/consent-grant write, inside the
 * same transaction. Queues (or coalesces into) the owner's `profile.updated` outbox delivery when the owner has an
 * effective consent; without one nothing is queued (US4 scenario 6). The request handler kicks the dispatcher after
 * the transaction commits (outbox-runner.ts `kickDispatcher`).
 */
export async function onProfileChanged(tx: ProductExecutor, ownerId: string): Promise<void> {
  await enqueueProfileUpdate(tx, ownerId);
}
