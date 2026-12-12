import type { z } from 'zod';
import {
  callRuntimeAsStudio, classifyRuntimeStatus, readEnvelope, RuntimeCallError, runtimeIssues,
  type RuntimeEnvelope, type RuntimeFailureKind, type RuntimeIssue, type RuntimeRequest,
} from '@/infrastructure/runtime/internal-runtime';

/**
 * One studio -> runtime JSON call, answered as one of three things the caller can switch on:
 * the parsed data, "no response arrived", or "a response arrived but it is not a usable answer".
 *
 * This module does the transport, the envelope read, the schema parse and the status verdict, once. It never
 * throws for a runtime outcome, logs nothing and picks no message: what a refusal means to the student or the admin
 * (the ProductError, its retryability, the log line) stays with the module that asked.
 */
export interface ExchangeRequest<T> extends RuntimeRequest {
  purpose: string;
  schema: z.ZodType<T>;
  /** The one status that means success; by default any 2xx does. */
  okStatus?: number;
}

export type RefusalReason =
  | 'http_error' // not a success status
  | 'bad_envelope' // a success status, but not a success envelope
  | 'bad_payload'; // a success envelope whose data breaks the schema

export type RuntimeReply<T> =
  | { type: 'data'; data: T; status: number }
  | { type: 'unreachable'; kind: RuntimeFailureKind; causeName: string }
  | {
    type: 'refused';
    reason: RefusalReason;
    status: number;
    /** 401/403 'misconfigured' (studio's key or purpose), other 4xx 'rejected', anything else 'unavailable'. */
    verdict: ReturnType<typeof classifyRuntimeStatus>;
    /** null when the body is not the runtime's JSON envelope. */
    envelope: RuntimeEnvelope | null;
    runtimeCode: string | null;
    issues: RuntimeIssue[];
    /** Schema issues of a 'bad_payload'; empty otherwise. */
    payloadIssues: z.ZodIssue[];
  };

export async function exchangeWithRuntime<T>(request: ExchangeRequest<T>): Promise<RuntimeReply<T>> {
  const { schema, okStatus, ...call } = request;
  let response: Response;
  try {
    response = await callRuntimeAsStudio(call);
  } catch (error) {
    if (!(error instanceof RuntimeCallError)) throw error;
    return { type: 'unreachable', kind: error.kind, causeName: error.causeName };
  }

  const envelope = await readEnvelope(response);
  const succeeded = okStatus === undefined ? response.ok : response.status === okStatus;
  let reason: RefusalReason = 'http_error';
  let payloadIssues: z.ZodIssue[] = [];
  if (succeeded) {
    if (envelope?.success) {
      const parsed = schema.safeParse(envelope.data);
      if (parsed.success) return { type: 'data', data: parsed.data, status: response.status };
      reason = 'bad_payload';
      payloadIssues = parsed.error.issues;
    } else {
      reason = 'bad_envelope';
    }
  }
  return {
    type: 'refused', reason, status: response.status, verdict: classifyRuntimeStatus(response.status), envelope,
    runtimeCode: envelope?.error?.code ?? null, issues: runtimeIssues(envelope), payloadIssues,
  };
}
