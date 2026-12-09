'use client';

import { useState } from 'react';
import { BTN_PRIMARY, BTN_SECONDARY } from '@/modules/chat/components/profile-editors';
import { formatWhen } from '../labels';
import type { MyProfile } from '../types';

/**
 * Contact and consent. Withdrawing takes two deliberate steps and says plainly that what was already sent
 * to the advisory partner cannot be recalled (webhook.md): the student decides knowing that.
 */
export function ConsentSection({
  contact, consent, busy, onWithdraw,
}: {
  contact: MyProfile['contact'];
  consent: MyProfile['consent'];
  busy: boolean;
  onWithdraw: () => Promise<unknown>;
}) {
  const [step, setStep] = useState<'idle' | 'confirm'>('idle');
  const [failed, setFailed] = useState(false);

  const withdraw = async () => {
    setFailed(false);
    try {
      await onWithdraw();
      setStep('idle');
    } catch {
      setFailed(true);
    }
  };

  return (
    <section aria-labelledby="contact-title" className="rounded-2xl border border-border bg-card p-4 shadow-sm">
      <h2 id="contact-title" className="text-base font-semibold">Liên hệ</h2>

      {contact.present ? (
        <dl className="mt-2 text-sm">
          <dt className="text-xs font-medium text-muted-foreground">Số điện thoại</dt>
          <dd className="mt-0.5 font-medium">
            {contact.phone_masked}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {contact.verification === 'verified' ? 'Đã xác minh' : 'Chưa xác minh'}
            </span>
          </dd>
        </dl>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">Bạn chưa để lại số điện thoại.</p>
      )}

      <div className="mt-3 border-t border-border pt-3">
        {consent.status === 'granted' && (
          <>
            <p className="text-sm">
              Bạn đã đồng ý chia sẻ thông tin liên hệ và hồ sơ cho tư vấn viên
              {consent.granted_at ? ` (từ ${formatWhen(consent.granted_at)})` : ''}.
            </p>
            {step === 'idle' ? (
              <button type="button" className={`${BTN_SECONDARY} mt-3`} disabled={busy} onClick={() => setStep('confirm')}>
                Rút đồng ý chia sẻ
              </button>
            ) : (
              <div role="alertdialog" aria-labelledby="withdraw-title" aria-describedby="withdraw-desc"
                className="mt-3 rounded-xl border border-destructive/40 bg-destructive/5 p-3">
                <p id="withdraw-title" className="text-sm font-semibold">Rút đồng ý chia sẻ?</p>
                <p id="withdraw-desc" className="mt-1 text-sm">
                  Từ giờ mình sẽ không gửi hồ sơ của bạn cho tư vấn viên nữa và tư vấn viên sẽ được báo là bạn đã rút đồng ý.
                  Thông tin đã gửi trước đây thì không thu hồi được.
                </p>
                {failed && <p role="alert" className="mt-2 text-sm text-destructive">Chưa rút được, bạn thử lại giúp mình nhé.</p>}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void withdraw()}>
                    Rút đồng ý
                  </button>
                  <button type="button" className={BTN_SECONDARY} disabled={busy} onClick={() => { setStep('idle'); setFailed(false); }}>
                    Giữ nguyên
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {consent.status === 'withdrawn' && (
          <p className="text-sm">
            Bạn đã rút đồng ý{consent.withdrawn_at ? ` ngày ${formatWhen(consent.withdrawn_at)}` : ''}. Mình không chia sẻ hồ sơ của bạn nữa.
          </p>
        )}
        {consent.status === 'none' && (
          <p className="text-sm text-muted-foreground">Bạn chưa chia sẻ thông tin liên hệ cho tư vấn viên nên hồ sơ chưa được gửi đi đâu.</p>
        )}
      </div>
    </section>
  );
}
