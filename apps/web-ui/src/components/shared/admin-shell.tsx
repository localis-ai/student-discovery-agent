'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Bot, Database, GraduationCap, Menu } from 'lucide-react';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils/cn';
import { IconButton } from './icon-button';

const NAV = [
  { key: 'agent', href: '/admin/agent', label: 'Agent', icon: Bot, match: (path: string) => path.startsWith('/admin/agent') },
  { key: 'knowledge', href: '/admin/knowledge', label: 'Knowledge Base', icon: Database, match: (path: string) => path.startsWith('/admin/knowledge') },
  { key: 'students', href: '/admin/students', label: 'Học sinh', icon: GraduationCap, match: (path: string) => path.startsWith('/admin/students') },
] as const;

export interface AdminShellProps {
  children: React.ReactNode;
  account?: React.ReactNode;
  /** Nested group under "Knowledge Base" (the open knowledge base's sections); it decides itself when to render. */
  knowledgeNav?: React.ReactNode;
}

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/* Brand SVGs (public/brand) come from the SENIUS kit with viewBoxes recentred on the artwork. Plain <img>: an SVG
   needs no optimisation. */

/** Sidebar: the SENIUS AI lockup, with the product name under it. */
function Brand({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <Link href="/admin/agent" onClick={onNavigate} aria-label="SENIUS AI Agent Studio" className={cn('relative flex flex-col items-center gap-0.5 rounded-md pb-1', FOCUS)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/senius-ai.svg" alt="" width={152} height={91} className="h-auto w-[152px]" />
      <span className="text-xs font-medium text-muted-foreground">Agent Studio</span>
    </Link>
  );
}

/** Mobile header (48px high): the lockup would be unreadable, so the symbol carries the brand. */
function CompactBrand() {
  return (
    <Link href="/admin/agent" aria-label="SENIUS AI Agent Studio" className={cn('flex items-center gap-2 rounded-md px-1', FOCUS)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/senius-symbol.svg" alt="" width={53} height={32} className="h-8 w-auto" />
      <span className="text-sm font-semibold text-brand">Agent Studio</span>
    </Link>
  );
}

function SidebarBody({ pathname, account, knowledgeNav, onNavigate }: {
  pathname: string; account?: React.ReactNode; knowledgeNav?: React.ReactNode; onNavigate?: () => void;
}) {
  return (
    <div className="relative flex h-full flex-col gap-5 px-3 py-5">
      {/* The kit's wave pattern, faint, behind the account row: the one decorative brand moment in the shell. */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-40 bg-[url('/brand/wave-background.svg')] bg-[length:100%_auto] bg-bottom bg-no-repeat opacity-30" />
      <Brand onNavigate={onNavigate} />
      <nav aria-label="Điều hướng chính" className="relative flex min-h-0 flex-col gap-0.5 overflow-y-auto">
        {NAV.map(({ key, href, label, icon: Icon, match }) => {
          const inSection = match(pathname);
          // Inside a knowledge base the nested item is the current page; the parent only stays highlighted.
          const current = inSection && pathname === href;
          return (
            <div key={key}>
              <Link
                href={href}
                onClick={onNavigate}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'relative flex h-9 items-center gap-2.5 rounded-md px-3 text-sm transition-colors', FOCUS,
                  // The bar marks the section you are in, whether or not a nested item is the current page.
                  // It carries the brand's pink-to-violet ribbon; the only gradient in the Studio UI.
                  inSection && 'before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-gradient-to-b before:from-brand-pink before:to-primary',
                  current && 'bg-primary-subtle font-medium text-primary',
                  inSection && !current && 'font-medium text-primary hover:bg-primary-subtle',
                  !inSection && 'text-sidebar-foreground hover:bg-primary-subtle',
                )}
              >
                <Icon className={cn('h-4 w-4', inSection ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
                {label}
              </Link>
              {key === 'knowledge' && knowledgeNav}
            </div>
          );
        })}
      </nav>
      {account && <div className="relative mt-auto border-t pt-3">{account}</div>}
    </div>
  );
}

export function AdminShell({ children, account, knowledgeNav }: AdminShellProps) {
  const pathname = usePathname() ?? '';
  const [open, setOpen] = useState(false);
  // Any navigation (including links inside `knowledgeNav`) closes the mobile menu.
  useEffect(() => setOpen(false), [pathname]);
  return (
    <div className="studio-theme flex min-h-screen bg-background">
      <aside className="sticky top-0 hidden h-screen w-[248px] shrink-0 border-r bg-sidebar md:block">
        <SidebarBody pathname={pathname} account={account} knowledgeNav={knowledgeNav} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 items-center gap-2 border-b bg-sidebar px-3 md:hidden">
          <IconButton label="Mở menu" side="right" onClick={() => setOpen(true)} aria-expanded={open}>
            <Menu className="h-4 w-4" aria-hidden />
          </IconButton>
          <CompactBrand />
        </header>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="left" className="w-[260px] bg-sidebar p-0">
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SidebarBody pathname={pathname} account={account} knowledgeNav={knowledgeNav} onNavigate={() => setOpen(false)} />
          </SheetContent>
        </Sheet>
        <main className="min-w-0 flex-1 p-4 md:p-6">{children}</main>
      </div>
    </div>
  );
}
