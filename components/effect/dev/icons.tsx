import {
  ArrowUp,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  Copy,
  Share2,
  Users,
  Download,
  ExternalLink,
  Eye,
  File,
  FileDiff,
  Folder,
  GitBranch,
  Globe,
  Image,
  Info,
  KeyRound,
  Layers,
  LogOut,
  Monitor,
  PanelLeft,
  PanelRight,
  Paperclip,
  PenLine,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  Terminal,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
  Zap,
} from 'lucide-react';

const s = (C: typeof Folder) => (p: { className?: string }) => <C size={15} strokeWidth={1.8} aria-hidden="true" {...p} />;

export const I = {
  folder: s(Folder),
  file: s(File),
  pen: s(PenLine),
  trash: s(Trash2),
  search: s(Search),
  terminal: s(Terminal),
  stop: s(Square),
  globe: s(Globe),
  eye: s(Eye),
  plug: s(Plug),
  bolt: s(Zap),
  chevron: s(ChevronRight),
  down: s(ChevronDown),
  layers: s(Layers),
  spark: s(Sparkles),
  play: s(Play),
  info: s(Info),
  alert: s(TriangleAlert),
  undo: s(Undo2),
  clip: s(Paperclip),
  plus: s(Plus),
  settings: s(Settings),
  panelL: s(PanelLeft),
  panelR: s(PanelRight),
  up: s(ArrowUp),
  reload: s(RefreshCw),
  external: s(ExternalLink),
  monitor: s(Monitor),
  phone: s(Smartphone),
  tablet: s(Tablet),
  download: s(Download),
  branch: s(GitBranch),
  x: s(X),
  check: s(Check),
  code: s(Code),
  diff: s(FileDiff),
  key: s(KeyRound),
  logout: s(LogOut),
  copy: s(Copy),
  share: s(Share2),
  users: s(Users),
  box: s(Box),
  image: s(Image),
};

/** The Effect prism mark. */
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="dx-mark">
      <defs>
        <linearGradient id="dx-mark-g" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#ff4d6d" />
          <stop offset=".35" stopColor="#ffb547" />
          <stop offset=".6" stopColor="#4dffa6" />
          <stop offset="1" stopColor="#5b8cff" />
        </linearGradient>
      </defs>
      <path d="M12 3 21 20H3Z" fill="none" stroke="url(#dx-mark-g)" strokeWidth="2.2" strokeLinejoin="round" />
    </svg>
  );
}
