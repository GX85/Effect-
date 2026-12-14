'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentSocket, api, type Access, type Ev } from './api';

export type Todo = { text: string; status: 'pending' | 'in_progress' | 'done' };
export type Proc = { id: string; command: string; running: boolean };

/** Merges streamed deltas into whole messages, like the server's transcript. */
export function applyEvent(items: Ev[], e: Ev): Ev[] {
  const last = items[items.length - 1];
  if (e.type === 'text' || e.type === 'reasoning') {
    const kind = e.type === 'text' ? 'assistant' : 'thinking';
    if (last?.type === kind) return [...items.slice(0, -1), { ...last, text: last.text + e.delta }];
    return [...items, { type: kind, text: e.delta }];
  }
  if (e.type === 'text_reset') return last?.type === 'assistant' ? items.slice(0, -1) : items;
  if (['message_end', 'model', 'process', 'hello', 'settings'].includes(e.type)) return items;
  return [...items, e];
}

export function useProject(pid: string | null, onFilesChanged: () => void) {
  const [items, setItems] = useState<Ev[]>([]);
  const [running, setRunning] = useState(false);
  const [mode, setModeState] = useState<'plan' | 'act'>('plan');
  const [model, setModelState] = useState('spectrum');
  const [online, setOnline] = useState(false);
  const [todo, setTodo] = useState<Todo[]>([]);
  const [processes, setProcesses] = useState<Proc[]>([]);
  const [preview, setPreview] = useState('');
  const [lastRef, setLastRef] = useState('');
  const [usage, setUsage] = useState({ input: 0, output: 0 });
  const [role, setRole] = useState<Access>('owner');
  const sock = useRef<AgentSocket | null>(null);
  const filesCb = useRef(onFilesChanged);
  filesCb.current = onFilesChanged;

  const sync = useCallback(async (id: string) => {
    const s = await api<{ preview: string; role?: Access; transcript: Ev[]; running: boolean; mode: 'plan' | 'act'; model: string; usage: { input: number; output: number }; processes: Proc[] }>(`/api/projects/${id}/session`);
    setItems(s.transcript);
    setRole(s.role ?? 'owner');
    setRunning(s.running);
    setModeState(s.mode);
    setModelState(s.model);
    setPreview(s.preview);
    setUsage(s.usage);
    setProcesses(s.processes);
    const lastTodo = [...s.transcript].reverse().find((e) => e.type === 'todo');
    setTodo(lastTodo ? lastTodo.items : []);
  }, []);

  useEffect(() => {
    setItems([]);
    setTodo([]);
    setProcesses([]);
    setPreview('');
    if (!pid) return;
    const s = new AgentSocket(pid);
    sock.current = s;
    s.onState = setOnline;
    s.onEvent = (e) => {
      switch (e.type) {
        case 'hello':
          // (Re)connected: the transcript may have moved on while we were away.
          sync(pid).catch(() => {});
          return;
        case 'turn_start':
          setRunning(true);
          break;
        case 'turn_end':
          setRunning(false);
          setUsage((u) => ({ input: u.input + e.usage.input, output: u.output + e.usage.output }));
          if (e.changed?.length) filesCb.current();
          if (e.mode) setModeState(e.mode);
          break;
        case 'settings':
          setModeState(e.mode);
          setModelState(e.model);
          break;
        case 'todo':
          setTodo(e.items);
          break;
        case 'model':
          setLastRef(e.ref);
          break;
        case 'process':
          setProcesses((ps) => [...ps.filter((p) => p.id !== e.id), { id: e.id, command: e.command, running: e.running }]);
          break;
        case 'file':
        case 'undo':
          filesCb.current();
          break;
      }
      setItems((it) => applyEvent(it, e));
    };
    return () => {
      s.close();
      sock.current = null;
    };
  }, [pid, sync]);

  const send = useCallback((text: string, images: string[] = []) => {
    sock.current?.send({ type: 'send', text, images, mode, model });
  }, [mode, model]);

  return {
    items,
    running,
    mode,
    model,
    online,
    todo,
    processes,
    preview,
    lastRef,
    usage,
    role,
    send,
    approvePlan: (note?: string) => {
      setModeState('act');
      sock.current?.send({ type: 'approve_plan', note });
    },
    stop: () => sock.current?.send({ type: 'stop' }),
    undo: () => sock.current?.send({ type: 'undo' }),
    setMode: (m: 'plan' | 'act') => {
      setModeState(m);
      sock.current?.send({ type: 'set', mode: m });
    },
    setModel: (m: string) => {
      setModelState(m);
      sock.current?.send({ type: 'set', model: m });
    },
  };
}
