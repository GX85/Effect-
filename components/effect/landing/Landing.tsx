'use client';
import { useEffect, useRef, useState } from 'react';

const INSTALL = `git clone https://github.com/GX85/Effect- effect && cd effect
cp .env.example .env      # вставьте бесплатный ключ OpenRouter
docker compose up -d`;

const MODELS = [
  { name: 'Spectrum', color: '#ff4f5e', use: 'Главная модель: код, архитектура, длинные задачи. Контекст 1M токенов.' },
  { name: 'Iris', color: '#ffad3b', use: 'Видит скриншоты и макеты: вёрстка по картинке, проверка интерфейса.' },
  { name: 'Lumen', color: '#f5e85a', use: 'Мгновенные ответы: мелкие правки, названия, сводки.' },
  { name: 'Aurora', color: '#4fe08a', use: 'Текст, картинки, аудио и видео в одном запросе.' },
  { name: 'Local', color: '#4cc6ff', use: 'Открытая модель через Ollama на вашем железе. Код не покидает сервер.' },
];

const ABILITIES = [
  ['Терминал', 'Ставит зависимости, запускает тесты и dev-серверы, читает логи. Вы видите тот же терминал.'],
  ['Проверка глазами', 'Открывает результат в браузере, делает скриншот и сам исправляет то, что выглядит не так.'],
  ['Откат любого шага', 'Каждое изменение файла записывается. Одна кнопка возвращает проект к состоянию до хода.'],
  ['Коннекторы', 'GitHub, Supabase, Figma, Playwright и любой MCP-сервер. Агент пользуется ими как инструментами.'],
  ['3D и игры', 'Сцены на three.js, экспорт моделей в .glb, игры на canvas со звуком и управлением.'],
  ['Правила проекта', 'Файл EFFECT.md с вашими соглашениями. Подхватывает и AGENTS.md, и CLAUDE.md.'],
  ['Импорт из Git', 'Подключите существующий репозиторий и продолжайте работу в нём.'],
  ['Агент в терминале', 'Команда effect: тот же агент без браузера, с планом, откатом и коннекторами.'],
];

const FAQ = [
  ['Это правда бесплатно?', 'Да. Effect работает на бесплатных моделях OpenRouter, Google AI Studio, Groq и Cerebras. У бесплатных моделей есть лимиты запросов. Когда один провайдер упирается в лимит, Effect сам переходит на следующего.'],
  ['Какой нужен сервер?', 'Любой VPS с Docker и 2 ГБ памяти. Модели работают у провайдеров, на сервере выполняется только код проекта. Для своей модели через Ollama нужна видеокарта или мощный процессор.'],
  ['Где хранятся код и ключи?', 'На вашем сервере, в папке data. Ключи никуда не отправляются, кроме самих провайдеров моделей.'],
  ['Почему он не начинает сразу писать код?', 'По умолчанию включён режим «План»: Effect уточняет задачу и показывает план. Переключите на «Работа», если хотите, чтобы он сразу выполнял.'],
  ['Можно подключить платную модель?', 'Да. Добавьте ключ Anthropic, и появятся Astrolabe, Compass и Spyglass. Любую модель OpenRouter или OpenAI-совместимый сервер можно указать вручную.'],
  ['Чем это отличается от конструкторов сайтов?', 'Effect работает с настоящим проектом в любом стеке: Next, Vite, Python, игры, API. Код лежит у вас, его можно скачать, открыть в своём редакторе или отправить в Git.'],
];

function CopyButton({ text, label = 'Скопировать' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="lx-copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1600);
        } catch {
          /* clipboard blocked: the text stays selectable */
        }
      }}
    >
      {done ? 'Скопировано' : label}
    </button>
  );
}

function Mark() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3 21.5 20h-19z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

function Hero() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const [fallback, setFallback] = useState(false);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let handle: { dispose: () => void; setActive: (on: boolean) => void } | null = null;
    let io: IntersectionObserver | null = null;
    let cancelled = false;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    import('./prism-scene').then(({ mountPrism }) => {
      if (cancelled) return;
      handle = mountPrism(el, { reducedMotion: reduced });
      if (!handle) return setFallback(true);
      io = new IntersectionObserver(([e]) => handle?.setActive(e.isIntersecting));
      io.observe(el);
      requestAnimationFrame(() => setReady(true));
    }, () => setFallback(true));
    return () => {
      cancelled = true;
      io?.disconnect();
      handle?.dispose();
    };
  }, []);
  return (
    <section className="lx-hero" aria-labelledby="lx-title">
      <canvas ref={canvas} className={`lx-canvas${ready ? ' on' : ''}`} aria-hidden="true" />
      {fallback ? <img className="lx-poster" src="/effect/prism-hero.webp" alt="" /> : null}
      <div className="lx-hero-copy">
        <h1 id="lx-title">Бесплатный ИИ-разработчик, который сначала думает</h1>
        <p className="lx-lead">
          Effect обсуждает задачу, показывает план и только потом пишет код. Сам запускает проект, проверяет его в браузере
          и откатывает ошибки. Работает на лучших бесплатных моделях, на вашем сервере.
        </p>
        <div className="lx-actions">
          <a className="lx-btn" href="/effect/studio">
            Открыть студию
          </a>
          <div className="lx-cmd">
            <code>docker compose up -d</code>
            <CopyButton text={INSTALL} />
          </div>
        </div>
      </div>
      <p className="lx-hint" aria-hidden="true">
        Свет идёт за курсором
      </p>
    </section>
  );
}

export default function Landing() {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('lx-root', 'lx-anim');
    // Scroll reveal: each [data-reveal] gets .in once it enters the viewport.
    const items = Array.from(document.querySelectorAll<HTMLElement>('.lx [data-reveal]'));
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('in');
          io.unobserve(e.target);
        }
      },
      { rootMargin: '0px 0px -12% 0px' },
    );
    items.forEach((el) => io.observe(el));
    return () => {
      io.disconnect();
      root.classList.remove('lx-root', 'lx-anim');
    };
  }, []);
  return (
    <div className="lx">
      <a className="lx-skip" href="#lx-main">
        К содержанию
      </a>
      <header className="lx-nav">
        <a className="lx-brand" href="/effect">
          <Mark /> Effect
        </a>
        <nav aria-label="Разделы">
          <a href="#how">Как работает</a>
          <a href="#models">Модели</a>
          <a href="#server">Свой сервер</a>
          <a href="#faq">Вопросы</a>
        </nav>
        <a className="lx-nav-cta" href="/effect/studio">
          Открыть студию
        </a>
      </header>

      <Hero />

      <main id="lx-main">
        <section className="lx-product" aria-labelledby="lx-product-title">
          <div className="lx-product-copy" data-reveal>
            <h2 id="lx-product-title">Знакомый интерфейс. Проект целиком.</h2>
            <p>
              Слева разговор с агентом: вопросы, план, каждый шаг с изменениями. Справа живой проект: превью, файлы с редактором,
              список изменений и настоящий терминал.
            </p>
          </div>
          <figure className="lx-shot" data-reveal>
            <img src="/effect/studio.webp" width={2880} height={1800} alt="Студия Effect: слева лента агента с одобренным планом, справа превью готового лендинга" loading="lazy" />
          </figure>
        </section>

        <section className="lx-how" id="how" aria-labelledby="lx-how-title">
          <h2 id="lx-how-title" data-reveal>Сначала план, потом код</h2>
          <ol className="lx-steps">
            <li data-reveal style={{ ['--i' as string]: 0 }}>
              <h3>Разговор</h3>
              <p>Если задача неясна, Effect задаёт вопросы с готовыми вариантами ответа. Читает проект, прежде чем что-то предлагать.</p>
            </li>
            <li data-reveal style={{ ['--i' as string]: 1 }}>
              <h3>План</h3>
              <p>Шаги и файлы, которые изменятся. Пока вы не нажмёте «Выполнить план», в проекте ничего не меняется.</p>
            </li>
            <li data-reveal style={{ ['--i' as string]: 2 }}>
              <h3>Работа и проверка</h3>
              <p>Пишет код, запускает команды и смотрит на результат. Если тест упал или страница выглядит не так, исправляет сам.</p>
            </li>
          </ol>
        </section>

        <section className="lx-models" id="models" aria-labelledby="lx-models-title">
          <div className="lx-models-head" data-reveal>
            <h2 id="lx-models-title">Пять бесплатных моделей</h2>
            <p>
              Под каждым именем лучшие бесплатные модели своего класса. Если одна недоступна, Effect переключается на
              следующую и пишет об этом в ленте.
            </p>
          </div>
          <ul className="lx-rays">
            {MODELS.map((m, i) => (
              <li key={m.name} data-reveal style={{ ['--ray' as string]: m.color, ['--i' as string]: i }}>
                <span className="lx-ray" aria-hidden="true" />
                <b>Effect {m.name}</b>
                <span>{m.use}</span>
              </li>
            ))}
          </ul>
          <p className="lx-pro" data-reveal>Со своим ключом Anthropic добавляются Astrolabe, Compass и Spyglass.</p>
        </section>

        <section className="lx-abilities" aria-labelledby="lx-abilities-title">
          <h2 id="lx-abilities-title" data-reveal>Что он умеет</h2>
          <dl>
            {ABILITIES.map(([t, d], i) => (
              <div key={t} data-reveal style={{ ['--i' as string]: i % 2 }}>
                <dt>{t}</dt>
                <dd>{d}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="lx-server" id="server" aria-labelledby="lx-server-title">
          <div data-reveal>
            <h2 id="lx-server-title">Ваш сервер, ваши ключи</h2>
            <p>
              Три команды на любом VPS с Docker. Откройте адрес сервера на порту 8787 и введите токен из{' '}
              <code>docker compose logs effect</code>.
            </p>
            <p>
              Агент в терминале запускается так: <code>docker compose exec effect effect</code>
            </p>
          </div>
          <div className="lx-term" data-reveal style={{ ['--i' as string]: 1 }}>
            <div className="lx-term-bar">
              <span>Установка</span>
              <CopyButton text={INSTALL} />
            </div>
            <pre>
              <code>{INSTALL}</code>
            </pre>
          </div>
        </section>

        <section className="lx-faq" id="faq" aria-labelledby="lx-faq-title">
          <h2 id="lx-faq-title" data-reveal>Вопросы</h2>
          {FAQ.map(([q, a], i) => (
            <details key={q} data-reveal style={{ ['--i' as string]: Math.min(i, 3) }}>
              <summary>{q}</summary>
              <p>{a}</p>
            </details>
          ))}
        </section>

        <section className="lx-final" data-reveal>
          <h2>Опишите, что построить</h2>
          <a className="lx-btn" href="/effect/studio">
            Открыть студию
          </a>
        </section>
      </main>

      <footer className="lx-foot">
        <span>
          <Mark /> Effect
        </span>
        <a href="/">Все проекты Prism</a>
        <a href="https://github.com/GX85/Effect-">Исходный код</a>
      </footer>
    </div>
  );
}
