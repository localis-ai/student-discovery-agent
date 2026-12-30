'use client';

import { useRef, useState } from 'react';
import type { OccupationListBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import { BTN_PRIMARY, BTN_SECONDARY } from './profile-editors';

/**
 * Nghề và ngách của một ngành. Bấm tên ngách hoặc "Xem" để mở thẻ (view_occupation); tích rồi "Lưu nghề quan tâm"
 * để ghi hồ sơ (select_occupations). Gửi lựa chọn xong chỉ khóa phần tích, vẫn mở được thẻ.
 */
export function OccupationList({ block, send }: { block: OccupationListBlock; send?: SendFn }) {
  const [picked, setPicked] = useState<string[]>(() => block.selected_ids ?? []);
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const full = picked.length >= block.max_select;

  const toggle = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id]));

  const view = (id: string, name: string) =>
    send?.(
      { type: 'interaction', action: 'view_occupation', payload: { occupation_id: id, block_id: block.block_id } },
      `Cho mình xem: ${name}`,
    );

  const save = () => {
    if (!send || sentRef.current || picked.length === 0) return;
    sentRef.current = true;
    setSent(true);
    const names = picked.map((id) => block.items.find((item) => item.occupation_id === id)?.name ?? id);
    send(
      {
        type: 'interaction',
        action: 'select_occupations',
        payload: { occupation_ids: picked, block_id: block.block_id },
      },
      `Mình quan tâm: ${names.join(', ')}`,
      // Bị từ chối (danh sách đã cũ): mở lại để học sinh chọn tiếp.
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
          const checked = picked.includes(item.occupation_id);
          return (
            <li key={item.occupation_id} className="rounded-xl border border-border p-3">
              <div className="flex items-start gap-3">
                <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4 shrink-0 accent-primary"
                    checked={checked}
                    disabled={!send || sent || (full && !checked)}
                    onChange={() => toggle(item.occupation_id)}
                  />
                  <span className="min-w-0">
                    <span className="block break-words font-medium leading-snug">{item.name}</span>
                    {item.one_liner && (
                      <span className="mt-1 block break-words text-sm text-muted-foreground">{item.one_liner}</span>
                    )}
                  </span>
                </label>
                <button
                  type="button"
                  aria-label={`Xem nghề ${item.name}`}
                  disabled={!send}
                  onClick={() => view(item.occupation_id, item.name)}
                  className={BTN_SECONDARY}
                >
                  Xem
                </button>
              </div>
              {(item.niches?.length ?? 0) > 0 && (
                <div className="mt-2 flex flex-wrap gap-2 pl-7">
                  {item.niches!.map((niche) => (
                    <button
                      key={niche.niche_id}
                      type="button"
                      disabled={!send}
                      onClick={() => view(niche.niche_id, niche.name)}
                      className={BTN_SECONDARY}
                    >
                      {niche.name}
                    </button>
                  ))}
                </div>
              )}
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
          <button type="button" disabled={!send || picked.length === 0} onClick={save} className={BTN_PRIMARY}>
            Lưu nghề quan tâm
          </button>
          <span className="text-xs tabular-nums text-muted-foreground">
            Đã chọn {picked.length}/{block.max_select}
          </span>
        </div>
      )}
    </fieldset>
  );
}
