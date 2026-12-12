'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, portUrl, previewUrl, wsUrl, archiveUrl, type Ev, type TreeEntry } from './api';
import type { Proc } from './useProject';
import { I } from './icons';
import '@xterm/xterm/css/xterm.css';

export type Tab = 'preview' | 'files' | 'changes' | 'terminal';

const MONACO = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs';
let monacoPromise: Promise<any> | null = null;
function loadMonaco(): Promise<any> {
  if ((window as any).monaco) return Promise.resolve((window as any).monaco);
  monacoPromise ??= new Promise((done, fail) => {
    const s = document.createElement('script');
    s.src = MONACO + '/loader.js';
    s.onload = () => {
      const req = (window as any).require;
      req.config({ paths: { vs: MONACO } });
      req(['vs/editor/editor.main'], () => done((window as any).monaco));
    };
    s.onerror = () => {
      monacoPromise = null;
      fail(new Error('Редактор не загрузился (нет доступа к cdn.jsdelivr.net)'));
    };
    document.head.appendChild(s);
  });
  return monacoPromise;
}

const LANG: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', json: 'json', css: 'css', scss: 'scss', html: 'html', md: 'markdown', py: 'python', go: 'go', rs: 'rust', java: 'java', sh: 'shell', yml: 'yaml', yaml: 'yaml', sql: 'sql', svg: 'xml', xml: 'xml', toml: 'ini', vue: 'html', svelte: 'html', php: 'php', rb: 'ruby', c: 'c', cpp: 'cpp', cs: 'csharp', kt: 'kotlin', swift: 'swift', dockerfile: 'dockerfile' };
const langOf = (p: string) => LANG[p.split('/').pop()!.toLowerCase() === 'dockerfile' ? 'dockerfile' : p.split('.').pop()!.toLowerCase()] ?? 'plaintext';

function Editor({ pid, path, onSaved }: { pid: string; path: string; onSaved: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const ed = useRef<any>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'dirty' | 'saving' | string>('loading');
  const save = useRef<() => void>(() => {});

  useEffect(() => {
    let disposed = false;
    setState('loading');
    Promise.all([loadMonaco(), api<{ content: string }>(`/api/projects/${pid}/file?path=${encodeURIComponent(path)}`)])
      .then(([monaco, file]) => {
        if (disposed || !host.current) return;
        monaco.editor.defineTheme('effect', { base: 'vs-dark', inherit: true, rules: [], colors: { 'editor.background': '#0e0e11', 'editor.lineHighlightBackground': '#ffffff08', 'editorGutter.background': '#0e0e11' } });
        ed.current?.dispose();
        ed.current = monaco.editor.create(host.current, {
          value: file.content,
          language: langOf(path),
          theme: 'effect',
          automaticLayout: true,
          fontSize: 13,
          fontFamily: 'var(--font-geist-mono), ui-monospace, monospace',
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          padding: { top: 12 },
          tabSize: 2,
        });
        ed.current.onDidChangeModelContent(() => setState('dirty'));
        ed.current.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save.current());
        setState('ready');
      })
      .catch((e) => !disposed && setState(e.message));
    return () => {
      disposed = true;
      ed.current?.dispose();
      ed.current = null;
    };
  }, [pid, path]);

  save.current = () => {
    if (!ed.current) return;
    setState('saving');
    api(`/api/projects/${pid}/file`, { method: 'PUT', json: { path, content: ed.current.getValue() } })
      .then(() => {
        setState('ready');
        onSaved();
      })
      .catch((e) => setState(e.message));
  };

  return (
    <div className="dx-editor">
      <div className="dx-editor-bar">
        <span className="mono">{path}</span>
        <span className="dx-muted">{state === 'dirty' ? 'изменено' : state === 'saving' ? 'сохраняю…' : state === 'loading' ? 'загрузка…' : state === 'ready' ? '' : state}</span>
        <button type="button" className="dx-btn sm" disabled={state !== 'dirty'} onClick={() => save.current()}>
          Сохранить <kbd>⌘S</kbd>
        </button>
      </div>
      <div className="dx-editor-host" ref={host} />
    </div>
  );
}

type Node = { name: string; path: string; dir: boolean; children: Node[] };
function buildTree(entries: TreeEntry[]): Node[] {
  const root: Node = { name: '', path: '', dir: true, children: [] };
  const byPath = new Map<string, Node>([['', root]]);
  for (const e of entries) {
    const parent = byPath.get(e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '') ?? root;
    const n: Node = { name: e.path.split('/').pop()!, path: e.path, dir: e.dir, children: [] };
    parent.children.push(n);
    if (e.dir) byPath.set(e.path, n);
  }
  return root.children;
}

function TreeView({ nodes, open, toggle, active, onOpen, depth = 0 }: { nodes: Node[]; open: Set<string>; toggle: (p: string) => void; active: string; onOpen: (p: string) => void; depth?: number }) {
  return (
    <ul className="dx-tree" role={depth ? 'group' : 'tree'}>
      {nodes.map((n) => (
        <li key={n.path} role="treeitem" aria-expanded={n.dir ? open.has(n.path) : undefined}>
          <button type="button" className={n.path === active ? 'on' : ''} style={{ paddingLeft: 10 + depth * 14 }} onClick={() => (n.dir ? toggle(n.path) : onOpen(n.path))}>
            {n.dir ? <I.chevron className={`dx-chev${open.has(n.path) ? ' open' : ''}`} /> : <span className="dx-tree-pad" />}
            {n.dir ? <I.folder /> : <I.file />}
            <span>{n.name}</span>
          </button>
          {n.dir && open.has(n.path) ? <TreeView nodes={n.children} open={open} toggle={toggle} active={active} onOpen={onOpen} depth={depth + 1} /> : null}
        </li>
      ))}
    </ul>
  );
}

function Terminal({ pid }: { pid: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal: XTerm }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed || !host.current) return;
      // xterm draws on a canvas, which cannot resolve CSS variables.
      const geist = getComputedStyle(host.current).getPropertyValue('--font-geist-mono').trim();
      const term = new XTerm({ fontFamily: `${geist ? geist + ', ' : ''}ui-monospace, 'SF Mono', Menlo, monospace`, fontSize: 13, theme: { background: '#0b0b0e', foreground: '#e6e6ea', cursor: '#ffffff' }, cursorBlink: true });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      fit.fit();
      const ws = new WebSocket(wsUrl(`/api/projects/${pid}/terminal`));
      const resize = () => {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) ws.send(`\u0000resize:${term.cols}x${term.rows}`);
      };
      ws.onopen = resize;
      ws.onmessage = (m) => term.write(typeof m.data === 'string' ? m.data : '');
      ws.onclose = () => term.write('\r\n\x1b[2m[соединение закрыто]\x1b[0m\r\n');
      const sub = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(d));
      const ro = new ResizeObserver(() => resize());
      ro.observe(host.current);
      cleanup = () => {
        ro.disconnect();
        sub.dispose();
        ws.close();
        term.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [pid]);
  return <div className="dx-term" ref={host} />;
}

const DEVICES = [
  { id: 'desktop', w: 0, icon: 'monitor' as const, label: 'Компьютер' },
  { id: 'tablet', w: 820, icon: 'tablet' as const, label: 'Планшет' },
  { id: 'phone', w: 390, icon: 'phone' as const, label: 'Телефон' },
];

export function Workspace({
  pid,
  tab,
  setTab,
  preview,
  processes,
  items,
  filesVersion,
  openFile,
  setOpenFile,
  previewPorts,
  onUndo,
  running,
}: {
  pid: string;
  tab: Tab;
  setTab: (t: Tab) => void;
  preview: string;
  processes: Proc[];
  items: Ev[];
  filesVersion: number;
  openFile: string;
  setOpenFile: (p: string) => void;
  previewPorts: string;
  onUndo: () => void;
  running: boolean;
}) {
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [device, setDevice] = useState('desktop');
  const [source, setSource] = useState<'files' | number>('files');
  const [reload, setReload] = useState(0);
  const [terminalOn, setTerminalOn] = useState(false);

  const loadTree = useCallback(() => {
    api<TreeEntry[]>(`/api/projects/${pid}/tree`).then(setTree).catch(() => {});
  }, [pid]);
  useEffect(loadTree, [loadTree, filesVersion]);
  useEffect(() => {
    if (!running) setReload((r) => r + 1);
  }, [running, filesVersion]);
  useEffect(() => {
    if (tab === 'terminal') setTerminalOn(true);
  }, [tab]);

  const nodes = useMemo(() => buildTree(tree), [tree]);
  const ports = useMemo(() => {
    const [a, b] = previewPorts.split('-').map(Number);
    return Array.from({ length: Math.max(0, (b || a) - a + 1) }, (_, i) => a + i);
  }, [previewPorts]);
  const lastChanges = useMemo(() => {
    const turnStart = items.map((e) => e.type).lastIndexOf('turn_start');
    const files = new Map<string, { action: string; added?: number; removed?: number }>();
    for (const e of items.slice(Math.max(0, turnStart))) if (e.type === 'file') files.set(e.path, { action: e.action, added: e.added, removed: e.removed });
    return [...files.entries()];
  }, [items]);
  const hasIndex = tree.some((t) => /^(index\.html|dist\/index\.html|build\/index\.html|public\/index\.html)$/.test(t.path));
  const src = source === 'files' ? (preview ? previewUrl(preview) : '') : portUrl(source);
  const width = DEVICES.find((d) => d.id === device)!.w;

  return (
    <div className="dx-ws">
      <div className="dx-ws-tabs" role="tablist">
        {(
          [
            ['preview', 'Превью', 'eye'],
            ['files', 'Файлы', 'code'],
            ['changes', 'Изменения', 'diff'],
            ['terminal', 'Терминал', 'terminal'],
          ] as const
        ).map(([id, label, icon]) => {
          const Icon = I[icon];
          return (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
              <Icon /> {label}
              {id === 'changes' && lastChanges.length ? <span className="dx-count">{lastChanges.length}</span> : null}
            </button>
          );
        })}
        <a className="dx-icon-btn" href={archiveUrl(pid)} title="Скачать проект (.tar.gz)" aria-label="Скачать проект">
          <I.download />
        </a>
      </div>

      <div className="dx-ws-body" hidden={tab !== 'preview'}>
        <div className="dx-preview-bar">
          <select value={String(source)} onChange={(e) => setSource(e.target.value === 'files' ? 'files' : Number(e.target.value))} aria-label="Источник превью">
            <option value="files">Файлы проекта</option>
            {ports.map((p) => (
              <option key={p} value={p}>
                Dev-сервер :{p}
                {processes.some((x) => x.running && x.command.includes(String(p))) ? ' ●' : ''}
              </option>
            ))}
          </select>
          <button type="button" className="dx-icon-btn" onClick={() => setReload((r) => r + 1)} title="Обновить" aria-label="Обновить превью">
            <I.reload />
          </button>
          <div className="dx-seg sm">
            {DEVICES.map((d) => {
              const Icon = I[d.icon];
              return (
                <button key={d.id} type="button" className={device === d.id ? 'on' : ''} onClick={() => setDevice(d.id)} title={d.label} aria-label={d.label}>
                  <Icon />
                </button>
              );
            })}
          </div>
          {src ? (
            <a className="dx-icon-btn" href={src} target="_blank" rel="noreferrer" title="Открыть в новой вкладке" aria-label="Открыть в новой вкладке">
              <I.external />
            </a>
          ) : null}
        </div>
        <div className="dx-preview-stage">
          {source === 'files' && !hasIndex ? (
            <div className="dx-empty-pane">
              <I.eye />
              <p>Превью появится, когда в проекте будет index.html или собранная папка dist/.</p>
              <p className="dx-muted">Для Vite, Next и других dev-серверов выберите порт {previewPorts} сверху.</p>
            </div>
          ) : src ? (
            <iframe
              key={src + reload}
              src={src}
              title="Превью проекта"
              style={width ? { width, maxWidth: '100%' } : undefined}
              // Project files are served sandboxed by the server; dev servers live on their own port (origin).
              sandbox={source === 'files' ? 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock' : 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin allow-pointer-lock'}
            />
          ) : null}
        </div>
      </div>

      <div className="dx-ws-body dx-files" hidden={tab !== 'files'}>
        <div className="dx-files-tree">
          {nodes.length ? (
            <TreeView
              nodes={nodes}
              open={open}
              toggle={(p) => setOpen((s) => {
                const n = new Set(s);
                if (n.has(p)) n.delete(p);
                else n.add(p);
                return n;
              })}
              active={openFile}
              onOpen={setOpenFile}
            />
          ) : (
            <p className="dx-muted pad">Файлов пока нет.</p>
          )}
        </div>
        <div className="dx-files-editor">{openFile ? <Editor key={openFile} pid={pid} path={openFile} onSaved={loadTree} /> : <div className="dx-empty-pane"><I.code /><p>Выберите файл слева.</p></div>}</div>
      </div>

      <div className="dx-ws-body pad" hidden={tab !== 'changes'}>
        {lastChanges.length ? (
          <>
            <div className="dx-changes-head">
              <p>Изменения последнего хода агента</p>
              <button type="button" className="dx-btn sm" onClick={onUndo} disabled={running}>
                <I.undo /> Отменить всё
              </button>
            </div>
            <ul className="dx-changes">
              {lastChanges.map(([path, c]) => (
                <li key={path}>
                  <button type="button" onClick={() => {
                    setOpenFile(path);
                    setTab('files');
                  }}>
                    <span className={`dx-chg ${c.action}`}>{c.action === 'create' ? 'A' : c.action === 'delete' ? 'D' : 'M'}</span>
                    <span className="mono">{path}</span>
                    {c.added ? (
                      <span className="dx-diffstat">
                        <b>+{c.added}</b> <i>−{c.removed}</i>
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="dx-empty-pane">
            <I.diff />
            <p>Здесь будут файлы, которые агент изменил за последний ход. Любой ход можно отменить.</p>
          </div>
        )}
      </div>

      <div className="dx-ws-body" hidden={tab !== 'terminal'}>
        {terminalOn ? <Terminal pid={pid} /> : null}
      </div>
    </div>
  );
}
