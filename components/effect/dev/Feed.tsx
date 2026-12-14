'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Ev } from './api';
import { Markdown, inline } from './markdown';
import { I } from './icons';

const TOOL_LABEL: Record<string, (a: any) => string> = {
  list_files: (a) => `Смотрю структуру ${a.path && a.path !== '.' ? a.path : 'проекта'}`,
  read_file: (a) => `Читаю ${a.path}`,
  write_file: (a) => `Пишу ${a.path}`,
  edit_file: (a) => `Правлю ${a.path}`,
  delete_file: (a) => `Удаляю ${a.path}`,
  find_files: (a) => `Ищу файлы ${a.pattern}`,
  search: (a) => `Ищу «${a.pattern}»`,
  run_command: (a) => (a.background ? `Запускаю в фоне: ${a.command}` : a.command),
  process_output: (a) => `Смотрю вывод ${a.id}`,
  stop_process: (a) => `Останавливаю ${a.id}`,
  web_fetch: (a) => `Открываю ${a.url}`,
  screenshot: (a) => `Проверяю на скриншоте ${a.width && a.width < 600 ? '(телефон)' : ''}`,
};
const TOOL_ICON: Record<string, keyof typeof I> = {
  list_files: 'folder',
  read_file: 'file',
  write_file: 'pen',
  edit_file: 'pen',
  delete_file: 'trash',
  find_files: 'search',
  search: 'search',
  run_command: 'terminal',
  process_output: 'terminal',
  stop_process: 'stop',
  web_fetch: 'globe',
  screenshot: 'eye',
};

export function toolLabel(name: string, args: any): string {
  if (TOOL_LABEL[name]) return TOOL_LABEL[name](args ?? {});
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__');
    return `${server}: ${rest.join('__')}`;
  }
  return name;
}

type Row =
  | { kind: 'user'; e: Ev }
  | { kind: 'assistant'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tools'; calls: { start: Ev; end?: Ev }[] }
  | { kind: 'plan'; e: Ev; last: boolean }
  | { kind: 'ask'; e: Ev; last: boolean }
  | { kind: 'notice'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'turn_end'; e: Ev }
  | { kind: 'undo'; files: string[] }
  | { kind: 'screenshot'; path: string };

const HIDDEN_TOOLS = new Set(['ask_user', 'propose_plan', 'todo_write']);

function toRows(items: Ev[]): Row[] {
  const rows: Row[] = [];
  const open = new Map<string, { start: Ev; end?: Ev }>();
  for (const e of items) {
    const last = rows[rows.length - 1];
    switch (e.type) {
      case 'user':
        rows.push({ kind: 'user', e });
        break;
      case 'assistant':
        if (e.text.trim()) rows.push({ kind: 'assistant', text: e.text });
        break;
      case 'thinking':
        rows.push({ kind: 'thinking', text: e.text });
        break;
      case 'tool_start': {
        if (HIDDEN_TOOLS.has(e.name)) break;
        const call = { start: e };
        open.set(e.id, call);
        if (last?.kind === 'tools') last.calls.push(call);
        else rows.push({ kind: 'tools', calls: [call] });
        break;
      }
      case 'tool_end': {
        const call = open.get(e.id);
        if (call) call.end = e;
        break;
      }
      case 'plan':
        rows.push({ kind: 'plan', e, last: false });
        break;
      case 'ask':
        rows.push({ kind: 'ask', e, last: false });
        break;
      case 'notice':
        rows.push({ kind: 'notice', text: e.text });
        break;
      case 'error':
        rows.push({ kind: 'error', text: e.message });
        break;
      case 'turn_end':
        rows.push({ kind: 'turn_end', e });
        break;
      case 'undo':
        rows.push({ kind: 'undo', files: e.files });
        break;
      case 'screenshot':
        rows.push({ kind: 'screenshot', path: e.path });
        break;
    }
  }
  // Only the newest plan or question can still be answered, and only if nothing followed it.
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind === 'user') break;
    if (r.kind === 'plan' || r.kind === 'ask') {
      r.last = true;
      break;
    }
  }
  return rows;
}

function ToolCall({ start, end }: { start: Ev; end?: Ev }) {
  const [open, setOpen] = useState(false);
  const icon = TOOL_ICON[start.name] ?? (start.name.startsWith('mcp__') ? 'plug' : 'bolt');
  const Icon = I[icon];
  const state = !end ? 'run' : end.ok ? 'ok' : 'fail';
  const isCmd = start.name === 'run_command';
  const diff = start.name === 'edit_file' && start.args ? { add: String(start.args.new_string ?? '').split('\n').length, del: String(start.args.old_string ?? '').split('\n').length } : null;
  return (
    <div className={`dx-tool ${state}`}>
      <button type="button" className="dx-tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="dx-tool-ic">{state === 'run' ? <span className="dx-spin" /> : <Icon />}</span>
        <span className={`dx-tool-label${isCmd ? ' mono' : ''}`}>{toolLabel(start.name, start.args)}</span>
        {diff ? (
          <span className="dx-diffstat">
            <b>+{diff.add}</b> <i>−{diff.del}</i>
          </span>
        ) : null}
        {state === 'fail' ? <span className="dx-tool-fail">ошибка</span> : null}
        <I.chevron className={`dx-chev${open ? ' open' : ''}`} />
      </button>
      {open ? (
        <div className="dx-tool-body">
          {start.name === 'edit_file' ? (
            <pre className="dx-diff">
              {String(start.args.old_string ?? '').split('\n').map((l, i) => (
                <span key={'d' + i} className="del">- {l}{'\n'}</span>
              ))}
              {String(start.args.new_string ?? '').split('\n').map((l, i) => (
                <span key={'a' + i} className="add">+ {l}{'\n'}</span>
              ))}
            </pre>
          ) : start.name === 'write_file' ? (
            <pre>{String(start.args.content ?? '').slice(0, 4000)}</pre>
          ) : Object.keys(start.args ?? {}).length ? (
            <pre className="dim">{JSON.stringify(start.args, null, 2)}</pre>
          ) : null}
          {end ? <pre className={end.ok ? '' : 'err'}>{end.output}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

function Tools({ calls }: { calls: { start: Ev; end?: Ev }[] }) {
  const done = calls.every((c) => c.end);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (done && calls.length > 6) setCollapsed(true);
  }, [done, calls.length]);
  if (collapsed)
    return (
      <button type="button" className="dx-tools-sum" onClick={() => setCollapsed(false)}>
        <I.layers /> {calls.length} шагов: {summarize(calls)} <I.chevron className="dx-chev" />
      </button>
    );
  return (
    <div className="dx-tools">
      {calls.map((c) => (
        <ToolCall key={c.start.id} start={c.start} end={c.end} />
      ))}
    </div>
  );
}

function summarize(calls: { start: Ev }[]): string {
  const n = (names: string[]) => calls.filter((c) => names.includes(c.start.name)).length;
  const parts = [
    [n(['read_file', 'list_files', 'find_files', 'search']), 'чтение'],
    [n(['write_file', 'edit_file', 'delete_file']), 'правки'],
    [n(['run_command', 'process_output']), 'команды'],
  ].filter(([k]) => Number(k) > 0);
  return parts.map(([k, w]) => `${w} ${k}`).join(' · ') || 'действия';
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="dx-thinking">
      <button type="button" onClick={() => setOpen((o) => !o)}>
        <I.spark /> Размышления <I.chevron className={`dx-chev${open ? ' open' : ''}`} />
      </button>
      {open ? <p>{text}</p> : null}
    </div>
  );
}

function PlanCard({ e, active, running, onApprove, onEdit }: { e: Ev; active: boolean; running: boolean; onApprove: () => void; onEdit: () => void }) {
  return (
    <div className={`dx-plan${active ? ' active' : ''}`}>
      <div className="dx-plan-head">
        <span className="dx-plan-badge">План</span>
        <h4>{e.title}</h4>
      </div>
      {e.summary ? <p className="dx-plan-sum">{e.summary}</p> : null}
      <ol className="dx-plan-steps">
        {(e.steps as string[]).map((s, i) => (
          <li key={i}>{inline(s)}</li>
        ))}
      </ol>
      {e.files?.length ? (
        <div className="dx-plan-files">
          {(e.files as string[]).map((f) => (
            <code key={f}>{f}</code>
          ))}
        </div>
      ) : null}
      {active && !running ? (
        <div className="dx-plan-actions">
          <button type="button" className="dx-btn primary" onClick={onApprove}>
            <I.play /> Выполнить план
          </button>
          <button type="button" className="dx-btn" onClick={onEdit}>
            Изменить
          </button>
        </div>
      ) : null}
    </div>
  );
}

function AskCard({ e, active, running, onAnswer }: { e: Ev; active: boolean; running: boolean; onAnswer: (text: string) => void }) {
  const qs = e.questions as { question: string; options?: string[] }[];
  const [picked, setPicked] = useState<Record<number, string>>({});
  const can = active && !running;
  const submit = (p: Record<number, string>) => onAnswer(qs.map((q, i) => (qs.length > 1 ? `${q.question} — ${p[i] ?? 'на ваше усмотрение'}` : p[i])).join('\n'));
  return (
    <div className={`dx-ask${can ? ' active' : ''}`}>
      {qs.map((q, i) => (
        <div key={i} className="dx-ask-q">
          <p>{q.question}</p>
          {q.options?.length ? (
            <div className="dx-chips">
              {q.options.map((o) => (
                <button
                  key={o}
                  type="button"
                  disabled={!can}
                  className={picked[i] === o ? 'on' : ''}
                  onClick={() => {
                    const next = { ...picked, [i]: o };
                    setPicked(next);
                    if (qs.length === 1) submit(next);
                  }}
                >
                  {o}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
      {can && qs.length > 1 ? (
        <div className="dx-plan-actions">
          <button type="button" className="dx-btn primary" onClick={() => submit(picked)}>
            Ответить
          </button>
          <span className="dx-muted">или напишите свой ответ ниже</span>
        </div>
      ) : null}
    </div>
  );
}

function fmt(n: number) {
  return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}

export function Feed({
  items,
  running,
  previewBase,
  onApprove,
  onEditPlan,
  onAnswer,
  onOpenFile,
  readOnly = false,
}: {
  items: Ev[];
  running: boolean;
  previewBase: string;
  onApprove: () => void;
  onEditPlan: () => void;
  onAnswer: (t: string) => void;
  onOpenFile: (path: string) => void;
  /** A viewer or a shared link: plan and question cards show no buttons. */
  readOnly?: boolean;
}) {
  const rows = useMemo(() => toRows(items), [items]);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onScroll = () => (stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    if (stick.current) end.current?.scrollIntoView({ block: 'end' });
  }, [items]);
  const lastRow = rows[rows.length - 1];
  return (
    <div className="dx-feed" ref={box}>
      <div className="dx-feed-in">
        {rows.map((r, i) => {
          switch (r.kind) {
            case 'user':
              return (
                <div key={i} className={`dx-user${r.e.approved ? ' approved' : ''}`}>
                  <div className="dx-bubble">
                    {r.e.text}
                    {r.e.images ? <span className="dx-att"><I.clip /> {r.e.images} изобр.</span> : null}
                  </div>
                </div>
              );
            case 'assistant':
              return (
                <div key={i} className="dx-assistant">
                  <Markdown text={r.text} />
                </div>
              );
            case 'thinking':
              return <Thinking key={i} text={r.text} />;
            case 'tools':
              return <Tools key={i} calls={r.calls} />;
            case 'plan':
              return <PlanCard key={i} e={r.e} active={r.last && !readOnly} running={running} onApprove={onApprove} onEdit={onEditPlan} />;
            case 'ask':
              return <AskCard key={i} e={r.e} active={r.last && !readOnly} running={running} onAnswer={onAnswer} />;
            case 'notice':
              return (
                <div key={i} className="dx-notice">
                  <I.info /> {r.text}
                </div>
              );
            case 'error':
              return (
                <div key={i} className="dx-error">
                  <I.alert /> {r.text}
                </div>
              );
            case 'undo':
              return (
                <div key={i} className="dx-notice">
                  <I.undo /> Изменения отменены: {r.files.join(', ')}
                </div>
              );
            case 'screenshot':
              return previewBase ? (
                <a key={i} className="dx-shot" href={previewBase + r.path} target="_blank" rel="noreferrer">
                  <img src={previewBase + r.path} alt="Скриншот, сделанный агентом" loading="lazy" />
                </a>
              ) : null;
            case 'turn_end': {
              const e = r.e;
              const changed: string[] = e.changed ?? [];
              return (
                <div key={i} className="dx-turn">
                  <span className={`dx-turn-dot ${e.status}`} />
                  <span>{statusText(e.status)}</span>
                  <span>· {(e.ms / 1000).toFixed(1)} с</span>
                  <span>
                    · {fmt(e.usage.input)}→{fmt(e.usage.output)} токенов
                  </span>
                  {e.saved >= 0.005 ? <span className="dx-saved">· сэкономлено ${e.saved.toFixed(2)}</span> : null}
                  {changed.length ? (
                    <span className="dx-turn-files">
                      ·{' '}
                      {changed.slice(0, 4).map((f) => (
                        <button key={f} type="button" onClick={() => onOpenFile(f)}>
                          {f}
                        </button>
                      ))}
                      {changed.length > 4 ? ` +${changed.length - 4}` : ''}
                    </span>
                  ) : null}
                </div>
              );
            }
          }
        })}
        {running && lastRow?.kind !== 'tools' && lastRow?.kind !== 'assistant' ? (
          <div className="dx-working">
            <span className="dx-prism-dot" /> Effect работает…
          </div>
        ) : null}
        <div ref={end} />
      </div>
    </div>
  );
}

function statusText(s: string) {
  return s === 'done' ? 'Готово' : s === 'waiting_plan' ? 'Ждёт одобрения плана' : s === 'waiting_answer' ? 'Ждёт ответа' : s === 'stopped' ? 'Остановлено' : s === 'step_limit' ? 'Достигнут лимит шагов' : 'Ошибка';
}
