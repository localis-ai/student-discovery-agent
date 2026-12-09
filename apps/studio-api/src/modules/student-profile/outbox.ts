import { createHmac, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getProfileWebhookEnv, type ProfileWebhookEnv } from '@/config/env';
import { getProductDatabase, type ProductDatabase, type ProductExecutor } from '@/infrastructure/db/client';
import { buildExport, studentRef } from './export';
import { getProfileRevision, insertProfileAudit } from './student-profile.repository';

/**
 * Partner webhook outbox (US4, research R7, contracts/webhook.md).
 *
 * Writes: `enqueueProfileUpdate` / `enqueueConsentWithdrawn` run inside the caller's transaction, so a delivery
 * exists exactly when the triggering change commits (FR-034). A burst of changes to one profile within 10 s is
 * coalesced into the still-unsent `pending` row.
 *
 * Sends: `dispatch()` claims due rows with FOR UPDATE SKIP LOCKED in one short statement that also pushes
 * `next_attempt_at` forward by a lease, so a second instance (or a concurrent call) does not pick the same rows while
 * the request is in flight. The HTTP call runs outside any transaction; the outcome is then recorded only if the
 * row is still pending under that same lease.
 */

export const DELIVERY_KINDS = ['profile.updated', 'consent.withdrawn'] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];

export const COALESCE_WINDOW_MS = 10_000;
export const RETRY_SCHEDULE_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000, 86_400_000] as const;
export const RETRY_JITTER = 0.1;
export const CLAIM_LEASE_MS = 60_000;
export const SEND_TIMEOUT_MS = 10_000;
export const DISPATCH_BATCH_SIZE = 20;
/** Upper bound of batches per dispatch() call, so one call never runs unbounded. */
const MAX_BATCHES_PER_CALL = 50;

const newDeliveryId = () => `dlv_${randomUUID().replace(/-/g, '')}`;

// --- pure rules ----------------------------------------------------------------

export interface CoalesceCandidate {
  kind: string;
  status: string;
  attempts: number;
  created_at: Date;
  next_attempt_at: Date;
}

/**
 * Data-model "gộp" rule: an unsent `profile.updated` row of the same owner, never attempted, created less than 10 s
 * ago. A row whose `next_attempt_at` is in the future is claimed by a dispatcher (in flight), so it is left alone.
 */
export function shouldCoalesce(row: CoalesceCandidate | undefined, now: Date): boolean {
  if (!row) return false;
  return row.status === 'pending'
    && row.kind === 'profile.updated'
    && row.attempts === 0
    && now.getTime() - row.created_at.getTime() < COALESCE_WINDOW_MS
    && row.next_attempt_at.getTime() <= now.getTime();
}

/** `v1=` + hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`). */
export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export type Classification = 'sent' | 'failed' | 'retry';

/** 2xx sent; 4xx except 408/429 failed (permanent); anything else (incl. 3xx, 408, 429, 5xx) retried. */
export function classifyStatus(status: number): Classification {
  if (status >= 200 && status < 300) return 'sent';
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return 'failed';
  return 'retry';
}

/**
 * Delay before the next attempt after `attempts` failed attempts (1-based), with +/-10% jitter, or null when the
 * schedule (1m, 5m, 15m, 1h, 6h, 24h) is exhausted and the delivery must be marked failed.
 */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number | null {
  const base = RETRY_SCHEDULE_MS[attempts - 1];
  if (base === undefined) return null;
  return Math.round(base * (1 + (random() * 2 - 1) * RETRY_JITTER));
}

// --- enqueue (inside the caller's transaction) ----------------------------------------

const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const asJson = (v: unknown): Record<string, unknown> => (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>;

/**
 * Queues the owner's current `student_profile.export.v1`, built in this transaction. No effective consent (latest
 * record is not a grant, or no contact) -> nothing queued, returns null. Returns the delivery id (new or coalesced).
 * Callers hold the owner lock, so two writes of one owner never race here.
 */
export async function enqueueProfileUpdate(tx: ProductExecutor, ownerId: string): Promise<string | null> {
  const data = await buildExport(tx, ownerId);
  if (!data) return null;
  const result = await tx.execute(sql`
    select delivery_id, kind, status, attempts, created_at, next_attempt_at, clock_timestamp() as now
    from product.profile_deliveries
    where owner_id = ${ownerId} and kind = 'profile.updated' and status = 'pending' and attempts = 0
    order by created_at desc
    limit 1
    for update`);
  const raw = result.rows[0] as Record<string, unknown> | undefined;
  const candidate = raw && {
    kind: String(raw.kind), status: String(raw.status), attempts: Number(raw.attempts),
    created_at: asDate(raw.created_at), next_attempt_at: asDate(raw.next_attempt_at),
  };
  if (raw && shouldCoalesce(candidate, asDate(raw.now))) {
    const deliveryId = String(raw.delivery_id);
    await tx.execute(sql`
      update product.profile_deliveries
      set payload = ${JSON.stringify(data)}::jsonb, profile_revision = ${data.profile_revision}
      where delivery_id = ${deliveryId}`);
    return deliveryId;
  }
  const deliveryId = newDeliveryId();
  await tx.execute(sql`
    insert into product.profile_deliveries (delivery_id, owner_id, kind, profile_revision, payload)
    values (${deliveryId}, ${ownerId}, 'profile.updated', ${data.profile_revision}, ${JSON.stringify(data)}::jsonb)`);
  return deliveryId;
}

/**
 * Queues `consent.withdrawn` for the withdraw record `consentId` (US5 calls this in the withdraw transaction, after
 * inserting that record). Unsent `profile.updated` rows of the owner are cancelled (`failed`, `consent_withdrawn`)
 * so no profile data leaves after the withdrawal. An owner who never granted has nothing to retract -> null.
 */
export async function enqueueConsentWithdrawn(tx: ProductExecutor, ownerId: string, consentId: string): Promise<string | null> {
  const records = await tx.execute(sql`
    select
      (select created_at from product.consent_records
        where consent_id = ${consentId} and owner_id = ${ownerId} and kind = 'withdraw') as withdrawn_at,
      exists(select 1 from product.consent_records where owner_id = ${ownerId} and kind = 'grant') as had_grant`);
  const rec = records.rows[0] as { withdrawn_at: unknown; had_grant: boolean };
  if (rec.withdrawn_at === null || rec.withdrawn_at === undefined) {
    throw new Error('enqueueConsentWithdrawn: withdraw consent record not found for owner');
  }
  if (!rec.had_grant) return null;

  const cancelled = await tx.execute(sql`
    update product.profile_deliveries set status = 'failed', last_error = 'consent_withdrawn'
    where owner_id = ${ownerId} and kind = 'profile.updated' and status = 'pending'
    returning delivery_id, attempts, profile_revision`);
  for (const row of cancelled.rows as { delivery_id: string; attempts: number; profile_revision: number }[]) {
    await insertProfileAudit(tx, {
      actor: 'system', action: 'profile_delivery.failed', ownerId, outcome: 'rejected',
      details: { delivery_id: row.delivery_id, kind: 'profile.updated', attempts: row.attempts,
        profile_revision: row.profile_revision, last_error: 'consent_withdrawn' },
    });
  }

  const data = {
    student_ref: studentRef(ownerId),
    consent_id: consentId,
    withdrawn_at: asDate(rec.withdrawn_at).toISOString(),
  };
  const deliveryId = newDeliveryId();
  const revision = await getProfileRevision(tx, ownerId);
  await tx.execute(sql`
    insert into product.profile_deliveries (delivery_id, owner_id, kind, profile_revision, payload)
    values (${deliveryId}, ${ownerId}, 'consent.withdrawn', ${revision}, ${JSON.stringify(data)}::jsonb)`);
  return deliveryId;
}

// --- dispatch --------------------------------------------------------------------

export interface ClaimedDelivery {
  delivery_id: string;
  owner_id: string;
  kind: DeliveryKind;
  profile_revision: number;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
}

/** The exact bytes sent (and signed): `{event, delivery_id, occurred_at, data}`; stable across retries. */
export function webhookBody(d: Pick<ClaimedDelivery, 'delivery_id' | 'kind' | 'payload' | 'created_at'>): string {
  const at = d.kind === 'profile.updated' ? d.payload.updated_at : d.payload.withdrawn_at;
  const occurred_at = typeof at === 'string' ? at : d.created_at.toISOString();
  return JSON.stringify({ event: d.kind, delivery_id: d.delivery_id, occurred_at, data: d.payload });
}

export function webhookHeaders(d: Pick<ClaimedDelivery, 'delivery_id' | 'kind'>, keyId: string, secret: string, timestamp: number, body: string) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'idempotency-key': d.delivery_id,
    'x-sda-event': d.kind,
    'x-sda-timestamp': String(timestamp),
    'x-sda-key-id': keyId,
    'x-sda-signature': signWebhook(secret, timestamp, body),
  };
}

export interface DispatchDeps {
  db?: ProductDatabase;
  /** Defaults to the env; disabled -> dispatch() sends nothing. */
  config?: ProfileWebhookEnv;
  fetch?: typeof fetch;
  /** Clock for claiming, lease and retry scheduling (tests drive time with it) and the signature timestamp. */
  now?: () => Date;
  random?: () => number;
  batchSize?: number;
  timeoutMs?: number;
}

export interface DispatchResult { claimed: number; sent: number; failed: number; retried: number; lost: number }

type Outcome = { kind: Classification; error: string | null; status: number | null };

async function claimBatch(db: ProductDatabase, now: Date, leaseUntil: Date, limit: number): Promise<ClaimedDelivery[]> {
  const result = await db.execute(sql`
    with due as (
      select delivery_id from product.profile_deliveries
      where status = 'pending' and next_attempt_at <= ${now.toISOString()}::timestamptz
      order by next_attempt_at, created_at
      limit ${limit}
      for update skip locked
    )
    update product.profile_deliveries d
    set next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
    from due
    where d.delivery_id = due.delivery_id
    returning d.delivery_id, d.owner_id, d.kind, d.profile_revision, d.payload, d.attempts, d.created_at`);
  return (result.rows as Record<string, unknown>[]).map((r) => ({
    delivery_id: String(r.delivery_id), owner_id: String(r.owner_id), kind: r.kind as DeliveryKind,
    profile_revision: Number(r.profile_revision), payload: asJson(r.payload), attempts: Number(r.attempts),
    created_at: asDate(r.created_at),
  }));
}

async function send(
  d: ClaimedDelivery, config: Extract<ProfileWebhookEnv, { enabled: true }>, doFetch: typeof fetch, now: Date, timeoutMs: number,
): Promise<Outcome> {
  const body = webhookBody(d);
  const timestamp = Math.floor(now.getTime() / 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(config.url, {
      method: 'POST', body, redirect: 'manual', signal: controller.signal,
      headers: webhookHeaders(d, config.keyId, config.secret, timestamp, body),
    });
    // The partner's body is never read or stored (it may echo data); release the socket.
    await res.body?.cancel().catch(() => undefined);
    const kind = classifyStatus(res.status);
    return { kind, status: res.status, error: kind === 'sent' ? null : `http_${res.status}` };
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
    return { kind: 'retry', status: null, error: aborted ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

/** Records one outcome under the claim's lease; false when the row changed meanwhile (cancelled, re-claimed). */
async function recordOutcome(
  db: ProductDatabase, d: ClaimedDelivery, leaseUntil: Date, outcome: Outcome, now: Date, random: () => number,
): Promise<Classification | null> {
  const attempts = d.attempts + 1;
  let final: Classification = outcome.kind;
  let nextAt: Date | null = null;
  if (final === 'retry') {
    const delay = retryDelayMs(attempts, random);
    if (delay === null) final = 'failed';
    else nextAt = new Date(now.getTime() + delay);
  }
  return db.transaction(async (tx) => {
    const guard = sql`delivery_id = ${d.delivery_id} and status = 'pending'
      and next_attempt_at = ${leaseUntil.toISOString()}::timestamptz`;
    const nowIso = now.toISOString();
    const updated = final === 'sent'
      ? await tx.execute(sql`update product.profile_deliveries
          set status = 'sent', attempts = ${attempts}, sent_at = ${nowIso}::timestamptz, last_error = null
          where ${guard} returning delivery_id`)
      : final === 'failed'
        ? await tx.execute(sql`update product.profile_deliveries
            set status = 'failed', attempts = ${attempts}, last_error = ${outcome.error}
            where ${guard} returning delivery_id`)
        : await tx.execute(sql`update product.profile_deliveries
            set attempts = ${attempts}, last_error = ${outcome.error}, next_attempt_at = ${nextAt!.toISOString()}::timestamptz
            where ${guard} returning delivery_id`);
    if (updated.rows.length === 0) return null;
    if (final !== 'retry') {
      await insertProfileAudit(tx, {
        actor: 'system', action: final === 'sent' ? 'profile_delivery.sent' : 'profile_delivery.failed', ownerId: d.owner_id,
        outcome: final === 'sent' ? 'success' : 'rejected',
        details: {
          delivery_id: d.delivery_id, kind: d.kind, attempts, profile_revision: d.profile_revision,
          http_status: outcome.status, ...(final === 'failed' ? { last_error: outcome.error } : {}),
        },
      });
    }
    return final;
  });
}

/**
 * Sends every due pending delivery once (batches of 20 until fewer are due). Safe to call concurrently and from
 * several instances. Disabled webhook -> returns without touching the table.
 */
export async function dispatch(deps: DispatchDeps = {}): Promise<DispatchResult> {
  const result: DispatchResult = { claimed: 0, sent: 0, failed: 0, retried: 0, lost: 0 };
  const config = deps.config ?? getProfileWebhookEnv();
  if (!config.enabled) return result;
  const db = deps.db ?? getProductDatabase();
  const clock = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const doFetch = deps.fetch ?? fetch;
  const batchSize = deps.batchSize ?? DISPATCH_BATCH_SIZE;
  const timeoutMs = deps.timeoutMs ?? SEND_TIMEOUT_MS;

  for (let round = 0; round < MAX_BATCHES_PER_CALL; round++) {
    const claimedAt = clock();
    const leaseUntil = new Date(claimedAt.getTime() + CLAIM_LEASE_MS);
    const batch = await claimBatch(db, claimedAt, leaseUntil, batchSize);
    result.claimed += batch.length;
    // One batch is sent in parallel so it finishes within one send timeout, well inside the lease.
    const outcomes = await Promise.all(batch.map(async (d) => {
      const outcome = await send(d, config, doFetch, clock(), timeoutMs);
      return recordOutcome(db, d, leaseUntil, outcome, clock(), random);
    }));
    for (const o of outcomes) {
      if (o === 'sent') result.sent++;
      else if (o === 'failed') result.failed++;
      else if (o === 'retry') result.retried++;
      else result.lost++;
    }
    if (batch.length < batchSize) break;
  }
  return result;
}
