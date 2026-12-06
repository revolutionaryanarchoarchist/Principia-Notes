import {
  compileLatexMarkdownPreSanitized,
  PreSanitizedCompileResult,
} from '../lib/latexMarkdown';

export interface CompileWorkerRequest {
  id: number;
  raw: string;
  fallbackSlug: string;
}

export interface CompileWorkerResponse {
  id: number;
  result?: PreSanitizedCompileResult;
  error?: string;
}

// Coalesce rapid requests so only the latest queued message runs
let latestPending: CompileWorkerRequest | null = null;
let isProcessing = false;

function processLatest() {
  if (isProcessing || !latestPending) return;
  const req = latestPending;
  latestPending = null;
  isProcessing = true;

  try {
    const result = compileLatexMarkdownPreSanitized(req.raw, req.fallbackSlug);
    const response: CompileWorkerResponse = { id: req.id, result };
    self.postMessage(response);
  } catch (err) {
    const response: CompileWorkerResponse = {
      id: req.id,
      error: err instanceof Error ? err.message : 'Compilation failed',
    };
    self.postMessage(response);
  } finally {
    isProcessing = false;
    if (latestPending) {
      // Yield briefly before handling superseded request
      setTimeout(processLatest, 0);
    }
  }
}

self.onmessage = (event: MessageEvent<CompileWorkerRequest>) => {
  latestPending = event.data;
  processLatest();
};
