import { describe, expect, it } from 'vitest';
import { parseProfileWebhookEnv } from '@/config/env';
import {
  classifyStatus,
  COALESCE_WINDOW_MS,
  retryDelayMs,
  RETRY_SCHEDULE_MS,
  shouldCoalesce,
  signWebhook,
  webhookBody,
  webhookHeaders,
} from './outbox';

// T059 (unit): signature vector, retry schedule + jitter bounds, response classification, coalescing rule, env.

const SECRET = 'whsec_0123456789abcdef0123456789abcdef';
const TS = 1765267200;
const BODY = '{"event":"profile.updated","delivery_id":"dlv_test","occurred_at":"2026-12-09T08:00:00.000Z","data":{"a":1}}';

describe('signWebhook', () => {
  it('matches a fixed vector: v1= + hex HMAC-SHA256(secret, ts + "." + body)', () => {
    // printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex
    expect(signWebhook(SECRET, TS, BODY)).toBe('v1=0dc9e22d531618b323169ddc9dfe9b583fc821986100cb2ed0cebc17bc7e0d16');
  });

  it('changes when one byte of the body changes (scenario 4)', () => {
    expect(signWebhook(SECRET, TS, BODY.replace('"a":1', '"a":2'))).not.toBe(signWebhook(SECRET, TS, BODY));
    expect(signWebhook(SECRET, TS + 1, BODY)).not.toBe(signWebhook(SECRET, TS, BODY));
  });

  it('builds the envelope once and the headers from it', () => {
    const d = {
      delivery_id: 'dlv_test', kind: 'profile.updated' as const, created_at: new Date('2026-12-09T07:00:00Z'),
      payload: { a: 1, updated_at: '2026-12-09T08:00:00.000Z' },
    };
    const body = webhookBody(d);
    expect(JSON.parse(body)).toEqual({
      event: 'profile.updated', delivery_id: 'dlv_test', occurred_at: '2026-12-09T08:00:00.000Z', data: d.payload,
    });
    expect(webhookHeaders(d, 'k1', SECRET, TS, body)).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'idempotency-key': 'dlv_test',
      'x-sda-event': 'profile.updated',
      'x-sda-timestamp': String(TS),
      'x-sda-key-id': 'k1',
      'x-sda-signature': signWebhook(SECRET, TS, body),
    });
    const withdrawn = webhookBody({
      delivery_id: 'dlv_w', kind: 'consent.withdrawn', created_at: new Date(0),
      payload: { student_ref: 'stu_x', consent_id: 'cns_w', withdrawn_at: '2026-12-09T09:00:00.000Z' },
    });
    expect(JSON.parse(withdrawn).occurred_at).toBe('2026-12-09T09:00:00.000Z');
  });
});

describe('retryDelayMs', () => {
  it('follows 1m, 5m, 15m, 1h, 6h, 24h then gives up', () => {
    expect(RETRY_SCHEDULE_MS).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000, 86_400_000]);
    RETRY_SCHEDULE_MS.forEach((base, i) => expect(retryDelayMs(i + 1, () => 0.5)).toBe(base));
    expect(retryDelayMs(7, () => 0.5)).toBeNull();
    expect(retryDelayMs(0, () => 0.5)).toBeNull();
  });

  it('stays within +/-10% jitter', () => {
    RETRY_SCHEDULE_MS.forEach((base, i) => {
      expect(retryDelayMs(i + 1, () => 0)).toBe(Math.round(base * 0.9));
      expect(retryDelayMs(i + 1, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.1));
      for (let n = 0; n < 50; n++) {
        const d = retryDelayMs(i + 1)!;
        expect(d).toBeGreaterThanOrEqual(Math.round(base * 0.9));
        expect(d).toBeLessThanOrEqual(Math.round(base * 1.1));
      }
    });
  });
});

describe('classifyStatus', () => {
  it.each([[200, 'sent'], [201, 'sent'], [204, 'sent'], [299, 'sent']])('%i -> %s', (s, c) => expect(classifyStatus(s)).toBe(c));
  it.each([[400, 'failed'], [401, 'failed'], [403, 'failed'], [404, 'failed'], [410, 'failed'], [422, 'failed']])(
    '%i -> %s (permanent)', (s, c) => expect(classifyStatus(s)).toBe(c));
  it.each([[408, 'retry'], [429, 'retry'], [500, 'retry'], [502, 'retry'], [503, 'retry'], [504, 'retry'], [301, 'retry']])(
    '%i -> %s', (s, c) => expect(classifyStatus(s)).toBe(c));
});

describe('shouldCoalesce', () => {
  const now = new Date('2026-12-09T08:00:30Z');
  const row = (over: Partial<Parameters<typeof shouldCoalesce>[0] & object> = {}) => ({
    kind: 'profile.updated', status: 'pending', attempts: 0,
    created_at: new Date(now.getTime() - 5_000), next_attempt_at: new Date(now.getTime() - 5_000), ...over,
  });

  it('merges into an unsent, never-attempted profile.updated row younger than 10 s', () => {
    expect(shouldCoalesce(row(), now)).toBe(true);
    expect(shouldCoalesce(row({ created_at: new Date(now.getTime() - COALESCE_WINDOW_MS + 1) }), now)).toBe(true);
  });

  it('inserts a new row otherwise', () => {
    expect(shouldCoalesce(undefined, now)).toBe(false);
    expect(shouldCoalesce(row({ created_at: new Date(now.getTime() - COALESCE_WINDOW_MS) }), now)).toBe(false);
    expect(shouldCoalesce(row({ attempts: 1 }), now)).toBe(false);
    expect(shouldCoalesce(row({ status: 'sent' }), now)).toBe(false);
    expect(shouldCoalesce(row({ status: 'failed' }), now)).toBe(false);
    expect(shouldCoalesce(row({ kind: 'consent.withdrawn' }), now)).toBe(false);
    // Claimed by a dispatcher (lease pushed next_attempt_at forward): the request may already be on the wire.
    expect(shouldCoalesce(row({ next_attempt_at: new Date(now.getTime() + 60_000) }), now)).toBe(false);
  });
});

describe('parseProfileWebhookEnv', () => {
  const full = {
    PROFILE_WEBHOOK_ENABLED: 'true', PROFILE_WEBHOOK_URL: 'https://partner.example/hook',
    PROFILE_WEBHOOK_KEY_ID: 'k1', PROFILE_WEBHOOK_SECRET: SECRET, NODE_ENV: 'production',
  };

  it('is disabled unless PROFILE_WEBHOOK_ENABLED is exactly "true"', () => {
    expect(parseProfileWebhookEnv({})).toEqual({ enabled: false });
    expect(parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_ENABLED: 'false' })).toEqual({ enabled: false });
    expect(parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_ENABLED: '1' })).toEqual({ enabled: false });
  });

  it('enabled: requires url, key id and a >= 32 byte secret; https in production', () => {
    expect(parseProfileWebhookEnv(full)).toEqual({ enabled: true, url: full.PROFILE_WEBHOOK_URL, keyId: 'k1', secret: SECRET });
    expect(() => parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_SECRET: 'short' })).toThrow(/32 bytes/);
    expect(() => parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_URL: '' })).toThrow(/PROFILE_WEBHOOK_URL/);
    expect(() => parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_KEY_ID: undefined })).toThrow(/PROFILE_WEBHOOK_KEY_ID/);
    expect(() => parseProfileWebhookEnv({ ...full, PROFILE_WEBHOOK_URL: 'http://partner.example/hook' })).toThrow(/https/);
    expect(parseProfileWebhookEnv({ ...full, NODE_ENV: 'development', PROFILE_WEBHOOK_URL: 'http://127.0.0.1:9000/hook' }).enabled).toBe(true);
  });
});
