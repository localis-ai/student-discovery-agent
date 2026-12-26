import { getConversationLimitEnv } from '@/config/env';
import { ProductError } from '@/http/errors';
import { getProductDatabase } from '@/infrastructure/db/client';
import { clientAddress, consumeLimits, type LimitRule } from '@/modules/auth/rate-limit';

const WINDOW_SECONDS = 5 * 60;
const DAY_SECONDS = 24 * 60 * 60;

async function enforce(rules: LimitRule[]): Promise<void> {
  if (await consumeLimits(getProductDatabase(), rules)) return;
  throw new ProductError(429, 'SYS_RATE_LIMITED', 'Bạn gửi hơi nhanh, đợi vài phút rồi thử lại nha.', true);
}

/** Every turn may reach a paid model, and a new owner cookie costs nothing: limit more than the owner. */
export async function limitTurn(req: Request, owner: string): Promise<void> {
  const env = getConversationLimitEnv();
  await enforce([
    { key: `chat-address:${await clientAddress(req)}`, max: env.CHAT_TURNS_PER_ADDRESS, seconds: WINDOW_SECONDS },
    { key: `chat-owner:${owner}`, max: env.CHAT_TURNS_PER_OWNER, seconds: WINDOW_SECONDS },
    { key: 'chat-day', max: env.CHAT_TURNS_PER_DAY, seconds: DAY_SECONDS },
  ]);
}

export async function limitNewConversation(req: Request): Promise<void> {
  const env = getConversationLimitEnv();
  await enforce([
    { key: `chat-new:${await clientAddress(req)}`, max: env.CHAT_CONVERSATIONS_PER_ADDRESS, seconds: WINDOW_SECONDS },
  ]);
}
