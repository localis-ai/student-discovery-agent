'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '@/lib/api/errors';
import { profileApi } from '../api/profile-api';
import type { PatchProfileInput } from '../types';

export const profileKeys = { me: ['me', 'student-profile'] as const };

/** 401 (no owner cookie) and 404 (nothing saved yet) are "no profile", not failures: never retried. */
export const isNoProfile = (error: unknown) =>
  error instanceof ApiError && (error.httpStatus === 404 || error.httpStatus === 401);

export const useMyProfile = () => useQuery({
  queryKey: profileKeys.me,
  queryFn: profileApi.get,
  retry: (count, error) => !isNoProfile(error) && count < 1,
});

function useRefreshing<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    // Success or a 409 ("profile changed meanwhile"): either way the screen must show the server's current state.
    onSettled: () => queryClient.invalidateQueries({ queryKey: profileKeys.me }),
  });
}

export const usePatchProfile = () => useRefreshing((input: PatchProfileInput) => profileApi.patch(input));
export const useConfirmProposal = () =>
  useRefreshing(({ id, revision }: { id: string; revision?: number }) => profileApi.confirmProposal(id, revision));
export const useWithdrawConsent = () => useRefreshing(() => profileApi.withdrawConsent());
