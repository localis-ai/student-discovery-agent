'use client';

import { useRef, useState } from 'react';
import type { ProfileReviewBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import {
  BTN_PRIMARY,
  BTN_SECONDARY,
  FieldEditor,
  draftError,
  draftToValue,
  initialDraft,
  isDraftEmpty,
  type Draft,
} from './profile-editors';

function attributesText(attributes?: Record<string, unknown>): string {
  if (!attributes) return '';
  const parts = Object.values(attributes).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/**
 * Một thẻ xem lại các giá trị hồ sơ đang chờ xác nhận. "Đúng rồi nha Bot" gửi confirm_profile_review không kèm
 * values; "Không, sai rồi để mình sửa lại" mở editor ngay trên bảng, và "Lưu" chỉ gửi values của các trường đã đổi.
 * Gửi xong chuyển sang chỉ đọc. Không có `send` thì chỉ hiển thị.
 */
export function ProfileReview({ block, send }: { block: ProfileReviewBlock; send?: SendFn }) {
  const [mode, setMode] = useState<'view' | 'edit'>('view');
  const [done, setDone] = useState(false);
  const sentRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(block.items.map((i) => [i.field_key, initialDraft(i.input, i.value)])),
  );

  const locked = done || !send;
  const errors = block.items.map((i) => {
    const d = drafts[i.field_key] ?? '';
    if (isDraftEmpty(d)) return 'Bạn nhập giúp mình giá trị nhé.';
    return draftError(i.input, d);
  });
  const hasError = errors.some((e) => e !== null);

  const changed = () => {
    const values: Record<string, unknown> = {};
    for (const i of block.items) {
      const next = draftToValue(i.input, drafts[i.field_key] ?? '');
      if (JSON.stringify(next) !== JSON.stringify(i.value)) values[i.field_key] = next;
    }
    return values;
  };

  const proposalIds = [...new Set(block.items.map((i) => i.proposal_id))];
  const confirm = () => {
    if (!send || sentRef.current || (mode === 'edit' && hasError)) return;
    const values = mode === 'edit' ? changed() : {};
    const edited = Object.keys(values).length > 0;
    sentRef.current = true;
    setDone(true);
    send(
      {
        type: 'interaction',
        action: 'confirm_profile_review',
        payload: { proposal_ids: proposalIds, ...(edited ? { values } : {}) },
      },
      edited ? 'Mình sửa lại rồi nè' : 'Đúng rồi nha Bot',
    );
  };

  return (
    <div className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
      <p className="mb-3 text-sm font-semibold">{block.lead}</p>
      <dl className="flex flex-col gap-3">
        {block.items.map((i, idx) => (
          <div key={i.proposal_id + i.field_key}>
            <dt className="text-xs font-medium text-muted-foreground">{i.label}</dt>
            {mode === 'edit' && !locked ? (
              <dd className="mt-1.5">
                <FieldEditor
                  input={i.input}
                  label={i.label}
                  draft={drafts[i.field_key] ?? ''}
                  onChange={(d) => setDrafts((prev) => ({ ...prev, [i.field_key]: d }))}
                />
                {errors[idx] && (
                  <p role="alert" className="mt-1 text-sm text-destructive">
                    {errors[idx]}
                  </p>
                )}
              </dd>
            ) : (
              <dd className="break-words text-base font-medium">
                {i.display}
                {attributesText(i.attributes)}
              </dd>
            )}
          </div>
        ))}
      </dl>

      {done ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          Đã lưu vào hồ sơ của bạn ✓
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={locked || (mode === 'edit' && hasError)} onClick={confirm} className={BTN_PRIMARY}>
            {mode === 'edit' ? 'Lưu' : 'Đúng rồi nha Bot'}
          </button>
          {mode === 'view' ? (
            <button type="button" disabled={locked} onClick={() => setMode('edit')} className={BTN_SECONDARY}>
              Không, sai rồi để mình sửa lại
            </button>
          ) : (
            <button type="button" disabled={locked} onClick={() => setMode('view')} className={BTN_SECONDARY}>
              Thôi, giữ như cũ
            </button>
          )}
        </div>
      )}
    </div>
  );
}
