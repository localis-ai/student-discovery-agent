import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContactForm, maskPhone, normalizeVnPhone } from './contact-form';
import { ContactInvite } from './contact-invite';
import { ApiError } from '@/lib/api/errors';
import type { ContactFormBlock, ContactInviteBlock } from '../schemas/blocks';

const policy = { policy_version: '2026-12-01', summary: 'Tóm tắt đồng ý', scopes: ['contact', 'profile'] };
const form: ContactFormBlock = {
  block_id: 'blk_c',
  type: 'contact_form',
  schema_version: 1,
  invitation_id: 'inv_1',
  policy,
  age_groups: ['under_16', '16_17', '18_plus'],
};
const invite: ContactInviteBlock = {
  block_id: 'blk_i',
  type: 'contact_invite',
  schema_version: 1,
  invitation_id: 'inv_1',
  benefit: 'IHRD gửi bạn học phí chi tiết',
  actions: ['open_form', 'dismiss'],
};

const policyResponse = { policy_version: '2026-12-01', text_markdown: 'Nội dung đầy đủ', scopes: ['contact', 'profile'] };
function mockPolicyFetch(ok = true) {
  const fn = vi.fn(async (..._a: unknown[]) =>
    ok
      ? new Response(JSON.stringify({ success: true, data: policyResponse }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 500 }),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}
afterEach(() => vi.unstubAllGlobals());

const phoneInput = () => screen.getByLabelText('Số điện thoại');
const submitBtn = () => screen.getByRole('button', { name: 'Gửi cho IHRD' });
function fillValid(age = '18 trở lên') {
  fireEvent.change(phoneInput(), { target: { value: '0901 234 567' } });
  fireEvent.click(screen.getByLabelText(age === '18 trở lên' ? 'Từ 18' : age));
  fireEvent.click(screen.getByLabelText(/Mình đồng ý/));
}

describe('normalizeVnPhone', () => {
  it('accepts VN mobile formats and rejects others', () => {
    for (const v of ['0901234567', '+84 901 234 567', '84.901.234.567', '090 123 4567', '0351234567'])
      expect(normalizeVnPhone(v)).toMatch(/^0\d{9}$/);
    for (const v of ['0201234567', '090123456', '09012345678', 'abc', '', '+8490123456'])
      expect(normalizeVnPhone(v)).toBeNull();
    expect(maskPhone('0901234567')).toBe('090***4567');
  });
});

describe('ContactForm', () => {
  it('shows prefill and blocks submit on invalid phone', () => {
    const send = vi.fn();
    render(<ContactForm block={{ ...form, prefill_phone: '0901234567' }} send={send} />);
    expect(phoneInput()).toHaveValue('0901234567');
    fireEvent.change(phoneInput(), { target: { value: '12345' } });
    fireEvent.blur(phoneInput());
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Từ 18'));
    fireEvent.click(screen.getByLabelText(/Mình đồng ý/));
    expect(submitBtn()).toBeDisabled();
    fireEvent.submit(submitBtn().closest('form')!);
    expect(send).not.toHaveBeenCalled();
  });

  it('requires consent', () => {
    const send = vi.fn();
    render(<ContactForm block={form} send={send} />);
    fireEvent.change(phoneInput(), { target: { value: '0901234567' } });
    fireEvent.click(screen.getByLabelText('Từ 18'));
    expect(submitBtn()).toBeDisabled();
    fireEvent.submit(submitBtn().closest('form')!);
    expect(send).not.toHaveBeenCalled();
  });

  it('under 16 shows and requires guardian', () => {
    const send = vi.fn();
    render(<ContactForm block={form} send={send} />);
    expect(screen.queryByLabelText(/giám hộ/)).toBeNull();
    fillValid();
    fireEvent.click(screen.getByLabelText('Dưới 16'));
    expect(submitBtn()).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/giám hộ/));
    expect(submitBtn()).toBeEnabled();
    fireEvent.click(submitBtn());
    expect(send.mock.calls[0]![0].payload.guardian_confirmed).toBe(true);
  });

  it('sends exact payload, shows masked read-only thanks, prevents double submit', () => {
    const send = vi.fn();
    render(<ContactForm block={form} send={send} />);
    fillValid();
    fireEvent.click(submitBtn());
    fireEvent.submit(document.querySelector('form') ?? document.body);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toEqual({
      type: 'interaction',
      action: 'submit_contact',
      payload: {
        invitation_id: 'inv_1',
        phone: '0901 234 567',
        age_group: '18_plus',
        guardian_confirmed: false,
        consent: { policy_version: '2026-12-01', scopes: ['contact', 'profile'] },
      },
    });
    expect(screen.getByText(/Tư vấn viên IHRD sẽ liên hệ sớm/)).toBeInTheDocument();
    expect(screen.getByText(/090\*\*\*4567/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Số điện thoại')).toBeNull();
  });

  it('re-enables and shows server message when the turn is rejected', () => {
    const send = vi.fn();
    render(<ContactForm block={form} send={send} />);
    fillValid();
    fireEvent.click(submitBtn());
    const onRejected = send.mock.calls[0]![2] as (e: unknown) => void;
    act(() => onRejected(new ApiError({ code: 'VAL_INVALID_PHONE', message: 'Số này không dùng được', httpStatus: 422 })));
    expect(screen.getByRole('alert')).toHaveTextContent('Số này không dùng được');
    expect(submitBtn()).toBeEnabled();
    fireEvent.click(submitBtn());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('is disabled without send', () => {
    render(<ContactForm block={form} />);
    expect(phoneInput()).toBeDisabled();
    expect(submitBtn()).toBeDisabled();
  });

  it('loads full consent text on demand and hides the toggle when loading fails', async () => {
    const fetchFn = mockPolicyFetch();
    render(<ContactForm block={form} send={vi.fn()} />);
    expect(screen.getByText('Tóm tắt đồng ý')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Xem đầy đủ' }));
    expect(await screen.findByText('Nội dung đầy đủ')).toBeInTheDocument();
    expect(String(fetchFn.mock.calls[0]![0])).toContain('/me/consent-policy');
  });

  it('hides full text on fetch failure', async () => {
    mockPolicyFetch(false);
    render(<ContactForm block={form} send={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Xem đầy đủ' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xem đầy đủ' })).toBeNull());
    expect(screen.getByText('Tóm tắt đồng ý')).toBeInTheDocument();
  });
});

describe('ContactInvite', () => {
  it('shows benefit and dismiss sends dismiss_contact_invite once', () => {
    const send = vi.fn();
    render(<ContactInvite block={invite} send={send} />);
    expect(screen.getByText('IHRD gửi bạn học phí chi tiết')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Để sau' }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toEqual({
      type: 'interaction',
      action: 'dismiss_contact_invite',
      payload: { invitation_id: 'inv_1' },
    });
    expect(screen.queryByRole('button', { name: 'Để sau' })).toBeNull();
  });

  it('opens the form inline without a new turn, reusing invitation_id', async () => {
    mockPolicyFetch();
    const send = vi.fn();
    render(<ContactInvite block={invite} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Để lại liên hệ' }));
    expect(await screen.findByLabelText('Số điện thoại')).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(phoneInput(), { target: { value: '+84901234567' } });
    fireEvent.click(screen.getByLabelText('16–17'));
    fireEvent.click(screen.getByLabelText(/Mình đồng ý/));
    fireEvent.click(submitBtn());
    expect(send.mock.calls[0]![0].payload).toMatchObject({
      invitation_id: 'inv_1',
      age_group: '16_17',
      consent: { policy_version: '2026-12-01', scopes: ['contact', 'profile'] },
    });
  });

  it('is display-only without send', () => {
    render(<ContactInvite block={invite} />);
    expect(screen.getByRole('button', { name: 'Để sau' })).toBeDisabled();
  });
});
