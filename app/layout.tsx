import type { Metadata } from 'next';
import { Toaster } from 'sonner';
import '@/app/globals.css';
import { AppShell } from '@/components/app-shell';

export const metadata: Metadata = {
  title: 'Endoscopy & Colonoscopy Management System',
  description: 'Production-ready local endoscopy unit management system built with Next.js.',
};

const themeInitScript = `
(function() {
  try {
    var stored = localStorage.getItem('endo_theme');
    var dark = stored === 'dark' || (!stored && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  } catch (e) {}
})();
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <AppShell>{children}</AppShell>
        <Toaster richColors position="top-right" theme="system" />
      </body>
    </html>
  );
}
