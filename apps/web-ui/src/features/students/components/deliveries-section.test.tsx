import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DeliveriesSection, canRetry } from './deliveries-section';
import type { ProfileDelivery } from '../types';

const row = (over: Partial<ProfileDelivery>): ProfileDelivery => ({
  delivery_id: 'dlv_1', kind: 'profile.updated', status: 'failed', attempts: 7, next_attempt_at: '2026-12-09T01:00:00.000Z',
  last_error: 'http_500', created_at: '2026-12-09T01:00:00.000Z', sent_at: null, profile_revision: 2, student_ref: 'stu_aaaaaaaaaaaaaaaaaaaaaaaa', ...over,
});

function envelope(items: ProfileDelivery[], webhook_configured = true) {
  return new Response(JSON.stringify({
    status: 200, success: true, data: { items, webhook_configured },
    meta: { pagination: { limit: 50, next_cursor: null, has_more: false } },
  }), { status: 200 });
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DeliveriesSection /></QueryClientProvider>);
}

afterEach(() => vi.unstubAllGlobals());

describe('DeliveriesSection', () => {
  it('warns when the webhook is not configured and lists rows without payload', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope([row({ status: 'pending', attempts: 0, last_error: null })], false)));
    renderSection();
    expect(await screen.findByText(/Chưa cấu hình webhook/)).toBeInTheDocument();
    expect(screen.getByText('Đang chờ', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('stu_aaaaaaaaaaaaaaaaaaaaaaaa')).toBeInTheDocument();
  });

  it('retries a failed row and refetches; filter sends the status', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Response(JSON.stringify({ status: 200, success: true, data: row({ status: 'pending' }) }), { status: 200 })
        : envelope([row({})]));
    vi.stubGlobal('fetch', fetchMock);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: /Gửi lại bản gửi/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/profile-deliveries/dlv_1:retry', expect.objectContaining({ method: 'POST' })));

    fireEvent.change(screen.getByLabelText('Trạng thái'), { target: { value: 'failed' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/profile-deliveries?status=failed', expect.anything()));
  });

  it('offers no retry for rows cancelled by a consent withdrawal or not failed', () => {
    expect(canRetry(row({ last_error: 'consent_withdrawn' }))).toBe(false);
    expect(canRetry(row({ status: 'sent' }))).toBe(false);
    expect(canRetry(row({}))).toBe(true);
  });
});
