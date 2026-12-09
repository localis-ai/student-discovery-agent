'use client';

import Link from 'next/link';
import { ArrowLeft, Info } from 'lucide-react';
import { toast } from '@/components/ui/sonner';
import { ApiError } from '@/lib/api/errors';
import { errorMessage } from '@/features/knowledge/components/shared/error-message';
import { useConfirmProposal, useMyProfile, usePatchProfile, useWithdrawConsent, isNoProfile } from '../hooks/use-profile';
import { ConsentSection } from './consent-section';
import { FieldRow } from './field-row';
import { ProposalsSection } from './proposals-section';

const CONFLICT = 'Hồ sơ vừa thay đổi ở nơi khác, mình đã tải lại bản mới nhất. Bạn xem rồi thử lại nhé.';

/** Server messages that are already Vietnamese (e.g. the "phần tính cách" refusal) are shown as written. */
const message = (e: unknown) => errorMessage(e, e instanceof ApiError && (e.code === 'CONFLICT_REVISION' || e.code === 'CONFLICT_STALE_PROFILE_PROPOSAL') ? { 409: CONFLICT } : {});

function EmptyProfile() {
  return (
    <div className="rounded-2xl border border-border bg-card p-6 text-center">
      <p className="text-sm font-medium">Bạn chưa có hồ sơ nào được lưu.</p>
      <p className="mt-1 text-sm text-muted-foreground">Trò chuyện với mình một chút, những gì bạn xác nhận sẽ hiện ở đây.</p>
      <Link href="/chat" className="mt-4 inline-flex min-h-11 items-center rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground">
        Về trò chuyện
      </Link>
    </div>
  );
}

export function ProfilePage() {
  const query = useMyProfile();
  const patch = usePatchProfile();
  const confirm = useConfirmProposal();
  const withdraw = useWithdrawConsent();
  const busy = patch.isPending || confirm.isPending || withdraw.isPending;
  const data = query.data;

  const run = async <T,>(work: Promise<T>, ok: string): Promise<T> => {
    try {
      const result = await work;
      toast.success(ok);
      return result;
    } catch (error) {
      toast.error(message(error));
      throw error;
    }
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-4 px-4 py-6 md:py-10">
      <div>
        <Link href="/chat" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-primary md:min-h-9">
          <ArrowLeft className="h-4 w-4" aria-hidden />Quay lại trò chuyện
        </Link>
        <h1 className="mt-1 text-xl font-semibold">Hồ sơ của mình</h1>
        <p className="text-sm text-muted-foreground">Những gì mình biết về bạn. Bạn sửa hoặc xóa được bất cứ lúc nào.</p>
      </div>

      <p role="note" className="flex items-start gap-2 rounded-xl bg-muted px-3 py-2.5 text-sm text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>Hồ sơ chỉ lưu trên thiết bị/trình duyệt này. Nếu bạn xóa dữ liệu trình duyệt hoặc dùng thiết bị khác, bạn sẽ không thấy lại hồ sơ này.</span>
      </p>

      {query.isLoading && <p role="status" aria-busy="true" className="text-sm text-muted-foreground">Đang tải hồ sơ…</p>}
      {query.error && isNoProfile(query.error) && <EmptyProfile />}
      {query.error && !isNoProfile(query.error) && (
        <div role="alert" className="rounded-xl border px-4 py-3 text-sm">
          <p className="text-destructive">{errorMessage(query.error)}</p>
          <button type="button" className="mt-2 text-sm font-medium text-primary underline" onClick={() => void query.refetch()}>Thử lại</button>
        </div>
      )}

      {data && (
        <>
          <ProposalsSection
            proposals={data.pending_proposals}
            busy={busy}
            onConfirm={(id) => run(confirm.mutateAsync({ id, revision: data.profile_revision }), 'Đã ghi nhận, cảm ơn bạn!')}
          />
          {data.groups.map((g) => (
            <section key={g.group} aria-labelledby={`group-${g.group}`} className="rounded-2xl border border-border bg-card p-4 shadow-sm">
              <h2 id={`group-${g.group}`} className="text-base font-semibold">{g.label}</h2>
              {g.group === 'personality' && (
                <p className="mt-0.5 text-xs text-muted-foreground">Phần này đến từ bài trắc nghiệm nên bạn không sửa trực tiếp được.</p>
              )}
              <ul className="mt-1 divide-y divide-border">
                {g.fields.map((f) => (
                  <FieldRow
                    key={f.field_key}
                    field={f}
                    busy={busy}
                    onSave={(set) => run(patch.mutateAsync({ expected_profile_revision: data.profile_revision, set }), 'Đã lưu')}
                    onClear={() => run(patch.mutateAsync({ expected_profile_revision: data.profile_revision, clear: [f.field_key] }), 'Đã xóa')}
                  />
                ))}
              </ul>
            </section>
          ))}
          <ConsentSection
            contact={data.contact}
            consent={data.consent}
            busy={busy}
            onWithdraw={() => run(withdraw.mutateAsync(), 'Đã rút đồng ý chia sẻ')}
          />
        </>
      )}
    </main>
  );
}
