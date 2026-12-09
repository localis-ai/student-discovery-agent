'use client';

import { useRef, useState } from 'react';
import type { ProfileFormBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import {
  BTN_PRIMARY,
  BTN_SECONDARY,
  FIELD_CLASS,
  FieldEditor,
  ProvincePicker,
  draftError,
  draftToValue,
  initialDraft,
  isDraftEmpty,
  type Draft,
} from './profile-editors';

export type Attr = NonNullable<ProfileFormBlock['fields'][number]['attributes']>[number];
export type AttrValue = boolean | string | string[];

export function attrDefault(a: Attr): AttrValue {
  if (a.kind === 'boolean') return false;
  if (a.kind === 'province') return [];
  return '';
}

export function AttributeInput({
  attr,
  value,
  onChange,
}: {
  attr: Attr;
  value: AttrValue;
  onChange: (v: AttrValue) => void;
}) {
  if (attr.kind === 'boolean') {
    return (
      <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-9">
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
        {attr.label}
      </label>
    );
  }
  if (attr.kind === 'province') {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{attr.label}</span>
        <ProvincePicker
          multiple
          max={3}
          label={attr.label}
          selected={Array.isArray(value) ? value : []}
          onChange={onChange}
        />
      </div>
    );
  }
  return (
    <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
      {attr.label}
      <input
        className={FIELD_CLASS}
        maxLength={80}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/**
 * Form hỏi bổ sung hồ sơ. Trường để trống thì không gửi; có lỗi (vd điểm ngoài 0–10) thì chặn "Gửi".
 * values = {field_key: value}; thuộc tính kèm gửi phẳng cùng cấp theo attribute.key (chỉ khi khác mặc định).
 * Gửi xong block chuyển sang chỉ đọc; không có `send` thì vô hiệu.
 */
export function ProfileForm({ block, send }: { block: ProfileFormBlock; send?: SendFn }) {
  const [outcome, setOutcome] = useState<'submitted' | 'skipped' | null>(null);
  const sentRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(block.fields.map((f) => [f.field_key, initialDraft(f.input)])),
  );
  const [attrs, setAttrs] = useState<Record<string, AttrValue>>(() =>
    Object.fromEntries(block.fields.flatMap((f) => (f.attributes ?? []).map((a) => [a.key, attrDefault(a)]))),
  );

  const locked = outcome !== null || !send;
  const errors = block.fields.map((f) => draftError(f.input, drafts[f.field_key] ?? ''));
  const filled = block.fields.some((f) => !isDraftEmpty(drafts[f.field_key] ?? ''));
  const canSubmit = filled && errors.every((e) => e === null);

  const submit = () => {
    if (!send || sentRef.current || !canSubmit) return;
    sentRef.current = true;
    const values: Record<string, unknown> = {};
    for (const f of block.fields) {
      const d = drafts[f.field_key] ?? '';
      if (isDraftEmpty(d)) continue;
      values[f.field_key] = draftToValue(f.input, d);
      for (const a of f.attributes ?? []) {
        const v = attrs[a.key];
        if (v !== undefined && JSON.stringify(v) !== JSON.stringify(attrDefault(a))) values[a.key] = v;
      }
    }
    setOutcome('submitted');
    send(
      { type: 'interaction', action: 'submit_profile_form', payload: { form_id: block.form_id, values } },
      'Mình gửi thông tin rồi nhé',
    );
  };

  const skip = () => {
    if (!send || sentRef.current) return;
    sentRef.current = true;
    setOutcome('skipped');
    send(
      { type: 'interaction', action: 'skip_profile', payload: { field_keys: block.fields.map((f) => f.field_key) } },
      'Để sau nhé',
    );
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40"
    >
      {block.reason && <p className="mb-3 text-sm font-semibold">{`Cho mình hỏi thêm một chút ${block.reason} nhé.`}</p>}
      <div className="flex flex-col gap-4">
        {block.fields.map((f, i) => (
          <fieldset key={f.field_key} disabled={locked} className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-medium">{f.label}</legend>
            <FieldEditor
              input={f.input}
              label={f.label}
              disabled={locked}
              draft={drafts[f.field_key] ?? ''}
              onChange={(d) => setDrafts((prev) => ({ ...prev, [f.field_key]: d }))}
            />
            {(f.attributes ?? []).map((a) => (
              <AttributeInput
                key={a.key}
                attr={a}
                value={attrs[a.key] ?? attrDefault(a)}
                onChange={(v) => setAttrs((prev) => ({ ...prev, [a.key]: v }))}
              />
            ))}
            {errors[i] && (
              <p role="alert" className="text-sm text-destructive">
                {errors[i]}
              </p>
            )}
          </fieldset>
        ))}
      </div>

      {outcome ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {outcome === 'submitted' ? 'Đã gửi, cảm ơn bạn!' : 'Ok, mình để sau nhé.'}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="submit" disabled={locked || !canSubmit} className={BTN_PRIMARY}>
            Gửi
          </button>
          <button type="button" disabled={locked} onClick={skip} className={BTN_SECONDARY}>
            Để sau
          </button>
        </div>
      )}
    </form>
  );
}
