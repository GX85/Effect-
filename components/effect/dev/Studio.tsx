'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, authConfig, AuthError, emailAuth, login, previewUrl, type Ev, type Me, type Project, type Status } from './api';
import { Share } from './Share';
import { useProject } from './useProject';
import { Feed } from './Feed';
import { Workspace, type Tab } from './Workspace';
import { Settings } from './Settings';
import { I, Mark } from './icons';

const SUGGESTIONS = [
  { title: 'SaaS-лендинг', text: 'Сделай лендинг для SaaS-сервиса аналитики: Vite + React + TypeScript, тёмная тема, тарифы, FAQ, адаптив.' },
  { title: '3D-сцена', text: 'Сделай интерактивную 3D-сцену на three.js: стеклянная призма преломляет луч света в радугу, орбитальная камера, экспорт модели в .glb.' },
  { title: 'Игра', text: 'Сделай браузерную аркаду на canvas: уровни, враги, бонусы, звук на Web Audio, управление с клавиатуры и на телефоне.' },
  { title: 'API + база', text: 'Сделай REST API на Node.js (Hono) с SQLite: задачи с пользователями, валидация, тесты.' },
];

function relTime(t: number) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'сейчас';
  if (s < 3600) return `${Math.floor(s / 60)} мин`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч`;
  return `${Math.floor(s / 86400)} д`;
}

const INSTALL_CMD = 'git clone https://github.com/GX85/Effect- effect && cd effect\ncp .env.example .env\ndocker compose up -d';

function Login({ onDone, noServer = false }: { onDone: () => void; noServer?: boolean }) {
  const [mode, setMode] = useState<'signin' | 'signup' | 'token'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [url, setUrl] = useState('');
  const [other, setOther] = useState(noServer);
  const [signupOpen, setSignupOpen] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Ask the server whether it takes sign-ups (for another server: once its address is typed).
  useEffect(() => {
    const target = other ? url.trim() : '';
    if (other && !/^https?:\/\/.+/.test(target)) return;
    const t = setTimeout(() => authConfig(target).then((c) => setSignupOpen(c.signup)).catch(() => {}), other ? 500 : 0);
    return () => clearTimeout(t);
  }, [other, url]);
  useEffect(() => {
    if (!signupOpen && mode === 'signup') setMode('signin');
  }, [signupOpen, mode]);

  const ready = mode === 'token' ? Boolean(token.trim()) : Boolean(email.trim() && password);
  return (
    <div className="dx-login">
      <form
        className="dx-login-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setErr('');
          setBusy(true);
          const target = other ? url.trim() : '';
          try {
            if (mode === 'token') await login(token.trim(), target);
            else await emailAuth(mode === 'signup' ? 'signup' : 'login', email.trim(), password, target);
            onDone();
          } catch (x) {
            setErr(x instanceof TypeError ? 'Сервер не отвечает. Проверьте адрес и что сервер запущен.' : (x as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Mark size={36} />
        <h1>{noServer ? 'Подключите сервер Effect' : mode === 'signup' ? 'Создать аккаунт' : 'Вход в Effect'}</h1>
        {noServer ? (
          <>
            <p className="dx-muted">Агент пишет код и запускает команды на сервере Effect, а этот сайт только показывает интерфейс. Укажите адрес сервера.</p>
            <details className="dx-install">
              <summary>Сервера ещё нет? Установка на любой VPS с Docker</summary>
              <pre>
                <code>{INSTALL_CMD}</code>
              </pre>
              <p className="dx-muted">В файл .env вставьте бесплатный ключ OpenRouter. Студия будет на порту 8787.</p>
            </details>
          </>
        ) : null}
        {other ? <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://effect.мой-сервер.ru" aria-label="Адрес сервера" autoFocus={noServer} /> : null}

        {mode !== 'token' ? (
          <>
            {signupOpen ? (
              <div className="dx-seg wide" role="tablist" aria-label="Вход или регистрация">
                <button type="button" role="tab" aria-selected={mode === 'signin'} className={mode === 'signin' ? 'on' : ''} onClick={() => setMode('signin')}>
                  Вход
                </button>
                <button type="button" role="tab" aria-selected={mode === 'signup'} className={mode === 'signup' ? 'on' : ''} onClick={() => setMode('signup')}>
                  Регистрация
                </button>
              </div>
            ) : null}
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Почта" aria-label="Почта" autoComplete="email" autoFocus={!noServer} />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'signup' ? 'Пароль, от 8 символов' : 'Пароль'}
              aria-label="Пароль"
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              minLength={mode === 'signup' ? 8 : undefined}
            />
          </>
        ) : (
          <>
            <p className="dx-muted">
              Токен владельца печатается при запуске сервера: <code>docker compose logs effect</code>
            </p>
            <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Токен владельца" aria-label="Токен владельца" autoFocus />
          </>
        )}
        {err ? <p className="dx-err-text">{err}</p> : null}
        <button type="submit" className="dx-btn primary wide" disabled={busy || !ready || (other && !url.trim())}>
          {busy ? 'Подождите…' : mode === 'signup' ? 'Создать аккаунт' : 'Войти'}
        </button>
        <div className="dx-login-links">
          <button type="button" className="dx-link" onClick={() => setMode(mode === 'token' ? 'signin' : 'token')}>
            {mode === 'token' ? 'Войти по почте' : 'Я владелец сервера'}
          </button>
          {noServer ? (
            <a className="dx-link" href="/effect">
              На главную
            </a>
          ) : (
            <button type="button" className="dx-link" onClick={() => setOther((o) => !o)}>
              {other ? 'Этот сервер' : 'Другой сервер'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function ModelPicker({ status, model, setModel }: { status: Status | null; model: string; setModel: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const cur = status?.models.find((m) => m.id === model);
  return (
    <div className="dx-picker" ref={ref}>
      <button type="button" className="dx-pill-btn" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
        {cur?.name.replace('Effect ', '') ?? model} <I.down />
      </button>
      {open ? (
        <div className="dx-menu" role="listbox">
          {[true, false].map((free) => (
            <div key={String(free)}>
              <p className="dx-menu-label">{free ? 'Бесплатные' : 'Pro · свой ключ'}</p>
              {status?.models
                .filter((m) => m.free === free)
                .map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={m.id === model}
                    className={m.id === model ? 'on' : ''}
                    disabled={!m.available}
                    onClick={() => {
                      setModel(m.id);
                      setOpen(false);
                    }}
                  >
                    <span>
                      <b>{m.name}</b>
                      <small>{m.available ? m.blurb : m.id === 'local' ? 'Нужна Ollama — Настройки' : 'Нужен ключ провайдера — Настройки'}</small>
                    </span>
                    {m.id === model ? <I.check /> : null}
                  </button>
                ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Composer({
  running,
  mode,
  setMode,
  status,
  model,
  setModel,
  onSend,
  onStop,
  inputRef,
  big,
}: {
  running: boolean;
  mode: 'plan' | 'act';
  setMode: (m: 'plan' | 'act') => void;
  status: Status | null;
  model: string;
  setModel: (m: string) => void;
  onSend: (text: string, images: string[]) => void;
  onStop: () => void;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  big?: boolean;
}) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const file = useRef<HTMLInputElement>(null);
  const addFiles = (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      if (!f.type.startsWith('image/') || f.size > 5_000_000) continue;
      const r = new FileReader();
      r.onload = () => setImages((xs) => [...xs, String(r.result)].slice(0, 6));
      r.readAsDataURL(f);
    }
  };
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 320) + 'px';
  }, [text, inputRef]);
  const submit = () => {
    if (running || (!text.trim() && !images.length)) return;
    onSend(text.trim(), images);
    setText('');
    setImages([]);
  };
  return (
    <form
      className={`dx-composer${big ? ' big' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {images.length ? (
        <div className="dx-thumbs">
          {images.map((src, i) => (
            <span key={i}>
              <img src={src} alt="" />
              <button type="button" aria-label="Убрать изображение" onClick={() => setImages((xs) => xs.filter((_, j) => j !== i))}>
                <I.x />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <textarea
        ref={inputRef}
        value={text}
        rows={big ? 3 : 1}
        placeholder={mode === 'plan' ? 'Опишите задачу — Effect обсудит её и предложит план' : 'Опишите задачу — Effect сразу начнёт работу'}
        aria-label="Сообщение для Effect"
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files);
          if (files.length) addFiles(files);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="dx-composer-bar">
        <button type="button" className="dx-icon-btn" onClick={() => file.current?.click()} aria-label="Прикрепить изображение" title="Прикрепить скриншот или макет">
          <I.clip />
        </button>
        <input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => e.target.files && addFiles(e.target.files)} />
        <div className="dx-seg sm" role="radiogroup" aria-label="Режим">
          <button type="button" role="radio" aria-checked={mode === 'plan'} className={mode === 'plan' ? 'on' : ''} onClick={() => setMode('plan')} title="Сначала обсудить и согласовать план">
            План
          </button>
          <button type="button" role="radio" aria-checked={mode === 'act'} className={mode === 'act' ? 'on' : ''} onClick={() => setMode('act')} title="Сразу выполнять">
            Работа
          </button>
        </div>
        <ModelPicker status={status} model={model} setModel={setModel} />
        <span className="dx-grow" />
        {running ? (
          <button type="button" className="dx-send stop" onClick={onStop} aria-label="Остановить">
            <I.stop />
          </button>
        ) : (
          <button type="submit" className="dx-send" disabled={!text.trim() && !images.length} aria-label="Отправить">
            <I.up />
          </button>
        )}
      </div>
    </form>
  );
}

const noop = () => {};

/** A project opened by its read-only link: the conversation and the preview, nothing to change. */
function SharedView({ shareKey }: { shareKey: string }) {
  const [data, setData] = useState<{ name: string; preview: string; transcript: Ev[] } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    document.documentElement.classList.add('dx-root');
    fetch('/api/shared/' + encodeURIComponent(shareKey))
      .then(async (r) => {
        const j = (await r.json().catch(() => ({}))) as { error?: string; name: string; preview: string; transcript: Ev[] };
        if (!r.ok) throw new Error(j.error || 'Ссылка не найдена');
        setData(j);
      })
      .catch((e) => setErr(e instanceof TypeError ? 'Сервер не отвечает' : (e as Error).message));
    return () => document.documentElement.classList.remove('dx-root');
  }, [shareKey]);
  if (err)
    return (
      <div className="dx-login">
        <div className="dx-login-card">
          <Mark size={36} />
          <h1>Ссылка не работает</h1>
          <p className="dx-muted">{err}. Возможно, владелец выключил доступ по ссылке.</p>
          <a className="dx-btn primary wide" href="/effect/studio">
            Открыть Effect
          </a>
        </div>
      </div>
    );
  if (!data)
    return (
      <div className="dx-boot">
        <Mark size={40} />
      </div>
    );
  const preview = previewUrl(data.preview);
  return (
    <div className="dx-app dx-shared">
      <header className="dx-top dx-shared-top">
        <a className="dx-brand" href="/effect">
          <Mark /> Effect
        </a>
        <span className="dx-title static">{data.name}</span>
        <span className="dx-badge">только просмотр</span>
        <span className="dx-grow" />
        <a className="dx-btn sm" href={preview} target="_blank" rel="noopener noreferrer">
          <I.external /> Превью
        </a>
        <a className="dx-btn sm primary" href="/effect/studio">
          Свой проект
        </a>
      </header>
      <div className="dx-shared-body">
        <main className="dx-main">
          <Feed items={data.transcript} running={false} previewBase={preview} onApprove={noop} onEditPlan={noop} onAnswer={noop} onOpenFile={noop} readOnly />
        </main>
        <aside className="dx-shared-preview" aria-label="Превью">
          <iframe title={`Превью: ${data.name}`} src={preview} sandbox="allow-scripts allow-forms allow-modals allow-popups" />
        </aside>
      </div>
    </div>
  );
}

export default function DevStudio() {
  const [shareKey, setShareKey] = useState<string | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  // 'noserver': nothing answers the API here (e.g. the static site on Vercel), so ask for a server.
  const [auth, setAuth] = useState<'checking' | 'need' | 'noserver' | 'ok'>('checking');
  const [status, setStatus] = useState<Status | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [pid, setPid] = useState<string | null>(null);
  const [sidebar, setSidebar] = useState(true);
  const [wsOpen, setWsOpen] = useState(true);
  const [tab, setTab] = useState<Tab>('preview');
  const [openFile, setOpenFile] = useState('');
  const [filesVersion, setFilesVersion] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [newMode, setNewMode] = useState<'plan' | 'act'>('plan');
  const [newModel, setNewModel] = useState('spectrum');
  const input = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<{ text: string; images: string[] } | null>(null);

  const bumpFiles = useCallback(() => setFilesVersion((v) => v + 1), []);
  const p = useProject(pid, bumpFiles);

  const refresh = useCallback(async () => {
    try {
      const [s, list, who] = await Promise.all([api<Status>('/api/status'), api<Project[]>('/api/projects'), api<Me>('/api/me').catch(() => null)]);
      setStatus(s);
      setProjects(list);
      setMe(who);
      setAuth('ok');
    } catch (e) {
      if (e instanceof AuthError) setAuth('need');
      else {
        // Before the first successful load, any other failure means there is no server to talk to.
        setAuth((a) => (a === 'ok' ? a : 'noserver'));
        setError((e as Error).message);
      }
    }
  }, []);

  useEffect(() => {
    const shared = new URLSearchParams(window.location.search).get('share');
    if (shared) {
      setShareKey(shared);
      return;
    }
    document.documentElement.classList.add('dx-root');
    refresh();
    const fromHash = new URLSearchParams(window.location.hash.slice(1)).get('p');
    if (fromHash) setPid(fromHash);
    const mq = window.matchMedia('(max-width: 900px)');
    if (mq.matches) {
      setSidebar(false);
      setWsOpen(false);
    }
    return () => document.documentElement.classList.remove('dx-root');
  }, [refresh]);

  useEffect(() => {
    if (pid) window.history.replaceState(null, '', '#p=' + pid);
    else window.history.replaceState(null, '', window.location.pathname);
    setOpenFile('');
  }, [pid]);

  // The first prompt of a brand-new project is sent once its socket exists.
  useEffect(() => {
    if (pid && pending.current) {
      const m = pending.current;
      pending.current = null;
      p.setMode(newMode);
      p.setModel(newModel);
      p.send(m.text, m.images);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid]);

  // Keep the project list's "running" dots and order fresh.
  useEffect(() => {
    if (auth !== 'ok') return;
    api<Project[]>('/api/projects').then(setProjects).catch(() => {});
  }, [p.running, auth]);

  const project = projects.find((x) => x.id === pid);
  const role = project?.role ?? p.role;
  const viewer = role === 'viewer';
  const anyModel = status?.models.some((m) => m.available);
  const shown = useMemo(() => projects.filter((x) => x.name.toLowerCase().includes(query.toLowerCase())), [projects, query]);

  const startProject = async (text: string, images: string[]) => {
    setError('');
    try {
      const proj = await api<Project>('/api/projects', { method: 'POST', json: { name: text.split('\n')[0].slice(0, 60) || 'Новый проект' } });
      setProjects((xs) => [proj, ...xs]);
      pending.current = { text, images };
      setPid(proj.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const importRepo = async () => {
    const repo = window.prompt('Адрес Git-репозитория (https://github.com/…)');
    if (!repo) return;
    try {
      const proj = await api<Project>('/api/projects', { method: 'POST', json: { repo } });
      setProjects((xs) => [proj, ...xs]);
      setPid(proj.id);
      setTab('files');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const rename = async () => {
    if (!project) return;
    const name = window.prompt('Название проекта', project.name);
    if (!name) return;
    const upd = await api<Project>(`/api/projects/${project.id}`, { method: 'PATCH', json: { name } });
    setProjects((xs) => xs.map((x) => (x.id === upd.id ? { ...x, ...upd } : x)));
  };

  const remove = async (id: string) => {
    if (!window.confirm('Удалить проект вместе со всеми файлами?')) return;
    await api(`/api/projects/${id}`, { method: 'DELETE' });
    setProjects((xs) => xs.filter((x) => x.id !== id));
    if (id === pid) setPid(null);
  };

  if (shareKey) return <SharedView shareKey={shareKey} />;
  if (auth === 'checking') return <div className="dx-boot"><Mark size={40} /></div>;
  if (auth === 'need') return <Login onDone={refresh} />;
  if (auth === 'noserver') return <Login onDone={refresh} noServer />;

  return (
    <div className={`dx-app${sidebar ? '' : ' no-side'}${pid && wsOpen ? ' with-ws' : ''}`}>
      <aside className="dx-side" aria-label="Проекты">
        <div className="dx-side-top">
          <a className="dx-brand" href="/effect">
            <Mark /> Effect
          </a>
          <button type="button" className="dx-icon-btn" onClick={() => setSidebar(false)} aria-label="Скрыть панель">
            <I.panelL />
          </button>
        </div>
        <button type="button" className="dx-new" onClick={() => {
          setPid(null);
          setTimeout(() => input.current?.focus(), 0);
        }}>
          <I.plus /> Новый проект
        </button>
        <button type="button" className="dx-side-link" onClick={importRepo}>
          <I.branch /> Импорт из Git
        </button>
        <label className="dx-search">
          <I.search />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск проектов" aria-label="Поиск проектов" />
        </label>
        <nav className="dx-projects">
          {shown.map((x) => (
            <div key={x.id} className={`dx-proj${x.id === pid ? ' on' : ''}`}>
              <button type="button" onClick={() => setPid(x.id)}>
                {x.running ? <span className="dx-prism-dot sm" aria-label="работает" /> : null}
                {x.role && x.role !== 'owner' ? (
                  <span className="dx-proj-shared" title={x.role === 'viewer' ? 'Общий проект, только просмотр' : 'Общий проект'}>
                    <I.users />
                  </span>
                ) : null}
                <span className="dx-proj-name">{x.name}</span>
                <span className="dx-proj-time">{relTime(x.updated)}</span>
              </button>
              {!x.role || x.role === 'owner' ? (
                <button type="button" className="dx-proj-del" onClick={() => remove(x.id)} aria-label={`Удалить ${x.name}`}>
                  <I.trash />
                </button>
              ) : null}
            </div>
          ))}
          {!shown.length ? <p className="dx-muted pad">{projects.length ? 'Ничего не найдено' : 'Проектов пока нет'}</p> : null}
        </nav>
        <div className="dx-side-bottom">
          <button type="button" className="dx-side-link" onClick={() => setSettingsOpen(true)}>
            <I.settings /> Настройки
            {!anyModel ? <span className="dx-warn-dot" aria-label="нужен ключ" /> : null}
          </button>
          <span className="dx-muted dx-side-who" title={me?.user.email ?? undefined}>
            {me ? (me.user.role === 'owner' ? 'Владелец сервера' : me.user.email) : null} · Effect {status?.version}
          </span>
        </div>
      </aside>

      <main className="dx-main">
        <header className="dx-top">
          {!sidebar ? (
            <button type="button" className="dx-icon-btn" onClick={() => setSidebar(true)} aria-label="Показать проекты">
              <I.panelL />
            </button>
          ) : null}
          {project && !viewer ? (
            <button type="button" className="dx-title" onClick={rename} title="Переименовать">
              {project.name}
            </button>
          ) : project ? (
            <span className="dx-title static">{project.name}</span>
          ) : (
            <span className="dx-title static">Новый проект</span>
          )}
          {pid && !p.online ? <span className="dx-offline">переподключение…</span> : null}
          <span className="dx-grow" />
          {p.usage.input ? (
            <span className="dx-muted dx-usage" title="Сколько стоили бы эти токены на платной модели">
              сэкономлено ${((p.usage.input * 3 + p.usage.output * 15) / 1e6).toFixed(2)}
            </span>
          ) : null}
          {viewer ? <span className="dx-badge">только просмотр</span> : null}
          {pid ? (
            <button type="button" className="dx-btn sm" onClick={() => setShareOpen(true)} title="Ссылка, участники и журнал">
              <I.share /> <span className="dx-hide-sm">Поделиться</span>
            </button>
          ) : null}
          {pid ? (
            <button type="button" className={`dx-icon-btn${wsOpen ? ' on' : ''}`} onClick={() => setWsOpen((o) => !o)} aria-label="Рабочая область" title="Рабочая область">
              <I.panelR />
            </button>
          ) : null}
        </header>

        {error ? (
          <div className="dx-banner err">
            <I.alert /> {error}
            <button type="button" className="dx-icon-btn" onClick={() => setError('')} aria-label="Закрыть">
              <I.x />
            </button>
          </div>
        ) : null}
        {!anyModel && status ? (
          <div className="dx-banner">
            <I.key /> Чтобы агент заработал, добавьте бесплатный ключ OpenRouter или подключите Ollama.
            <button type="button" className="dx-btn sm primary" onClick={() => setSettingsOpen(true)}>
              Открыть настройки
            </button>
          </div>
        ) : null}

        {pid ? (
          <>
            <Feed
              items={p.items}
              running={p.running}
              previewBase={p.preview ? previewUrl(p.preview) : ''}
              readOnly={viewer}
              onApprove={() => p.approvePlan()}
              onEditPlan={() => input.current?.focus()}
              onAnswer={(t) => p.send(t)}
              onOpenFile={(f) => {
                setOpenFile(f);
                setTab('files');
                setWsOpen(true);
              }}
            />
            <div className="dx-dock">
              {p.todo.length && p.todo.some((t) => t.status !== 'done') ? (
                <div className="dx-todo">
                  {p.todo.map((t, i) => (
                    <span key={i} className={t.status}>
                      {t.status === 'done' ? <I.check /> : t.status === 'in_progress' ? <span className="dx-spin" /> : <span className="dx-todo-dot" />}
                      {t.text}
                    </span>
                  ))}
                </div>
              ) : null}
              {viewer ? (
                <p className="dx-viewer-note">
                  <I.eye /> У вас доступ только для просмотра. Чтобы писать агенту, попросите владельца дать права «может менять».
                </p>
              ) : (
                <Composer running={p.running} mode={p.mode} setMode={p.setMode} status={status} model={p.model} setModel={p.setModel} onSend={p.send} onStop={p.stop} inputRef={input} />
              )}
            </div>
          </>
        ) : (
          <div className="dx-hello">
            <div className="dx-hello-in">
              <Mark size={44} />
              <h1>Что будем строить?</h1>
              <p className="dx-muted">Сайты, приложения, API, игры и 3D. Effect обсудит задачу, предложит план и сам проверит результат.</p>
              <Composer running={false} mode={newMode} setMode={setNewMode} status={status} model={newModel} setModel={setNewModel} onSend={startProject} onStop={() => {}} inputRef={input} big />
              <div className="dx-suggest">
                {SUGGESTIONS.map((s) => (
                  <button key={s.title} type="button" onClick={() => startProject(s.text, [])} disabled={!anyModel}>
                    <b>{s.title}</b>
                    <span>{s.text}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </main>

      {pid && wsOpen ? (
        <aside className="dx-ws-wrap" aria-label="Рабочая область">
          <button type="button" className="dx-ws-back" onClick={() => setWsOpen(false)}>
            <I.chevron className="dx-chev flip" /> К диалогу
          </button>
          <Workspace
            pid={pid}
            tab={tab}
            setTab={setTab}
            preview={p.preview}
            processes={p.processes}
            items={p.items}
            filesVersion={filesVersion}
            openFile={openFile}
            setOpenFile={setOpenFile}
            previewPorts={status?.previewPorts ?? '5100-5110'}
            onUndo={p.undo}
            running={p.running}
          />
        </aside>
      ) : null}

      {settingsOpen ? (
        <Settings
          status={status}
          onClose={() => setSettingsOpen(false)}
          onSaved={refresh}
          onLogout={() => {
            setSettingsOpen(false);
            setPid(null);
            setProjects([]);
            setMe(null);
            setAuth('need');
          }}
        />
      ) : null}
      {shareOpen && pid ? (
        <Share
          pid={pid}
          role={role}
          meId={me?.user.id ?? ''}
          onClose={() => setShareOpen(false)}
          onLeft={() => {
            setShareOpen(false);
            setPid(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}
