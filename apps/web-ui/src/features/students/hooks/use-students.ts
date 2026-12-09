'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { saveBlob, studentsApi } from '../api/students';
import type { DeliveryStatus, ExportFormat, ExportRange } from '../types';

export const studentKeys = {
  stats: ['students', 'stats'] as const,
  deliveries: (status?: DeliveryStatus) => ['students', 'deliveries', status ?? 'all'] as const,
};

export const useStudentStats = () => useQuery({ queryKey: studentKeys.stats, queryFn: studentsApi.stats });

export const useExportStudents = () => useMutation({
  mutationFn: async ({ format, range }: { format: ExportFormat; range: ExportRange }) => {
    const file = await studentsApi.exportFile(format, range);
    saveBlob(file);
    return file.filename;
  },
});

/** Newest first; `webhook_configured` comes with every page, the first one is authoritative. */
export const useProfileDeliveries = (status?: DeliveryStatus) => useInfiniteQuery({
  queryKey: studentKeys.deliveries(status),
  initialPageParam: null as string | null,
  queryFn: async ({ pageParam }) => {
    const { data, meta } = await studentsApi.deliveries(status, pageParam);
    return { ...data, next_cursor: meta?.pagination?.next_cursor ?? null };
  },
  getNextPageParam: last => last.next_cursor,
});

export function useRetryDelivery() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => studentsApi.retryDelivery(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['students', 'deliveries'] }),
  });
}
