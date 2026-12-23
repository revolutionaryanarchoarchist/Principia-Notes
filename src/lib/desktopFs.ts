import { isTauri } from '@tauri-apps/api/core';
import { documentDir } from '@tauri-apps/api/path';
import { open as tauriOpenDialog, save as tauriSaveDialog } from '@tauri-apps/plugin-dialog';
import { mkdir, readFile, readTextFile, stat, writeFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { MediaPreviewMap } from './latexMarkdown';

const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES = 16 * 1024 * 1024;

export interface OpenedDiskFile {
  name: string;
  path?: string;
  browserHandle?: FileSystemFileHandle;
  content: string;
  mediaPreviews?: MediaPreviewMap;
}

export interface PendingMediaAttachment {
  filename: string;
  bytes: Uint8Array;
  mimeType: string;
  previewUrl: string;
  byteSize: number;
}

const MIME_BY_EXT: Record<string, string> = {
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

export function isDesktopTauri(): boolean {
  try {
    return typeof window !== 'undefined' && isTauri();
  } catch {
    return false;
  }
}

function canUseFileSystemAccessApi(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

export function getParentDir(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(0, idx) : '';
}

export function joinPath(dir: string, rel: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  const cleanDir = dir.replace(/[/\\]+$/, '');
  const cleanRel = rel.replace(/^\.[\\/]/, '').replace(/^[/\\]+/, '');
  return cleanDir ? `${cleanDir}${sep}${cleanRel}` : cleanRel;
}

export function getFileName(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || 'untitled.md';
}

export function extractRelativeMediaRefs(markdown: string): string[] {
  const refs = new Set<string>();
  const mdRegex = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const htmlRegex = /<(?:img|video)\b[^>]*\bsrc="([^"]+)"/g;

  for (const match of markdown.matchAll(mdRegex)) {
    const href = match[1].trim();
    if (href && !/^(?:https?:|data:|blob:|\/)/i.test(href)) {
      refs.add(href.replace(/^\.\//, ''));
    }
  }
  for (const match of markdown.matchAll(htmlRegex)) {
    const href = match[1].trim();
    if (href && !/^(?:https?:|data:|blob:|\/)/i.test(href)) {
      refs.add(href.replace(/^\.\//, ''));
    }
  }
  return Array.from(refs);
}

export async function resolveTauriMediaForFile(
  filePath: string,
  markdown: string,
  signal?: AbortSignal
): Promise<MediaPreviewMap> {
  if (!isDesktopTauri()) return {};
  const dir = getParentDir(filePath);
  if (!dir) return {};

  const refs = extractRelativeMediaRefs(markdown).filter((rel) => !rel.includes('..'));
  if (refs.length === 0) return {};

  const map: MediaPreviewMap = {};

  await Promise.all(
    refs.map(async (rel) => {
      if (signal?.aborted) return;
      const absPath = joinPath(dir, rel);
      try {
        const info = await stat(absPath);
        if (signal?.aborted || info.size > MAX_MEDIA_PREVIEW_BYTES) return;
        const bytes = await readFile(absPath);
        if (signal?.aborted) return;
        const ext = rel.split('.').pop()?.toLowerCase() || '';
        const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';
        const blob = new Blob([bytes], { type: mimeType });
        map[rel] = {
          url: URL.createObjectURL(blob),
          mimeType,
        };
      } catch {
        // Asset may not exist locally; leave unresolved
      }
    })
  );

  // If aborted mid-flight, immediately revoke any URLs created before abort
  if (signal?.aborted) {
    for (const entry of Object.values(map)) {
      if (entry.url.startsWith('blob:')) {
        URL.revokeObjectURL(entry.url);
      }
    }
    return {};
  }

  return map;
}

export async function openPathInTauri(filePath: string): Promise<OpenedDiskFile> {
  const info = await stat(filePath);
  if (info.size > MAX_DOCUMENT_BYTES) {
    const mb = (info.size / (1024 * 1024)).toFixed(1);
    throw new Error(
      `File "${getFileName(filePath)}" is ${mb} MB, which exceeds the 15 MB desktop editor limit.`
    );
  }
  const content = await readTextFile(filePath);
  return {
    name: getFileName(filePath),
    path: filePath,
    content,
    mediaPreviews: {},
  };
}

interface PickerWindow extends Window {
  showOpenFilePicker?: (opts?: unknown) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (opts?: unknown) => Promise<FileSystemFileHandle>;
}

function browserFileInputOpen(
  onFilesSelected?: (names: string[]) => void
): Promise<OpenedDiskFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.md,.markdown,.tex,.txt,text/markdown,text/plain';
    input.multiple = true;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '0';
    input.style.opacity = '0';
    input.style.pointerEvents = 'none';

    let settled = false;
    let focusTimeoutId: number | null = null;

    const cleanup = () => {
      if (focusTimeoutId !== null) {
        window.clearTimeout(focusTimeoutId);
        focusTimeoutId = null;
      }
      window.removeEventListener('focus', onWindowFocus);
      input.onchange = null;
      input.oncancel = null;
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
    };

    const finish = (results: OpenedDiskFile[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(results);
    };

    const onWindowFocus = () => {
      // Fallback for WebViews/browsers that don't fire input.oncancel
      if (focusTimeoutId !== null) {
        window.clearTimeout(focusTimeoutId);
      }
      focusTimeoutId = window.setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          finish([]);
        }
      }, 450);
    };

    input.onchange = async () => {
      const files = Array.from(input.files || []);
      if (files.length > 0) {
        onFilesSelected?.(files.map((f) => f.name));
      }
      try {
        const results = await Promise.all(
          files.map(async (file) => ({
            name: file.name,
            content: await file.text(),
          }))
        );
        finish(results);
      } catch {
        finish([]);
      }
    };

    input.oncancel = () => finish([]);

    document.body.appendChild(input);
    window.addEventListener('focus', onWindowFocus, { once: true });
    input.click();
  });
}

export async function openMarkdownFilesFromDisk(opts?: {
  onFilesSelected?: (names: string[]) => void;
}): Promise<OpenedDiskFile[]> {
  const onFilesSelected = opts?.onFilesSelected;

  if (isDesktopTauri()) {
    const selected = await tauriOpenDialog({
      multiple: true,
      directory: false,
      title: 'Open Markdown or LaTeX Document',
      filters: [
        {
          name: 'Markdown & LaTeX',
          extensions: ['md', 'markdown', 'tex', 'txt'],
        },
      ],
    });
    if (!selected) return [];
    const paths = (Array.isArray(selected) ? selected : [selected]).filter(
      (p): p is string => typeof p === 'string'
    );
    if (paths.length === 0) return [];
    onFilesSelected?.(paths.map((p) => getFileName(p)));
    return Promise.all(paths.map((p) => openPathInTauri(p)));
  }

  const w = window as PickerWindow;
  if (canUseFileSystemAccessApi() && typeof w.showOpenFilePicker === 'function') {
    try {
      const handles = await w.showOpenFilePicker({
        multiple: true,
        types: [
          {
            description: 'Markdown & LaTeX Documents',
            accept: {
              'text/markdown': ['.md', '.markdown'],
              'text/plain': ['.tex', '.txt'],
            },
          },
        ],
      });
      if (handles.length > 0) {
        onFilesSelected?.(handles.map((h) => h.name));
      }
      return Promise.all(
        handles.map(async (handle) => {
          const file = await handle.getFile();
          return {
            name: file.name,
            content: await file.text(),
            browserHandle: handle,
          };
        })
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return [];
      }
      return browserFileInputOpen(onFilesSelected);
    }
  }

  return browserFileInputOpen(onFilesSelected);
}

export async function saveMarkdownFileToDisk(opts: {
  suggestedName: string;
  currentPath?: string;
  browserHandle?: FileSystemFileHandle;
  content: string;
  pendingMedia?: PendingMediaAttachment[];
  forceSaveAs?: boolean;
}): Promise<{
  saved: boolean;
  path?: string;
  name: string;
  browserHandle?: FileSystemFileHandle;
  persistedMediaFilenames?: string[];
}> {
  const { suggestedName, currentPath, browserHandle, content, pendingMedia = [], forceSaveAs } =
    opts;

  if (isDesktopTauri()) {
    let targetPath = !forceSaveAs ? currentPath : undefined;
    if (!targetPath) {
      let defaultPath = currentPath || suggestedName;
      if (!currentPath) {
        try {
          const docsDir = await documentDir();
          if (docsDir) {
            defaultPath = joinPath(docsDir, suggestedName);
          }
        } catch {
          // fallback to bare suggestedName
        }
      }
      const chosen = await tauriSaveDialog({
        title: 'Save Document',
        defaultPath,
        filters: [
          {
            name: 'Markdown Document',
            extensions: ['md', 'markdown', 'tex', 'txt'],
          },
        ],
      });
      if (!chosen) {
        return { saved: false, name: suggestedName };
      }
      targetPath = chosen;
    }

    await writeTextFile(targetPath, content);

    // Persist referenced media to ./media/ next to the .md file
    const referenced = pendingMedia.filter((m) => content.includes(m.filename));
    const persistedMediaFilenames: string[] = [];
    if (referenced.length > 0) {
      const dir = getParentDir(targetPath);
      if (dir) {
        const mediaDir = joinPath(dir, 'media');
        await mkdir(mediaDir, { recursive: true });
        await Promise.all(
          referenced.map(async (item) => {
            await writeFile(joinPath(mediaDir, item.filename), item.bytes);
            persistedMediaFilenames.push(item.filename);
          })
        );
      }
    }

    return {
      saved: true,
      path: targetPath,
      name: getFileName(targetPath),
      persistedMediaFilenames,
    };
  }

  const w = window as PickerWindow;
  if (browserHandle && !forceSaveAs && canUseFileSystemAccessApi()) {
    try {
      const writable = await browserHandle.createWritable();
      await writable.write(content);
      await writable.close();
      return { saved: true, name: browserHandle.name, browserHandle };
    } catch {
      // Permission revoked or handle invalid; fall through to save picker / download
    }
  }

  if (canUseFileSystemAccessApi() && typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: 'Markdown Document',
            accept: { 'text/markdown': ['.md'] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return { saved: true, name: handle.name, browserHandle: handle };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { saved: false, name: suggestedName };
      }
    }
  }

  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { saved: true, name: suggestedName };
}
