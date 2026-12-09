'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import type { ContactFormBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import { ChatMarkdown } from './chat-markdown';
import { BTN_PRIMARY, BTN_SECONDARY, FIELD_CLASS } from './profile-editors';

type AgeGroup = 'under_16' | '16_17' | '18_plus';
const AGE_LABEL: Record<AgeGroup, string> = { under_16: 'Dưới 16', '16_17': '16–17', '18_plus': 'Từ 18' };
const PHONE_ERROR = 'Số điện thoại chưa đúng rồi, bạn nhập số di động 10 số (vd 0901234567) giúp mình nhé.';
const FALLBACK_ERROR = 'Chưa gửi được, bạn thử lại giúp mình nhé.';

/**
 * Chuẩn hóa SĐT di động VN về dạng 0xxxxxxxxx; trả null nếu sai.
 * Nhận 0xxxxxxxxx / +84 / 84, có thể kèm khoảng trắng, dấu chấm, gạch. Đầu số 3,5,7,8,9; 10 số.
 * Server vẫn là nơi chuẩn hóa cuối cùng: client chỉ dùng để chặn lỗi sớm và che số.
 */
export function normalizeVnPhone(raw: string): string | null {
  const compact = raw.replace(/[\s.\-()]/g, '');
  const m = /^(?:\+84|84|0)([35789]\d{8})$/.exec(compact);
  return m ? `0${m[1]}` : null;
}

/** 0901234567 -> 090***4567 */
export function maskPhone(national: string): string {
  return `${national.slice(0, 3)}***${national.slice(-4)}`;
}

interface Policy {
  policy_version: string;
  text_markdown: string;
  scopes: string[];
}

/**
 * Form để lại liên hệ. Chỉ gửi submit_contact khi SĐT hợp lệ, đã tích đồng ý, và (dưới 16) đã tích giám hộ.
 * Gửi xong chuyển sang chỉ đọc (SĐT che). Nếu lượt bị server từ chối (vd 422 VAL_INVALID_PHONE,
 * VAL_CONSENT_REQUIRED) thì mở lại và hiện thông điệp server. Không có `send` thì chỉ hiển thị.
 */
export function ContactForm({
  block,
  send,
  onCancel,
}: {
  block: ContactFormBlock;
  send?: SendFn;
  onCancel?: () => void;
}) {
  const uid = useId();
  const [phone, setPhone] = useState(block.prefill_phone ?? '');
  const [touched, setTouched] = useState(false);
  const [age, setAge] = useState<AgeGroup | null>(null);
  const [consent, setConsent] = useState(false);
  const [guardian, setGuardian] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const sentRef = useRef(false);

  const [showFull, setShowFull] = useState(false);
  const [fullText, setFullText] = useState<string | null>(null);
  const [fullFailed, setFullFailed] = useState(false);
  const [fullLoading, setFullLoading] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const toggleFull = () => {
    const next = !showFull;
    setShowFull(next);
    if (next && fullText === null && !fullLoading) {
      setFullLoading(true);
      setFullFailed(false);
      api
        .get<Policy>('me/consent-policy')
        .then((p) => mounted.current && setFullText(p.text_markdown))
        // Lỗi tải thì ẩn nội dung đầy đủ, vẫn còn bản tóm tắt.
        .catch(() => {
          if (!mounted.current) return;
          setFullFailed(true);
          setShowFull(false);
        })
        .finally(() => mounted.current && setFullLoading(false));
    }
  };

  const normalized = normalizeVnPhone(phone);
  const phoneError = touched && !normalized ? PHONE_ERROR : null;
  const underAge = age === 'under_16';
  const ready = normalized !== null && age !== null && consent && (!underAge || guardian);
  const locked = done !== null || !send;

  const submit = () => {
    if (!send || sentRef.current || !ready || !age || !normalized) return;
    sentRef.current = true;
    setServerError(null);
    setDone(maskPhone(normalized));
    send(
      {
        type: 'interaction',
        action: 'submit_contact',
        payload: {
          ...(block.invitation_id ? { invitation_id: block.invitation_id } : {}),
          phone: phone.trim(),
          age_group: age,
          guardian_confirmed: underAge ? guardian : false,
          consent: { policy_version: block.policy.policy_version, scopes: block.policy.scopes },
        },
      },
      'Mình để lại số liên hệ nhé',
      (error) => {
        // Lượt bị từ chối: mở lại form để bạn sửa và gửi lại.
        sentRef.current = false;
        if (!mounted.current) return;
        setDone(null);
        setServerError(error instanceof ApiError && error.message ? error.message : FALLBACK_ERROR);
      },
    );
  };

  if (done !== null) {
    return (
      <div className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
        <p role="status" className="text-sm font-semibold">
          Cảm ơn bạn! Tư vấn viên IHRD sẽ liên hệ sớm nhé
        </p>
        <p className="mt-1 text-sm text-muted-foreground">Số của bạn: {done}</p>
      </div>
    );
  }

  const ageGroups = block.age_groups as AgeGroup[];
  return (
    <form
      className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        submit();
      }}
    >
      <p className="text-sm font-semibold">Để lại số liên hệ để tư vấn viên IHRD nhắn bạn nhé</p>

      <div>
        <label htmlFor={`${uid}-phone`} className="mb-1.5 block text-xs font-medium text-muted-foreground">
          Số điện thoại
        </label>
        <input
          id={`${uid}-phone`}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          value={phone}
          disabled={locked}
          onChange={(e) => setPhone(e.target.value)}
          onBlur={() => setTouched(true)}
          aria-invalid={phoneError ? true : undefined}
          className={FIELD_CLASS}
          placeholder="0901 234 567"
        />
        {phoneError && (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {phoneError}
          </p>
        )}
      </div>

      <fieldset>
        <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Bạn thuộc nhóm tuổi nào?</legend>
        <div className="flex flex-wrap gap-2">
          {ageGroups.map((g) => (
            <label
              key={g}
              className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium md:min-h-9 ${
                age === g ? 'border-primary bg-primary-subtle text-primary' : 'border-border bg-card'
              }`}
            >
              <input
                type="radio"
                name={`${uid}-age`}
                value={g}
                checked={age === g}
                disabled={locked}
                onChange={() => setAge(g)}
              />
              {AGE_LABEL[g]}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="rounded-xl bg-muted/50 p-3 text-sm">
        <p className="break-words">{block.policy.summary}</p>
        {!fullFailed && (
        <button
          type="button"
          onClick={toggleFull}
          aria-expanded={showFull}
          className="mt-1 text-sm font-medium text-primary underline-offset-2 hover:underline"
        >
          {showFull ? 'Ẩn bớt' : 'Xem đầy đủ'}
        </button>
        )}
        {showFull && fullLoading && <p className="mt-2 text-muted-foreground">Đang tải…</p>}
        {showFull && fullText && (
          <div className="mt-2" data-testid="consent-full">
            <ChatMarkdown source={fullText} />
          </div>
        )}
      </div>

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={consent}
          disabled={locked}
          onChange={(e) => setConsent(e.target.checked)}
        />
        <span>Mình đồng ý để IHRD lưu và dùng thông tin trên để liên hệ tư vấn.</span>
      </label>

      {underAge && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={guardian}
            disabled={locked}
            onChange={(e) => setGuardian(e.target.checked)}
          />
          <span>Mình đã được bố mẹ hoặc người giám hộ đồng ý cho để lại thông tin.</span>
        </label>
      )}

      {serverError && (
        <p role="alert" className="text-sm text-destructive">
          {serverError}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={locked || !ready} className={BTN_PRIMARY}>
          Gửi cho IHRD
        </button>
        {onCancel && (
          <button type="button" disabled={locked} onClick={onCancel} className={BTN_SECONDARY}>
            Quay lại
          </button>
        )}
      </div>
    </form>
  );
}
