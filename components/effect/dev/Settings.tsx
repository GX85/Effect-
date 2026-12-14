'use client';
import { useEffect, useState } from 'react';
import { api, type ModelInfo, type Status } from './api';
import { I } from './icons';

const KEY_HELP: Record<string, { label: string; hint: string; url?: string }> = {
  OPENROUTER_API_KEY: { label: 'OpenRouter', hint: 'Бесплатные модели Effect: Spectrum, Iris, Lumen, Aurora', url: 'https://openrouter.ai/keys' },
  GEMINI_API_KEY: { label: 'Google AI Studio', hint: 'Бесплатный тариф Gemini, запасной провайдер', url: 'https://aistudio.google.com/apikey' },
  GROQ_API_KEY: { label: 'Groq', hint: 'Очень быстрые открытые модели, бесплатный тариф', url: 'https://console.groq.com/keys' },
  CEREBRAS_API_KEY: { label: 'Cerebras', hint: 'Быстрые открытые модели, бесплатный тариф', url: 'https://cloud.cerebras.ai' },
  ANTHROPIC_API_KEY: { label: 'Anthropic', hint: 'Pro-модели Astrolabe, Compass, Spyglass (платно, свой ключ)', url: 'https://console.anthropic.com' },
  OLLAMA_URL: { label: 'Ollama URL', hint: 'Effect Local без лимитов, например http://ollama:11434/v1' },
  OPENAI_COMPAT_URL: { label: 'OpenAI-совместимый URL', hint: 'vLLM, LM Studio и другие, модель custom:<id>' },
  OPENAI_COMPAT_KEY: { label: 'Ключ OpenAI-совместимого', hint: 'Если сервер требует ключ' },
  OLLAMA_API_KEY: { label: 'Ключ Ollama', hint: 'Только если Ollama за прокси с авторизацией' },
};

/** Connector presets: only well-known servers; tokens are placeholders the person fills in. */
const PRESETS: Record<string, Record<string, unknown>> = {
  github: { url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer <GITHUB_TOKEN>' } },
  playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest', '--headless'] },
  context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
  supabase: { command: 'npx', args: ['-y', '@supabase/mcp-server-supabase@latest', '--access-token', '<SUPABASE_TOKEN>'] },
  memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
};

function uptime(startedAt: number): string {
  const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (s < 60) return `${s} с`;
  if (s < 3600) return `${Math.floor(s / 60)} мин`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`;
  return `${Math.floor(s / 86400)} д ${Math.floor((s % 86400) / 3600)} ч`;
}

function modelState(m: ModelInfo): 'ok' | 'warn' | 'off' {
  if (!m.available) return 'off';
  const routes = m.routes ?? [];
  return routes.length && routes.every((r) => r.pausedUntil) ? 'warn' : 'ok';
}

function modelLabel(m: ModelInfo): string {
  const st = modelState(m);
  if (st === 'off') return m.id === 'local' ? 'нужна Ollama' : 'нет ключа';
  if (st === 'warn') return 'все пути на паузе';
  const paused = (m.routes ?? []).filter((r) => r.pausedUntil).length;
  return paused ? `работает, ${paused} на паузе` : 'работает';
}

function pauseLabel(status: number | null, until: number): string {
  const why = status === 429 ? 'лимит запросов' : status === 401 || status === 403 ? 'ключ не подошёл' : status === 404 ? 'модель не найдена' : status ? `ошибка ${status}` : 'нет связи';
  const at = new Date(until).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return `${why}, пауза до ${at}`;
}

export function Settings({ status, onClose, onSaved }: { status: Status | null; onClose: () => void; onSaved: () => void }) {
  const [tab, setTab] = useState<'models' | 'apps' | 'server'>('models');
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [mcpText, setMcpText] = useState('{}');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ keys: Record<string, string>; mcpServers: Record<string, unknown> }>('/api/settings').then((s) => {
      setKeys(s.keys);
      setMcpText(JSON.stringify(s.mcpServers, null, 2));
    });
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMsg('');
    try {
      await api('/api/settings', { method: 'PUT', json: body });
      setMsg('Сохранено');
      onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addPreset = (name: string) => {
    try {
      const cur = JSON.parse(mcpText || '{}');
      cur[name] = PRESETS[name];
      setMcpText(JSON.stringify(cur, null, 2));
    } catch {
      setMsg('Сначала исправьте JSON');
    }
  };

  return (
    <div className="dx-modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dx-modal" role="dialog" aria-modal="true" aria-labelledby="dx-settings-title">
        <div className="dx-modal-head">
          <h2 id="dx-settings-title">Настройки</h2>
          <button type="button" className="dx-icon-btn" onClick={onClose} aria-label="Закрыть">
            <I.x />
          </button>
        </div>
        <div className="dx-seg">
          {(
            [
              ['models', 'Модели и ключи'],
              ['apps', 'Коннекторы'],
              ['server', 'Статус'],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>

        {tab === 'models' ? (
          <div className="dx-modal-body">
            <div className="dx-models-grid">
              {status?.models.map((m) => (
                <div key={m.id} className={`dx-model-card${m.available ? '' : ' off'}`}>
                  <div>
                    <b>{m.name}</b> <span className={`dx-pill${m.free ? ' free' : ''}`}>{m.free ? 'бесплатно' : 'Pro'}</span>
                  </div>
                  <p>{m.blurb}</p>
                  <span className="dx-muted">{m.available ? 'Готова к работе' : m.id === 'local' ? 'Нужна Ollama: укажите OLLAMA_URL' : 'Нужен ключ провайдера'}</span>
                </div>
              ))}
            </div>
            <h3>Провайдеры</h3>
            <p className="dx-muted">Ключи хранятся только на вашем сервере. Переменные окружения сервера важнее ключей отсюда.</p>
            <form
              className="dx-keys"
              onSubmit={(e) => {
                e.preventDefault();
                save({ keys });
              }}
            >
              {Object.keys(KEY_HELP)
                .filter((k) => k in keys)
                .map((k) => (
                  <label key={k}>
                    <span>
                      {KEY_HELP[k].label}
                      {KEY_HELP[k].url ? (
                        <a href={KEY_HELP[k].url} target="_blank" rel="noreferrer">
                          получить <I.external />
                        </a>
                      ) : null}
                    </span>
                    <input
                      type={k.endsWith('_URL') ? 'url' : 'password'}
                      value={keys[k] ?? ''}
                      disabled={keys[k] === '(из окружения)'}
                      placeholder={k}
                      autoComplete="off"
                      onChange={(e) => setKeys((s) => ({ ...s, [k]: e.target.value }))}
                    />
                    <small>{KEY_HELP[k].hint}</small>
                  </label>
                ))}
              <div className="dx-modal-actions">
                <button type="submit" className="dx-btn primary" disabled={busy}>
                  Сохранить ключи
                </button>
                <span className="dx-muted">{msg}</span>
              </div>
            </form>
          </div>
        ) : null}

        {tab === 'apps' ? (
          <div className="dx-modal-body">
            <p className="dx-muted">
              Коннекторы дают агенту доступ к приложениям и сервисам по протоколу MCP: GitHub, базы данных, браузер, документация и любые другие MCP-серверы. Формат такой же, как <code>mcpServers</code> в Claude.
            </p>
            <div className="dx-mcp-list">
              {status?.mcp.length ? (
                status.mcp.map((s) => (
                  <div key={s.name} className="dx-mcp-row">
                    <span className={`dx-dot ${s.status}`} />
                    <b>{s.name}</b>
                    <span className="dx-muted">{s.status === 'connected' ? `${s.tools.length} инструментов` : s.error ?? 'выключен'}</span>
                  </div>
                ))
              ) : (
                <p className="dx-muted">Коннекторов пока нет.</p>
              )}
            </div>
            <div className="dx-chips">
              {Object.keys(PRESETS).map((p) => (
                <button key={p} type="button" onClick={() => addPreset(p)}>
                  <I.plus /> {p}
                </button>
              ))}
            </div>
            <textarea className="dx-json" spellCheck={false} value={mcpText} onChange={(e) => setMcpText(e.target.value)} aria-label="Конфигурация коннекторов (JSON)" />
            <div className="dx-modal-actions">
              <button
                type="button"
                className="dx-btn primary"
                disabled={busy}
                onClick={() => {
                  try {
                    save({ mcpServers: JSON.parse(mcpText || '{}') });
                  } catch {
                    setMsg('JSON с ошибкой');
                  }
                }}
              >
                Сохранить и подключить
              </button>
              <span className="dx-muted">{busy ? 'Подключаю…' : msg}</span>
            </div>
          </div>
        ) : null}

        {tab === 'server' ? (
          <div className="dx-modal-body">
            <div className="dx-stat-row">
              <div>
                <span className="dx-muted">Версия</span>
                <b>{status?.version ?? '—'}</b>
              </div>
              <div>
                <span className="dx-muted">Работает</span>
                <b>{status?.startedAt ? uptime(status.startedAt) : '—'}</b>
              </div>
              <div>
                <span className="dx-muted">Память</span>
                <b>{status?.memoryMb ? `${status.memoryMb} МБ` : '—'}</b>
              </div>
            </div>
            <h3>Модели сейчас</h3>
            <ul className="dx-route-list">
              {status?.models.map((m) => (
                <li key={m.id}>
                  <div className="dx-route-head">
                    <span className={`dx-dot ${modelState(m)}`} aria-hidden="true" />
                    <b>{m.name}</b>
                    <span className="dx-muted">{modelLabel(m)}</span>
                  </div>
                  {m.routes?.length ? (
                    <ol>
                      {m.routes.map((r) => (
                        <li key={r.provider + r.ref}>
                          <code>{r.provider}</code> {r.ref}
                          {r.pausedUntil ? <span className="dx-route-pause"> · {pauseLabel(r.pausedStatus, r.pausedUntil)}</span> : null}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="dx-muted">
              Модель на паузе после лимита или ошибки провайдера. Effect в это время берёт следующий путь из списка. Превью dev-серверов: порты{' '}
              <code>{status?.previewPorts}</code>.
            </p>
            <h3>Терминальный агент</h3>
            <p className="dx-muted">Тот же агент в терминале сервера или на своём компьютере:</p>
            <pre className="dx-pre">{`docker compose exec effect effect          # в контейнере\nnpm link && effect                          # из репозитория Effect\neffect -p "почини сборку" --act --yolo      # разовая задача`}</pre>
            <h3>Правила проекта</h3>
            <p className="dx-muted">
              Положите в корень проекта файл <code>EFFECT.md</code> со стеком, стилем кода и командами. Агент читает его в каждом ходе.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
