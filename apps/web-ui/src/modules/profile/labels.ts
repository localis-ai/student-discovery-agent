import type { FieldSource } from './types';

export const SOURCE_LABEL: Record<FieldSource, string> = {
  student_confirmed: 'Bạn xác nhận trong chat',
  student_form: 'Bạn nhập',
  assessment: 'Từ bài trắc nghiệm',
};

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('vi-VN', { dateStyle: 'medium', timeStyle: 'short' });
}
