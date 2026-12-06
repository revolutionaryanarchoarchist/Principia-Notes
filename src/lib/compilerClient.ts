import {
  CompiledBlock,
  CompiledPost,
  compileLatexMarkdownPreSanitized,
  hydrateTocHeadings,
  makeBlockKeys,
  MediaPreviewMap,
  PreSanitizedCompileResult,
  sanitizeAndHydrateBlock,
} from './latexMarkdown';
import type { CompileWorkerRequest, CompileWorkerResponse } from '../workers/compiler.worker';

const IMMEDIATE_BLOCK_BATCH = 32;
const STREAM_BLOCK_BATCH = 40;

export interface CompileProgressCallbacks {
  onComplete: (compiled: CompiledPost) => void;
  onError?: (err: Error) => void;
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

    // Ignore stale results superseded by a newer compile job
    if (!entry || data.id !== this.activeJobId) {
      return;
    }

    if (data.error || !data.result) {
      entry.callbacks.onError?.(new Error(data.error || 'Compilation failed'));
      return;
    }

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

    // Small/normal documents hydrate in a single pass (< 10ms)
    if (total <= IMMEDIATE_BLOCK_BATCH) {
      const htmlBlocks = pre.rawBlocks.map((b) =>
        sanitizeAndHydrateBlock(b, pre.mathSlots, mediaPreviews)
      );
      const blocks = makeBlockKeys(htmlBlocks);
      callbacks.onComplete({
        meta: pre.meta,
        html: '',
        blocks,
        toc: hydratedToc,
        readingMinutes: pre.readingMinutes,
        equationCount: pre.equationCount,
      });
      return;
    }

    // Large documents: hydrate visible head immediately, stream the rest across animation frames
    const hydratedHtmlBlocks: string[] = [];
    const initialEnd = Math.min(IMMEDIATE_BLOCK_BATCH, total);
    for (let i = 0; i < initialEnd; i++) {
      hydratedHtmlBlocks.push(
        sanitizeAndHydrateBlock(pre.rawBlocks[i], pre.mathSlots, mediaPreviews)
      );
    }

    let cursor = initialEnd;
    callbacks.onComplete({
      meta: pre.meta,
      html: '',
      blocks: makeBlockKeys(hydratedHtmlBlocks),
      toc: hydratedToc,
      readingMinutes: pre.readingMinutes,
      equationCount: pre.equationCount,
    });

    const step = () => {
      if (jobId !== this.activeJobId) {
        this.rafId = null;
        return;
      }

      const end = Math.min(cursor + STREAM_BLOCK_BATCH, total);
      for (let i = cursor; i < end; i++) {
        hydratedHtmlBlocks.push(
          sanitizeAndHydrateBlock(pre.rawBlocks[i], pre.mathSlots, mediaPreviews)
        );
      }
      cursor = end;

      const blocks: CompiledBlock[] = makeBlockKeys(hydratedHtmlBlocks);
      callbacks.onComplete({
        meta: pre.meta,
        html: '',
        blocks,
        toc: hydratedToc,
        readingMinutes: pre.readingMinutes,
        equationCount: pre.equationCount,
      });

      if (cursor < total) {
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

    // Clear superseded pending callbacks so closures don't accumulate
    for (const [id] of this.pendingMap) {
      if (id !== jobId) {
        this.pendingMap.delete(id);
      }
    }

    const worker = this.ensureWorker();
    if (worker) {
      this.pendingMap.set(jobId, { mediaPreviews, callbacks });
      const msg: CompileWorkerRequest = { id: jobId, raw, fallbackSlug };
      worker.postMessage(msg);
      return jobId;
    }

    // Fallback when Web Workers are unavailable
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
