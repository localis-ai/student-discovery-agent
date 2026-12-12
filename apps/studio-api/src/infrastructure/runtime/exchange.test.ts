import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { exchangeWithRuntime } from '@/infrastructure/runtime/exchange';

const ctx = { requestId: 'req-1', traceId: 'trace-1' };
const schema = z.object({ id: z.string() });
const request = {
  method: 'POST' as const, target: '/api/v1/internal/x', purpose: 'agent.validate', body: '{}', timeoutMs: 1000, ctx, schema,
};

beforeEach(() => {
  vi.stubEnv('RUNTIME_INTERNAL_URL', 'http://runtime.test');
  vi.stubEnv('STUDIO_RUNTIME_SIGNING_KEY', Buffer.alloc(32, 9).toString('base64'));
  vi.stubEnv('STUDIO_RUNTIME_SIGNING_KID', 'studio');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));

describe('exchangeWithRuntime', () => {
  it('returns the parsed data of a success envelope', async () => {
    answer(200, { success: true, data: { id: 'a', extra: 1 } });
    expect(await exchangeWithRuntime(request)).toEqual({ type: 'data', data: { id: 'a' }, status: 200 });
  });

  it('counts only okStatus as success when the caller names one', async () => {
    answer(202, { success: true, data: { id: 'a' } });
    expect(await exchangeWithRuntime({ ...request, okStatus: 202 })).toMatchObject({ type: 'data', status: 202 });
    answer(200, { success: true, data: { id: 'a' } });
    expect(await exchangeWithRuntime({ ...request, okStatus: 202 })).toMatchObject({ type: 'refused', reason: 'http_error' });
  });

  it.each([
    ['not configured', () => vi.stubEnv('STUDIO_RUNTIME_SIGNING_KEY', 'short'), 'not_configured', 'NotConfigured'],
    ['a timeout', () => vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('slow', 'TimeoutError'))), 'timeout', 'TimeoutError'],
    ['a network failure', () => vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed'))), 'dependency_down', 'TypeError'],
  ])('reports %s as unreachable, with the cause name', async (_label, arrange, kind, causeName) => {
    arrange();
    expect(await exchangeWithRuntime(request)).toEqual({ type: 'unreachable', kind, causeName });
  });

  it.each([
    [401, 'misconfigured'], [403, 'misconfigured'], [409, 'rejected'], [422, 'rejected'], [500, 'unavailable'],
  ])('refuses an HTTP %i with the verdict %s and what the runtime said', async (status, verdict) => {
    const issues = [{ path: 'a', code: 'x', message: 'm' }];
    answer(status, { success: false, error: { code: 'SOME_CODE', message: 'why', details: { issues } } });
    expect(await exchangeWithRuntime(request)).toMatchObject({
      type: 'refused', reason: 'http_error', status, verdict, runtimeCode: 'SOME_CODE', issues,
      envelope: { success: false, error: { code: 'SOME_CODE', message: 'why' } },
    });
  });

  it('refuses a body that is not the runtime envelope, with no code and a null envelope', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>proxy</html>', { status: 400 })));
    expect(await exchangeWithRuntime(request)).toMatchObject({
      type: 'refused', reason: 'http_error', envelope: null, runtimeCode: null, issues: [], verdict: 'rejected',
    });
  });

  it('refuses a 2xx that is not a success envelope as bad_envelope', async () => {
    answer(200, { success: false });
    expect(await exchangeWithRuntime(request)).toMatchObject({ type: 'refused', reason: 'bad_envelope', status: 200, verdict: 'unavailable' });
  });

  it('refuses a success envelope whose data breaks the schema as bad_payload, keeping the schema issues', async () => {
    answer(200, { success: true, data: { id: 7 } });
    const reply = await exchangeWithRuntime(request);
    expect(reply).toMatchObject({ type: 'refused', reason: 'bad_payload', status: 200 });
    expect(reply.type === 'refused' && reply.payloadIssues.map(issue => issue.path.join('.'))).toEqual(['id']);
  });
});
