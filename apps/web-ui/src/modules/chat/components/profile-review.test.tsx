import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProfileReview } from './profile-review';
import { BlockRenderer } from './block-renderer';
import type { ProfileReviewBlock } from '../schemas/blocks';
import { knownBlockSchema } from '../schemas/blocks';

const block: ProfileReviewBlock = {
  block_id: 'blk_1',
  type: 'profile_review',
  schema_version: 1,
  step: 'university_match',
  lead: 'Linh ơi, trước khi mình gợi ý trường, bạn xem mình nhớ đúng chưa nha 👇',
  actions: ['confirm', 'edit'],
  items: [
    {
      proposal_id: 'prp_1',
      field_key: 'entry_level',
      label: 'Trình độ hiện tại',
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
    { proposal_id: 'prp_2', field_key: 'home_province', label: 'Tỉnh/thành quê quán', value: 'hue', display: 'Huế', input: { kind: 'province' } },
  ],
};

describe('ProfileReview', () => {
  it('parses with the block schema', () => {
    expect(knownBlockSchema.safeParse(block).success).toBe(true);
  });

  it('confirms every proposal with one click', () => {
    const send = vi.fn();
    render(<ProfileReview block={block} send={send} />);
    expect(screen.getByText(block.lead)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Đúng rồi nha Bot' }));
    expect(send).toHaveBeenCalledWith(
      { type: 'interaction', action: 'confirm_profile_review', payload: { proposal_ids: ['prp_1', 'prp_2'] } },
      'Đúng rồi nha Bot',
    );
    expect(screen.getByText('Đã lưu vào hồ sơ của bạn ✓')).toBeVisible();
  });

  it('edits on the table and sends only what changed', () => {
    const send = vi.fn();
    render(<ProfileReview block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Không, sai rồi để mình sửa lại' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lớp 12' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(send).toHaveBeenCalledWith(
      { type: 'interaction', action: 'confirm_profile_review', payload: { proposal_ids: ['prp_1', 'prp_2'], values: { entry_level: 'thpt_grade_12' } } },
      'Mình sửa lại rồi nè',
    );
  });

  it('saving without changes confirms as is', () => {
    const send = vi.fn();
    render(<ProfileReview block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Không, sai rồi để mình sửa lại' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(send.mock.calls[0]![0].payload).toEqual({ proposal_ids: ['prp_1', 'prp_2'] });
    expect(send.mock.calls[0]![1]).toBe('Đúng rồi nha Bot');
  });

  it('"Thôi, giữ như cũ" leaves edit mode without sending', () => {
    const send = vi.fn();
    render(<ProfileReview block={block} send={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Không, sai rồi để mình sửa lại' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thôi, giữ như cũ' }));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Đúng rồi nha Bot' })).toBeInTheDocument();
  });

  it('has no "Để sau" button', () => {
    render(<ProfileReview block={block} send={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Để sau/ })).toBeNull();
  });

  it('is rendered by BlockRenderer', () => {
    render(<BlockRenderer block={{ kind: 'supported', block } as never} send={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Đúng rồi nha Bot' })).toBeInTheDocument();
  });
});
