'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, serverBase, type Access, type AuditEntry, type Member } from './api';
import { I } from './icons';

const ROLE: Record<Access, string> = { owner: 'владелец', editor: 'может менять', viewer: 'только просмотр' };

const ACTION: Record<string, string> = {
  create: 'создал проект',
  send: 'написал агенту',
  approve: 'одобрил план',
  undo: 'откатил шаг',
  stop: 'остановил агента',
  edit: 'изменил файл',
  rename: 'переименовал проект',
  member: 'выдал доступ',
  'member-removed': 'убрал доступ',
  'share-on': 'включил ссылку',
  'share-off': 'выключил ссылку',
  terminal: 'открыл терминал',
};
const actionLabel = (a: string) => (a.startsWith('tool:') ? `агент: ${a.slice(5)}` : ACTION[a] ?? a);

function when(t: number) {
  const d = new Date(t);
  const same = new Date().toDateString() === d.toDateString();
  return same ? d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('ru', { day: 'numeric', month: 'short' });
}

/** Sharing for one project: a read-only link, people with access, and who did what. */
export function Share({ pid, role, meId, onClose, onLeft }: { pid: string; role: Access; meId: string; onClose: () => void; onLeft: () => void }) {
  const [tab, setTab] = useState<'access' | 'log'>('access');
  const [members, setMembers] = useState<Member[]>([]);
  const [share, setShare] = useState<string | null>(null);
  const [log, setLog] = useState<AuditEntry[]>([]);
  const [email, setEmail] = useState('');
  const [newRole, setNewRole] = useState<'editor' | 'viewer'>('editor');
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const owner = role === 'owner';

  const load = useCallback(async () => {
    const m = await api<{ members: Member[]; share: string | null }>(`/api/projects/${pid}/members`);
    setMembers(m.members);
    setShare(m.share);
    setLog(await api<AuditEntry[]>(`/api/projects/${pid}/audit`));
  }, [pid]);

  useEffect(() => {
    load().catch((e) => setMsg((e as Error).message));
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [load, onClose]);

  const act = async (fn: () => Promise<unknown>) => {
    setMsg('');
    try {
      await fn();
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const link = share ? `${serverBase() || window.location.origin}/effect/studio?share=${share}` : '';

  return (
    <div className="dx-modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dx-modal" role="dialog" aria-modal="true" aria-labelledby="dx-share-title">
        <div className="dx-modal-head">
          <h2 id="dx-share-title">Поделиться проектом</h2>
          <button type="button" className="dx-icon-btn" onClick={onClose} aria-label="Закрыть">
            <I.x />
          </button>
        </div>
        <div className="dx-seg">
          <button type="button" className={tab === 'access' ? 'on' : ''} onClick={() => setTab('access')}>
            Доступ
          </button>
          <button type="button" className={tab === 'log' ? 'on' : ''} onClick={() => setTab('log')}>
            Журнал
          </button>
        </div>

        {tab === 'access' ? (
          <div className="dx-modal-body">
            <h3 className="dx-h3">Ссылка для просмотра</h3>
            <p className="dx-muted">Любой, у кого есть ссылка, увидит диалог с агентом и превью. Менять проект по ссылке нельзя.</p>
            {share ? (
              <div className="dx-share-link">
                <input readOnly value={link} aria-label="Ссылка для просмотра" onFocus={(e) => e.currentTarget.select()} />
                <button
                  type="button"
                  className="dx-btn"
                  onClick={() => {
                    navigator.clipboard?.writeText(link);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? <I.check /> : <I.copy />} {copied ? 'Скопировано' : 'Копировать'}
                </button>
                {owner ? (
                  <button type="button" className="dx-btn" onClick={() => act(() => api(`/api/projects/${pid}/share`, { method: 'DELETE' }))}>
                    Выключить
                  </button>
                ) : null}
              </div>
            ) : owner ? (
              <button type="button" className="dx-btn" onClick={() => act(() => api(`/api/projects/${pid}/share`, { method: 'POST' }))}>
                <I.share /> Создать ссылку
              </button>
            ) : (
              <p className="dx-muted">Ссылка выключена.</p>
            )}

            <h3 className="dx-h3">Люди с доступом</h3>
            <div className="dx-members">
              {members.map((m) => (
                <div key={m.id} className="dx-member">
                  <span className="dx-avatar" aria-hidden="true">
                    {(m.name || m.email || '?').slice(0, 1).toUpperCase()}
                  </span>
                  <span className="dx-member-name">
                    <b>{m.name}</b>
                    {m.email ? <span className="dx-muted">{m.email}</span> : null}
                  </span>
                  <span className="dx-role">{ROLE[m.role]}</span>
                  {m.role !== 'owner' && (owner || m.id === meId) ? (
                    <button
                      type="button"
                      className="dx-icon-btn"
                      aria-label={m.id === meId ? 'Покинуть проект' : `Убрать ${m.email ?? m.name}`}
                      title={m.id === meId ? 'Покинуть проект' : 'Убрать доступ'}
                      onClick={() =>
                        act(async () => {
                          await api(`/api/projects/${pid}/members/${m.id}`, { method: 'DELETE' });
                          if (m.id === meId) onLeft();
                        })
                      }
                    >
                      <I.x />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
            {owner ? (
              <form
                className="dx-invite"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!email.trim()) return;
                  act(async () => {
                    await api(`/api/projects/${pid}/members`, { method: 'POST', json: { email: email.trim(), role: newRole } });
                    setEmail('');
                  });
                }}
              >
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Почта человека на этом сервере" aria-label="Почта" />
                <select value={newRole} onChange={(e) => setNewRole(e.target.value as 'editor' | 'viewer')} aria-label="Права">
                  <option value="editor">может менять</option>
                  <option value="viewer">только просмотр</option>
                </select>
                <button type="submit" className="dx-btn primary" disabled={!email.trim()}>
                  Дать доступ
                </button>
              </form>
            ) : null}
            {msg ? <p className="dx-err-text">{msg}</p> : null}
          </div>
        ) : (
          <div className="dx-modal-body">
            {log.length ? (
              <ol className="dx-log">
                {log.slice(0, 100).map((x, i) => (
                  <li key={i}>
                    <span className="dx-muted dx-log-time">{when(x.t)}</span>
                    <span>
                      <b>{x.who}</b> {actionLabel(x.action)}
                      {x.detail ? <span className="dx-muted dx-log-detail"> · {x.detail}</span> : null}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="dx-muted">Пока пусто.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
