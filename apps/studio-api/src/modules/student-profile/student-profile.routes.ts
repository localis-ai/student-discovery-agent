import type { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getProductDatabase } from '@/infrastructure/db/client';
import { auditEvents } from '@/infrastructure/db/schema';
import { ProductError } from '@/http/errors';
import { honoHandler, withHandler } from '@/http/handler';
import { success } from '@/http/response';
import { requireAdmin } from '@/modules/auth/auth.service';
import { z } from 'zod';
import { idempotent } from '@/infrastructure/db/idempotency';
import { requireSameOrigin } from '@/modules/auth/csrf';
import { readOwner } from '@/modules/conversations/owner';
import { computeContentHash } from '@/shared/canonical';
import { DELIVERY_STATUSES, listDeliveries, retryDelivery } from './admin-deliveries';
import { currentConsentPolicy } from './consent-policy';
import { profileStats, streamExport, type ExportFormat } from './export';
import { getMyProfile, withdrawConsent } from './me.service';
import { kickDispatcher, webhookConfigured } from './outbox-runner';
import { patchProfile } from './profile-edits';
import { confirmProposal } from './student-profile.service';
import { getProposal } from './student-profile.repository';

/**
 * Public (student) and admin student-profile routes (contracts/api.md §2-§3). Internal runtime routes live in
 * internal.routes.ts.
 */
export const CONSENT_POLICY_PATH = '/api/v1/me/consent-policy';

/** Public: no owner cookie needed (the form shows it before anything is stored). Same for everyone, so cacheable. */
export const handleReadConsentPolicy = withHandler(async (_req, ctx) => {
  const p = currentConsentPolicy;
  const res = success({
    policy_version: p.policy_version, draft: p.draft, scopes: [...p.scopes], summary: p.summary, text_markdown: p.text_markdown,
  }, ctx);
  res.headers.set('cache-control', 'public, max-age=300');
  return res;
});

export const ADMIN_EXPORT_PATH = '/api/v1/admin/student-profiles/export';
export const ADMIN_STATS_PATH = '/api/v1/admin/student-profiles/stats';

/**
 * `YYYY-MM-DD` or an ISO date-time. A date-only `updated_to` covers that whole day (exclusive bound = next midnight UTC);
 * a date-time bound is used as given.
 */
function parseBound(name: string, raw: string | null, endOfDay: boolean): Date | undefined {
  if (raw === null || raw === '') return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const d = new Date(dateOnly ? `${raw}T00:00:00.000Z` : raw);
  if (Number.isNaN(d.getTime())) {
    throw new ProductError(422, 'VAL_INVALID_INPUT', `${name} must be YYYY-MM-DD or an ISO date-time`, false, { field: name });
  }
  if (dateOnly && endOfDay) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

/** Admin: stream consented profiles as CSV (UTF-8 BOM) or JSON; audits `student_profiles.exported` when the stream ends. */
export const handleAdminExport = withHandler(async (req) => {
  const admin = await requireAdmin(req);
  const url = new URL(req.url);
  const format = url.searchParams.get('format') ?? 'csv';
  if (format !== 'csv' && format !== 'json') {
    throw new ProductError(422, 'VAL_INVALID_INPUT', 'format must be csv or json', false, { field: 'format' });
  }
  const updatedFromRaw = url.searchParams.get('updated_from');
  const updatedToRaw = url.searchParams.get('updated_to');
  const updatedFrom = parseBound('updated_from', updatedFromRaw, false);
  const updatedTo = parseBound('updated_to', updatedToRaw, true);
  if (updatedFrom && updatedTo && updatedFrom >= updatedTo) {
    throw new ProductError(422, 'VAL_INVALID_INPUT', 'updated_from must be before updated_to', false, { field: 'updated_from' });
  }

  const db = getProductDatabase();
  const body = streamExport(db, {
    format: format as ExportFormat, updatedFrom, updatedTo,
    onFinish: async ({ count, completed }) => {
      try {
        await db.insert(auditEvents).values({
          id: randomUUID(), at: sql`clock_timestamp()`, actor: admin.sub, action: 'student_profiles.exported',
          target_kind: 'student_profiles', target_id: 'export', outcome: 'success',
          details: { format, updated_from: updatedFromRaw, updated_to: updatedToRaw, count, completed },
        });
      } catch (error) {
        console.error('[student-profile] export audit failed', error instanceof Error ? error.message : error);
      }
    },
  });
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="ho-so-hoc-sinh-${day}.${format}"`,
      'cache-control': 'no-store',
    },
  });
});

/** Admin: counters for the admin students page. */
export const handleAdminStats = withHandler(async (req, ctx) => {
  await requireAdmin(req);
  return success(await profileStats(getProductDatabase()), ctx);
});

// --- admin: partner deliveries (T060) ---------------------------------------------------------------

export const ADMIN_DELIVERIES_PATH = '/api/v1/admin/profile-deliveries';

/** Outbox list without payloads, newest first; `webhook_configured=false` tells the admin nothing leaves yet. */
export const handleAdminListDeliveries = withHandler(async (req, ctx) => {
  await requireAdmin(req);
  const url = new URL(req.url);
  const status = url.searchParams.get('status') || undefined;
  if (status !== undefined && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
    throw new ProductError(422, 'VAL_INVALID_INPUT', 'status must be pending, sent or failed', false, { field: 'status' });
  }
  const { items, next_cursor } = await listDeliveries(getProductDatabase(), {
    status: status as (typeof DELIVERY_STATUSES)[number] | undefined,
    cursor: url.searchParams.get('cursor') || undefined,
  });
  return success({ items, webhook_configured: webhookConfigured() }, ctx, 200, {
    meta: { pagination: { limit: 50, next_cursor, has_more: next_cursor !== null } },
  });
});

/** `{delivery_id}:retry` arrives as one path segment; anything else is a 404. */
function actionTarget(segment: string | undefined, action: string): string {
  const suffix = `:${action}`;
  if (!segment || !segment.endsWith(suffix) || segment.length === suffix.length) {
    throw new ProductError(404, 'RES_NOT_FOUND', 'Not found');
  }
  return segment.slice(0, -suffix.length);
}

export const handleAdminRetryDelivery = withHandler<{ delivery_id: string }>(async (req, ctx, route) => {
  const admin = await requireAdmin(req);
  const id = actionTarget(route.params.delivery_id, 'retry');
  const delivery = await retryDelivery(getProductDatabase(), id, admin.sub);
  kickDispatcher();
  return success(delivery, ctx);
});

// --- public: the student's own profile screen (T062) ---------------------------------------------------

export const ME_PROFILE_PATH = '/api/v1/me/student-profile';
export const ME_WITHDRAW_PATH = '/api/v1/me/consents:withdraw';

function requireOwner(req: Request): string {
  const owner = readOwner(req);
  if (!owner) throw new ProductError(401, 'AUTH_TOKEN_MISSING', 'Conversation owner cookie required');
  return owner;
}

const MAX_BODY_BYTES = 64 * 1024;
async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new ProductError(413, 'VAL_PAYLOAD_TOO_LARGE', 'Request body too large');
  try {
    return text === '' ? {} : JSON.parse(text);
  } catch {
    throw new ProductError(422, 'VAL_INVALID_REQUEST', 'Request body must be JSON');
  }
}

const idempotencyKey = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const patchBody = z.object({
  expected_profile_revision: revision.optional(),
  idempotency_key: idempotencyKey,
  set: z.record(fieldKey, z.unknown()).refine((v) => Object.keys(v).length <= 20, 'at most 20 fields').optional(),
  clear: z.array(fieldKey).max(20).optional(),
}).strict();
const confirmBody = z.object({
  values: z.record(fieldKey, z.unknown()).refine((v) => Object.keys(v).length <= 20, 'at most 20 fields').optional(),
  expected_profile_revision: revision.optional(),
}).strict();
const withdrawBody = z.object({ idempotency_key: idempotencyKey }).strict();

/** 404 when this owner has no profile and no contact (other owners' data is never reachable: all reads key on the cookie owner). */
export const handleReadMyProfile = withHandler(async (req, ctx) => {
  const owner = requireOwner(req);
  return success(await getMyProfile(getProductDatabase(), owner), ctx);
});

export const handlePatchMyProfile = withHandler(async (req, ctx) => {
  requireSameOrigin(req);
  const owner = requireOwner(req);
  const body = patchBody.parse(await readJson(req));
  const { idempotency_key, ...patch } = body;
  const result = await idempotent(
    getProductDatabase(), `profile_patch:${owner}`, idempotency_key, computeContentHash(patch), 200,
    (tx) => patchProfile(tx, owner, patch),
  );
  if (!result.replayed) kickDispatcher();
  return success(result.data, ctx, result.status);
});

export const handleConfirmMyProposal = withHandler<{ proposal_id: string }>(async (req, ctx, route) => {
  requireSameOrigin(req);
  const owner = requireOwner(req);
  const proposalId = actionTarget(route.params.proposal_id, 'confirm');
  const body = confirmBody.parse(await readJson(req));
  const db = getProductDatabase();
  const proposal = await getProposal(db, owner, proposalId);
  if (!proposal) throw new ProductError(404, 'RES_NOT_FOUND', 'Profile proposal not found');
  // A confirm that races a retry loses with 409 CONFLICT_STALE_PROFILE_PROPOSAL (already confirmed): no idempotency key needed.
  const result = await db.transaction((tx) => confirmProposal(
    tx, { ownerId: owner, conversationId: proposal.conversation_id, idempotencyKey: `confirm:${proposalId}` },
    { proposal_id: proposalId, ...body },
  ));
  kickDispatcher();
  return success({ fields_written: result.fields_written, profile_revision: result.profile_revision }, ctx);
});

export const handleWithdrawConsent = withHandler(async (req, ctx) => {
  requireSameOrigin(req);
  const owner = requireOwner(req);
  const { idempotency_key } = withdrawBody.parse(await readJson(req));
  const result = await idempotent(
    getProductDatabase(), `consent_withdraw:${owner}`, idempotency_key, computeContentHash({ action: 'withdraw' }), 200,
    (tx) => withdrawConsent(tx, owner),
  );
  if (!result.replayed) kickDispatcher();
  return success(result.data, ctx, result.status);
});

export function registerStudentProfileRoutes(app: Hono): void {
  app.get(CONSENT_POLICY_PATH, honoHandler(handleReadConsentPolicy));
  app.get(ADMIN_EXPORT_PATH, honoHandler(handleAdminExport));
  app.get(ADMIN_STATS_PATH, honoHandler(handleAdminStats));
  app.get(ADMIN_DELIVERIES_PATH, honoHandler(handleAdminListDeliveries));
  app.post(`${ADMIN_DELIVERIES_PATH}/:delivery_id`, honoHandler(handleAdminRetryDelivery));
  app.get(ME_PROFILE_PATH, honoHandler(handleReadMyProfile));
  app.patch(ME_PROFILE_PATH, honoHandler(handlePatchMyProfile));
  app.post(`${ME_PROFILE_PATH}/proposals/:proposal_id`, honoHandler(handleConfirmMyProposal));
  app.post(ME_WITHDRAW_PATH, honoHandler(handleWithdrawConsent));
}
