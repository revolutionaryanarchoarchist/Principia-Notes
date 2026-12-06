import {
  CompiledBlock,
  CompiledPost,
  compileLatexMarkdownPreSanitized,
  hydrateTocHeadings,
  MediaPreviewMap,
  PreSanitizedCompileResult,
  sanitizeAndHydrateBlock,
} from './latexMarkdown';
import type { CompileWorkerRequest, CompileWorkerResponse } from '../workers/compiler.worker';

const IMMEDIATE_BLOCK_BATCH = 24;
const STREAM_BLOCK_BATCH = 48;

export interface CompileProgressCallbacks {
  onProgress?: (percent: number, stage: string) => void;
  onComplete: (compiled: CompiledPost, isPartial: boolean) => void;
  onError?: (err: Error) => void;
}

function hashBlockHtml(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export class DocumentCompilerClient {
  private worker: Worker | null = null;
  private nextJobId = 1;
  private activeJobId = 0;
  private rafId: number | null = null;
  private pendingMap = new Map<
    number,
    {
      mediaPreviews?: MediaPreviewMap;
      callbacks: CompileProgressCallbacks;
    }
  >();

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (!this.worker) {
      try {
        this.worker = new Worker(
          new URL('../workers/compiler.worker.ts', import.meta.url),
          { type: 'module' }
        );
        this.worker.onmessage = (event: MessageEvent<CompileWorkerResponse>) => {
          this.handleWorkerResponse(event.data);
        };
        this.worker.onerror = (err) => {
          const pending = this.pendingMap.get(this.activeJobId);
          this.pendingMap.clear();
          if (pending?.callbacks.onError) {
            pending.callbacks.onError(new Error(err.message || 'Compiler worker error'));
          }
        };
      } catch {
        this.worker = null;
      }
    }
    return this.worker;
  }

  private cancelProgressiveHydration() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private handleWorkerResponse(data: CompileWorkerResponse) {
    const entry = this.pendingMap.get(data.id);
    this.pendingMap.delete(data.id);

    if (!entry || data.id !== this.activeJobId) {
      return;
    }

    if (data.error || !data.result) {
      entry.callbacks.onError?.(new Error(data.error || 'Compilation failed'));
      return;
    }

    entry.callbacks.onProgress?.(65, 'Preparing document layout…');
    this.hydrateProgressively(data.id, data.result, entry.mediaPreviews, entry.callbacks);
  }

  private hydrateProgressively(
    jobId: number,
    pre: PreSanitizedCompileResult,
    mediaPreviews: MediaPreviewMap | undefined,
    callbacks: CompileProgressCallbacks
  ) {
    this.cancelProgressiveHydration();
    const hydratedToc = hydrateTocHeadings(pre.toc, pre.mathSlots);
    const total = pre.rawBlocks.length;
    const seenHashes = new Map<string, number>();

    const makeNextBlock = (html: string): CompiledBlock => {
      const h = hashBlockHtml(html);
      const count = (seenHashes.get(h) || 0) + 1;
      seenHashes.set(h, count);
      return { key: `blk-${h}-${count}`, html };
    };

    if (total <= IMMEDIATE_BLOCK_BATCH) {
      const blocks: CompiledBlock[] = [];
      for (let i = 0; i < total; i++) {
        blocks.push(
          makeNextBlock(sanitizeAndHydrateBlock(pre.rawBlocks[i], pre.mathSlots, mediaPreviews))
        );
      }
      callbacks.onProgress?.(100, 'Ready');
      callbacks.onComplete(
        {
          meta: pre.meta,
          html: '',
          blocks,
          toc: hydratedToc,
          readingMinutes: pre.readingMinutes,
          equationCount: pre.equationCount,
        },
        false
      );
      return;
    }

    // Hydrate initial viewport blocks immediately, then stream remaining blocks incrementally in O(1) per block
    const blocks: CompiledBlock[] = [];
    const initialEnd = Math.min(IMMEDIATE_BLOCK_BATCH, total);
    for (let i = 0; i < initialEnd; i++) {
      blocks.push(
        makeNextBlock(sanitizeAndHydrateBlock(pre.rawBlocks[i], pre.mathSlots, mediaPreviews))
      );
    }

    let cursor = initialEnd;
    callbacks.onProgress?.(Math.round(65 + (cursor / total) * 35), 'Rendering sections…');
    callbacks.onComplete(
      {
        meta: pre.meta,
        html: '',
        blocks: blocks.slice(),
        toc: hydratedToc,
        readingMinutes: pre.readingMinutes,
        equationCount: pre.equationCount,
      },
      true
    );

    const step = () => {
      if (jobId !== this.activeJobId) {
        this.rafId = null;
        return;
      }

      const end = Math.min(cursor + STREAM_BLOCK_BATCH, total);
      for (let i = cursor; i < end; i++) {
        blocks.push(
          makeNextBlock(sanitizeAndHydrateBlock(pre.rawBlocks[i], pre.mathSlots, mediaPreviews))
        );
      }
      cursor = end;
      const done = cursor >= total;

      callbacks.onProgress?.(
        done ? 100 : Math.round(65 + (cursor / total) * 35),
        done ? 'Ready' : 'Rendering sections…'
      );
      callbacks.onComplete(
        {
          meta: pre.meta,
          html: '',
          blocks: blocks.slice(),
          toc: hydratedToc,
          readingMinutes: pre.readingMinutes,
          equationCount: pre.equationCount,
        },
        !done
      );

      if (!done) {
        this.rafId = requestAnimationFrame(step);
      } else {
        this.rafId = null;
      }
    };

    this.rafId = requestAnimationFrame(step);
  }

  public compile(
    raw: string,
    fallbackSlug: string,
    mediaPreviews: MediaPreviewMap | undefined,
    callbacks: CompileProgressCallbacks
  ): number {
    this.cancelProgressiveHydration();
    const jobId = this.nextJobId++;
    this.activeJobId = jobId;

    for (const [id] of this.pendingMap) {
      if (id !== jobId) {
        this.pendingMap.delete(id);
      }
    }

    callbacks.onProgress?.(20, 'Parsing Markdown & LaTeX…');

    const worker = this.ensureWorker();
    if (worker) {
      this.pendingMap.set(jobId, { mediaPreviews, callbacks });
      const msg: CompileWorkerRequest = { id: jobId, raw, fallbackSlug };
      worker.postMessage(msg);
      return jobId;
    }

    try {
      const pre = compileLatexMarkdownPreSanitized(raw, fallbackSlug);
      this.hydrateProgressively(jobId, pre, mediaPreviews, callbacks);
    } catch (err) {
      callbacks.onError?.(err instanceof Error ? err : new Error('Compilation failed'));
    }
    return jobId;
  }

  public dispose() {
    this.cancelProgressiveHydration();
    this.pendingMap.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
