/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers read untyped JSON envelopes */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProfilePage } from './profile-page';
import type { MyProfile } from '../types';

const profile = (over: Partial<MyProfile> = {}): MyProfile => ({
  profile_revision: 4,
  groups: [
    { group: 'personal', label: 'Thông tin cá nhân', fields: [
      { field_key: 'display_name', label: 'Tên gọi', editable: true, value: 'Lan', display: 'Lan', attributes: {},
        source: 'student_form', confirmed_at: '2026-12-09T01:00:00.000Z', input: { kind: 'text', max_length: 40 } },
      { field_key: 'home_province', label: 'Tỉnh/thành quê quán', editable: true, value: 'dong_thap', display: 'Đồng Tháp',
        attributes: {}, source: 'student_confirmed', confirmed_at: '2026-12-09T01:00:00.000Z', input: { kind: 'province' } },
      { field_key: 'school_name', label: 'Tên trường', editable: true, value: null, display: null, attributes: {},
        source: null, confirmed_at: null, input: { kind: 'text', max_length: 120 } },
    ] },
    { group: 'personality', label: 'Tính cách', fields: [
      { field_key: 'house', label: 'Hệ', editable: false, value: { house_name: 'Hệ Sáng tạo' }, display: 'Hệ Sáng tạo', attributes: {},
        source: 'assessment', confirmed_at: '2026-12-08T01:00:00.000Z' },
    ] },
  ],
  pending_proposals: [],
  contact: { present: true, phone_masked: '+8490***4567', verification: 'unverified' },
  consent: { status: 'granted', policy_version: 'v1', granted_at: '2026-12-09T01:00:00.000Z', withdrawn_at: null },
  ...over,
});

const ok = (data: unknown) => new Response(JSON.stringify({ status: 200, success: true, data }), { status: 200 });
const fail = (status: number, code: string, message = 'x') =>
  new Response(JSON.stringify({ status, success: false, error: { code, message, retryable: false, details: null } }), { status });

function setup(data: MyProfile | Response = profile()) {
  const calls: { url: string; method: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'GET') return data instanceof Response ? data.clone() : ok(data);
    return ok({ fields_written: [], profile_revision: 5, consent_id: 'cns_1', withdrawn_at: '2026-12-09T02:00:00.000Z' });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ProfilePage /></QueryClientProvider>);
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('ProfilePage', () => {
  it('shows groups with source labels, masked phone, the device notice and a way back to the chat', async () => {
    setup();
    expect(await screen.findByText('Thông tin cá nhân')).toBeInTheDocument();
    expect(screen.getByText('Đồng Tháp')).toBeInTheDocument();
    expect(screen.getByText(/Bạn xác nhận trong chat/)).toBeInTheDocument();
    expect(screen.getByText(/Bạn nhập/)).toBeInTheDocument();
    expect(screen.getByText(/Từ bài trắc nghiệm/)).toBeInTheDocument();
    expect(screen.getByText('Chưa có')).toBeInTheDocument();
    expect(screen.getByText(/\+8490\*\*\*4567/)).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Hồ sơ chỉ lưu trên thiết bị/trình duyệt này');
    expect(screen.getByRole('link', { name: /Quay lại trò chuyện/ })).toHaveAttribute('href', '/chat');
    // Personality is read-only.
    expect(screen.queryByRole('button', { name: /Sửa Hệ/ })).not.toBeInTheDocument();
  });

  it('edits a value inline and saves with the current revision', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa Tên gọi' }));
    fireEvent.change(screen.getByLabelText('Tên gọi'), { target: { value: 'Mai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('/api/v1/me/student-profile');
    expect(patch.body).toMatchObject({ expected_profile_revision: 4, set: { display_name: 'Mai' } });
    expect(patch.body.idempotency_key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  });

  it('adds a value to an empty field and blocks saving while empty', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Thêm Tên trường' }));
    expect(screen.getByRole('button', { name: 'Lưu' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Tên trường'), { target: { value: 'THPT Cao Lãnh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body.set).toEqual({ school_name: 'THPT Cao Lãnh' });
  });

  it('clears a value only after an in-line confirmation', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa Tên gọi' }));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Xóa thông tin này' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toMatchObject({ expected_profile_revision: 4, clear: ['display_name'] });
  });

  it('confirms a pending proposal', async () => {
    const calls = setup(profile({ pending_proposals: [{ proposal_id: 'prp_1', expires_at: '2026-12-10T00:00:00.000Z',
      fields: [{ field_key: 'gpa_latest', label: 'Điểm trung bình', value: 8.5, display: '8.5' }] }] }));
    expect(await screen.findByText('Mình đang chờ bạn xác nhận')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Đúng rồi, xác nhận/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('/api/v1/me/student-profile/proposals/prp_1:confirm');
  });

  it('withdraws consent in two steps and says what was sent cannot be recalled', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rút đồng ý chia sẻ' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('không thu hồi được');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rút đồng ý' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('/api/v1/me/consents:withdraw');
    expect(post.body.idempotency_key).toBeTruthy();
  });

  it('can back out of the withdrawal at the second step', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rút đồng ý chia sẻ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Giữ nguyên' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('after a withdrawal the screen says so and offers no further withdraw', async () => {
    setup(profile({ consent: { status: 'withdrawn', policy_version: 'v1', granted_at: '2026-12-09T01:00:00.000Z', withdrawn_at: '2026-12-09T02:00:00.000Z' } }));
    expect(await screen.findByText(/Bạn đã rút đồng ý/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rút đồng ý chia sẻ' })).not.toBeInTheDocument();
  });

  it('shows a friendly empty state when nothing is stored yet (404)', async () => {
    setup(fail(404, 'RES_NOT_FOUND'));
    expect(await screen.findByText('Bạn chưa có hồ sơ nào được lưu.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Về trò chuyện' })).toHaveAttribute('href', '/chat');
  });
});
