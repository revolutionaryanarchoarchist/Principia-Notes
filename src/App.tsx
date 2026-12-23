import {
  Clock,
  Eye,
  FilePlus,
  FileText,
  Film,
  FolderOpen,
  Link2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Printer,
  Radio,
  Save,
  Settings,
  Share2,
  X,
} from 'lucide-react';
import {
  ClipboardEvent,
  DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActiveCollabView, CollabModal } from './components/CollabModal';
import { DocumentLoadingScreen, DocumentLoadingState } from './components/DocumentLoadingScreen';
import { FilesSidebar, SidebarDocSummary } from './components/FilesSidebar';
import { MathContent } from './components/MathContent';
import { DEFAULT_SETTINGS, DesktopSettings, SettingsMenu } from './components/SettingsMenu';
import {
  CollabSessionClient,
  fetchEncryptedSnapshot,
  mergeConcurrentText,
  uploadEncryptedSnapshot,
} from './lib/collabClient';
import {
  buildCollabShareLink,
  generateCollabKeyBase64Url,
  generateRoomId,
  normalizeWorkerUrl,
  parseCollabShareInput,
} from './lib/collabCrypto';
import { DocumentCompilerClient } from './lib/compilerClient';
import {
  isDesktopTauri,
  OpenedDiskFile,
  openMarkdownFilesFromDisk,
  openPathInTauri,
  PendingMediaAttachment,
  resolveTauriMediaForFile,
  saveMarkdownFileToDisk,
} from './lib/desktopFs';
import {
  CompiledPost,
  MediaPreviewMap,
  parseFrontmatter,
} from './lib/latexMarkdown';

function formatAcademicDate(isoDate: string): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return isoDate;
  const [y, m, d] = parts;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `doc-${crypto.randomUUID()}`;
  }
  return `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const RECENT_FILES_KEY = 'principia-desktop-recent-v1';
const SETTINGS_KEY = 'principia-desktop-settings-v1';
const COLLAB_WORKER_URL_KEY = 'principia-collab-worker-url-v1';
const COLLAB_DISPLAY_NAME_KEY = 'principia-collab-display-name-v1';
const COLLAB_WEB_ORIGIN_KEY = 'principia-collab-web-origin-v1';
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MIN_LOADING_SCREEN_MS = 10_000;

function readStorageString(key: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  try {
    const val = window.localStorage.getItem(key);
    return typeof val === 'string' ? val : fallback;
  } catch {
    return fallback;
  }
}

function writeStorageString(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage quota errors
  }
}

const MIME_TO_EXT: Record<string, string> = {
  'image/gif': 'gif',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

const SNIPPETS: { label: string; text: string }[] = [
  {
    label: 'Equation',
    text: '\n\\begin{equation}\n\\int_{-\\infty}^\\infty e^{-x^2}\\dd{x} = \\sqrt{\\pi}\n\\label{eq:gaussian}\n\\end{equation}\n',
  },
  {
    label: 'Align',
    text: '\n\\begin{align*}\nf(x) &= \\sum_{n=0}^\\infty a_n x^n \\\\\n&= a_0 + a_1 x + \\O(x^2)\n\\end{align*}\n',
  },
  {
    label: 'Theorem',
    text: '\n:::theorem Name of Result\nLet $X$ be a Banach space. Then...\n:::\n',
  },
  {
    label: 'Proof',
    text: '\n:::proof\nObserve first that...\n:::\n',
  },
];

interface RecentFileEntry {
  name: string;
  path: string;
  openedAt: string;
}

interface WorkspaceDoc {
  id: string;
  name: string;
  path?: string;
  browserHandle?: FileSystemFileHandle;
  collabRoomId?: string;
  content: string;
  savedContent: string;
  diskMediaPreviews: MediaPreviewMap;
  pendingMedia: PendingMediaAttachment[];
}

function isDocDirty(doc: WorkspaceDoc): boolean {
  return (
    doc.content.length !== doc.savedContent.length ||
    doc.content !== doc.savedContent
  );
}

function readSettings(): DesktopSettings {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_SETTINGS;
    return {
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      defaultOpenMode: parsed.defaultOpenMode === 'view' ? 'view' : 'editor',
      defaultAuthor:
        typeof parsed.defaultAuthor === 'string' && parsed.defaultAuthor.trim()
          ? parsed.defaultAuthor
          : DEFAULT_SETTINGS.defaultAuthor,
      readerWidth:
        parsed.readerWidth === 'wide' || parsed.readerWidth === 'full'
          ? parsed.readerWidth
          : 'standard',
      readerFontPx:
        typeof parsed.readerFontPx === 'number' &&
        parsed.readerFontPx >= 14 &&
        parsed.readerFontPx <= 22
          ? parsed.readerFontPx
          : 17,
      editorFontPx:
        typeof parsed.editorFontPx === 'number' &&
        parsed.editorFontPx >= 11 &&
        parsed.editorFontPx <= 18
          ? parsed.editorFontPx
          : 13,
      dropCap: typeof parsed.dropCap === 'boolean' ? parsed.dropCap : true,
      showToc: typeof parsed.showToc === 'boolean' ? parsed.showToc : true,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function createNewDocumentTemplate(index: number, authorName: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const title = index > 1 ? `Untitled Document ${index}` : 'Untitled Document';
  const safeAuthor = (authorName.trim() || 'Author').replace(/"/g, '\\"');
  return `---
title: "${title}"
subtitle: ""
author: "${safeAuthor}"
date: "${today}"
abstract: ""
keywords: []
---

## 1. Introduction

Write your exposition here using Markdown and $\\LaTeX$ math:

\\begin{equation}
\\int_{-\\infty}^{\\infty} e^{-x^2}\\dd{x} = \\sqrt{\\pi}
\\label{eq:gaussian}
\\end{equation}
`;
}

function readRecentFiles(): RecentFileEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_FILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is RecentFileEntry =>
        typeof x === 'object' &&
        x !== null &&
        typeof x.name === 'string' &&
        typeof x.path === 'string'
    );
  } catch {
    return [];
  }
}

function writeRecentFiles(entries: RecentFileEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(entries.slice(0, 10)));
  } catch {
    // ignore storage quota errors
  }
}

function buildSafeMediaFilename(file: File): string | null {
  const extFromName = file.name.split('.').pop()?.toLowerCase() || '';
  const validExts = new Set(['gif', 'png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm']);
  const ext = MIME_TO_EXT[file.type] || (validExts.has(extFromName) ? extFromName : '');
  if (!ext) return null;

  const rawBase = file.name.replace(/\.[^.]+$/, '') || 'animation';
  const safeBase =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 42) || 'media';
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${safeBase}-${suffix}.${ext}`;
}

function updateFrontmatterField(rawSource: string, key: string, value: string): string {
  const normalized = rawSource.includes('\r') ? rawSource.replace(/\r\n/g, '\n') : rawSource;
  const escapedVal = value.replace(/"/g, '\\"');
  const trimmedVal = value.trim();

  if (!normalized.startsWith('---\n')) {
    if (!trimmedVal) return normalized;
    return `---\n${key}: "${escapedVal}"\n---\n\n${normalized}`;
  }

  const closingIdx = normalized.indexOf('\n---', 4);
  if (closingIdx === -1) {
    if (!trimmedVal) return normalized;
    return `---\n${key}: "${escapedVal}"\n---\n\n${normalized}`;
  }

  const afterFence = closingIdx + 4;
  const nextChar = normalized[afterFence];
  if (nextChar !== undefined && nextChar !== '\n') {
    if (!trimmedVal) return normalized;
    return `---\n${key}: "${escapedVal}"\n---\n\n${normalized}`;
  }

  const lines = normalized.slice(4, closingIdx).split('\n');
  const body = nextChar === '\n' ? normalized.slice(afterFence + 1) : normalized.slice(afterFence);
  const keyRegex = new RegExp(`^${key}:\\s*.*$`);
  const existingIdx = lines.findIndex((line) => keyRegex.test(line));

  if (!trimmedVal) {
    if (existingIdx !== -1) {
      lines.splice(existingIdx, 1);
    }
  } else if (existingIdx !== -1) {
    lines[existingIdx] = `${key}: "${escapedVal}"`;
  } else {
    lines.push(`${key}: "${escapedVal}"`);
  }

  return `---\n${lines.join('\n')}\n---\n${body}`;
}

function revokeDocObjectUrls(doc: WorkspaceDoc): void {
  for (const entry of Object.values(doc.diskMediaPreviews)) {
    if (entry.url.startsWith('blob:')) URL.revokeObjectURL(entry.url);
  }
  for (const item of doc.pendingMedia) {
    if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
  }
}

/**
 * Fast O(1) header metadata parser — inspects only the first 4KB so typing in
 * Title/Author/Topic inputs never scans a multi-megabyte body.
 */
function parseHeaderMetaFast(content: string, fallbackSlug: string) {
  const head = content.length > 4096 ? content.slice(0, 4096) : content;
  return parseFrontmatter(head, fallbackSlug).meta;
}

export default function DesktopApp() {
  const [settings, setSettings] = useState<DesktopSettings>(() => readSettings());
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);

  const [docs, setDocs] = useState<WorkspaceDoc[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState<boolean>(true);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>(() => readRecentFiles());
  const [compiledState, setCompiledState] = useState<{
    docId: string;
    post: CompiledPost;
  } | null>(null);
  const [statusNotice, setStatusNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [isDraggingOverWindow, setIsDraggingOverWindow] = useState<boolean>(false);
  const [isDraggingMedia, setIsDraggingMedia] = useState<boolean>(false);
  const [loadingDoc, setLoadingDoc] = useState<DocumentLoadingState | null>(null);

  // Encrypted Cloudflare Worker Collaboration State
  const [collabModalOpen, setCollabModalOpen] = useState<boolean>(false);
  const [collabInitialTab, setCollabInitialTab] = useState<'share' | 'join'>('share');
  const [workerUrl, setWorkerUrl] = useState<string>(() =>
    readStorageString(COLLAB_WORKER_URL_KEY, '')
  );
  const [collabDisplayName, setCollabDisplayName] = useState<string>(() =>
    readStorageString(COLLAB_DISPLAY_NAME_KEY, settings.defaultAuthor || 'Collaborator')
  );
  const [webShareOrigin, setWebShareOrigin] = useState<string>(() =>
    readStorageString(COLLAB_WEB_ORIGIN_KEY, '')
  );
  const [activeCollabView, setActiveCollabView] = useState<ActiveCollabView | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewScrollRef = useRef<HTMLElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const settingsMenuRef = useRef<HTMLDivElement>(null);
  const untitledCounterRef = useRef<number>(1);
  const docsRef = useRef<WorkspaceDoc[]>(docs);
  docsRef.current = docs;

  const compilerClientRef = useRef<DocumentCompilerClient | null>(null);
  const lastCompiledDocIdRef = useRef<string | null>(null);
  const compiledDocIdRef = useRef<string | null>(null);
  const activeDocIdRef = useRef<string | null>(activeDocId);
  activeDocIdRef.current = activeDocId;
  const mediaAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const windowDragDepthRef = useRef<number>(0);
  const editorDragDepthRef = useRef<number>(0);
  const loadingStartAtRef = useRef<number>(0);
  const loadingHoldActiveRef = useRef<boolean>(false);
  const fullCompileDoneRef = useRef<boolean>(false);
  const loadingSessionRef = useRef<number>(0);
  const collabSessionRef = useRef<{
    docId: string;
    client: CollabSessionClient;
    shareUrl: string;
  } | null>(null);
  const collabBaseContentRef = useRef<string>('');
  const lastHandledCollabHashRef = useRef<string>('');

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', settings.theme === 'dark');
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore storage quota errors
    }
  }, [settings]);

  useEffect(() => {
    writeStorageString(COLLAB_WORKER_URL_KEY, workerUrl);
  }, [workerUrl]);

  useEffect(() => {
    writeStorageString(COLLAB_DISPLAY_NAME_KEY, collabDisplayName);
    collabSessionRef.current?.client.setDisplayName(collabDisplayName);
  }, [collabDisplayName]);

  useEffect(() => {
    writeStorageString(COLLAB_WEB_ORIGIN_KEY, webShareOrigin);
    setActiveCollabView((prev) => {
      if (!prev || !collabSessionRef.current) return prev;
      const nextShareUrl = buildCollabShareLink({
        appOriginOverride: webShareOrigin,
        workerUrl: prev.workerUrl,
        roomId: prev.roomId,
        keyB64: collabSessionRef.current.client.keyB64,
        docName: prev.docName,
      });
      collabSessionRef.current.shareUrl = nextShareUrl;
      return { ...prev, shareUrl: nextShareUrl };
    });
  }, [webShareOrigin]);

  // Cleanup compiler worker, collab socket, abort pending media loads, and revoke blob URLs on unmount
  useEffect(() => {
    compilerClientRef.current = new DocumentCompilerClient();
    const abortMap = mediaAbortMapRef.current;
    return () => {
      collabSessionRef.current?.client.dispose();
      collabSessionRef.current = null;
      compilerClientRef.current?.dispose();
      compilerClientRef.current = null;
      for (const ctrl of abortMap.values()) {
        ctrl.abort();
      }
      abortMap.clear();
      for (const doc of docsRef.current) {
        revokeDocObjectUrls(doc);
      }
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (settingsMenuRef.current && !settingsMenuRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onEscape);
    };
  }, [settingsOpen]);

  const activeDoc = useMemo(
    () => docs.find((d) => d.id === activeDocId) || null,
    [docs, activeDocId]
  );

  const activeMediaMap = useMemo<MediaPreviewMap>(() => {
    if (!activeDoc) return {};
    const merged: MediaPreviewMap = { ...activeDoc.diskMediaPreviews };
    for (const item of activeDoc.pendingMedia) {
      merged[`media/${item.filename}`] = {
        url: item.previewUrl,
        mimeType: item.mimeType,
      };
    }
    return merged;
  }, [activeDoc?.diskMediaPreviews, activeDoc?.pendingMedia]);

  const headerMeta = useMemo(() => {
    if (!activeDoc) return null;
    return parseHeaderMetaFast(activeDoc.content, activeDoc.name.replace(/\.[^.]+$/, ''));
  }, [activeDoc?.content, activeDoc?.name]);

  const compiled = useMemo(
    () => (compiledState && activeDoc && compiledState.docId === activeDoc.id ? compiledState.post : null),
    [compiledState, activeDoc]
  );
  compiledDocIdRef.current = compiledState?.docId ?? null;

  const beginDocumentLoading = useCallback(
    (title: string, stage = 'Reading file from disk…') => {
      loadingSessionRef.current += 1;
      loadingStartAtRef.current = Date.now();
      loadingHoldActiveRef.current = true;
      fullCompileDoneRef.current = false;
      setLoadingDoc({
        title,
        stage,
        percent: 8,
      });
    },
    []
  );

  const cancelDocumentLoading = useCallback(() => {
    loadingHoldActiveRef.current = false;
    fullCompileDoneRef.current = true;
    setLoadingDoc(null);
  }, []);

  // Lock all scrolling and smoothly drive the ~10s loading screen until full compilation completes
  const isLoadingActive = Boolean(loadingDoc);
  useEffect(() => {
    if (!isLoadingActive) return;

    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    const prevHtmlOverscroll = document.documentElement.style.overscrollBehavior;
    const prevBodyOverscroll = document.body.style.overscrollBehavior;

    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overscrollBehavior = 'none';
    document.body.style.overscrollBehavior = 'none';

    const preventScrollEvent = (e: Event) => {
      e.preventDefault();
    };
    const preventScrollKeys = (e: KeyboardEvent) => {
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        e.preventDefault();
      }
    };

    window.addEventListener('wheel', preventScrollEvent, { passive: false });
    window.addEventListener('touchmove', preventScrollEvent, { passive: false });
    window.addEventListener('keydown', preventScrollKeys, { passive: false });

    const session = loadingSessionRef.current;
    let finishTimerId: number | null = null;
    const intervalId = window.setInterval(() => {
      if (session !== loadingSessionRef.current || !loadingHoldActiveRef.current) {
        return;
      }

      const elapsed = Date.now() - loadingStartAtRef.current;
      const ratio = Math.min(1, elapsed / MIN_LOADING_SCREEN_MS);
      const doneCompiling = fullCompileDoneRef.current;

      if (ratio >= 1 && doneCompiling) {
        loadingHoldActiveRef.current = false;
        window.clearInterval(intervalId);
        setLoadingDoc((prev) =>
          prev ? { ...prev, stage: 'Document ready', percent: 100 } : null
        );
        finishTimerId = window.setTimeout(() => {
          if (session === loadingSessionRef.current) {
            setLoadingDoc(null);
            previewScrollRef.current?.scrollTo({ top: 0 });
            window.scrollTo({ top: 0 });
          }
        }, 180);
        return;
      }

      let stage: string;
      if (ratio < 0.18) {
        stage = 'Reading file and media references…';
      } else if (ratio < 0.48) {
        stage = 'Parsing Markdown & LaTeX…';
      } else if (ratio < 0.78) {
        stage = 'Typesetting equations & theorems…';
      } else if (!doneCompiling) {
        stage = 'Finishing heavy document layout…';
      } else {
        stage = 'Preparing smooth reading view…';
      }

      const targetPercent = doneCompiling
        ? Math.min(99, Math.round(8 + ratio * 91))
        : Math.min(95, Math.round(8 + ratio * 87));

      setLoadingDoc((prev) => {
        if (!prev) return null;
        const nextPercent = Math.max(prev.percent, targetPercent);
        if (prev.stage === stage && prev.percent === nextPercent) {
          return prev;
        }
        return {
          ...prev,
          stage,
          percent: nextPercent,
        };
      });
    }, 100);

    return () => {
      window.clearInterval(intervalId);
      if (finishTimerId !== null) {
        window.clearTimeout(finishTimerId);
      }
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
      document.documentElement.style.overscrollBehavior = prevHtmlOverscroll;
      document.body.style.overscrollBehavior = prevBodyOverscroll;
      window.removeEventListener('wheel', preventScrollEvent);
      window.removeEventListener('touchmove', preventScrollEvent);
      window.removeEventListener('keydown', preventScrollKeys);
    };
  }, [isLoadingActive]);

  // Off-main-thread Web Worker compilation with adaptive debounce & progress reporting
  useEffect(() => {
    const client = compilerClientRef.current;
    if (!activeDoc || !client) {
      lastCompiledDocIdRef.current = null;
      setCompiledState(null);
      return;
    }

    const docId = activeDoc.id;
    const docSwitched = lastCompiledDocIdRef.current !== docId;
    lastCompiledDocIdRef.current = docId;

    if (docSwitched && loadingHoldActiveRef.current) {
      fullCompileDoneRef.current = false;
    }

    const len = activeDoc.content.length;
    const delayMs = docSwitched ? 0 : len > 150_000 ? 380 : len > 30_000 ? 200 : 80;
    const fallbackSlug = activeDoc.name.replace(/\.[^.]+$/, '');
    const rawContent = activeDoc.content;
    let cancelled = false;

    const timerId = window.setTimeout(() => {
      if (cancelled) return;
      client.compile(rawContent, fallbackSlug, activeMediaMap, {
        onComplete: (nextCompiled, isPartial) => {
          if (!cancelled) {
            setCompiledState({ docId, post: nextCompiled });
            if (!isPartial) {
              fullCompileDoneRef.current = true;
            }
          }
        },
        onError: (err) => {
          if (!cancelled) {
            cancelDocumentLoading();
            setStatusNotice({
              kind: 'error',
              text: err.message || 'Failed to render document.',
            });
          }
        },
      });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [activeDoc?.id, activeDoc?.content, activeDoc?.name, activeMediaMap, cancelDocumentLoading]);

  useEffect(() => {
    if (!activeDocId) return;
    previewScrollRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }, [activeDocId]);

  const isDirty = Boolean(activeDoc && isDocDirty(activeDoc));

  useEffect(() => {
    document.title = activeDoc
      ? `${activeDoc.name}${isDirty ? ' •' : ''} — Principia Notes`
      : 'Principia Notes';
  }, [activeDoc?.name, isDirty]);

  const sidebarDocs = useMemo<SidebarDocSummary[]>(
    () =>
      docs.map((d) => ({
        id: d.id,
        name: d.name,
        isDirty: isDocDirty(d),
      })),
    [docs]
  );

  const recordRecent = useCallback((files: { name: string; path?: string }[]) => {
    const withPaths = files.filter((f): f is { name: string; path: string } => Boolean(f.path));
    if (withPaths.length === 0) return;
    setRecentFiles((prev) => {
      let next = [...prev];
      const now = new Date().toISOString();
      for (const item of withPaths) {
        next = next.filter((r) => r.path !== item.path);
        next.unshift({ name: item.name, path: item.path, openedAt: now });
      }
      const trimmed = next.slice(0, 10);
      writeRecentFiles(trimmed);
      return trimmed;
    });
  }, []);

  const loadTauriMediaAsync = useCallback((docId: string, filePath: string, content: string) => {
    if (!isDesktopTauri()) return;
    const prevCtrl = mediaAbortMapRef.current.get(docId);
    if (prevCtrl) prevCtrl.abort();

    const ctrl = new AbortController();
    mediaAbortMapRef.current.set(docId, ctrl);

    void resolveTauriMediaForFile(filePath, content, ctrl.signal).then((previews) => {
      mediaAbortMapRef.current.delete(docId);
      if (ctrl.signal.aborted || Object.keys(previews).length === 0) return;
      setDocs((prev) => {
        const stillOpen = prev.some((d) => d.id === docId);
        if (!stillOpen) {
          for (const entry of Object.values(previews)) {
            if (entry.url.startsWith('blob:')) URL.revokeObjectURL(entry.url);
          }
          return prev;
        }
        return prev.map((d) =>
          d.id === docId
            ? { ...d, diskMediaPreviews: { ...d.diskMediaPreviews, ...previews } }
            : d
        );
      });
    });
  }, []);

  const ingestOpenedFiles = useCallback(
    (opened: OpenedDiskFile[], forceEditorMode?: boolean) => {
      if (opened.length === 0) return;

      const currentDocs = docsRef.current;
      const hadNoDocs = currentDocs.length === 0;
      const newDocs: WorkspaceDoc[] = [];
      let firstTargetId: string | null = null;

      // Resolve target IDs synchronously BEFORE calling setDocs (React 19 batches state updaters!)
      for (const item of opened) {
        const existing = item.path
          ? currentDocs.find((d) => d.path === item.path)
          : undefined;
        if (existing) {
          firstTargetId = firstTargetId || existing.id;
          continue;
        }
        const id = generateId();
        firstTargetId = firstTargetId || id;
        newDocs.push({
          id,
          name: item.name,
          path: item.path,
          browserHandle: item.browserHandle,
          content: item.content,
          savedContent: item.content,
          diskMediaPreviews: item.mediaPreviews || {},
          pendingMedia: [],
        });
      }

      if (newDocs.length > 0) {
        setDocs((prev) => [...prev, ...newDocs]);
        for (const doc of newDocs) {
          if (doc.path) {
            loadTauriMediaAsync(doc.id, doc.path, doc.content);
          }
        }
      }

      if (firstTargetId) {
        if (
          firstTargetId === activeDocIdRef.current &&
          compiledDocIdRef.current === firstTargetId
        ) {
          fullCompileDoneRef.current = true;
        }
        setActiveDocId(firstTargetId);
      }

      if (typeof forceEditorMode === 'boolean') {
        setEditorOpen(forceEditorMode);
      } else if (hadNoDocs) {
        setEditorOpen(settings.defaultOpenMode === 'editor');
      }

      recordRecent(opened);
      setStatusNotice(null);
    },
    [loadTauriMediaAsync, recordRecent, settings.defaultOpenMode]
  );

  const handleOpenFiles = useCallback(
    async (forceEditorMode?: boolean) => {
      try {
        const files = await openMarkdownFilesFromDisk({
          onFilesSelected: (names) => {
            beginDocumentLoading(
              names.length === 1 ? names[0] : `${names.length} documents`,
              'Reading file from disk…'
            );
          },
        });
        if (files.length > 0) {
          ingestOpenedFiles(files, forceEditorMode);
        } else {
          cancelDocumentLoading();
        }
      } catch (err) {
        cancelDocumentLoading();
        setStatusNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Unable to open file.',
        });
      }
    },
    [beginDocumentLoading, cancelDocumentLoading, ingestOpenedFiles]
  );

  const handleOpenRecent = useCallback(
    async (entry: RecentFileEntry) => {
      if (!isDesktopTauri()) {
        setStatusNotice({
          kind: 'info',
          text: `Browser security prevents reopening "${entry.path}" directly. Use Open… to select it.`,
        });
        return;
      }
      beginDocumentLoading(entry.name, 'Reading file from disk…');
      try {
        const opened = await openPathInTauri(entry.path);
        ingestOpenedFiles([opened]);
      } catch {
        cancelDocumentLoading();
        setStatusNotice({
          kind: 'error',
          text: `Could not open "${entry.path}". It may have been moved or deleted.`,
        });
      }
    },
    [beginDocumentLoading, cancelDocumentLoading, ingestOpenedFiles]
  );

  const handleCreateNew = useCallback(() => {
    const idx = untitledCounterRef.current++;
    const content = createNewDocumentTemplate(idx, settings.defaultAuthor);
    const id = generateId();
    const name = idx > 1 ? `untitled-${idx}.md` : 'untitled.md';

    setDocs((prev) => [
      ...prev,
      {
        id,
        name,
        content,
        savedContent: '',
        diskMediaPreviews: {},
        pendingMedia: [],
      },
    ]);
    setActiveDocId(id);
    setEditorOpen(true);
    setStatusNotice(null);

    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [settings.defaultAuthor]);

  const stopCollabSession = useCallback(() => {
    if (collabSessionRef.current) {
      collabSessionRef.current.client.dispose();
      collabSessionRef.current = null;
    }
    collabBaseContentRef.current = '';
    setActiveCollabView(null);
  }, []);

  const attachCollabSession = useCallback(
    (opts: {
      docId: string;
      docName: string;
      workerUrl: string;
      roomId: string;
      keyB64: string;
      shareUrl: string;
      initialVersion: number;
      initialContent: string;
      existingClient?: CollabSessionClient;
    }) => {
      if (collabSessionRef.current) {
        collabSessionRef.current.client.dispose();
        collabSessionRef.current = null;
      }

      collabBaseContentRef.current = opts.initialContent;

      const client =
        opts.existingClient ||
        new CollabSessionClient({
          workerUrl: opts.workerUrl,
          roomId: opts.roomId,
          keyB64: opts.keyB64,
          displayName: collabDisplayName,
          initialVersion: opts.initialVersion,
          callbacks: {
            onStatusChange: (status) => {
              setActiveCollabView((prev) =>
                prev && prev.docId === opts.docId ? { ...prev, status } : prev
              );
            },
            onPeersChange: (peerCount, peers) => {
              setActiveCollabView((prev) =>
                prev && prev.docId === opts.docId ? { ...prev, peerCount, peers } : prev
              );
            },
            onRemoteDocument: (payload) => {
              const target = docsRef.current.find((d) => d.id === opts.docId);
              if (!target) return;

              const isCurrentlyActive = activeDocIdRef.current === opts.docId;
              const textarea = isCurrentlyActive ? textareaRef.current : null;
              const selStart = textarea ? textarea.selectionStart : 0;
              const selEnd = textarea ? textarea.selectionEnd : 0;

              const merged = mergeConcurrentText(
                collabBaseContentRef.current,
                target.content,
                payload.content,
                selStart,
                selEnd
              );

              collabBaseContentRef.current = merged.text;

              setDocs((prev) =>
                prev.map((d) =>
                  d.id === opts.docId ? { ...d, content: merged.text } : d
                )
              );

              if (textarea && document.activeElement === textarea) {
                window.requestAnimationFrame(() => {
                  textarea.setSelectionRange(merged.cursorStart, merged.cursorEnd);
                });
              }

              if (merged.text !== payload.content) {
                collabSessionRef.current?.client.queueUpdate(target.name, merged.text);
              }
            },
          },
        });

      collabSessionRef.current = {
        docId: opts.docId,
        client,
        shareUrl: opts.shareUrl,
      };

      setActiveCollabView({
        docId: opts.docId,
        docName: opts.docName,
        workerUrl: opts.workerUrl,
        roomId: opts.roomId,
        shareUrl: opts.shareUrl,
        status: 'connecting',
        peerCount: 1,
        peers: [],
      });

      void client.connect();
    },
    [collabDisplayName]
  );

  const handleStartSharing = useCallback(async () => {
    if (!activeDoc) {
      throw new Error('Open or create a document first.');
    }
    const normalizedWorker = normalizeWorkerUrl(workerUrl);
    const roomId = generateRoomId();
    const keyB64 = generateCollabKeyBase64Url();
    const shareUrl = buildCollabShareLink({
      appOriginOverride: webShareOrigin,
      workerUrl: normalizedWorker,
      roomId,
      keyB64,
      docName: activeDoc.name,
    });

    const docId = activeDoc.id;
    const docName = activeDoc.name;
    const initialContent = activeDoc.content;

    let createdClient: CollabSessionClient | null = null;
    createdClient = new CollabSessionClient({
      workerUrl: normalizedWorker,
      roomId,
      keyB64,
      displayName: collabDisplayName,
      initialVersion: 0,
      callbacks: {
        onStatusChange: (status) => {
          setActiveCollabView((prev) =>
            prev && prev.docId === docId ? { ...prev, status } : prev
          );
        },
        onPeersChange: (peerCount, peers) => {
          setActiveCollabView((prev) =>
            prev && prev.docId === docId ? { ...prev, peerCount, peers } : prev
          );
        },
        onRemoteDocument: (payload) => {
          const target = docsRef.current.find((d) => d.id === docId);
          if (!target) return;

          const isCurrentlyActive = activeDocIdRef.current === docId;
          const textarea = isCurrentlyActive ? textareaRef.current : null;
          const selStart = textarea ? textarea.selectionStart : 0;
          const selEnd = textarea ? textarea.selectionEnd : 0;

          const merged = mergeConcurrentText(
            collabBaseContentRef.current,
            target.content,
            payload.content,
            selStart,
            selEnd
          );

          collabBaseContentRef.current = merged.text;
          setDocs((prev) =>
            prev.map((d) => (d.id === docId ? { ...d, content: merged.text } : d))
          );

          if (textarea && document.activeElement === textarea) {
            window.requestAnimationFrame(() => {
              textarea.setSelectionRange(merged.cursorStart, merged.cursorEnd);
            });
          }

          if (merged.text !== payload.content) {
            createdClient?.queueUpdate(target.name, merged.text);
          }
        },
      },
    });

    const uploaded = await uploadEncryptedSnapshot({
      workerUrl: normalizedWorker,
      roomId,
      keyB64,
      senderId: createdClient.clientId,
      name: docName,
      content: initialContent,
    });

    setDocs((prev) =>
      prev.map((d) => (d.id === docId ? { ...d, collabRoomId: roomId } : d))
    );

    attachCollabSession({
      docId,
      docName,
      workerUrl: normalizedWorker,
      roomId,
      keyB64,
      shareUrl,
      initialVersion: uploaded.version,
      initialContent,
      existingClient: createdClient,
    });

    setStatusNotice({
      kind: 'success',
      text: 'Document encrypted and live collaboration enabled. Copy the link to invite collaborators.',
    });
  }, [activeDoc, attachCollabSession, collabDisplayName, webShareOrigin, workerUrl]);

  const handleJoinCollabLink = useCallback(
    async (rawLink: string) => {
      const payload = parseCollabShareInput(rawLink);
      setWorkerUrl(payload.w);

      const existing = docsRef.current.find((d) => d.collabRoomId === payload.r);
      if (existing && collabSessionRef.current?.docId === existing.id) {
        setActiveDocId(existing.id);
        setEditorOpen(true);
        return;
      }

      beginDocumentLoading(payload.n || 'Shared Document', 'Fetching & decrypting from Worker…');
      try {
        const snapshot = await fetchEncryptedSnapshot({
          workerUrl: payload.w,
          roomId: payload.r,
          keyB64: payload.k,
        });

        const docId = existing ? existing.id : generateId();
        if (existing) {
          setDocs((prev) =>
            prev.map((d) =>
              d.id === docId
                ? {
                    ...d,
                    name: snapshot.name,
                    content: snapshot.content,
                    savedContent: snapshot.content,
                    collabRoomId: payload.r,
                  }
                : d
            )
          );
        } else {
          setDocs((prev) => [
            ...prev,
            {
              id: docId,
              name: snapshot.name,
              collabRoomId: payload.r,
              content: snapshot.content,
              savedContent: snapshot.content,
              diskMediaPreviews: {},
              pendingMedia: [],
            },
          ]);
        }

        const shareUrl = buildCollabShareLink({
          appOriginOverride: webShareOrigin,
          workerUrl: payload.w,
          roomId: payload.r,
          keyB64: payload.k,
          docName: snapshot.name,
        });

        setActiveDocId(docId);
        setEditorOpen(true);
        setStatusNotice({
          kind: 'success',
          text: `Decrypted "${snapshot.name}". Live two-way editing is active.`,
        });

        attachCollabSession({
          docId,
          docName: snapshot.name,
          workerUrl: payload.w,
          roomId: payload.r,
          keyB64: payload.k,
          shareUrl,
          initialVersion: snapshot.version,
          initialContent: snapshot.content,
        });
      } catch (err) {
        cancelDocumentLoading();
        throw err;
      }
    },
    [attachCollabSession, beginDocumentLoading, cancelDocumentLoading, webShareOrigin]
  );

  // Auto-open shared document when launched with #collab=... in URL hash
  useEffect(() => {
    const checkHash = () => {
      const hash = window.location.hash || '';
      if (!hash.includes('#collab=')) return;
      if (lastHandledCollabHashRef.current === hash) return;
      lastHandledCollabHashRef.current = hash;

      void handleJoinCollabLink(hash).catch((err) => {
        setStatusNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Unable to open shared collaboration link.',
        });
      });
    };

    checkHash();
    window.addEventListener('hashchange', checkHash);
    return () => window.removeEventListener('hashchange', checkHash);
  }, [handleJoinCollabLink]);

  const handleCloseDoc = useCallback(
    (docId: string) => {
      if (collabSessionRef.current?.docId === docId) {
        stopCollabSession();
      }

      const ctrl = mediaAbortMapRef.current.get(docId);
      if (ctrl) {
        ctrl.abort();
        mediaAbortMapRef.current.delete(docId);
      }

      const target = docsRef.current.find((d) => d.id === docId);
      if (target) {
        revokeDocObjectUrls(target);
      }

      setDocs((prev) => {
        const remaining = prev.filter((d) => d.id !== docId);
        setActiveDocId((currActive) =>
          currActive === docId
            ? remaining.length > 0
              ? remaining[remaining.length - 1].id
              : null
            : currActive
        );
        return remaining;
      });
    },
    [stopCollabSession]
  );

  const updateActiveContent = useCallback(
    (updater: (prev: string) => string) => {
      if (!activeDocId) return;
      const target = docsRef.current.find((d) => d.id === activeDocId);
      if (!target) return;

      const nextContent = updater(target.content);
      if (nextContent === target.content) return;

      setDocs((prev) =>
        prev.map((d) => (d.id === activeDocId ? { ...d, content: nextContent } : d))
      );

      if (collabSessionRef.current?.docId === activeDocId) {
        collabBaseContentRef.current = nextContent;
        collabSessionRef.current.client.queueUpdate(target.name, nextContent);
      }
    },
    [activeDocId]
  );

  const handleSaveDoc = useCallback(
    async (forceSaveAs = false) => {
      if (!activeDoc) return;
      const docTitle = headerMeta?.title || 'document';
      const slugBase =
        docTitle
          .toLowerCase()
          .replace(/[^a-z0-9\s-]/g, '')
          .trim()
          .replace(/\s+/g, '-') || 'document';
      const suggestedName =
        activeDoc.name && !activeDoc.name.startsWith('untitled')
          ? activeDoc.name
          : `${slugBase}.md`;

      const contentToSave = activeDoc.content;

      try {
        const result = await saveMarkdownFileToDisk({
          suggestedName,
          currentPath: activeDoc.path,
          browserHandle: activeDoc.browserHandle,
          content: contentToSave,
          pendingMedia: activeDoc.pendingMedia,
          forceSaveAs,
        });

        if (!result.saved) return;

        const persistedSet = new Set(result.persistedMediaFilenames || []);

        setDocs((prev) =>
          prev.map((d) => {
            if (d.id !== activeDoc.id) return d;

            // Free Uint8Array buffers for media persisted to disk by moving them to diskMediaPreviews
            let nextDiskPreviews = d.diskMediaPreviews;
            let nextPending = d.pendingMedia;
            if (persistedSet.size > 0) {
              nextDiskPreviews = { ...d.diskMediaPreviews };
              nextPending = [];
              for (const item of d.pendingMedia) {
                if (persistedSet.has(item.filename)) {
                  nextDiskPreviews[`media/${item.filename}`] = {
                    url: item.previewUrl,
                    mimeType: item.mimeType,
                  };
                } else {
                  nextPending.push(item);
                }
              }
            }

            return {
              ...d,
              name: result.name,
              path: result.path ?? d.path,
              browserHandle: result.browserHandle ?? d.browserHandle,
              savedContent: contentToSave,
              diskMediaPreviews: nextDiskPreviews,
              pendingMedia: nextPending,
            };
          })
        );
        if (result.path) {
          recordRecent([{ name: result.name, path: result.path }]);
        }
        setStatusNotice({
          kind: 'success',
          text: result.path ? `Saved to ${result.path}` : `Saved "${result.name}"`,
        });
      } catch (err) {
        setStatusNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to save document.',
        });
      }
    },
    [activeDoc, headerMeta?.title, recordRecent]
  );

  // Stable global keyboard shortcut listener — attaches ONCE on mount (zero listener churn)
  const shortcutRef = useRef({
    hasActiveDoc: false,
    handleOpenFiles,
    handleCreateNew,
    handleSaveDoc,
  });
  shortcutRef.current = {
    hasActiveDoc: Boolean(activeDoc),
    handleOpenFiles,
    handleCreateNew,
    handleSaveDoc,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      const s = shortcutRef.current;

      if (key === 'o') {
        e.preventDefault();
        void s.handleOpenFiles();
      } else if (key === 'n') {
        e.preventDefault();
        s.handleCreateNew();
      } else if (key === 's' && s.hasActiveDoc) {
        e.preventDefault();
        void s.handleSaveDoc(e.shiftKey);
      } else if (key === 'e' && s.hasActiveDoc) {
        e.preventDefault();
        setEditorOpen((prev) => !prev);
      } else if (key === ',') {
        e.preventDefault();
        setSettingsOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const insertSnippet = useCallback(
    (snippet: string) => {
      const textarea = textareaRef.current;
      if (!textarea) {
        updateActiveContent((prev) => `${prev}\n${snippet}`);
        return;
      }
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      updateActiveContent((prev) => `${prev.slice(0, start)}${snippet}${prev.slice(end)}`);
      window.requestAnimationFrame(() => {
        textarea.focus();
        const cursor = start + snippet.length;
        textarea.setSelectionRange(cursor, cursor);
      });
    },
    [updateActiveContent]
  );

  const attachMediaFiles = useCallback(
    async (files: File[]) => {
      const targetId = activeDocId;
      if (!targetId) return;
      const added: PendingMediaAttachment[] = [];
      const snippets: string[] = [];

      for (const file of files) {
        const filename = buildSafeMediaFilename(file);
        if (!filename) {
          setStatusNotice({
            kind: 'error',
            text: `Unsupported media "${file.name}". Use GIF, PNG, JPG, WebP, MP4, or WebM.`,
          });
          continue;
        }
        if (file.size === 0 || file.size > MAX_MEDIA_BYTES) {
          setStatusNotice({
            kind: 'error',
            text: `"${file.name}" exceeds the 8 MB limit.`,
          });
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const previewUrl = URL.createObjectURL(file);
        const label = file.type.startsWith('video/') ? 'Video animation' : 'Animation';

        added.push({
          filename,
          bytes,
          mimeType: file.type || 'application/octet-stream',
          previewUrl,
          byteSize: file.size,
        });
        snippets.push(`\n![${label}](./media/${filename})\n`);
      }

      if (added.length > 0) {
        const stillExists = docsRef.current.some((d) => d.id === targetId);
        if (!stillExists) {
          for (const item of added) {
            URL.revokeObjectURL(item.previewUrl);
          }
          return;
        }
        setDocs((prev) =>
          prev.map((d) =>
            d.id === targetId
              ? { ...d, pendingMedia: [...d.pendingMedia, ...added] }
              : d
          )
        );
        insertSnippet(snippets.join(''));
        setStatusNotice(null);
      }
    },
    [activeDocId, insertSnippet]
  );

  const handleEditorPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files: File[] = [];
      if (e.clipboardData.files && e.clipboardData.files.length > 0) {
        files.push(...Array.from(e.clipboardData.files));
      } else if (e.clipboardData.items) {
        for (const item of Array.from(e.clipboardData.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void attachMediaFiles(files);
      }
    },
    [attachMediaFiles]
  );

  const handleWindowFileDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      windowDragDepthRef.current = 0;
      setIsDraggingOverWindow(false);
      const dropped = Array.from(e.dataTransfer.files || []);
      const markdownFiles = dropped.filter((f) => /\.(md|markdown|tex|txt)$/i.test(f.name));
      if (markdownFiles.length > 0) {
        beginDocumentLoading(
          markdownFiles.length === 1
            ? markdownFiles[0].name
            : `${markdownFiles.length} documents`,
          'Reading dropped file…'
        );
        try {
          const opened = await Promise.all(
            markdownFiles.map(async (f) => ({ name: f.name, content: await f.text() }))
          );
          ingestOpenedFiles(opened);
        } catch (err) {
          cancelDocumentLoading();
          setStatusNotice({
            kind: 'error',
            text: err instanceof Error ? err.message : 'Unable to read dropped file.',
          });
        }
      }
    },
    [beginDocumentLoading, cancelDocumentLoading, ingestOpenedFiles]
  );

  const handleEditorMediaDrop = useCallback(
    async (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      editorDragDepthRef.current = 0;
      windowDragDepthRef.current = 0;
      setIsDraggingMedia(false);
      setIsDraggingOverWindow(false);
      const dropped = Array.from(e.dataTransfer.files || []);
      const mdFiles = dropped.filter((f) => /\.(md|markdown|tex|txt)$/i.test(f.name));
      const mediaFiles = dropped.filter((f) => !/\.(md|markdown|tex|txt)$/i.test(f.name));

      if (mdFiles.length > 0) {
        beginDocumentLoading(
          mdFiles.length === 1 ? mdFiles[0].name : `${mdFiles.length} documents`,
          'Reading dropped file…'
        );
        try {
          const opened = await Promise.all(
            mdFiles.map(async (f) => ({ name: f.name, content: await f.text() }))
          );
          ingestOpenedFiles(opened);
        } catch (err) {
          cancelDocumentLoading();
          setStatusNotice({
            kind: 'error',
            text: err instanceof Error ? err.message : 'Unable to read dropped file.',
          });
        }
      }
      if (mediaFiles.length > 0) {
        void attachMediaFiles(mediaFiles);
      }
    },
    [attachMediaFiles, beginDocumentLoading, cancelDocumentLoading, ingestOpenedFiles]
  );

  const handleRemovePendingMedia = useCallback(
    (filename: string) => {
      if (!activeDocId) return;
      setDocs((prev) =>
        prev.map((d) => {
          if (d.id !== activeDocId) return d;
          const target = d.pendingMedia.find((p) => p.filename === filename);
          if (target && target.previewUrl.startsWith('blob:')) {
            URL.revokeObjectURL(target.previewUrl);
          }
          return {
            ...d,
            pendingMedia: d.pendingMedia.filter((p) => p.filename !== filename),
          };
        })
      );
    },
    [activeDocId]
  );

  const handleClearRecent = useCallback(() => {
    setRecentFiles([]);
    writeRecentFiles([]);
  }, []);

  const scrollToSection = useCallback((id: string) => {
    window.dispatchEvent(new CustomEvent('principia-scroll-to', { detail: id }));
  }, []);

  const readerMaxWidthClass =
    settings.readerWidth === 'full'
      ? 'max-w-none'
      : settings.readerWidth === 'wide'
        ? 'max-w-[82ch]'
        : 'max-w-[68ch]';

  const tocList = compiled?.toc || [];
  const readerGridClass =
    settings.showToc && tocList.length > 0
      ? settings.readerWidth === 'full'
        ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_210px] lg:gap-10'
        : settings.readerWidth === 'wide'
          ? 'lg:grid lg:grid-cols-[minmax(0,82ch)_210px] lg:justify-center lg:gap-10'
          : 'lg:grid lg:grid-cols-[minmax(0,68ch)_200px] lg:justify-center lg:gap-10'
      : '';

  const displayMeta = compiled?.meta || headerMeta;

  return (
    <div
      onDragEnter={(e) => {
        e.preventDefault();
        windowDragDepthRef.current += 1;
        if (windowDragDepthRef.current === 1) {
          setIsDraggingOverWindow(true);
        }
      }}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        windowDragDepthRef.current = Math.max(0, windowDragDepthRef.current - 1);
        if (windowDragDepthRef.current === 0) {
          setIsDraggingOverWindow(false);
        }
      }}
      onDrop={(e) => void handleWindowFileDrop(e)}
      className="flex min-h-screen flex-col bg-[#FBF9F5] text-[#1C1917] transition-colors duration-150 dark:bg-[#141311] dark:text-[#EAE6DF] print:block print:min-h-0 print:bg-white print:text-black"
    >
      {/* Dedicated Top Bar for Opening Files & Settings Menu */}
      <header className="no-print sticky top-0 z-30 border-b border-[#D6CEBE] bg-[#F5F1E8] dark:border-[#2C2925] dark:bg-[#1A1815]">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-5">
          {/* Left: Sidebar toggle + Open / New / Save File Controls */}
          <div className="flex flex-wrap items-center gap-1.5">
            {activeDoc && (
              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                title={sidebarOpen ? 'Hide files sidebar' : 'Show files sidebar'}
                aria-label={sidebarOpen ? 'Hide files sidebar' : 'Show files sidebar'}
                className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#D6CEBE] bg-[#FBF9F5] text-[#44403C] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#D6D3CD] dark:hover:bg-[#26231F]"
              >
                {sidebarOpen ? (
                  <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            )}

            <span className="font-latex-serif mr-1 hidden text-base font-semibold tracking-tight text-[#1C1917] md:inline dark:text-[#F5F2EB]">
              Principia Notes
            </span>

            <button
              type="button"
              onClick={() => void handleOpenFiles()}
              title="Open file (Ctrl+O)"
              className="inline-flex h-8 items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Open…</span>
            </button>

            <button
              type="button"
              onClick={handleCreateNew}
              title="Create new file (Ctrl+N)"
              className="inline-flex h-8 items-center gap-1.5 rounded bg-[#1E3A8A] px-2.5 text-xs font-medium text-white transition-colors hover:bg-[#1E40AF] dark:bg-[#93C5FD] dark:text-[#141311] dark:hover:bg-[#BFDBFE]"
            >
              <FilePlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>New</span>
            </button>

            {activeDoc && (
              <>
                <button
                  type="button"
                  onClick={() => void handleSaveDoc(false)}
                  title="Save (Ctrl+S)"
                  className="inline-flex h-8 items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Save</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSaveDoc(true)}
                  title="Save As (Ctrl+Shift+S)"
                  className="hidden h-8 items-center rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#EFEAE0] sm:inline-flex dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
                >
                  Save As…
                </button>
              </>
            )}

            {activeDoc && (
              <div className="ml-1 hidden items-center gap-1.5 border-l border-[#D6CEBE] pl-2.5 lg:flex dark:border-[#322E28]">
                <span
                  className="font-latex-mono max-w-[260px] truncate text-xs text-[#57534E] dark:text-[#A8A29E]"
                  title={activeDoc.path || activeDoc.name}
                >
                  {activeDoc.path || activeDoc.name}
                </span>
                {isDirty && (
                  <span className="text-[11px] font-medium text-[#9A3412] dark:text-[#FCA5A5]">
                    ●
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Right: Editor On/Off toggle + Print + Settings Menu */}
          <div className="flex items-center gap-1.5">
            {activeDoc && (
              <>
                <div
                  role="group"
                  aria-label="Editor visibility"
                  className="inline-flex h-8 items-center rounded border border-[#D6CEBE] bg-[#EAE4D8] p-0.5 dark:border-[#36322C] dark:bg-[#12110F]"
                >
                  <button
                    type="button"
                    onClick={() => setEditorOpen(false)}
                    aria-pressed={!editorOpen}
                    title="Turn off editor to view file only (Ctrl+E)"
                    className={`inline-flex h-full items-center gap-1.5 rounded-xs px-2.5 text-xs font-medium transition-colors ${
                      !editorOpen
                        ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs dark:bg-[#2C2924] dark:text-[#F5F2EB]'
                        : 'text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]'
                    }`}
                  >
                    <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>View Only</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditorOpen(true)}
                    aria-pressed={editorOpen}
                    title="Open split-pane editor (Ctrl+E)"
                    className={`inline-flex h-full items-center gap-1.5 rounded-xs px-2.5 text-xs font-medium transition-colors ${
                      editorOpen
                        ? 'bg-[#1E3A8A] text-white shadow-xs dark:bg-[#93C5FD] dark:text-[#141311]'
                        : 'text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]'
                    }`}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Editor</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => window.print()}
                  title="Print or export PDF"
                  className="inline-flex h-8 items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
                >
                  <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Print / PDF</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => {
                setCollabInitialTab(activeDoc ? 'share' : 'join');
                setCollabModalOpen(true);
              }}
              title="Encrypted collaboration & live sync via Cloudflare Worker"
              className={`inline-flex h-8 items-center gap-1.5 rounded border px-2.5 text-xs font-medium transition-colors ${
                activeCollabView && activeCollabView.docId === activeDoc?.id
                  ? 'border-[#15803D]/40 bg-[#F0FDF4] text-[#14532D] hover:bg-[#DCFCE7] dark:border-[#4ADE80]/40 dark:bg-[#13261A] dark:text-[#86EFAC] dark:hover:bg-[#193322]'
                  : 'border-[#D6CEBE] bg-[#FBF9F5] text-[#1C1917] hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]'
              }`}
            >
              {activeCollabView && activeCollabView.docId === activeDoc?.id ? (
                <>
                  <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Live · {activeCollabView.peerCount}</span>
                </>
              ) : (
                <>
                  <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">
                    {activeDoc ? 'Share & Sync' : 'Join Link'}
                  </span>
                </>
              )}
            </button>

            {/* Settings Menu */}
            <div ref={settingsMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setSettingsOpen((prev) => !prev)}
                aria-expanded={settingsOpen}
                aria-haspopup="dialog"
                title="Settings (Ctrl+,)"
                className={`inline-flex h-8 items-center gap-1.5 rounded border px-2.5 text-xs font-medium transition-colors ${
                  settingsOpen
                    ? 'border-[#1E3A8A] bg-[#EFF6FF] text-[#1E3A8A] dark:border-[#93C5FD] dark:bg-[#1E293B] dark:text-[#93C5FD]'
                    : 'border-[#D6CEBE] bg-[#FBF9F5] text-[#1C1917] hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]'
                }`}
              >
                <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Settings</span>
              </button>

              {settingsOpen && (
                <SettingsMenu
                  settings={settings}
                  setSettings={setSettings}
                  onClose={() => setSettingsOpen(false)}
                  onClearRecent={handleClearRecent}
                />
              )}
            </div>
          </div>
        </div>
      </header>

      {loadingDoc && <DocumentLoadingScreen fullscreen loading={loadingDoc} />}

      {/* Main Content: Files Section Only */}
      {!activeDoc || !displayMeta ? (
        <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-12 sm:px-8 sm:py-16">
          <div
            className={`rounded-md border p-8 sm:p-11 transition-colors ${
              isDraggingOverWindow
                ? 'border-[#1E3A8A] bg-[#EFF6FF]/60 dark:border-[#93C5FD] dark:bg-[#1E293B]/40'
                : 'border-[#D6CEBE] bg-[#F7F4EE] dark:border-[#322E28] dark:bg-[#191714]'
            }`}
          >
            <p className="text-xs font-medium uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
              Files
            </p>
            <h1 className="font-latex-serif mt-2 text-3xl font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
              Open or Create a File
            </h1>
            <p className="font-latex-serif mt-2.5 max-w-[56ch] text-base leading-relaxed text-[#44403C] dark:text-[#C7C1B6]">
              Open local <code className="font-latex-mono text-sm">.md</code> or{' '}
              <code className="font-latex-mono text-sm">.tex</code> files or start a new document.
              The editor pops up automatically and can be turned off anytime to view files only.
            </p>

            <div className="mt-7 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => void handleOpenFiles(true)}
                className="inline-flex items-center gap-2 rounded-md bg-[#1C1917] px-5 py-2.5 text-sm font-medium text-[#FBF9F5] transition-colors hover:bg-[#292524] dark:bg-[#EAE6DF] dark:text-[#141311] dark:hover:bg-[#F5F2EB]"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                <span>Open Files…</span>
                <span className="font-latex-mono ml-1 text-[11px] opacity-70">Ctrl+O</span>
              </button>

              <button
                type="button"
                onClick={handleCreateNew}
                className="inline-flex items-center gap-2 rounded-md bg-[#1E3A8A] px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] dark:bg-[#93C5FD] dark:text-[#141311] dark:hover:bg-[#BFDBFE]"
              >
                <FilePlus className="h-4 w-4" aria-hidden="true" />
                <span>Create New</span>
                <span className="font-latex-mono ml-1 text-[11px] opacity-80">Ctrl+N</span>
              </button>

              <button
                type="button"
                onClick={() => void handleOpenFiles(false)}
                className="inline-flex items-center gap-2 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-4 py-2.5 text-sm font-medium text-[#292524] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
              >
                <Eye className="h-4 w-4" aria-hidden="true" />
                <span>Open View-Only…</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCollabInitialTab('join');
                  setCollabModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-4 py-2.5 text-sm font-medium text-[#292524] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
              >
                <Link2 className="h-4 w-4" aria-hidden="true" />
                <span>Open Shared Link…</span>
              </button>
            </div>

            <p className="mt-4 text-xs text-[#78716C] dark:text-[#8C857B]">
              Drag and drop Markdown or LaTeX files anywhere onto this window to open them.
            </p>

            {statusNotice && (
              <p
                role="status"
                className={`mt-4 rounded border px-3 py-2 text-xs ${
                  statusNotice.kind === 'error'
                    ? 'border-[#9A3412]/35 bg-[#FEF2F2] text-[#9A3412] dark:border-[#F87171]/35 dark:bg-[#2A1515] dark:text-[#FCA5A5]'
                    : 'border-[#D6CEBE] bg-[#FBF9F5] text-[#292524] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF]'
                }`}
              >
                {statusNotice.text}
              </p>
            )}
          </div>

          {/* Recent Local Files */}
          {recentFiles.length > 0 && (
            <section className="mt-8">
              <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-2 dark:border-[#2C2925]">
                <h2 className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
                  <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Recent Files</span>
                </h2>
                <button
                  type="button"
                  onClick={handleClearRecent}
                  className="text-xs text-[#78716C] hover:text-[#1C1917] dark:hover:text-[#EAE6DF]"
                >
                  Clear
                </button>
              </div>
              <ul className="divide-y divide-[#E7E2D8] dark:divide-[#2C2925]">
                {recentFiles.map((entry) => (
                  <li key={entry.path} className="flex items-center justify-between gap-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => void handleOpenRecent(entry)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left hover:text-[#1E3A8A] dark:hover:text-[#93C5FD]"
                    >
                      <FileText className="h-4 w-4 shrink-0 text-[#78716C]" aria-hidden="true" />
                      <span className="font-latex-serif truncate text-base font-medium">
                        {entry.name}
                      </span>
                      <span className="font-latex-mono hidden truncate text-xs text-[#78716C] sm:inline">
                        {entry.path}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </main>
      ) : (
        <main className="mx-auto w-full max-w-[1600px] flex-1 px-3 py-4 sm:px-5 print:max-w-none print:p-0">
          {statusNotice && (
            <div
              role="status"
              className={`no-print mb-3 flex items-center justify-between gap-2 rounded-md border px-3.5 py-2 text-xs ${
                statusNotice.kind === 'error'
                  ? 'border-[#9A3412]/35 bg-[#FEF2F2] text-[#9A3412] dark:border-[#F87171]/35 dark:bg-[#2A1515] dark:text-[#FCA5A5]'
                  : 'border-[#14532D]/30 bg-[#F0FDF4] text-[#14532D] dark:border-[#4ADE80]/30 dark:bg-[#13261A] dark:text-[#86EFAC]'
              }`}
            >
              <span>{statusNotice.text}</span>
              <button
                type="button"
                onClick={() => setStatusNotice(null)}
                aria-label="Dismiss notification"
                className="opacity-70 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          <div
            className={`grid grid-cols-1 gap-4 ${
              sidebarOpen ? 'lg:grid-cols-[230px_1fr]' : 'lg:grid-cols-1'
            } print:block`}
          >
            {/* Files Sidebar */}
            {sidebarOpen && (
              <FilesSidebar
                docs={sidebarDocs}
                activeDocId={activeDoc.id}
                pendingMedia={activeDoc.pendingMedia}
                onSelectDoc={setActiveDocId}
                onCloseDoc={handleCloseDoc}
                onCreateNew={handleCreateNew}
                onRemoveMedia={handleRemovePendingMedia}
              />
            )}

            {/* Toggleable Pop-up Editor + Live Preview OR Clean View-Only Mode */}
            {editorOpen ? (
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 print:block">
                <section
                  aria-label="Document editor"
                  onDragEnter={(e) => {
                    e.preventDefault();
                    editorDragDepthRef.current += 1;
                    if (editorDragDepthRef.current === 1) {
                      setIsDraggingMedia(true);
                    }
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    editorDragDepthRef.current = Math.max(0, editorDragDepthRef.current - 1);
                    if (editorDragDepthRef.current === 0) {
                      setIsDraggingMedia(false);
                    }
                  }}
                  onDrop={(e) => void handleEditorMediaDrop(e)}
                  className={`no-print flex flex-col rounded-md border transition-colors ${
                    isDraggingMedia
                      ? 'border-[#1E3A8A] bg-[#EFF6FF]/60 dark:border-[#93C5FD] dark:bg-[#1E293B]/40'
                      : 'border-[#D6CEBE] bg-[#F7F4EE] dark:border-[#2E2A24] dark:bg-[#181613]'
                  }`}
                >
                  <div className="grid grid-cols-1 gap-2 border-b border-[#E2DCCF] p-3 sm:grid-cols-3 dark:border-[#2E2A24]">
                    <input
                      type="text"
                      value={displayMeta.title}
                      onChange={(e) =>
                        updateActiveContent((prev) =>
                          updateFrontmatterField(prev, 'title', e.target.value)
                        )
                      }
                      placeholder="Title"
                      aria-label="Document title"
                      className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
                    />
                    <input
                      type="text"
                      value={displayMeta.author}
                      onChange={(e) =>
                        updateActiveContent((prev) =>
                          updateFrontmatterField(prev, 'author', e.target.value)
                        )
                      }
                      placeholder="Author"
                      aria-label="Document author"
                      className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
                    />
                    <input
                      type="text"
                      value={displayMeta.topic || ''}
                      onChange={(e) =>
                        updateActiveContent((prev) =>
                          updateFrontmatterField(prev, 'topic', e.target.value)
                        )
                      }
                      placeholder="Topic (optional)"
                      aria-label="Document topic"
                      className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2DCCF] px-3 py-2 dark:border-[#2E2A24]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {SNIPPETS.map((item) => (
                        <button
                          key={item.label}
                          type="button"
                          onClick={() => insertSnippet(item.text)}
                          className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs font-medium text-[#292524] transition-colors hover:bg-[#EFEAE0] dark:border-[#36322C] dark:bg-[#22201C] dark:text-[#EAE6DF] dark:hover:bg-[#2D2A25]"
                        >
                          + {item.label}
                        </button>
                      ))}

                      <button
                        type="button"
                        onClick={() => mediaInputRef.current?.click()}
                        className="inline-flex items-center gap-1 rounded border border-[#1E3A8A]/40 bg-[#FBF9F5] px-2 py-1 text-xs font-medium text-[#1E3A8A] transition-colors hover:bg-[#EFF6FF] dark:border-[#93C5FD]/40 dark:bg-[#22201C] dark:text-[#93C5FD] dark:hover:bg-[#1E293B]"
                      >
                        <Film className="h-3 w-3" aria-hidden="true" />
                        <span>+ GIF / Video</span>
                      </button>

                      <input
                        ref={mediaInputRef}
                        type="file"
                        accept="image/gif,image/png,image/jpeg,image/webp,video/mp4,video/webm"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files && e.target.files.length > 0) {
                            void attachMediaFiles(Array.from(e.target.files));
                            e.target.value = '';
                          }
                        }}
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => setEditorOpen(false)}
                      title="Turn off editor to view document only (Ctrl+E)"
                      className="text-xs font-medium text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]"
                    >
                      Hide Editor
                    </button>
                  </div>

                  <textarea
                    ref={textareaRef}
                    value={activeDoc.content}
                    onChange={(e) => updateActiveContent(() => e.target.value)}
                    onSelect={(e) => {
                      const session = collabSessionRef.current;
                      if (!session || session.docId !== activeDoc.id) return;
                      const pos = e.currentTarget.selectionStart;
                      const line = e.currentTarget.value.slice(0, pos).split('\n').length;
                      void session.client.sendPresence(line);
                    }}
                    onPaste={handleEditorPaste}
                    spellCheck={false}
                    aria-label="Markdown and LaTeX source editor"
                    style={{ fontSize: `${settings.editorFontPx}px` }}
                    className="min-h-[580px] w-full flex-1 resize-y bg-transparent p-4 font-latex-mono leading-relaxed text-[#1C1917] focus:outline-none dark:text-[#E7E3DC]"
                  />
                </section>

                <section
                  ref={previewScrollRef}
                  aria-label="Typeset preview"
                  style={{ fontSize: `${settings.readerFontPx}px` }}
                  className="overscroll-contain rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-6 sm:p-8 xl:max-h-[calc(100vh-110px)] xl:overflow-y-auto print:border-0 print:bg-white print:p-0 print:max-h-none print:overflow-visible dark:border-[#2E2A24] dark:bg-[#141311]"
                >
                  <table className="print-layout-table" role="presentation">
                    <thead className="print-layout-thead" aria-hidden="true">
                      <tr className="print-layout-tr">
                        <td className="print-layout-td-spacer">
                          <div className="print-page-spacer-top" />
                        </td>
                      </tr>
                    </thead>
                    <tfoot className="print-layout-tfoot" aria-hidden="true">
                      <tr className="print-layout-tr">
                        <td className="print-layout-td-spacer">
                          <div className="print-page-spacer-bottom" />
                        </td>
                      </tr>
                    </tfoot>
                    <tbody className="print-layout-tbody">
                      <tr className="print-layout-tr">
                        <td className="print-layout-td">
                          <div className="print-article-sheet">
                            <header className="border-b border-[#D6CEBE] pb-5 text-center dark:border-[#322E28] print:border-[#1c1917]">
                              <p className="text-xs text-[#57534E] dark:text-[#A8A29E] print:text-[#44403c]">
                                {displayMeta.topic ? `${displayMeta.topic} · ` : ''}
                                {formatAcademicDate(displayMeta.date)}
                              </p>
                              <h1 className="font-latex-serif mt-2 text-3xl font-semibold text-[#1C1917] dark:text-[#F5F2EB] print:text-[21pt] print:text-black">
                                {displayMeta.title}
                              </h1>
                              {displayMeta.subtitle && (
                                <p className="font-latex-serif mt-1.5 text-base italic text-[#57534E] dark:text-[#C7C1B6] print:text-[#333333]">
                                  {displayMeta.subtitle}
                                </p>
                              )}
                              <p className="font-latex-serif mt-2.5 text-sm text-[#44403C] dark:text-[#D6D3CD] print:text-black">
                                {displayMeta.author}
                                {compiled && (
                                  <span className="no-print">
                                    {' '}
                                    · {compiled.equationCount} display equations
                                  </span>
                                )}
                              </p>
                              {displayMeta.abstract && (
                                <p className="font-latex-serif mt-4 border-t border-[#E7E2D8] pt-3 text-left text-sm leading-relaxed text-[#292524] dark:border-[#2C2925] dark:text-[#D6D3CD] print:text-black">
                                  <span className="font-latex-sans mr-1.5 text-xs font-semibold uppercase tracking-wider">
                                    Abstract.
                                  </span>
                                  {displayMeta.abstract}
                                </p>
                              )}
                            </header>

                            <div className="mt-6">
                              {compiled ? (
                                <MathContent
                                  blocks={compiled.blocks}
                                  dropCap={settings.dropCap}
                                  scrollContainerRef={previewScrollRef}
                                />
                              ) : (
                                <DocumentLoadingScreen
                                  compact
                                  loading={
                                    loadingDoc || {
                                      title: displayMeta.title || activeDoc.name,
                                      stage: 'Typesetting equations…',
                                      percent: 35,
                                    }
                                  }
                                />
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </section>
              </div>
            ) : (
              /* View-Only Reader Mode */
              <div
                style={{ fontSize: `${settings.readerFontPx}px` }}
                className="rounded-md border border-[#E2DCCF] bg-[#FBF9F5] px-5 py-8 sm:px-10 sm:py-10 print:border-0 print:bg-white print:p-0 dark:border-[#2E2A24] dark:bg-[#141311]"
              >
                <table className="print-layout-table" role="presentation">
                  <thead className="print-layout-thead" aria-hidden="true">
                    <tr className="print-layout-tr">
                      <td className="print-layout-td-spacer">
                        <div className="print-page-spacer-top" />
                      </td>
                    </tr>
                  </thead>
                  <tfoot className="print-layout-tfoot" aria-hidden="true">
                    <tr className="print-layout-tr">
                      <td className="print-layout-td-spacer">
                        <div className="print-page-spacer-bottom" />
                      </td>
                    </tr>
                  </tfoot>
                  <tbody className="print-layout-tbody">
                    <tr className="print-layout-tr">
                      <td className="print-layout-td">
                        <div className="print-article-sheet">
                          <header
                            className={`mx-auto ${readerMaxWidthClass} border-b border-[#D6CEBE] pb-7 text-center dark:border-[#322E28] print:max-w-none print:border-[#1c1917] print:pb-5`}
                          >
                            <p className="text-xs text-[#57534E] dark:text-[#A8A29E] print:text-[#44403c]">
                              {displayMeta.topic ? `${displayMeta.topic} · ` : ''}
                              {formatAcademicDate(displayMeta.date)}
                            </p>
                            <h1
                              className="font-latex-serif mt-3 text-[clamp(1.85rem,3.5vw,2.65rem)] font-semibold leading-[1.15] text-[#1C1917] dark:text-[#F5F2EB] print:text-[21pt] print:text-black"
                              style={{ textWrap: 'balance' }}
                            >
                              {displayMeta.title}
                            </h1>
                            {displayMeta.subtitle && (
                              <p className="font-latex-serif mt-2.5 text-lg italic text-[#57534E] dark:text-[#C7C1B6] print:text-[#333333]">
                                {displayMeta.subtitle}
                              </p>
                            )}
                            <p className="font-latex-serif mt-4 text-base text-[#292524] dark:text-[#D6D3CD] print:text-black">
                              {displayMeta.author}
                              {compiled && (
                                <span className="no-print text-sm text-[#57534E] dark:text-[#A8A29E]">
                                  {' '}
                                  · {compiled.readingMinutes} min read · {compiled.equationCount}{' '}
                                  display equations
                                </span>
                              )}
                            </p>
                            {displayMeta.abstract && (
                              <div className="mt-6 border-t border-[#E7E2D8] pt-4 text-left dark:border-[#2C2925] print:border-[#d6cebe]">
                                <p className="font-latex-serif text-[1.02rem] leading-relaxed text-[#292524] dark:text-[#D6D3CD] print:text-black">
                                  <span className="font-latex-sans mr-2 text-xs font-semibold uppercase tracking-wider">
                                    Abstract.
                                  </span>
                                  {displayMeta.abstract}
                                </p>
                              </div>
                            )}
                          </header>

                          <div className={`mt-8 ${readerGridClass} print:mt-6 print:block`}>
                            <div
                              className={`mx-auto w-full ${readerMaxWidthClass} ${
                                settings.showToc && tocList.length > 0 ? 'lg:mx-0' : ''
                              } print:max-w-none`}
                            >
                              {compiled ? (
                                <MathContent
                                  blocks={compiled.blocks}
                                  dropCap={settings.dropCap}
                                />
                              ) : (
                                <DocumentLoadingScreen
                                  loading={
                                    loadingDoc || {
                                      title: displayMeta.title || activeDoc.name,
                                      stage: 'Typesetting equations…',
                                      percent: 35,
                                    }
                                  }
                                />
                              )}
                            </div>

                            {settings.showToc && tocList.length > 0 && (
                              <aside className="no-print hidden lg:block">
                                <div className="sticky top-20 border-t border-[#E7E2D8] pt-4 dark:border-[#2C2925]">
                                  <h2 className="text-xs font-semibold uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
                                    Contents
                                  </h2>
                                  <nav aria-label="Document sections" className="mt-3 space-y-2">
                                    {tocList.map((heading) => (
                                      <button
                                        key={heading.id}
                                        type="button"
                                        onClick={() => scrollToSection(heading.id)}
                                        className={`block w-full text-left font-latex-serif text-sm leading-snug text-[#44403C] transition-colors hover:text-[#1E3A8A] dark:text-[#C7C1B6] dark:hover:text-[#93C5FD] ${
                                          heading.level === 3 ? 'pl-3 text-xs' : ''
                                        }`}
                                      >
                                        <span
                                          dangerouslySetInnerHTML={{ __html: heading.html }}
                                        />
                                      </button>
                                    ))}
                                  </nav>
                                </div>
                              </aside>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </main>
      )}

      <CollabModal
        open={collabModalOpen}
        initialTab={collabInitialTab}
        hasActiveDoc={Boolean(activeDoc)}
        activeDocName={activeDoc?.name}
        activeCollab={
          activeCollabView && activeDoc && activeCollabView.docId === activeDoc.id
            ? activeCollabView
            : null
        }
        workerUrl={workerUrl}
        setWorkerUrl={setWorkerUrl}
        displayName={collabDisplayName}
        setDisplayName={setCollabDisplayName}
        webShareOrigin={webShareOrigin}
        setWebShareOrigin={setWebShareOrigin}
        onStartSharing={handleStartSharing}
        onStopSharing={stopCollabSession}
        onJoinLink={handleJoinCollabLink}
        onClose={() => setCollabModalOpen(false)}
      />
    </div>
  );
}
