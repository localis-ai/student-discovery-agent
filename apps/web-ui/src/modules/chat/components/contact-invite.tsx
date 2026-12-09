'use client';

import { useRef, useState } from 'react';
import { api } from '@/lib/api/client';
import type { ContactInviteBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import { ContactForm } from './contact-form';
import { BTN_PRIMARY, BTN_SECONDARY } from './profile-editors';

interface PolicyResponse {
  policy_version: string;
  text_markdown: string;
  scopes: string[];
}

const SUMMARY =
  'Mình sẽ lưu số điện thoại và thông tin hồ sơ của bạn để tư vấn viên IHRD liên hệ. Bạn có thể rút lại đồng ý bất cứ lúc nào.';

/**
 * Lời mời để lại liên hệ. "Để lại liên hệ" mở ContactForm tại chỗ (cùng invitation_id, không tạo lượt mới);
 * block này không mang policy nên policy_version/scopes lấy từ GET /me/consent-policy khi mở form.
 * "Để sau" gửi dismiss_contact_invite rồi chuyển sang chỉ đọc. Không có `send` thì chỉ hiển thị.
 */
export function ContactInvite({ block, send }: { block: ContactInviteBlock; send?: SendFn }) {
  const [state, setState] = useState<'idle' | 'loading' | 'open' | 'dismissed'>('idle');
  const [policy, setPolicy] = useState<PolicyResponse | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const sentRef = useRef(false);

  const openForm = () => {
    setLoadFailed(false);
    if (policy) return setState('open');
    setState('loading');
    api
      .get<PolicyResponse>('me/consent-policy')
      .then((p) => {
        setPolicy(p);
        setState('open');
      })
      .catch(() => {
        setLoadFailed(true);
        setState('idle');
      });
  };

  const dismiss = () => {
    if (!send || sentRef.current) return;
    sentRef.current = true;
    setState('dismissed');
    send(
      { type: 'interaction', action: 'dismiss_contact_invite', payload: { invitation_id: block.invitation_id } },
      'Để sau nhé',
    );
  };

  if (state === 'open' && policy) {
    return (
      <ContactForm
        send={send}
        onCancel={() => setState('idle')}
        block={{
          block_id: block.block_id,
          type: 'contact_form',
          schema_version: 1,
          invitation_id: block.invitation_id,
          policy: { policy_version: policy.policy_version, summary: SUMMARY, scopes: policy.scopes },
          age_groups: ['under_16', '16_17', '18_plus'],
        }}
      />
    );
  }

  const locked = !send || state === 'dismissed';
  return (
    <div className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
      <p className="break-words text-sm font-medium">{block.benefit}</p>
      {state === 'dismissed' ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Ok, mình để sau nhé.
        </p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled={locked || state === 'loading'} onClick={openForm} className={BTN_PRIMARY}>
            Để lại liên hệ
          </button>
          <button type="button" disabled={locked} onClick={dismiss} className={BTN_SECONDARY}>
            Để sau
          </button>
        </div>
      )}
      {loadFailed && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          Chưa mở được form, bạn thử lại giúp mình nhé.
        </p>
      )}
    </div>
  );
}
