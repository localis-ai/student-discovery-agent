import { z } from 'zod';
import { ProductError } from '@/http/errors';
import { exchangeWithRuntime, type RuntimeReply } from '@/infrastructure/runtime/exchange';

export const RETRIEVAL_TARGET = '/api/v1/internal/knowledge/retrieval';
const TIMEOUT_MS = 3000;

export interface RetrievalPayload {
  knowledge_id: string;
  query: string;
  retrieval_setting: { top_k?: number; score_threshold?: number; semantic_weight?: number; max_chunks_per_doc?: number };
  metadata_condition?: unknown;
}

const unavailable = (kind: string, message = 'Knowledge search is unavailable') =>
  new ProductError(503, 'SYS_UNAVAILABLE', message, kind === 'dependency_down' || kind === 'runtime_starting', { kind });
const INDEX_UNAVAILABLE = 'Knowledge indexing is unavailable';

const retrievalDataSchema = z.object({ records: z.array(z.unknown()), degraded: z.boolean().optional() });
const indexRunDataSchema = z.object({ status: z.enum(['started', 'already_running']) });

/** The reply, or the module's 503 when nothing came back. */
async function call<T>(
  target: string, purpose: string, body: string, ctx: { requestId: string; traceId: string }, schema: z.ZodType<T>,
  unreachable: (kind: string) => ProductError, okStatus?: number,
): Promise<Exclude<RuntimeReply<T>, { type: 'unreachable' }>> {
  const reply = await exchangeWithRuntime({ method: 'POST', target, purpose, body, timeoutMs: TIMEOUT_MS, ctx, schema, okStatus });
  if (reply.type === 'unreachable') throw unreachable(reply.kind);
  return reply;
}

export async function retrieveKnowledge(
  payload: RetrievalPayload,
  ctx: { requestId: string; traceId: string },
): Promise<{ records: unknown[]; degraded: boolean }> {
  const reply = await call(RETRIEVAL_TARGET, 'knowledge.retrieval', JSON.stringify(payload), ctx, retrievalDataSchema,
    kind => unavailable(kind === 'not_configured' ? 'not_configured' : 'dependency_down'));
  if (reply.type === 'data') return { records: reply.data.records, degraded: reply.data.degraded === true };
  if (reply.status === 404) throw new ProductError(404, 'RES_NOT_FOUND', 'Knowledge base not found');
  if (reply.status === 422) {
    throw new ProductError(422, 'VAL_INVALID_INPUT', 'Invalid search request', false, { kind: 'validation', issues: reply.issues });
  }
  console.error('[knowledge] retrieval failed', {
    status: reply.status,
    runtimeCode: reply.runtimeCode,
    issues: reply.issues,
    kind: reply.envelope === null ? 'malformed_body' : 'runtime_error',
    requestId: ctx.requestId,
  });
  throw unavailable('dependency_down');
}

export const INDEX_RUNS_TARGET = '/api/v1/internal/knowledge/index-runs';
export type IndexRunStatus = 'started' | 'already_running';

/** Asks the runtime to drain pending revisions. Throws a 503 ProductError when the runtime cannot take the request. */
export async function requestIndexRun(ctx: { requestId: string; traceId: string }): Promise<{ status: IndexRunStatus }> {
  // A sleeping free-tier runtime boots for longer than the kick waits; it drains the queue itself on startup.
  const reply = await call(INDEX_RUNS_TARGET, 'knowledge.index', '{}', ctx, indexRunDataSchema,
    kind => unavailable(kind === 'timeout' ? 'runtime_starting' : kind, INDEX_UNAVAILABLE), 202);
  if (reply.type === 'data') return { status: reply.data.status };
  console.error('[knowledge] index run request failed', {
    status: reply.status,
    runtimeCode: reply.runtimeCode,
    kind: reply.envelope === null ? 'malformed_body' : 'runtime_error',
    requestId: ctx.requestId,
  });
  throw unavailable(reply.status === 503 ? 'not_configured' : 'dependency_down', INDEX_UNAVAILABLE);
}
