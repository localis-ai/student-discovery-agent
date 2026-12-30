import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BlockRenderer } from './block-renderer';
import { parseBlock } from '../schemas/blocks';

const item = (major_id: string, name: string, ihrd_offered = true) => ({
  major_id,
  name,
  summary: '',
  ihrd_offered,
  origin: 'house',
  document_id: major_id,
  revision: 1,
});

const block = parseBlock({
  block_id: 'blk_majors',
  type: 'major_choices',
  schema_version: 1,
  title: 'Chọn tối đa 2 ngành bạn quan tâm',
  items: [item('maj_cntt', 'Công nghệ thông tin'), item('maj_kt', 'Kế toán'), item('maj_kientruc', 'Kiến trúc', false)],
  min_select: 1,
  max_select: 2,
  selected_ids: ['maj_kt'],
});

describe('MajorChoices', () => {
  it('pre-ticks the saved major, stops at the limit and sends the picks in order', () => {
    const send = vi.fn();
    render(<BlockRenderer block={block} send={send} />);
    const [cntt, kt, kientruc] = screen.getAllByRole('checkbox');
    expect(kt).toBeChecked();
    fireEvent.click(cntt!);
    expect(kientruc).toBeDisabled();
    expect(screen.getByText('IHRD chưa tuyển sinh')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu lựa chọn' }));
    expect(send).toHaveBeenCalledWith(
      {
        type: 'interaction',
        action: 'select_majors',
        payload: { major_ids: ['maj_kt', 'maj_cntt'], block_id: 'blk_majors' },
      },
      'Mình chọn: Kế toán, Công nghệ thông tin',
      expect.any(Function),
    );
    expect(cntt).toBeDisabled();
  });

  it('is read-only without send', () => {
    render(<BlockRenderer block={block} />);
    screen.getAllByRole('checkbox').forEach((box) => expect(box).toBeDisabled());
  });
});
