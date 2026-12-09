import type { ReactNode } from 'react';
import Link from 'next/link';

/**
 * Khung trang đăng nhập Agent Studio (khu vực quản trị). Dùng token của Studio thay vì panel
 * thương hiệu học sinh, để admin nhận ra ngay mình đang vào công cụ nội bộ chứ không phải trang học sinh.
 */
export function StudioAuthShell({ children }: { children: ReactNode }) {
  return (
    <div className="studio-theme relative flex min-h-dvh w-full flex-col items-center justify-center bg-background px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:20px_20px] [mask-image:radial-gradient(ellipse_at_center,black_40%,transparent_75%)]"
      />

      <div className="relative w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-1">
          {/* The SVG keeps the kit's 25-unit clear space on every side. 208px wide (artwork ~190px) is a
              deliberate choice below the kit's 240px print-led minimum, so the form stays the focus.
              Plain <img>: an SVG needs no optimisation. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/senius-ai.svg" alt="SENIUS AI" width={208} height={124} className="h-auto w-[208px]" />
          <div className="text-sm font-medium text-muted-foreground">Agent Studio</div>
        </div>

        <div className="rounded-xl border bg-card p-6 text-card-foreground shadow-sm sm:p-8">{children}</div>

        <p className="mt-6 text-center text-xs text-muted-foreground">
          Bạn là học sinh?{' '}
          <Link href="/chat" className="font-medium text-primary underline-offset-4 hover:underline">
            Trò chuyện với trợ lý
          </Link>{' '}
          không cần đăng nhập.
        </p>
      </div>
    </div>
  );
}
