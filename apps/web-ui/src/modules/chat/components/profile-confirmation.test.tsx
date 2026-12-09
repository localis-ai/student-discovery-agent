import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProfileConfirmation } from './profile-confirmation';
import { BlockRenderer } from './block-renderer';
import type { ProfileConfirmationBlock } from '../schemas/blocks';

const block: ProfileConfirmationBlock = {
  block_id: 'blk_1',
  type: 'profile_confirmation',
  schema_version: 1,
  proposal_id: 'prp_1',
  fields: [
    {
      field_key: 'entry_level',
      label: 'Trình độ',
      value: 'thpt_grade_11',
      display: 'Đang học lớp 11',
      input: {
        kind: 'enum',
        options: [
          { value: 'thpt_grade_11', label: 'Lớp 11' },
          { value: 'thpt_grade_12', label: 'Lớp 12' },
        ],
      },
    },
    {
      field_key: 'home_province',
      label: 'Tỉnh',
      value: 'dong_thap',
      display: 'Đồng Tháp',
      attributes: { home_area: 'Cao Lãnh' },
      input: { kind: 'province' },
    },
  ],
  actions: ['confirm', 'edit', 'skip'],
};

describe('ProfileConfirmation', () => {
  it('shows label, display and attributes', () => {
    render(<ProfileConfirmation block={block} send={vi.fn()} />);
    expect(screen.getByText('Trình độ')).toBeInTheDocument();
    expect(screen.getByText('Đang học lớp 11')).toBeInTheDocument();
    expect(screen.getByText('Đồng Tháp (Cao Lãnh)')).toBeInTheDocument();
  });

  it('confirms without values when not edited', () => {
    const send = vi.fn();
    render(<ProfileConfirmation block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Đúng rồi' }));
    expect(send).toHaveBeenCalledTimes(1);
    const draft = send.mock.calls[0]![0];
    expect(draft).toEqual({ type: 'interaction', action: 'confirm_profile', payload: { proposal_id: 'prp_1' } });
    expect('values' in draft.payload).toBe(false);
  });

  it('confirms with edited values only for changed fields', () => {
    const send = vi.fn();
    render(<ProfileConfirmation block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lớp 12' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(send.mock.calls[0]![0].payload).toEqual({
      proposal_id: 'prp_1',
      values: { entry_level: 'thpt_grade_12' },
    });
  });

  it('edit then no change sends no values', () => {
    const send = vi.fn();
    render(<ProfileConfirmation block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect('values' in send.mock.calls[0]![0].payload).toBe(false);
  });

  it('skips with field keys', () => {
    const send = vi.fn();
    render(<ProfileConfirmation block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Để sau' }));
    expect(send.mock.calls[0]![0]).toEqual({
      type: 'interaction',
      action: 'skip_profile',
      payload: { proposal_id: 'prp_1', field_keys: ['entry_level', 'home_province'] },
    });
  });

  it('becomes read-only after an action and prevents double submit', () => {
    const send = vi.fn();
    render(<ProfileConfirmation block={block} send={send} />);
    const btn = screen.getByRole('button', { name: 'Đúng rồi' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Đúng rồi' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Đã ghi nhận');
  });

  it('disables actions when send is absent', () => {
    render(<ProfileConfirmation block={block} />);
    expect(screen.getByRole('button', { name: 'Đúng rồi' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Để sau' })).toBeDisabled();
  });

  it('is rendered by BlockRenderer', () => {
    render(<BlockRenderer block={{ kind: 'supported', block } as never} send={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Đúng rồi' })).toBeInTheDocument();
  });
});
