import { describe, expect, it } from 'vitest';
import { readStrictJsonBody } from '@/http/json-body';
import { DEBUG_BODY } from '@/modules/agent/debug-runs';
import { BODY } from '@/modules/agent/agent.routes';

const request = (bytes: number) => {
  const body = JSON.stringify({ content: { pad: 'x'.repeat(bytes) } });
  return new Request('http://localhost/api/v1/admin/agent/draft', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body,
  });
};

describe('agent body limits', () => {
  it('accepts a 200 KiB draft and rejects a 300 KiB one with 413', async () => {
    await expect(readStrictJsonBody(request(200 * 1024), BODY)).resolves.toBeDefined();
    await expect(readStrictJsonBody(request(300 * 1024), BODY)).rejects.toMatchObject({ status: 413, code: 'VAL_PAYLOAD_TOO_LARGE' });
  });

  it('accepts a 280 KiB debug run and rejects a 300 KiB one with 413', async () => {
    await expect(readStrictJsonBody(request(280 * 1024), DEBUG_BODY)).resolves.toBeDefined();
    await expect(readStrictJsonBody(request(300 * 1024), DEBUG_BODY)).rejects.toMatchObject({ status: 413, code: 'VAL_PAYLOAD_TOO_LARGE' });
  });
});
