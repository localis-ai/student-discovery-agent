import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BlockRenderer } from './block-renderer';
import { parseBlock } from '../schemas/blocks';

const list = parseBlock({
  block_id: 'blk_jobs',
  type: 'occupation_list',
  schema_version: 1,
  major_id: 'maj_cntt',
  title: 'Nghề của ngành Công nghệ thông tin',
  items: [
    {
      occupation_id: 'occ_ai',
      name: 'AI Engineer',
      one_liner: 'Đưa mô hình vào sản phẩm.',
      niches: [{ niche_id: 'nic_cv', name: 'Computer Vision' }],
      document_id: 'occ_ai',
      revision: 1,
    },
  ],
  max_select: 10,
  selected_ids: [],
});

const card = parseBlock({
  block_id: 'blk_card',
  type: 'occupation_card',
  schema_version: 1,
  occupation_id: 'occ_ai',
  title: 'AI Engineer',
  parents: ['Công nghệ thông tin'],
  sections: [{ key: 'what', label: 'Công việc là gì', markdown: 'Làm mô hình. <script>x()</script>' }],
  niches: [{ niche_id: 'nic_cv', name: 'Computer Vision' }],
  document_id: 'occ_ai',
  revision: 1,
});

const view = (id: string, block_id: string) => ({
  type: 'interaction',
  action: 'view_occupation',
  payload: { occupation_id: id, block_id },
});

describe('occupation blocks', () => {
  it('opens an occupation or a niche and saves the ticked ones', () => {
    const send = vi.fn();
    render(<BlockRenderer block={list} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Xem nghề AI Engineer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Computer Vision' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu nghề quan tâm' }));
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      view('occ_ai', 'blk_jobs'),
      view('nic_cv', 'blk_jobs'),
      {
        type: 'interaction',
        action: 'select_occupations',
        payload: { occupation_ids: ['occ_ai'], block_id: 'blk_jobs' },
      },
    ]);
  });

  it('shows the card content as text and opens a niche from it', () => {
    const send = vi.fn();
    const { container } = render(<BlockRenderer block={card} send={send} />);
    expect(screen.getByText('Công việc là gì')).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Computer Vision' }));
    expect(send).toHaveBeenCalledWith(view('nic_cv', 'blk_card'), 'Cho mình xem: Computer Vision');
  });
});
