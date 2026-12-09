'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/components/ui/sonner';
import { errorMessage } from '@/features/knowledge/components/shared/error-message';
import { PageTitle } from '@/features/knowledge/components/shared/page-title';
import { QueryState } from '@/features/knowledge/components/shared/query-state';
import { DeliveriesSection } from './deliveries-section';
import { useExportStudents, useStudentStats } from '../hooks/use-students';
import type { ExportFormat, StudentProfileStats } from '../types';

/** Vietnamese labels of profile field keys (contracts/catalogs/profile-fields.v1.json); unknown keys show the key. */
export const FIELD_LABELS: Record<string, string> = {
  display_name: 'Tên gọi', entry_level: 'Trình độ hiện tại', school_name: 'Trường', class_label: 'Lớp',
  home_province: 'Tỉnh/thành quê quán', gpa_latest: 'Điểm trung bình', subject_scores: 'Điểm theo môn',
  strong_subjects: 'Môn học tốt', favorite_subjects: 'Môn yêu thích', language_certificates: 'Chứng chỉ ngoại ngữ',
  other_certificates: 'Chứng chỉ khác', achievements: 'Thành tích', interested_career_groups: 'Nhóm ngành quan tâm',
  interested_occupations: 'Nghề quan tâm', shortlisted_programs: 'Chương trình đã lưu', budget_tier: 'Mức học phí',
  study_destination: 'Nơi học', study_mode: 'Hình thức học', other_constraints: 'Ràng buộc khác',
  house: 'Nhóm tính cách', strengths: 'Điểm mạnh',
};

function StatCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value.toLocaleString('vi-VN')}</p>
    </div>
  );
}

function Stats({ stats }: { stats: StudentProfileStats }) {
  const fields = Object.entries(stats.field_counts).sort((a, b) => b[1] - a[1]);
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Hồ sơ" value={stats.profiles} />
        <StatCard label="Có số điện thoại" value={stats.with_phone} />
        <StatCard label="Có đồng ý hiệu lực" value={stats.with_consent} />
      </div>
      <section aria-labelledby="field-fill-title" className="rounded-xl border bg-card p-4">
        <h2 id="field-fill-title" className="mb-3 text-sm font-semibold">Số hồ sơ đã có từng thông tin</h2>
        {fields.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có thông tin nào được lưu.</p>
        ) : (
          <ul className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {fields.map(([key, count]) => (
              <li key={key} className="flex items-center justify-between gap-2 border-b py-1">
                <span className="truncate">{FIELD_LABELS[key] ?? key}</span>
                <span className="font-medium tabular-nums">{count.toLocaleString('vi-VN')}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function StudentsPage() {
  const stats = useStudentStats();
  const exporter = useExportStudents();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const invalidRange = from !== '' && to !== '' && from > to;

  const download = (format: ExportFormat) =>
    exporter.mutate(
      { format, range: { updated_from: from || undefined, updated_to: to || undefined } },
      {
        onSuccess: filename => toast.success(`Đã tải ${filename}`),
        onError: error => toast.error(errorMessage(error)),
      },
    );
  const busy = exporter.isPending;

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle title="Học sinh" description="Hồ sơ học sinh đã đồng ý chia sẻ. Mỗi lần tải được ghi nhật ký." />
      <div className="mb-6 flex flex-wrap items-end gap-3 rounded-xl border bg-card p-4">
        <div className="space-y-1.5">
          <Label htmlFor="updated-from">Cập nhật từ ngày</Label>
          <Input id="updated-from" type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="updated-to">Đến ngày</Label>
          <Input id="updated-to" type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} />
        </div>
        <div className="flex gap-2">
          <Button onClick={() => download('csv')} disabled={busy || invalidRange}>
            <Download className="h-4 w-4" aria-hidden />Tải CSV
          </Button>
          <Button variant="outline" onClick={() => download('json')} disabled={busy || invalidRange}>
            <Download className="h-4 w-4" aria-hidden />Tải JSON
          </Button>
        </div>
        {invalidRange && <p role="alert" className="w-full text-sm text-destructive">Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.</p>}
      </div>
      <QueryState query={stats}>{data => <Stats stats={data} />}</QueryState>
      <DeliveriesSection />
    </div>
  );
}
