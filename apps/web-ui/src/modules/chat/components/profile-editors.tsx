'use client';

import { useId, useState } from 'react';
import { PROVINCES } from '../data/provinces';
import { SUBJECTS } from '../data/subjects';
import type { z } from 'zod';
import type { profileInputSchema } from '../schemas/blocks';

export type ProfileInput = z.infer<typeof profileInputSchema>;

const DEFAULT_MAX_SCORES = 15;
const DEFAULT_MAX_MULTI = 5;
const DEFAULT_MAX_TEXT = 200;
const DEFAULT_CERT_TYPES = [
  { value: 'IELTS', label: 'IELTS' },
  { value: 'TOEFL iBT', label: 'TOEFL iBT' },
  { value: 'TOEIC', label: 'TOEIC' },
  { value: 'VSTEP', label: 'VSTEP' },
  { value: 'Cambridge', label: 'Cambridge' },
  { value: 'other', label: 'Khác' },
];

export const CHIP_CLASS =
  'min-h-11 rounded-full border px-4 py-2 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 md:min-h-9 md:py-1.5';
const CHIP_OFF = 'border-border bg-card text-foreground hover:bg-muted';
const CHIP_ON = 'border-primary bg-primary-subtle text-primary';
export const FIELD_CLASS =
  'min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 md:min-h-9';
export const BTN_PRIMARY =
  'min-h-11 rounded-full bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-9';
export const BTN_SECONDARY =
  'min-h-11 rounded-full border border-border bg-card px-5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-9';

/** Bỏ dấu, hạ chữ thường, đ -> d: "Đồng Tháp" ~ "dong thap". */
export function normalizeSearch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function searchProvinces(query: string) {
  const q = normalizeSearch(query);
  if (!q) return PROVINCES;
  return PROVINCES.filter(
    (p) => normalizeSearch(p.name).includes(q) || p.aliases.some((a) => normalizeSearch(a).includes(q)),
  );
}

/** Điểm: nhận dấu phẩy, 0–10, tối đa 1 số thập phân. Trả null nếu không hợp lệ. */
export function parseScore(raw: string): number | null {
  const t = raw.trim().replace(',', '.');
  if (!/^\d{1,2}(\.\d)?$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= 10 ? n : null;
}

// ---- Draft model ----------------------------------------------------------------------------------------
export interface ScoreRow {
  subject: string;
  score: string;
}
export interface CertRow {
  type: string;
  score: string;
  year: string;
}
/** Giá trị đang nhập: score là chuỗi thô, hàng của subject_scores/certificate_list giữ chuỗi để gõ dở không mất. */
export type Draft = string | string[] | ScoreRow[] | CertRow[];

function maxOf(input: ProfileInput, fallback: number): number {
  const m = (input as Record<string, unknown>).max ?? (input as Record<string, unknown>).max_items;
  return typeof m === 'number' && m > 0 ? m : fallback;
}
function maxLengthOf(input: ProfileInput): number {
  const m = (input as Record<string, unknown>).maxLength ?? (input as Record<string, unknown>).max_length;
  return typeof m === 'number' && m > 0 ? m : DEFAULT_MAX_TEXT;
}

export function initialDraft(input: ProfileInput, value?: unknown): Draft {
  switch (input.kind) {
    case 'enum':
    case 'province':
    case 'text':
      return typeof value === 'string' ? value : '';
    case 'score':
      return typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
    case 'multi_enum':
    case 'subject_list':
      return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    case 'subject_scores':
      return Array.isArray(value)
        ? value.map((r) => ({
            subject: String((r as { subject?: unknown }).subject ?? ''),
            score: String((r as { score?: unknown }).score ?? ''),
          }))
        : [];
    case 'certificate_list':
      return Array.isArray(value)
        ? value.map((r) => ({
            type: String((r as { type?: unknown }).type ?? ''),
            score: String((r as { score?: unknown }).score ?? ''),
            year: String((r as { year?: unknown }).year ?? ''),
          }))
        : [];
  }
}

export function isDraftEmpty(draft: Draft): boolean {
  return typeof draft === 'string' ? draft.trim() === '' : draft.length === 0;
}

/** Thông báo lỗi tiếng Việt, hoặc null nếu hợp lệ (rỗng coi là hợp lệ, form quyết định có bắt buộc hay không). */
export function draftError(input: ProfileInput, draft: Draft): string | null {
  if (isDraftEmpty(draft)) return null;
  switch (input.kind) {
    case 'score':
      return parseScore(draft as string) === null ? 'Điểm phải từ 0 đến 10 (tối đa 1 số lẻ).' : null;
    case 'subject_scores': {
      const rows = draft as ScoreRow[];
      for (const r of rows) {
        if (!r.subject) return 'Chọn môn cho từng dòng.';
        if (parseScore(r.score) === null) return 'Điểm phải từ 0 đến 10 (tối đa 1 số lẻ).';
      }
      return new Set(rows.map((r) => r.subject)).size === rows.length ? null : 'Mỗi môn chỉ nhập một lần.';
    }
    case 'certificate_list': {
      for (const r of draft as CertRow[]) {
        if (!r.type) return 'Chọn loại chứng chỉ.';
        if (r.score.trim() === '' || Number.isNaN(Number(r.score.trim().replace(',', '.'))))
          return 'Nhập điểm chứng chỉ.';
        if (!/^(19|20)\d{2}$/.test(r.year.trim())) return 'Năm không hợp lệ.';
      }
      return null;
    }
    default:
      return null;
  }
}

export function draftToValue(input: ProfileInput, draft: Draft): unknown {
  switch (input.kind) {
    case 'score':
      return parseScore(draft as string);
    case 'subject_scores':
      return (draft as ScoreRow[]).map((r) => ({ subject: r.subject, score: parseScore(r.score) }));
    case 'certificate_list':
      return (draft as CertRow[]).map((r) => ({
        type: r.type,
        score: Number(r.score.trim().replace(',', '.')),
        year: Number(r.year.trim()),
      }));
    case 'text':
      return (draft as string).trim();
    default:
      return draft;
  }
}

// ---- Editors --------------------------------------------------------------------------------------------
interface EditorProps {
  input: ProfileInput;
  draft: Draft;
  onChange: (d: Draft) => void;
  label: string;
  disabled?: boolean;
}

function Chips({
  options,
  selected,
  onToggle,
  disabled,
  label,
}: {
  options: { value: string; label: string }[];
  selected: string[];
  onToggle: (value: string) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((o) => {
        const on = selected.includes(o.value);
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onToggle(o.value)}
            className={`${CHIP_CLASS} ${on ? CHIP_ON : CHIP_OFF}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function toggleIn(list: string[], value: string, max: number): string[] {
  if (list.includes(value)) return list.filter((v) => v !== value);
  return list.length >= max ? list : [...list, value];
}

/** Chọn tỉnh/thành có tìm không dấu. `multiple` dùng cho thuộc tính target_provinces (≤ max). */
export function ProvincePicker({
  selected,
  onChange,
  label,
  disabled,
  multiple = false,
  max = 3,
}: {
  selected: string[];
  onChange: (codes: string[]) => void;
  label: string;
  disabled?: boolean;
  multiple?: boolean;
  max?: number;
}) {
  const [query, setQuery] = useState('');
  const listId = useId();
  const results = searchProvinces(query);
  const nameOf = (code: string) => PROVINCES.find((p) => p.code === code)?.name ?? code;

  return (
    <div className="flex flex-col gap-2">
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {selected.map((code) => (
            <button
              key={code}
              type="button"
              disabled={disabled}
              aria-label={`Bỏ chọn ${nameOf(code)}`}
              onClick={() => onChange(selected.filter((c) => c !== code))}
              className={`${CHIP_CLASS} ${CHIP_ON}`}
            >
              {nameOf(code)} ×
            </button>
          ))}
        </div>
      )}
      <input
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-label={`Tìm ${label}`}
        placeholder="Gõ tên tỉnh/thành, không cần dấu"
        value={query}
        disabled={disabled}
        onChange={(e) => setQuery(e.target.value)}
        className={FIELD_CLASS}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={label}
        className="max-h-44 overflow-y-auto rounded-xl border border-border bg-card"
      >
        {results.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">Không tìm thấy.</li>}
        {results.map((p) => {
          const on = selected.includes(p.code);
          return (
            <li key={p.code} role="option" aria-selected={on}>
              <button
                type="button"
                disabled={disabled || (multiple && !on && selected.length >= max)}
                onClick={() => {
                  if (multiple) onChange(toggleIn(selected, p.code, max));
                  else onChange([p.code]);
                  setQuery('');
                }}
                className={`flex min-h-11 w-full items-center justify-between px-3 text-left text-sm hover:bg-muted disabled:opacity-50 md:min-h-9 ${on ? 'font-semibold text-primary' : ''}`}
              >
                {p.name}
                {on && <span aria-hidden="true">✓</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function FieldEditor({ input, draft, onChange, label, disabled }: EditorProps) {
  const options = input.options ?? [];

  switch (input.kind) {
    case 'enum':
      return (
        <Chips
          label={label}
          options={options}
          selected={[draft as string]}
          disabled={disabled}
          onToggle={(v) => onChange(draft === v ? '' : v)}
        />
      );

    case 'multi_enum': {
      const max = maxOf(input, DEFAULT_MAX_MULTI);
      return (
        <div className="flex flex-col gap-1.5">
          <Chips
            label={label}
            options={options}
            selected={draft as string[]}
            disabled={disabled}
            onToggle={(v) => onChange(toggleIn(draft as string[], v, max))}
          />
          <p className="text-xs text-muted-foreground">Chọn tối đa {max}.</p>
        </div>
      );
    }

    case 'subject_list': {
      const max = maxOf(input, DEFAULT_MAX_MULTI);
      return (
        <div className="flex flex-col gap-1.5">
          <Chips
            label={label}
            options={SUBJECTS.map((s) => ({ value: s.code, label: s.name }))}
            selected={draft as string[]}
            disabled={disabled}
            onToggle={(v) => onChange(toggleIn(draft as string[], v, max))}
          />
          <p className="text-xs text-muted-foreground">Chọn tối đa {max} môn.</p>
        </div>
      );
    }

    case 'province':
      return (
        <ProvincePicker
          label={label}
          selected={draft ? [draft as string] : []}
          disabled={disabled}
          onChange={(codes) => onChange(codes[0] ?? '')}
        />
      );

    case 'score': {
      const bad = !isDraftEmpty(draft) && parseScore(draft as string) === null;
      return (
        <input
          inputMode="decimal"
          aria-label={label}
          aria-invalid={bad || undefined}
          placeholder="Ví dụ 8,5"
          value={draft as string}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={FIELD_CLASS}
        />
      );
    }

    case 'text':
      return (
        <input
          aria-label={label}
          maxLength={maxLengthOf(input)}
          value={draft as string}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={FIELD_CLASS}
        />
      );

    case 'subject_scores': {
      const rows = draft as ScoreRow[];
      const max = maxOf(input, DEFAULT_MAX_SCORES);
      const set = (i: number, patch: Partial<ScoreRow>) =>
        onChange(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
      return (
        <div className="flex flex-col gap-2">
          {rows.map((r, i) => (
            <div key={i} className="flex gap-2">
              <select
                aria-label={`Môn ${i + 1}`}
                value={r.subject}
                disabled={disabled}
                onChange={(e) => set(i, { subject: e.target.value })}
                className={`${FIELD_CLASS} flex-1`}
              >
                <option value="">Chọn môn</option>
                {SUBJECTS.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.name}
                  </option>
                ))}
              </select>
              <input
                inputMode="decimal"
                aria-label={`Điểm môn ${i + 1}`}
                placeholder="Điểm"
                value={r.score}
                disabled={disabled}
                onChange={(e) => set(i, { score: e.target.value })}
                className={`${FIELD_CLASS} w-20 shrink-0`}
              />
              <button
                type="button"
                aria-label={`Xóa dòng ${i + 1}`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((_, idx) => idx !== i))}
                className={BTN_SECONDARY + ' px-3'}
              >
                ×
              </button>
            </div>
          ))}
          {rows.length < max && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange([...rows, { subject: '', score: '' }])}
              className={`${BTN_SECONDARY} self-start`}
            >
              + Thêm môn
            </button>
          )}
        </div>
      );
    }

    case 'certificate_list': {
      const rows = draft as CertRow[];
      const types = options.length > 0 ? options : DEFAULT_CERT_TYPES;
      const set = (i: number, patch: Partial<CertRow>) =>
        onChange(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
      return (
        <div className="flex flex-col gap-2">
          {rows.map((r, i) => (
            <div key={i} className="flex flex-wrap gap-2">
              <select
                aria-label={`Loại chứng chỉ ${i + 1}`}
                value={r.type}
                disabled={disabled}
                onChange={(e) => set(i, { type: e.target.value })}
                className={`${FIELD_CLASS} min-w-32 flex-1`}
              >
                <option value="">Chọn loại</option>
                {types.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              <input
                inputMode="decimal"
                aria-label={`Điểm chứng chỉ ${i + 1}`}
                placeholder="Điểm"
                value={r.score}
                disabled={disabled}
                onChange={(e) => set(i, { score: e.target.value })}
                className={`${FIELD_CLASS} w-20 shrink-0`}
              />
              <input
                inputMode="numeric"
                aria-label={`Năm cấp chứng chỉ ${i + 1}`}
                placeholder="Năm"
                maxLength={4}
                value={r.year}
                disabled={disabled}
                onChange={(e) => set(i, { year: e.target.value })}
                className={`${FIELD_CLASS} w-20 shrink-0`}
              />
              <button
                type="button"
                aria-label={`Xóa chứng chỉ ${i + 1}`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((_, idx) => idx !== i))}
                className={BTN_SECONDARY + ' px-3'}
              >
                ×
              </button>
            </div>
          ))}
          {rows.length < 5 && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange([...rows, { type: '', score: '', year: '' }])}
              className={`${BTN_SECONDARY} self-start`}
            >
              + Thêm chứng chỉ
            </button>
          )}
        </div>
      );
    }
  }
}
