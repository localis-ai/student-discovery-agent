'use client';

import { BTN_PRIMARY } from '@/modules/chat/components/profile-editors';
import type { ProfileProposal } from '../types';

/** Things the assistant noted in chat but the student has not confirmed yet. */
export function ProposalsSection({
  proposals, busy, onConfirm,
}: {
  proposals: ProfileProposal[];
  busy: boolean;
  onConfirm: (id: string) => Promise<unknown>;
}) {
  if (proposals.length === 0) return null;
  return (
    <section aria-labelledby="proposals-title" className="rounded-2xl border border-primary/30 bg-primary-subtle p-4">
      <h2 id="proposals-title" className="text-base font-semibold">Mình đang chờ bạn xác nhận</h2>
      <p className="mt-0.5 text-sm text-muted-foreground">Mình nghe được trong lúc trò chuyện, bạn xem có đúng không nhé.</p>
      <ul className="mt-3 space-y-3">
        {proposals.map((p) => (
          <li key={p.proposal_id} className="rounded-xl border border-border bg-card p-3">
            <ul className="text-sm">
              {p.fields.map((f) => (
                <li key={f.field_key}><span className="text-muted-foreground">{f.label}: </span><span className="font-medium">{f.display}</span></li>
              ))}
            </ul>
            <button type="button" className={`${BTN_PRIMARY} mt-2`} disabled={busy} onClick={() => void onConfirm(p.proposal_id).catch(() => undefined)}>
              Đúng rồi, xác nhận
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
