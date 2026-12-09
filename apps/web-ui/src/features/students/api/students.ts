import { api, fetchWithRefresh } from '@/lib/api/client';
import { unwrap } from '@/lib/api/response';
import type { DeliveryPage, DeliveryPageMeta, DeliveryStatus, ExportFormat, ExportRange, ProfileDelivery, StudentProfileStats } from '../types';

/** `attachment; filename="ho-so-hoc-sinh-20261209.csv"` (also `filename*=UTF-8''...`) -> the file name, or undefined. */
export function filenameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1]!.trim()); } catch { /* fall through to the plain form */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim();
}

export function exportPath(format: ExportFormat, range: ExportRange = {}): string {
  const search = new URLSearchParams({ format });
  if (range.updated_from) search.set('updated_from', range.updated_from);
  if (range.updated_to) search.set('updated_to', range.updated_to);
  return `admin/student-profiles/export?${search}`;
}

export function deliveriesPath(status?: DeliveryStatus, cursor?: string | null): string {
  const search = new URLSearchParams();
  if (status) search.set('status', status);
  if (cursor) search.set('cursor', cursor);
  return `admin/profile-deliveries${search.size ? `?${search}` : ''}`;
}

export interface ExportFile { blob: Blob; filename: string }

export const studentsApi = {
  stats: () => api.get<StudentProfileStats>('admin/student-profiles/stats'),
  deliveries: (status?: DeliveryStatus, cursor?: string | null) =>
    api.getWithMeta<DeliveryPage, DeliveryPageMeta>(deliveriesPath(status, cursor)),
  /** failed -> pending; the server refuses (409) rows the student withdrew consent for. */
  retryDelivery: (id: string) => api.post<ProfileDelivery>(`admin/profile-deliveries/${encodeURIComponent(id)}:retry`),
  /** Fetches the export with the session cookie (refreshing it once if expired); errors surface as ApiError. */
  exportFile: async (format: ExportFormat, range: ExportRange = {}): Promise<ExportFile> => {
    const res = await fetchWithRefresh(exportPath(format, range), { method: 'GET' });
    if (!res.ok) {
      await unwrap(res); // throws ApiError with the envelope error
      throw new Error(`Export failed (${res.status})`);
    }
    const filename = filenameFromDisposition(res.headers.get('content-disposition')) ?? `ho-so-hoc-sinh.${format}`;
    return { blob: await res.blob(), filename };
  },
};

/** Saves a blob through a temporary anchor. */
export function saveBlob({ blob, filename }: ExportFile): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
