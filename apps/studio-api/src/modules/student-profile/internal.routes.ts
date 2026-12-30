import type { Hono } from 'hono';
import { z } from 'zod';
import { ProductError } from '@/http/errors';
import { honoHandler, withHandler } from '@/http/handler';
import { success } from '@/http/response';
import type { RequestContext } from '@/http/types';
import { getProductDatabase, type ProductExecutor } from '@/infrastructure/db/client';
import { verifyStudentProfileRequest } from '@/modules/agent/delivery-auth';
import {
  createProposal,
} from './proposals';
import { recordCareerGroups, recordDisplayName, recordOccupations, recordPersonality, type RuntimeCaller } from './runtime-projections';
import { claimInvitation } from './contact.service';
import { buildSnapshot } from './snapshot';
import { kickDispatcher } from './outbox-runner';

/**
 * Runtime -> Product student profile API (research R2). Every route verifies a runtime token with
 * purpose=student_profile; the owner and conversation come only from that signed token, never from the body.
 *
 * The runtime can never write an arbitrary profile field: it only proposes (POST /proposals, the student
 * confirms in chat) or projects the three results it owns (display-name, career-groups, personality), each
 * bound to one fixed field. There is no generic field-write route, so no AUTHZ_FORBIDDEN path is needed.
 */
export const INTERNAL_STUDENT_PROFILE_PATH = '/api/v1/internal/student-profile';
export const INTERNAL_CLAIM_INVITATION_PATH = '/api/v1/internal/contact-invitations:claim';

/** Bodies here are a few hundred bytes; anything larger is not a runtime call. */
const MAX_BODY_BYTES = 16_384;

const snapshotQuery = z.object({ step: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional() }).strict();

const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const opaqueId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

const proposalsBody = z.object({
  // The runtime sends null when it only asks for a form, and may send "" on the legacy accept path.
  response_id: z.union([opaqueId, z.literal('')]).nullable().optional(),
  target_step: z.enum(['career_explore', 'university_match', 'report', 'handoff', 'enrichment']).nullable().optional(),
  // Up to 10 so ">2 fields" reaches the service and gets the domain error (VAL_INVALID_PROFILE_VALUE too_many_fields).
  fields: z.array(z.object({
    field_key: fieldKey,
    value: z.unknown().optional(),
    attributes: z.record(z.string(), z.unknown()).nullable().optional(),
    evidence_text: z.string().max(500).optional(),
  }).strict()).min(1).max(10),
}).strict();

const displayNameBody = z.object({ display_name: z.string().min(1).max(200) }).strict();

const careerGroupsBody = z.object({
  major_ids: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
}).strict();

const occupationsBody = z.object({
  occupation_ids: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
}).strict();

const personalityBody = z.object({
  result_id: opaqueId,
  result_revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  status: z.enum(['valid', 'invalidated']),
  house_id: z.string().min(1).max(128).optional(),
  house_name: z.string().min(1).max(200).optional(),
  strengths: z.array(z.union([z.string().max(200), z.record(z.string(), z.unknown())])).max(20).optional(),
  // When the attempt finished; orders results so a late event for an older result never wins (FR-PRF-07).
  completed_at: z.string().datetime({ offset: true }).optional(),
}).strict();

// Any well-formed trigger reaches the service: an unknown one is a refusal (reason invalid_trigger), not a 422.
const claimBody = z.object({
  turn_index: z.number().int().min(0).max(1_000_000),
  trigger: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
}).strict();

const queryOf = (req: Request) => Object.fromEntries(new URL(req.url).searchParams);

const badRequest = (issues: z.ZodIssue[]) => new ProductError(422, 'VAL_INVALID_REQUEST', 'Invalid student profile request', false, {
  kind: 'validation',
  issues: issues.map((i) => ({ path: i.path.join('.'), code: i.code, message: i.message, rule_id: null })),
});

/** Raw body (signed by the runtime), then the verified caller, then the parsed body. */
async function readCall<T>(req: Request, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<{ caller: RuntimeCaller; body: T }> {
  const raw = await req.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) throw new ProductError(413, 'VAL_PAYLOAD_TOO_LARGE', 'Request body too large');
  const caller = await verifyStudentProfileRequest(req, raw);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ProductError(422, 'VAL_INVALID_REQUEST', 'Request body is not JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw badRequest(parsed.error.issues);
  return { caller, body: parsed.data };
}

/** Each write runs in its own transaction; the service calls onProfileChanged inside it, the dispatcher is kicked after commit. */
function writeRoute<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  write: (tx: ProductExecutor, caller: RuntimeCaller, body: T) => Promise<unknown>,
) {
  return withHandler(async (req: Request, ctx: RequestContext) => {
    const { caller, body } = await readCall(req, schema);
    const data = await getProductDatabase().transaction((tx) => write(tx, caller, body));
    // Committed: a profile write may have queued a partner delivery.
    kickDispatcher();
    return success(data, ctx);
  });
}

export const handleReadSnapshot = withHandler(async (req, ctx) => {
  const caller = await verifyStudentProfileRequest(req, '');
  const parsed = snapshotQuery.safeParse(queryOf(req));
  if (!parsed.success) throw new ProductError(422, 'VAL_INVALID_REQUEST', 'Unsupported student profile query');
  const data = await buildSnapshot(getProductDatabase(), caller.ownerId, caller.conversationId, parsed.data.step);
  return success(data, ctx);
});

export const handleCreateProposal = writeRoute(proposalsBody, (tx, caller, body) => createProposal(tx, {
  ownerId: caller.ownerId,
  conversationId: caller.conversationId,
  responseId: body.response_id ?? null,
  targetStep: body.target_step ?? null,
  fields: body.fields.map((f) => ({ ...f, attributes: f.attributes ?? undefined })),
}));

export const handleRecordDisplayName = writeRoute(displayNameBody, (tx, caller, body) =>
  recordDisplayName(tx, caller, body.display_name));

export const handleRecordCareerGroups = writeRoute(careerGroupsBody, (tx, caller, body) =>
  recordCareerGroups(tx, caller, body.major_ids));

export const handleRecordOccupations = writeRoute(occupationsBody, (tx, caller, body) =>
  recordOccupations(tx, caller, body.occupation_ids));

export const handleRecordPersonality = writeRoute(personalityBody, (tx, caller, body) =>
  recordPersonality(tx, caller, body));

export const handleClaimInvitation = writeRoute(claimBody, (tx, caller, body) =>
  claimInvitation(tx, caller.ownerId, caller.conversationId, body.turn_index, body.trigger));

/** All internal student-profile routes. */
export function registerStudentProfileInternalRoutes(app: Hono): void {
  app.get(INTERNAL_STUDENT_PROFILE_PATH, honoHandler(handleReadSnapshot));
  app.post(`${INTERNAL_STUDENT_PROFILE_PATH}/proposals`, honoHandler(handleCreateProposal));
  app.put(`${INTERNAL_STUDENT_PROFILE_PATH}/display-name`, honoHandler(handleRecordDisplayName));
  app.put(`${INTERNAL_STUDENT_PROFILE_PATH}/career-groups`, honoHandler(handleRecordCareerGroups));
  app.put(`${INTERNAL_STUDENT_PROFILE_PATH}/career-occupations`, honoHandler(handleRecordOccupations));
  app.put(`${INTERNAL_STUDENT_PROFILE_PATH}/personality`, honoHandler(handleRecordPersonality));
  app.post(INTERNAL_CLAIM_INVITATION_PATH, honoHandler(handleClaimInvitation));
}
