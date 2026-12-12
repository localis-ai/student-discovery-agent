import { getConversationEnv } from '@/config/env';
import { ProductError } from '@/http/errors';
import type { RequestContext } from '@/http/types';
import { RuntimeCallError, sendToRuntime } from '@/infrastructure/runtime/internal-runtime';
import { signingKey, signStudentRequest } from '@/infrastructure/runtime/signing';

export const INTERNAL_PREFIX = '/api/v1/internal';
// A turn may call the model and tools; the runtime commits it even if we give up, so this only bounds the wait.
const TIMEOUT_MS = 90_000;

const unavailable = (kind: string) =>
  new ProductError(503, 'SYS_UNAVAILABLE', 'Conversation service is unavailable', kind === 'dependency_down', { kind });

/**
 * Forward one student request to the runtime and hand its envelope back unchanged: the runtime already speaks
 * the public ApiResponse contract, and re-wrapping would lose its error codes and details.
 */
export async function forwardToRuntime(
  method: 'GET' | 'POST', path: string, body: string, ownerId: string, ctx: RequestContext,
): Promise<Response> {
  const env = getConversationEnv();
  const key = signingKey(env.PRODUCT_RUNTIME_SIGNING_KEY);
  if (!env.RUNTIME_INTERNAL_URL || !key) throw unavailable('not_configured');
  const target = INTERNAL_PREFIX + path;
  const token = await signStudentRequest(method, target, body, ownerId, key, env.PRODUCT_RUNTIME_SIGNING_KID);
  let response: Response;
  try {
    response = await sendToRuntime({
      baseUrl: env.RUNTIME_INTERNAL_URL, method, target, body, timeoutMs: TIMEOUT_MS, ctx, caller: 'sda-product-bff', token,
    });
  } catch (error) {
    if (!(error instanceof RuntimeCallError)) throw error;
    // Keep the cause (DNS, refused, redirect, the 90s abort) so a 503 can be traced; never the URL or token.
    console.error('[conversations] runtime unreachable', { error: error.causeName, requestId: ctx.requestId });
    throw unavailable('dependency_down');
  }
  const text = await response.text();
  if (!response.headers.get('content-type')?.includes('application/json')) {
    console.error('[conversations] non-JSON runtime response', { status: response.status, requestId: ctx.requestId });
    throw unavailable('dependency_down');
  }
  return new Response(text, { status: response.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
