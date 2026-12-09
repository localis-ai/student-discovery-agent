import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProfileForm } from './profile-form';
import { normalizeSearch, parseScore } from './profile-editors';
import type { ProfileFormBlock } from '../schemas/blocks';

const mk = (fields: ProfileFormBlock['fields']): ProfileFormBlock => ({
  block_id: 'blk_f',
  type: 'profile_form',
  schema_version: 1,
  form_id: 'frm_1',
  reason: 'để mình gợi ý phù hợp với bạn',
  fields,
  actions: ['submit', 'skip'],
});

const scoreBlock = mk([{ field_key: 'gpa_latest', label: 'Điểm trung bình', input: { kind: 'score' } }]);
const provinceBlock = mk([{ field_key: 'home_province', label: 'Quê quán', input: { kind: 'province' } }]);

describe('ProfileForm', () => {
  it('blocks submit when score is out of range and accepts comma', () => {
    const send = vi.fn();
    render(<ProfileForm block={scoreBlock} send={send} />);
    const input = screen.getByLabelText('Điểm trung bình');
    fireEvent.change(input, { target: { value: '11' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gửi' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(send).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '8,5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(send.mock.calls[0]![0]).toEqual({
      type: 'interaction',
      action: 'submit_profile_form',
      payload: { form_id: 'frm_1', values: { gpa_latest: 8.5 } },
    });
  });

  it('province search is diacritics-insensitive and only knows current names', () => {
    render(<ProfileForm block={provinceBlock} send={vi.fn()} />);
    const search = screen.getByRole('combobox');
    fireEvent.change(search, { target: { value: 'tien giang' } });
    expect(screen.getByText('Không tìm thấy.')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'dong thap' } });
    expect(screen.getByRole('button', { name: /Đồng Tháp/ })).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('submits selected province code', () => {
    const send = vi.fn();
    render(<ProfileForm block={provinceBlock} send={send} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Đồng' } });
    fireEvent.click(screen.getByRole('button', { name: /Đồng Tháp/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(send.mock.calls[0]![0].payload.values).toEqual({ home_province: 'dong_thap' });
  });

  it('enum chips plus boolean attribute checkbox', () => {
    const send = vi.fn();
    render(
      <ProfileForm
        block={mk([
          {
            field_key: 'budget_tier',
            label: 'Học phí',
            input: { kind: 'enum', options: [{ value: 'under_15m', label: 'Dưới 15 triệu' }] },
            attributes: [{ key: 'budget_is_hard_limit', label: 'Đây là mức tối đa', kind: 'boolean' }],
          },
        ])}
        send={send}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dưới 15 triệu' }));
    fireEvent.click(screen.getByLabelText('Đây là mức tối đa'));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(send.mock.calls[0]![0].payload.values).toEqual({ budget_tier: 'under_15m', budget_is_hard_limit: true });
  });

  it('subject_list respects max and subject_scores rows submit numbers', () => {
    const send = vi.fn();
    render(
      <ProfileForm
        block={mk([
          { field_key: 'strong_subjects', label: 'Môn mạnh', input: { kind: 'subject_list', max_items: 1 } },
          { field_key: 'subject_scores', label: 'Điểm môn', input: { kind: 'subject_scores' } },
        ])}
        send={send}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Toán' }));
    fireEvent.click(screen.getByRole('button', { name: 'Vật lý' }));
    expect(screen.getByRole('button', { name: 'Toán' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Vật lý' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: '+ Thêm môn' }));
    fireEvent.change(screen.getByLabelText('Môn 1'), { target: { value: 'toan' } });
    fireEvent.change(screen.getByLabelText('Điểm môn 1'), { target: { value: '9,5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(send.mock.calls[0]![0].payload.values).toEqual({
      strong_subjects: ['toan'],
      subject_scores: [{ subject: 'toan', score: 9.5 }],
    });
  });

  it('skips with all field keys', () => {
    const send = vi.fn();
    render(<ProfileForm block={scoreBlock} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Để sau' }));
    expect(send.mock.calls[0]![0]).toEqual({
      type: 'interaction',
      action: 'skip_profile',
      payload: { field_keys: ['gpa_latest'] },
    });
  });

  it('becomes read-only after submit and prevents double submit', () => {
    const send = vi.fn();
    render(<ProfileForm block={scoreBlock} send={send} />);
    fireEvent.change(screen.getByLabelText('Điểm trung bình'), { target: { value: '8' } });
    const form = screen.getByRole('button', { name: 'Gửi' }).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Gửi' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Điểm trung bình')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Đã gửi');
  });

  it('is disabled without send', () => {
    render(<ProfileForm block={scoreBlock} />);
    expect(screen.getByLabelText('Điểm trung bình')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Để sau' })).toBeDisabled();
  });
});

describe('helpers', () => {
  it('normalizeSearch / parseScore', () => {
    expect(normalizeSearch('Đồng Tháp')).toBe('dong thap');
    expect(parseScore('10')).toBe(10);
    expect(parseScore('10,1')).toBeNull();
    expect(parseScore('7.55')).toBeNull();
    expect(parseScore('-1')).toBeNull();
  });
});
