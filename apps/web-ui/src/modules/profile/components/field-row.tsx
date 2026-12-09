'use client';

import { useState } from 'react';
import { AttributeInput, attrDefault, type Attr, type AttrValue } from '@/modules/chat/components/profile-form';
import {
  BTN_PRIMARY,
  BTN_SECONDARY,
  FIELD_CLASS,
  FieldEditor,
  draftError,
  draftToValue,
  initialDraft,
  isDraftEmpty,
  type Draft,
  type ProfileInput,
} from '@/modules/chat/components/profile-editors';
import { PROVINCES } from '@/modules/chat/data/provinces';
import { SOURCE_LABEL, formatWhen } from '../labels';
import type { ProfileField } from '../types';

const isMultiText = (input?: ProfileInput) => input?.kind === 'text' && (input as { multiple?: boolean }).multiple === true;
const maxItems = (input: ProfileInput) => Number((input as { max_items?: number }).max_items) || 10;
const maxLength = (input: ProfileInput) => Number((input as { max_length?: number }).max_length) || 200;

/** Text lists are typed one entry per line; saved entries that are not plain text (e.g. a saved programme) cannot be retyped. */
const retypeable = (f: ProfileField) =>
  !isMultiText(f.input) || (Array.isArray(f.value) && f.value.every((v) => typeof v === 'string')) || f.value === null;

function startDraft(f: ProfileField): Draft {
  if (isMultiText(f.input)) return Array.isArray(f.value) ? f.value.filter((v): v is string => typeof v === 'string').join('\n') : '';
  return initialDraft(f.input!, f.value ?? undefined);
}

function lines(draft: string): string[] {
  return draft.split('\n').map((l) => l.trim()).filter(Boolean);
}

function error(f: ProfileField, draft: Draft): string | null {
  const input = f.input!;
  if (isMultiText(input)) {
    const items = lines(draft as string);
    if (items.length > maxItems(input)) return `Tối đa ${maxItems(input)} mục.`;
    return items.some((l) => l.length > maxLength(input)) ? `Mỗi mục tối đa ${maxLength(input)} ký tự.` : null;
  }
  return draftError(input, draft);
}

const toValue = (f: ProfileField, draft: Draft): unknown =>
  isMultiText(f.input) ? lines(draft as string) : draftToValue(f.input!, draft);

const provinceName = (code: string) => PROVINCES.find((p) => p.code === code)?.name ?? code;

/** "Đây là giới hạn cứng", "Khu vực: Mỹ Tho"... shown under the value. */
function attributeText(f: ProfileField): string[] {
  return (f.attribute_defs ?? []).flatMap((a) => {
    const v = f.attributes[a.key];
    if (v === true) return [a.label];
    if (typeof v === 'string' && v) return [`${a.label}: ${v}`];
    if (Array.isArray(v) && v.length) return [`${a.label}: ${v.map((c) => provinceName(String(c))).join(', ')}`];
    return [];
  });
}

const attrInitial = (f: ProfileField, a: Attr): AttrValue => {
  const v = f.attributes[a.key];
  if (a.kind === 'boolean') return v === true;
  if (a.kind === 'province') return Array.isArray(v) ? v.map(String) : [];
  return typeof v === 'string' ? v : '';
};

export interface FieldRowProps {
  field: ProfileField;
  busy: boolean;
  onSave: (set: Record<string, unknown>) => Promise<unknown>;
  onClear: () => Promise<unknown>;
}

export function FieldRow({ field, busy, onSave, onClear }: FieldRowProps) {
  const [mode, setMode] = useState<'view' | 'edit' | 'clear'>('view');
  const [draft, setDraft] = useState<Draft>('');
  const [attrs, setAttrs] = useState<Record<string, AttrValue>>({});
  const has = field.value !== null && field.display !== null;
  const canEdit = field.editable && field.input !== undefined && retypeable(field);

  const startEdit = () => {
    setDraft(startDraft(field));
    setAttrs(Object.fromEntries((field.attribute_defs ?? []).map((a) => [a.key, attrInitial(field, a)])));
    setMode('edit');
  };

  const err = mode === 'edit' && field.input ? error(field, draft) : null;
  const canSave = mode === 'edit' && !isDraftEmpty(draft) && err === null && !busy;

  const save = async () => {
    const set: Record<string, unknown> = { [field.field_key]: toValue(field, draft) };
    for (const a of field.attribute_defs ?? []) {
      const v = attrs[a.key];
      // `target_provinces` only means something for "học ở tỉnh/thành khác"; the server drops it otherwise.
      if (a.kind === 'province' && draft !== 'other_city') continue;
      if (v !== undefined && JSON.stringify(v) !== JSON.stringify(attrDefault(a))) set[a.key] = v;
    }
    try {
      await onSave(set);
      setMode('view');
    } catch {
      // The page shows the message; the editor stays open so nothing typed is lost.
    }
  };

  const clear = async () => {
    try {
      await onClear();
      setMode('view');
    } catch {
      /* message shown by the page */
    }
  };

  const meta = field.source
    ? `${SOURCE_LABEL[field.source]}${field.confirmed_at ? ` · ${formatWhen(field.confirmed_at)}` : ''}`
    : '';

  return (
    <li className="py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-muted-foreground">{field.label}</p>
          {mode !== 'edit' && (
            <>
              <p className={has ? 'mt-0.5 break-words text-sm font-medium' : 'mt-0.5 text-sm text-muted-foreground'}>
                {has ? field.display : 'Chưa có'}
              </p>
              {has && attributeText(field).map((t) => (
                <p key={t} className="text-xs text-muted-foreground">{t}</p>
              ))}
              {has && meta && <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>}
            </>
          )}
        </div>
        {mode === 'view' && field.editable && (
          <div className="flex shrink-0 gap-1">
            {canEdit && (
              <button type="button" className={`${BTN_SECONDARY} px-3`} disabled={busy} onClick={startEdit}
                aria-label={`${has ? 'Sửa' : 'Thêm'} ${field.label}`}>
                {has ? 'Sửa' : 'Thêm'}
              </button>
            )}
            {has && (
              <button type="button" className={`${BTN_SECONDARY} px-3`} disabled={busy}
                onClick={() => setMode('clear')} aria-label={`Xóa ${field.label}`}>
                Xóa
              </button>
            )}
          </div>
        )}
      </div>

      {mode === 'clear' && (
        <div role="group" aria-label={`Xóa ${field.label}`} className="mt-2 rounded-xl border border-border bg-muted/40 p-3">
          <p className="text-sm">Xóa &quot;{field.label}&quot; khỏi hồ sơ của bạn?</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void clear()}>Xóa thông tin này</button>
            <button type="button" className={BTN_SECONDARY} onClick={() => setMode('view')}>Giữ lại</button>
          </div>
        </div>
      )}

      {mode === 'edit' && field.input && (
        <form noValidate className="mt-2 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (canSave) void save(); }}>
          {isMultiText(field.input) ? (
            <div className="flex flex-col gap-1.5">
              <textarea aria-label={field.label} rows={4} className={FIELD_CLASS} value={draft as string}
                onChange={(e) => setDraft(e.target.value)} />
              <p className="text-xs text-muted-foreground">Mỗi dòng một mục (tối đa {maxItems(field.input)}).</p>
            </div>
          ) : (
            <FieldEditor input={field.input} label={field.label} draft={draft} onChange={setDraft} disabled={busy} />
          )}
          {(field.attribute_defs ?? [])
            .filter((a) => !(a.kind === 'province' && draft !== 'other_city'))
            .map((a) => (
              <AttributeInput key={a.key} attr={a} value={attrs[a.key] ?? attrDefault(a)}
                onChange={(v) => setAttrs((prev) => ({ ...prev, [a.key]: v }))} />
            ))}
          {err && <p role="alert" className="text-sm text-destructive">{err}</p>}
          <div className="flex gap-2">
            <button type="submit" className={BTN_PRIMARY} disabled={!canSave}>Lưu</button>
            <button type="button" className={BTN_SECONDARY} disabled={busy} onClick={() => setMode('view')}>Hủy</button>
          </div>
        </form>
      )}
    </li>
  );
}
