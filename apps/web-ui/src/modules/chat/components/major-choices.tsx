'use client';

import { useRef, useState } from 'react';
import type { MajorChoicesBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import { BTN_PRIMARY } from './profile-editors';

/**
 * Danh sách ngành để học sinh tích chọn. Gửi select_majors theo đúng thứ tự tích (ưu tiên trước), tối đa
 * `max_select`. Lựa chọn thay cho ngành đã lưu, nên ngành đã lưu được tích sẵn. Gửi xong chuyển sang chỉ đọc.
 * Không có `send` thì chỉ hiển thị.
 */
export function MajorChoices({ block, send }: { block: MajorChoicesBlock; send?: SendFn }) {
  const [picked, setPicked] = useState<string[]>(() => block.selected_ids ?? []);
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const locked = !send || sent;
  const full = picked.length >= block.max_select;

  const toggle = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id]));

  const save = () => {
    if (!send || sentRef.current || picked.length === 0) return;
    sentRef.current = true;
    setSent(true);
    const names = picked.map((id) => block.items.find((item) => item.major_id === id)?.name ?? id);
    send(
      { type: 'interaction', action: 'select_majors', payload: { major_ids: picked, block_id: block.block_id } },
      `Mình chọn: ${names.join(', ')}`,
      // Bị từ chối (danh sách đã cũ, lượt trùng): mở lại để học sinh chọn tiếp.
      () => {
        sentRef.current = false;
        setSent(false);
      },
    );
  };

  return (
    <fieldset className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
      <legend className="sr-only">{block.title}</legend>
      <p className="mb-3 text-sm font-semibold" aria-hidden="true">
        {block.title}
      </p>
      <ul className="flex flex-col gap-2">
        {block.items.map((item) => {
          const checked = picked.includes(item.major_id);
          return (
            <li key={item.major_id}>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-[:checked]:border-primary has-[:disabled]:cursor-default">
                <input
                  type="checkbox"
                  className="mt-1 h-4 w-4 shrink-0 accent-primary"
                  checked={checked}
                  disabled={locked || (full && !checked)}
                  onChange={() => toggle(item.major_id)}
                />
                <span className="min-w-0">
                  <span className="block break-words font-medium leading-snug">{item.name}</span>
                  {!item.ihrd_offered && (
                    <span className="mt-0.5 block text-xs font-medium text-destructive">IHRD chưa tuyển sinh</span>
                  )}
                  {item.summary && (
                    <span className="mt-1 block break-words text-sm text-muted-foreground">{item.summary}</span>
                  )}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {sent ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          Đã gửi lựa chọn của bạn.
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" disabled={locked || picked.length === 0} onClick={save} className={BTN_PRIMARY}>
            Lưu lựa chọn
          </button>
          <span className="text-xs tabular-nums text-muted-foreground">
            Đã chọn {picked.length}/{block.max_select}
          </span>
        </div>
      )}
    </fieldset>
  );
}
