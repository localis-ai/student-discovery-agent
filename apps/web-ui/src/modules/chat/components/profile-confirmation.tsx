'use client';

import { useRef, useState } from 'react';
import type { ProfileConfirmationBlock } from '../schemas/blocks';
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

type Outcome = 'confirmed' | 'edited' | 'skipped';
const OUTCOME_TEXT: Record<Outcome, string> = {
  confirmed: 'Đã ghi nhận, cảm ơn bạn!',
  edited: 'Đã cập nhật theo chỉnh sửa của bạn, cảm ơn bạn!',
  skipped: 'Ok, mình để sau nhé.',
};

function attributesText(attributes?: Record<string, unknown>): string {
  if (!attributes) return '';
  const parts = Object.values(attributes).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/**
 * Xác nhận hồ sơ do agent đề xuất. "Đúng rồi" gửi confirm_profile không kèm values; "Sửa" mở editor theo
 * input.kind, và chỉ gửi values (các trường đã đổi) khi học sinh thật sự sửa. Gửi xong chuyển sang chỉ đọc.
 * Không có `send` thì chỉ hiển thị.
 */
export function ProfileConfirmation({ block, send }: { block: ProfileConfirmationBlock; send?: SendFn }) {
  const [mode, setMode] = useState<'view' | 'edit'>('view');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const sentRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(block.fields.map((f) => [f.field_key, initialDraft(f.input, f.value)])),
  );

  const locked = outcome !== null || !send;
  const errors = block.fields.map((f) => {
    const d = drafts[f.field_key] ?? '';
    if (isDraftEmpty(d)) return 'Bạn nhập giúp mình giá trị nhé.';
    return draftError(f.input, d);
  });
  const hasError = errors.some((e) => e !== null);

  const changed = () => {
    const values: Record<string, unknown> = {};
    for (const f of block.fields) {
      const next = draftToValue(f.input, drafts[f.field_key] ?? '');
      if (JSON.stringify(next) !== JSON.stringify(f.value)) values[f.field_key] = next;
    }
    return values;
  };

  const fieldKeys = block.fields.map((f) => f.field_key);
  const act = (o: Outcome, run: (s: SendFn) => void) => {
    if (!send || sentRef.current) return;
    sentRef.current = true;
    setOutcome(o);
    run(send);
  };

  const confirm = () => {
    if (mode === 'edit' && hasError) return;
    const values = mode === 'edit' ? changed() : {};
    const edited = Object.keys(values).length > 0;
    act(edited ? 'edited' : 'confirmed', (s) =>
      s(
        {
          type: 'interaction',
          action: 'confirm_profile',
          payload: { proposal_id: block.proposal_id, ...(edited ? { values } : {}) },
        },
        edited ? 'Mình sửa lại một chút' : 'Đúng rồi',
      ),
    );
  };
  const skip = () =>
    act('skipped', (s) =>
      s(
        { type: 'interaction', action: 'skip_profile', payload: { proposal_id: block.proposal_id, field_keys: fieldKeys } },
        'Để sau nhé',
      ),
    );

  return (
    <div className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
      <p className="mb-3 text-sm font-semibold">Mình ghi lại như vậy, đúng không nè?</p>
      <dl className="flex flex-col gap-3">
        {block.fields.map((f, i) => (
          <div key={f.field_key}>
            <dt className="text-xs font-medium text-muted-foreground">{f.label}</dt>
            {mode === 'edit' && !locked ? (
              <dd className="mt-1.5">
                <FieldEditor
                  input={f.input}
                  label={f.label}
                  draft={drafts[f.field_key] ?? ''}
                  onChange={(d) => setDrafts((prev) => ({ ...prev, [f.field_key]: d }))}
                />
                {errors[i] && (
                  <p role="alert" className="mt-1 text-sm text-destructive">
                    {errors[i]}
                  </p>
                )}
              </dd>
            ) : (
              <dd className="break-words text-base font-medium">
                {f.display}
                {attributesText(f.attributes)}
              </dd>
            )}
          </div>
        ))}
      </dl>

      {outcome ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {OUTCOME_TEXT[outcome]}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={locked || (mode === 'edit' && hasError)} onClick={confirm} className={BTN_PRIMARY}>
            {mode === 'edit' ? 'Lưu' : 'Đúng rồi'}
          </button>
          {mode === 'view' ? (
            <button type="button" disabled={locked} onClick={() => setMode('edit')} className={BTN_SECONDARY}>
              Sửa
            </button>
          ) : (
            <button type="button" disabled={locked} onClick={() => setMode('view')} className={BTN_SECONDARY}>
              Hủy sửa
            </button>
          )}
          <button type="button" disabled={locked} onClick={skip} className={BTN_SECONDARY}>
            Để sau
          </button>
        </div>
      )}
    </div>
  );
}
