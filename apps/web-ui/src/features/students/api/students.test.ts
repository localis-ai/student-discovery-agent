import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportPath, filenameFromDisposition, studentsApi } from './students';

afterEach(() => vi.unstubAllGlobals());

describe('filenameFromDisposition', () => {
  it('reads the quoted and the RFC 5987 forms', () => {
    expect(filenameFromDisposition('attachment; filename="ho-so-hoc-sinh-20261209.csv"')).toBe('ho-so-hoc-sinh-20261209.csv');
    expect(filenameFromDisposition("attachment; filename*=UTF-8''h%E1%BB%93-s%C6%A1.csv")).toBe('hồ-sơ.csv');
    expect(filenameFromDisposition(null)).toBeUndefined();
  });
});

describe('exportPath', () => {
  it('sends only the set dates', () => {
    expect(exportPath('csv')).toBe('admin/student-profiles/export?format=csv');
    expect(exportPath('json', { updated_from: '2026-12-01', updated_to: '2026-12-09' }))
      .toBe('admin/student-profiles/export?format=json&updated_from=2026-12-01&updated_to=2026-12-09');
  });
});

describe('studentsApi.exportFile', () => {
  it('returns the blob and the server file name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('a,b', {
      status: 200, headers: { 'content-disposition': 'attachment; filename="ho-so-hoc-sinh-20261209.csv"' },
    })));
    const file = await studentsApi.exportFile('csv', { updated_from: '2026-12-01' });
    expect(file.filename).toBe('ho-so-hoc-sinh-20261209.csv');
    expect(await file.blob.text()).toBe('a,b');
    expect(fetch).toHaveBeenCalledWith('/api/v1/admin/student-profiles/export?format=csv&updated_from=2026-12-01',
      expect.objectContaining({ credentials: 'same-origin' }));
  });

  it('throws the envelope error on a 403', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: false, data: null, error: { code: 'AUTHZ_INSUFFICIENT_PERMISSION', message: 'Admin access required' },
    }), { status: 403 })));
    await expect(studentsApi.exportFile('json')).rejects.toMatchObject({ name: 'ApiError' });
  });
});
