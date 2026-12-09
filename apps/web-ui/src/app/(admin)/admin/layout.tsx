import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AdminShell } from '@/components/shared/admin-shell';
import { AdminAccount } from '@/features/auth';
import { KnowledgeBaseNav } from '@/features/knowledge';
import { SessionExpired, getSession } from '@/lib/api/session.server';

export const dynamic = 'force-dynamic';

/** Studio's tab wears SENIUS AI, not the student product's IHRD title and icon from the root layout. */
export const metadata: Metadata = {
  title: { default: 'Agent Studio', template: '%s · Agent Studio' },
  description: 'Agent Studio của SENIUS AI',
  icons: { icon: '/brand/senius-favicon.svg' },
};

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession().catch(error => {
    if (error instanceof SessionExpired) redirect('/admin/login');
    throw error;
  });
  if (!session?.is_admin) redirect('/admin/login');
  return <AdminShell account={<AdminAccount />} knowledgeNav={<KnowledgeBaseNav />}>{children}</AdminShell>;
}
