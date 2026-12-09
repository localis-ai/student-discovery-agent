import { createHash } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { getAgentEnv } from '@/config/env';
import { ProductError } from '@/http/errors';
import { signingKey } from '@/infrastructure/runtime/signing';

const MAX_CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LENGTH = 8192;
const OWNER_ID = /^own_[0-9a-f]{32}$/;
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const invalid = () => new ProductError(401, 'AUTH_CALLER_CONTEXT_INVALID', 'Invalid caller context');
const missing = () => new ProductError(401, 'AUTH_CALLER_CONTEXT_MISSING', 'Caller context required');

/** What a runtime token may be used for. Each internal route names the purposes it accepts. */
export type InternalPurpose = 'release.delivery' | 'student_profile';

export interface VerifiedInternalCaller {
  purpose: InternalPurpose;
  claims: Record<string, unknown>;
}

/** The turn a student_profile token was signed for; owner and conversation come from the runtime, never the model. */
export interface StudentProfileCaller {
  ownerId: string;
  conversationId: string;
}

/**
 * Runtime -> studio-api: one key (PRODUCT_DELIVERY_VERIFY_KEY), bound to method, raw target and body.
 * Bad signature/binding/header -> 401; a valid runtime token for a purpose the route does not accept -> 403.
 */
export async function verifyInternalRequest(
  req: Request, body: string, allowed: readonly InternalPurpose[],
): Promise<VerifiedInternalCaller> {
  const env = getAgentEnv();
  const key = signingKey(env.PRODUCT_DELIVERY_VERIFY_KEY);
  if (!key) throw new ProductError(503, 'SYS_UNAVAILABLE', 'Internal product API is not configured', false, { kind: 'not_configured' });
  const token = req.headers.get('x-caller-context');
  if (!token) throw missing();
  if (req.headers.get('x-internal-caller') !== 'sda-agent-runtime' || token.length > MAX_TOKEN_LENGTH) throw invalid();
  let payload: Record<string, unknown>;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== 'HS256' || header.typ !== 'sda-internal+jwt' || header.kid !== env.PRODUCT_DELIVERY_VERIFY_KID) throw invalid();
    ({ payload } = await jwtVerify(token, key, { issuer: 'sda-agent-runtime', audience: 'sda-studio-api', algorithms: ['HS256'] }));
  } catch {
    throw invalid();
  }
  const url = new URL(req.url);
  const iat = payload.iat as number | undefined;
  const exp = payload.exp as number | undefined;
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > 60 || iat > Math.floor(Date.now() / 1000) + MAX_CLOCK_SKEW_SECONDS
    || payload.method !== req.method || payload.request_target !== url.pathname + url.search
    || payload.body_sha256 !== createHash('sha256').update(body, 'utf8').digest('hex')) throw invalid();
  const purpose = payload.purpose;
  if (payload.caller_type !== 'runtime_service' || typeof purpose !== 'string' || !(allowed as readonly string[]).includes(purpose)) {
    throw new ProductError(403, 'AUTHZ_FORBIDDEN', 'Caller may not use this route');
  }
  return { purpose: purpose as InternalPurpose, claims: payload };
}

/** Release delivery: the original single-purpose check, unchanged for its callers. */
export async function verifyDeliveryRequest(req: Request, body: string): Promise<void> {
  await verifyInternalRequest(req, body, ['release.delivery']);
}

/**
 * Student profile routes: purpose student_profile plus the owner and conversation of the turn the runtime is
 * running. A token without them is not a usable caller context (401), not a permission problem.
 */
export async function verifyStudentProfileRequest(req: Request, body: string): Promise<StudentProfileCaller> {
  const { claims } = await verifyInternalRequest(req, body, ['student_profile']);
  const ownerId = claims.owner_id;
  const conversationId = claims.conversation_id;
  if (typeof ownerId !== 'string' || !OWNER_ID.test(ownerId)
    || typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) throw invalid();
  return { ownerId, conversationId };
}
