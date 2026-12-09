'use client';

import { useState } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/sonner';
import { errorMessage } from '@/features/knowledge/components/shared/error-message';
import { QueryState } from '@/features/knowledge/components/shared/query-state';
import { useProfileDeliveries, useRetryDelivery } from '../hooks/use-students';
import type { DeliveryStatus, ProfileDelivery } from '../types';

const STATUS_LABEL: Record<DeliveryStatus, string> = { pending: 'Đang chờ', sent: 'Đã gửi', failed: 'Thất bại' };
const KIND_LABEL: Record<string, string> = { 'profile.updated': 'Cập nhật hồ sơ', 'consent.withdrawn': 'Rút đồng ý' };
const STATUS_CLASS: Record<DeliveryStatus, string> = {
  pending: 'bg-muted text-foreground', sent: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  failed: 'bg-destructive/10 text-destructive',
};

/** `consent_withdrawn` -> readable; `http_503` and `timeout` stay as the server wrote them. */
const errorText = (e: string | null) => (e === 'consent_withdrawn' ? 'Học sinh đã rút đồng ý' : e ?? '');

const when = (iso: string) => new Date(iso).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });

/** The server refuses these anyway (409); hiding the button saves the admin a pointless click. */
export const canRetry = (d: ProfileDelivery) => d.status === 'failed' && d.last_error !== 'consent_withdrawn';

export function DeliveriesSection() {
  const [status, setStatus] = useState<DeliveryStatus | ''>('');
  const query = useProfileDeliveries(status || undefined);
  const retry = useRetryDelivery();
  const [retrying, setRetrying] = useState<string | null>(null);

  const doRetry = (d: ProfileDelivery) => {
    setRetrying(d.delivery_id);
    retry.mutate(d.delivery_id, {
      onSuccess: () => toast.success('Đã xếp lịch gửi lại'),
      onError: error => toast.error(errorMessage(error)),
      onSettled: () => setRetrying(null),
    });
  };

  const pages = query.data?.pages ?? [];
  const items = pages.flatMap(p => p.items);
  const webhookConfigured = pages[0]?.webhook_configured;

  return (
    <section aria-labelledby="deliveries-title" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="deliveries-title" className="text-base font-semibold">Gửi hồ sơ cho đối tác</h2>
          <p className="text-sm text-muted-foreground">Các bản gửi qua webhook, mới nhất trước. Không hiển thị nội dung hồ sơ.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="delivery-status">Trạng thái</Label>
          <select
            id="delivery-status"
            value={status}
            onChange={e => setStatus(e.target.value as DeliveryStatus | '')}
            className="flex h-9 w-40 rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="">Tất cả</option>
            <option value="pending">Đang chờ</option>
            <option value="sent">Đã gửi</option>
            <option value="failed">Thất bại</option>
          </select>
        </div>
      </div>

      {webhookConfigured === false && (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>Chưa cấu hình webhook gửi hồ sơ nên chưa có gì được gửi đi; các bản gửi vẫn nằm ở trạng thái đang chờ.</p>
        </div>
      )}

      <QueryState query={query} isEmpty={() => items.length === 0} empty={<p className="py-6 text-center text-sm text-muted-foreground">Chưa có bản gửi nào.</p>}>
        {() => (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Thời điểm</TableHead><TableHead>Loại</TableHead><TableHead>Học sinh</TableHead>
                  <TableHead>Trạng thái</TableHead><TableHead className="text-right">Lần gửi</TableHead>
                  <TableHead>Lỗi / lần tới</TableHead><TableHead><span className="sr-only">Thao tác</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map(d => (
                  <TableRow key={d.delivery_id}>
                    <TableCell className="whitespace-nowrap">{when(d.created_at)}</TableCell>
                    <TableCell>{KIND_LABEL[d.kind] ?? d.kind}</TableCell>
                    <TableCell className="font-mono text-xs">{d.student_ref}</TableCell>
                    <TableCell>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[d.status]}`}>{STATUS_LABEL[d.status]}</span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{d.attempts}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {d.status === 'pending' ? `Lần tới ${when(d.next_attempt_at)}` : d.status === 'sent' && d.sent_at ? `Gửi lúc ${when(d.sent_at)}` : errorText(d.last_error)}
                      {d.status === 'pending' && d.last_error ? ` (${errorText(d.last_error)})` : ''}
                    </TableCell>
                    <TableCell className="text-right">
                      {canRetry(d) && (
                        <Button size="sm" variant="outline" disabled={retrying === d.delivery_id}
                          aria-label={`Gửi lại bản gửi của ${d.student_ref}`} onClick={() => doRetry(d)}>
                          <RotateCw className="h-4 w-4" aria-hidden />Gửi lại
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {query.hasNextPage && (
              <Button variant="outline" size="sm" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
                Tải thêm
              </Button>
            )}
          </>
        )}
      </QueryState>
    </section>
  );
}
