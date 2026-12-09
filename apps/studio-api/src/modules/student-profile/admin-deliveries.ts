import { sql } from 'drizzle-orm';
import { ProductError } from '@/http/errors';
import type { ProductDatabase, ProductExecutor } from '@/infrastructure/db/client';
import { buildExport, studentRef } from './export';
import { latestConsent } from './contact.repository';
import { insertProfileAudit, lockOwnerProfile } from './student-profile.repository';

/** Admin view of the partner webhook outbox (T060, US4). Payloads are never returned: they hold the phone number. */

export const DELIVERY_STATUSES = ['pending', 'sent', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export const DELIVERY_PAGE_SIZE = 50;

export interface DeliveryView {
  delivery_id: string;
  kind: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
  profile_revision: number;
  student_ref: string;
}

interface Cursor { t: string; id: string }

const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof c.t === 'string' && typeof c.id === 'string' && !Number.isNaN(Date.parse(c.t))) return { t: c.t, id: c.id };
  } catch { /* fall through */ }
  throw new ProductError(422, 'VAL_INVALID_INPUT', 'cursor is invalid', false, { field: 'cursor' });
}

const iso = (v: unknown): string => new Date(v as string | Date).toISOString();

/** Newest first, keyset-paged on (created_at, delivery_id). `created_at_raw` keeps Postgres microseconds for the cursor. */
export async function listDeliveries(
  db: ProductExecutor, opts: { status?: DeliveryStatus; cursor?: string },
): Promise<{ items: DeliveryView[]; next_cursor: string | null }> {
  const status = opts.status ? sql`and status = ${opts.status}` : sql``;
  const after = opts.cursor
    ? (() => { const c = decodeCursor(opts.cursor!); return sql`and (created_at, delivery_id) < (${c.t}::timestamptz, ${c.id})`; })()
    : sql``;
  const result = await db.execute(sql`
    select delivery_id, owner_id, kind, status, attempts, next_attempt_at, last_error, created_at,
           created_at::text as created_at_raw, sent_at, profile_revision
    from product.profile_deliveries
    where true ${status} ${after}
    order by created_at desc, delivery_id desc
    limit ${DELIVERY_PAGE_SIZE + 1}`);
  const rows = result.rows as Record<string, unknown>[];
  const page = rows.slice(0, DELIVERY_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      delivery_id: String(r.delivery_id),
      kind: String(r.kind),
      status: r.status as DeliveryStatus,
      attempts: Number(r.attempts),
      next_attempt_at: iso(r.next_attempt_at),
      last_error: r.last_error === null ? null : String(r.last_error),
      created_at: iso(r.created_at),
      sent_at: r.sent_at === null ? null : iso(r.sent_at),
      profile_revision: Number(r.profile_revision),
      student_ref: studentRef(String(r.owner_id)),
    })),
    next_cursor: rows.length > DELIVERY_PAGE_SIZE && last ? encodeCursor({ t: String(last.created_at_raw), id: String(last.delivery_id) }) : null,
  };
}

const refuse = (message: string, reason: string) =>
  new ProductError(409, 'CONFLICT_INVALID_STATE', message, false, { reason });

/**
 * `failed -> pending`, due now, attempts reset to 0 so the 1m/5m/15m/1h/6h/24h schedule starts over (kept at the old
 * count it would run out at once and fail again). Refused (409):
 * - not `failed`;
 * - `last_error = consent_withdrawn`: the student withdrew, so that profile must never be sent;
 * - `profile.updated` whose owner's latest consent is not a grant (no consent, or withdrawn since);
 * - `consent.withdrawn` whose owner granted again since (the retraction is outdated).
 * A requeued `profile.updated` is rebuilt from the current profile so the partner never gets a stale snapshot.
 * Audits `profile_delivery.requeued`; the caller kicks the dispatcher after commit.
 */
export async function retryDelivery(db: ProductDatabase, deliveryId: string, actor: string): Promise<DeliveryView> {
  return db.transaction(async (tx) => {
    const found = await tx.execute(sql`select owner_id from product.profile_deliveries where delivery_id = ${deliveryId}`);
    const ownerId = (found.rows[0] as { owner_id: string } | undefined)?.owner_id;
    if (ownerId === undefined) throw new ProductError(404, 'RES_NOT_FOUND', 'Delivery not found');
    await lockOwnerProfile(tx, ownerId);
    const locked = await tx.execute(sql`
      select kind, status, last_error from product.profile_deliveries where delivery_id = ${deliveryId} for update`);
    const row = locked.rows[0] as { kind: string; status: string; last_error: string | null };
    if (row.status !== 'failed') throw refuse('Chỉ gửi lại được những bản gửi đã thất bại.', 'not_failed');
    if (row.last_error === 'consent_withdrawn') {
      throw refuse('Học sinh đã rút đồng ý nên không gửi lại hồ sơ này được.', 'consent_withdrawn');
    }
    const consent = await latestConsent(tx, ownerId);
    const granted = consent?.kind === 'grant';
    if (row.kind === 'profile.updated' && !granted) {
      throw refuse('Học sinh hiện không còn đồng ý chia sẻ nên không gửi lại hồ sơ này được.', 'no_active_consent');
    }
    if (row.kind === 'consent.withdrawn' && granted) {
      throw refuse('Học sinh đã đồng ý lại sau khi rút nên không cần gửi thông báo rút đồng ý nữa.', 'consent_regranted');
    }
    if (row.kind === 'profile.updated') {
      const data = await buildExport(tx, ownerId);
      if (!data) throw refuse('Học sinh hiện không còn đồng ý chia sẻ nên không gửi lại hồ sơ này được.', 'no_active_consent');
      await tx.execute(sql`update product.profile_deliveries
        set payload = ${JSON.stringify(data)}::jsonb, profile_revision = ${data.profile_revision}
        where delivery_id = ${deliveryId}`);
    }
    const updated = await tx.execute(sql`
      update product.profile_deliveries
      set status = 'pending', attempts = 0, next_attempt_at = now(), last_error = null
      where delivery_id = ${deliveryId}
      returning delivery_id, owner_id, kind, status, attempts, next_attempt_at, last_error, created_at, sent_at, profile_revision`);
    const r = updated.rows[0] as Record<string, unknown>;
    await insertProfileAudit(tx, {
      actor, action: 'profile_delivery.requeued', ownerId,
      details: { delivery_id: deliveryId, kind: row.kind, previous_error: row.last_error },
    });
    return {
      delivery_id: deliveryId, kind: String(r.kind), status: 'pending', attempts: 0, next_attempt_at: iso(r.next_attempt_at),
      last_error: null, created_at: iso(r.created_at), sent_at: r.sent_at === null ? null : iso(r.sent_at),
      profile_revision: Number(r.profile_revision), student_ref: studentRef(ownerId),
    };
  });
}
