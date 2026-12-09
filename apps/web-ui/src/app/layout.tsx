import './globals.css';
import type { Metadata } from 'next';
import { Be_Vietnam_Pro, IBM_Plex_Mono, Plus_Jakarta_Sans } from 'next/font/google';
import { Providers } from './providers';

const sans = Be_Vietnam_Pro({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600'], variable: '--font-sans', display: 'swap' });
const mono = IBM_Plex_Mono({ subsets: ['latin', 'vietnamese'], weight: ['400', '500'], variable: '--font-mono', display: 'swap' });
// Studio (admin) face. The SENIUS kit names Montserrat; Plus Jakarta Sans was chosen over it in review: the same
// geometric feel, narrower and easier to read at UI sizes. Not preloaded: student pages never render it.
const studio = Plus_Jakarta_Sans({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600', '700'], variable: '--font-studio', display: 'swap', preload: false });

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
