import './globals.css';
import type { Metadata } from 'next';
import { Be_Vietnam_Pro, IBM_Plex_Mono, Montserrat } from 'next/font/google';
import { Providers } from './providers';

const sans = Be_Vietnam_Pro({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600'], variable: '--font-sans', display: 'swap' });
const mono = IBM_Plex_Mono({ subsets: ['latin', 'vietnamese'], weight: ['400', '500'], variable: '--font-mono', display: 'swap' });
// SENIUS brand face for Studio (admin). Not preloaded: student pages never render it, so they never download it.
const studio = Montserrat({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600', '700'], variable: '--font-studio', display: 'swap', preload: false });

export const metadata: Metadata = {
  title: 'IHRD Mentor',
  description: 'Trợ lý hướng nghiệp IHRD',
  icons: { icon: '/Logo-IHRD.png' },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="vi" className={`${sans.variable} ${mono.variable} ${studio.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
