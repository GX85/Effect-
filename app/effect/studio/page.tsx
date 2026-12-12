import type { Metadata, Viewport } from 'next';
import DevStudio from '@/components/effect/dev/Studio';
import '@/components/effect/dev/studio.css';

export const metadata: Metadata = {
  title: 'Студия — Effect',
  description: 'Бесплатный ИИ-разработчик: обсуждает задачу, предлагает план, пишет код, запускает и проверяет проекты на вашем сервере.',
  icons: { icon: '/effect/icon.svg' },
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: '#000000',
  colorScheme: 'dark',
};

export default function Page() {
  return <DevStudio />;
}
