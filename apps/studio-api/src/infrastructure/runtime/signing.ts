import { createHash } from 'node:crypto';
import { SignJWT } from 'jose';

/** HS256 key as canonical padded base64 of at least 32 bytes; anything else is "not configured". */
export function signingKey(value: string | undefined): Uint8Array | null {
  if (!value) return null;
  const key = Buffer.from(value, 'base64');
  return key.length >= 32 && key.toString('base64') === value ? new Uint8Array(key) : null;
}

interface CallerContext {
  /** Who is calling; the runtime verifies the issuer per caller type. */
  issuer: string;
  ttlSeconds: number;
  /** Claims that name the caller (caller_type plus owner or purpose). */
  caller: Record<string, string>;
}

/** The part every caller context shares: bound to method, raw target and body, short lived, HS256 with a kid. */
async function signCallerContext(
  ctx: CallerContext, method: string, target: string, body: string, key: Uint8Array, kid: string, nowMs: number,
): Promise<string> {
  const issuedAt = Math.floor(nowMs / 1000);
  return new SignJWT({
    ...ctx.caller,
    method,
    request_target: target,
    body_sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'sda-internal+jwt', kid })
    .setIssuer(ctx.issuer)
    .setAudience('sda-agent-runtime')
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + ctx.ttlSeconds)
    .sign(key);
}

/** Token contract of the runtime ServiceVerifier: no owner, one purpose, bound to method + target + body. */
export function signServiceRequest(
  method: string, target: string, body: string, key: Uint8Array, kid: string, nowMs = Date.now(),
  purpose = 'knowledge.retrieval',
): Promise<string> {
  const ctx = { issuer: 'sda-studio-api', ttlSeconds: 30, caller: { caller_type: 'studio_service', purpose } };
  return signCallerContext(ctx, method, target, body, key, kid, nowMs);
}

/** Student caller context of the runtime CallerVerifier, bound to method, raw target and body. */
export function signStudentRequest(
  method: string, target: string, body: string, ownerId: string, key: Uint8Array, kid: string, nowMs = Date.now(),
): Promise<string> {
  const ctx = { issuer: 'sda-product-bff', ttlSeconds: 60, caller: { caller_type: 'student', owner_id: ownerId } };
  return signCallerContext(ctx, method, target, body, key, kid, nowMs);
}
