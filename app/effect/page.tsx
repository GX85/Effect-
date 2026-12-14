import type { Metadata, Viewport } from 'next';
import { Spectral } from 'next/font/google';
import Landing from '@/components/effect/landing/Landing';
import '@/components/effect/landing/landing.css';

const display = Spectral({ variable: '--font-lx-display', subsets: ['latin', 'cyrillic'], weight: ['200', '300'] });

const title = 'Effect — бесплатный ИИ-разработчик на вашем сервере';
const description =
  'Effect обсуждает задачу, показывает план, пишет код, запускает и проверяет проект. Лучшие бесплатные модели, свой сервер через Docker.';

export const metadata: Metadata = {
  metadataBase: new URL(process.env.EFFECT_PUBLIC_URL || 'https://effect-a8cv.onrender.com'),
  title,
  description,
  icons: { icon: '/effect/icon.svg' },
  openGraph: {
    type: 'website',
    title,
    description,
    url: '/effect',
    locale: 'ru_RU',
    images: [{ url: '/effect/og.jpg', width: 1200, height: 630, alt: 'Стеклянная призма раскладывает луч света в радугу' }],
  },
  twitter: { card: 'summary_large_image', title, description, images: ['/effect/og.jpg'] },
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: '#000000',
  colorScheme: 'dark',
};

export default function Page() {
  return (
    <div className={display.variable}>
      <Landing />
    </div>
  );
}
