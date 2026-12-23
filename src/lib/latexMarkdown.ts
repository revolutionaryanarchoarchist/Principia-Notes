import DOMPurify from 'dompurify';
import katex from 'katex';
import { marked, Renderer, Token, TokensList } from 'marked';

export interface PostMeta {
  slug: string;
  title: string;
  subtitle?: string;
  author: string;
  date: string;
  topic?: string;
  abstract: string;
  keywords: string[];
  paperNumber?: string;
}

export interface TocHeading {
  id: string;
  text: string;
  html: string;
  level: 2 | 3;
}

export interface CompiledBlock {
  key: string;
  html: string;
}

export interface CompiledPost {
  meta: PostMeta;
  html: string;
  blocks: CompiledBlock[];
  toc: TocHeading[];
  readingMinutes: number;
  equationCount: number;
}

export interface MediaPreviewEntry {
  url: string;
  mimeType: string;
}

export type MediaPreviewMap = Record<string, MediaPreviewEntry>;

export interface MathSlot {
  tex: string;
  display: boolean;
  html: string;
  eqNumber?: number;
  eqId?: string;
}

export interface PreSanitizedCompileResult {
  meta: PostMeta;
  rawBlocks: string[];
  mathSlots: MathSlot[];
  toc: TocHeading[];
  readingMinutes: number;
  equationCount: number;
}

const KATEX_MACROS: Record<string, string> = {
  '\\R': '\\mathbb{R}',
  '\\C': '\\mathbb{C}',
  '\\N': '\\mathbb{N}',
  '\\Z': '\\mathbb{Z}',
  '\\Q': '\\mathbb{Q}',
  '\\F': '\\mathbb{F}',
  '\\E': '\\mathbb{E}',
  '\\P': '\\mathbb{P}',
  '\\H': '\\mathcal{H}',
  '\\L': '\\mathcal{L}',
  '\\O': '\\mathcal{O}',
  '\\Var': '\\operatorname{Var}',
  '\\Cov': '\\operatorname{Cov}',
  '\\tr': '\\operatorname{tr}',
  '\\rank': '\\operatorname{rank}',
  '\\supp': '\\operatorname{supp}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\argmin': '\\operatorname*{arg\\,min}',
  '\\norm': '\\left\\lVert #1 \\right\\rVert',
  '\\abs': '\\left\\lvert #1 \\right\\rvert',
  '\\inner': '\\left\\langle #1, #2 \\right\\rangle',
  '\\dd': '\\,\\mathrm{d}#1',
  '\\pdv': '\\frac{\\partial #1}{\\partial #2}',
  '\\dv': '\\frac{\\mathrm{d} #1}{\\mathrm{d} #2}',
};

const MAX_KATEX_CACHE = 800;
const MAX_SANITIZE_CACHE = 600;
const MAX_MATH_EXPR_LEN = 20000;
const MAX_INLINE_MATH_SCAN_LEN = 2000;
const TOKENS_PER_BLOCK = 24;
const MIN_TOKENS_BEFORE_HEADING_SPLIT = 10;

// Bounded LRU cache for KaTeX renders — avoids re-parsing unchanged equations
const katexLruCache = new Map<string, string>();
// Bounded LRU cache for DOMPurify sanitization on small HTML chunks
const sanitizeLruCache = new Map<string, string>();

function lruGet(cache: Map<string, string>, key: string): string | undefined {
  const val = cache.get(key);
  if (val !== undefined) {
    cache.delete(key);
    cache.set(key, val);
  }
  return val;
}

function lruSet(cache: Map<string, string>, key: string, val: string, maxSize: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, val);
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fnv1aHash(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function renderKatex(tex: string, displayMode: boolean): string {
  const trimmed = tex.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_MATH_EXPR_LEN) {
    return `<code class="text-amber-700 dark:text-amber-400">[Math expression truncated: exceeds ${MAX_MATH_EXPR_LEN} chars]</code>`;
  }

  const cacheKey = `${displayMode ? 'D' : 'I'}:${trimmed}`;
  const cached = lruGet(katexLruCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const rendered = katex.renderToString(trimmed, {
      displayMode,
      output: 'html',
      throwOnError: false,
      strict: false,
      trust: false,
      macros: KATEX_MACROS,
    });
    lruSet(katexLruCache, cacheKey, rendered, MAX_KATEX_CACHE);
    return rendered;
  } catch {
    return `<code class="text-red-700 dark:text-red-400">${escapeHtmlText(trimmed)}</code>`;
  }
}

export function parseFrontmatter(
  raw: string,
  fallbackSlug = 'draft'
): { meta: PostMeta; body: string } {
  const normalized = raw.includes('\r') ? raw.replace(/\r\n/g, '\n') : raw;
  const defaults: PostMeta = {
    slug: fallbackSlug,
    title: 'Untitled Monograph',
    author: 'Contributing Author',
    date: '2026-01-01',
    topic: undefined,
    abstract: '',
    keywords: [],
  };

  if (!normalized.startsWith('---\n')) {
    return { meta: defaults, body: normalized };
  }

  const closingIdx = normalized.indexOf('\n---', 4);
  if (closingIdx === -1) {
    return { meta: defaults, body: normalized };
  }

  const afterFence = closingIdx + 4;
  const nextChar = normalized[afterFence];
  if (nextChar !== undefined && nextChar !== '\n') {
    return { meta: defaults, body: normalized };
  }

  const yamlBlock = normalized.slice(4, closingIdx);
  const body = nextChar === '\n' ? normalized.slice(afterFence + 1) : normalized.slice(afterFence);

  const parsed: Record<string, string> = {};
  let currentKey: string | null = null;

  for (const line of yamlBlock.split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv) {
      currentKey = kv[1].trim();
      let val = kv[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      parsed[currentKey] = val;
    } else if (currentKey && /^\s+/.test(line)) {
      parsed[currentKey] = `${parsed[currentKey]} ${line.trim()}`.trim();
    }
  }

  const keywordsRaw = parsed.keywords || '';
  const keywords = keywordsRaw
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);

  const cleanTopic = parsed.topic?.trim();

  return {
    meta: {
      slug: parsed.slug || fallbackSlug,
      title: parsed.title || defaults.title,
      subtitle: parsed.subtitle || undefined,
      author: parsed.author || defaults.author,
      date: parsed.date || defaults.date,
      topic: cleanTopic ? cleanTopic : undefined,
      abstract: parsed.abstract || '',
      keywords,
      paperNumber: parsed.paperNumber || undefined,
    },
    body,
  };
}

function slugifyHeading(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, '')
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-') || 'section'
  );
}

function normalizeMediaKey(href: string): string {
  return href.trim().replace(/^\.\//, '');
}

/**
 * Linear-time O(N) code protection pass.
 * Extracts fenced code blocks (``` or ~~~) and inline code spans (`...`)
 * without regex backtracking on unclosed fences or huge documents.
 */
function protectCodeLinear(input: string): { text: string; codeSlots: string[] } {
  const codeSlots: string[] = [];
  const out: string[] = [];
  const len = input.length;
  let i = 0;
  let lastFlushed = 0;

  while (i < len) {
    const atLineStart = i === 0 || input.charCodeAt(i - 1) === 10;

    // Check fenced code block at line start (allowing up to 3 leading spaces)
    if (atLineStart) {
      let ws = i;
      while (ws < len && ws - i < 3 && input.charCodeAt(ws) === 32) {
        ws++;
      }
      const ch = input.charCodeAt(ws);
      if (ch === 96 /* ` */ || ch === 126 /* ~ */) {
        let fenceEnd = ws;
        while (fenceEnd < len && input.charCodeAt(fenceEnd) === ch) {
          fenceEnd++;
        }
        const fenceLen = fenceEnd - ws;
        if (fenceLen >= 3) {
          // For backtick fences, info string cannot contain backticks on opening line
          const openLineEnd = input.indexOf('\n', fenceEnd);
          const validBacktickFence =
            ch !== 96 ||
            openLineEnd === -1 ||
            !input.slice(fenceEnd, openLineEnd).includes('`');

          if (validBacktickFence) {
            let closeIdx = -1;
            let searchPos = openLineEnd === -1 ? len : openLineEnd + 1;
            while (searchPos < len) {
              const lineEnd = input.indexOf('\n', searchPos);
              const actualLineEnd = lineEnd === -1 ? len : lineEnd;
              let cws = searchPos;
              while (cws < actualLineEnd && cws - searchPos < 3 && input.charCodeAt(cws) === 32) {
                cws++;
              }
              let cfEnd = cws;
              while (cfEnd < actualLineEnd && input.charCodeAt(cfEnd) === ch) {
                cfEnd++;
              }
              if (cfEnd - cws >= fenceLen) {
                let restOk = true;
                for (let k = cfEnd; k < actualLineEnd; k++) {
                  const rc = input.charCodeAt(k);
                  if (rc !== 32 && rc !== 9) {
                    restOk = false;
                    break;
                  }
                }
                if (restOk) {
                  closeIdx = actualLineEnd;
                  break;
                }
              }
              if (lineEnd === -1) break;
              searchPos = lineEnd + 1;
            }

            if (closeIdx !== -1) {
              out.push(input.slice(lastFlushed, i));
              const slotIdx = codeSlots.length;
              codeSlots.push(input.slice(i, closeIdx));
              out.push(`@@CODE_SLOT_${slotIdx}@@`);
              i = closeIdx;
              lastFlushed = i;
              continue;
            }
          }
        }
      }
    }

    // Inline code span (`...`) within a single line
    if (input.charCodeAt(i) === 96 /* ` */) {
      let tickCount = 0;
      while (i + tickCount < len && input.charCodeAt(i + tickCount) === 96) {
        tickCount++;
      }
      // Find matching closing backtick run of exact same length before newline
      const lineEnd = input.indexOf('\n', i + tickCount);
      const limit = lineEnd === -1 ? len : lineEnd;
      let j = i + tickCount;
      let matchEnd = -1;
      while (j < limit) {
        if (input.charCodeAt(j) === 96) {
          let closeCount = 0;
          while (j + closeCount < limit && input.charCodeAt(j + closeCount) === 96) {
            closeCount++;
          }
          if (closeCount === tickCount) {
            matchEnd = j + closeCount;
            break;
          }
          j += closeCount;
        } else {
          j++;
        }
      }

      if (matchEnd !== -1) {
        out.push(input.slice(lastFlushed, i));
        const slotIdx = codeSlots.length;
        codeSlots.push(input.slice(i, matchEnd));
        out.push(`@@CODE_SLOT_${slotIdx}@@`);
        i = matchEnd;
        lastFlushed = i;
        continue;
      }

      i += tickCount;
      continue;
    }

    i++;
  }

  if (lastFlushed === 0) {
    return { text: input, codeSlots };
  }
  out.push(input.slice(lastFlushed));
  return { text: out.join(''), codeSlots };
}

/**
 * Linear-time single-pass LaTeX math extractor.
 * Eliminates quadratic regex backtracking on large documents or unclosed delimiters.
 */
function extractMathLinear(
  input: string,
  mathSlots: MathSlot[],
  labelMap: Map<string, { num: number; eqId: string }>
): string {
  let eqCounter = 0;

  const registerDisplayMath = (rawTex: string, numbered: boolean): string => {
    let cleanTex = rawTex.trim();
    let label: string | undefined;
    const labelMatch = cleanTex.match(/\\label\{([^}]+)\}/);
    if (labelMatch) {
      label = labelMatch[1].trim();
      cleanTex = cleanTex.replace(/\\label\{[^}]+\}/g, '').trim();
    }

    let eqNumber: number | undefined;
    let eqId: string | undefined;
    if (numbered || label) {
      eqCounter += 1;
      eqNumber = eqCounter;
      eqId = label ? `eq-${label.replace(/[^a-zA-Z0-9_-]/g, '-')}` : `eq-${eqNumber}`;
      if (label) {
        labelMap.set(label, { num: eqNumber, eqId });
      }
    }

    const idx = mathSlots.length;
    mathSlots.push({
      tex: cleanTex,
      display: true,
      html: renderKatex(cleanTex, true),
      eqNumber,
      eqId,
    });
    return `\n\n<div data-math-block="${idx}"></div>\n\n`;
  };

  // Pass 1: Named environments (\begin{equation|align|gather[*]...}) + \[...\] + $$...$$ + \(...\)
  // Fast indexOf-driven scan — never backtracks on unclosed tokens.
  const out1: string[] = [];
  const len = input.length;
  let i = 0;
  let last = 0;

  const ENV_PREFIX = '\\begin{';
  const ALLOWED_ENVS = new Set([
    'equation',
    'equation*',
    'align',
    'align*',
    'gather',
    'gather*',
  ]);

  while (i < len) {
    const ch = input.charCodeAt(i);

    if (ch === 92 /* \ */) {
      // Check escaped backslash
      if (i > 0 && input.charCodeAt(i - 1) === 92) {
        i++;
        continue;
      }

      // Check \begin{...}
      if (input.startsWith(ENV_PREFIX, i)) {
        const braceClose = input.indexOf('}', i + ENV_PREFIX.length);
        if (braceClose !== -1 && braceClose - (i + ENV_PREFIX.length) <= 12) {
          const envName = input.slice(i + ENV_PREFIX.length, braceClose);
          if (ALLOWED_ENVS.has(envName)) {
            const endTag = `\\end{${envName}}`;
            const endIdx = input.indexOf(endTag, braceClose + 1);
            if (endIdx !== -1) {
              const inner = input.slice(braceClose + 1, endIdx);
              const isStarred = envName.endsWith('*');
              const baseEnv = isStarred ? envName.slice(0, -1) : envName;
              let replacement: string;
              if (baseEnv === 'equation') {
                replacement = registerDisplayMath(inner, !isStarred);
              } else if (!isStarred && /\\label\{[^}]+\}/.test(inner)) {
                const innerEnv = baseEnv === 'align' ? 'aligned' : 'gathered';
                replacement = registerDisplayMath(
                  `\\begin{${innerEnv}}\n${inner}\n\\end{${innerEnv}}`,
                  true
                );
              } else {
                replacement = registerDisplayMath(
                  `\\begin{${envName}}\n${inner}\n\\end{${envName}}`,
                  false
                );
              }
              out1.push(input.slice(last, i), replacement);
              i = endIdx + endTag.length;
              last = i;
              continue;
            }
          }
        }
      }

      // Check \[ ... \]
      if (input.charCodeAt(i + 1) === 91 /* [ */) {
        let searchFrom = i + 2;
        let closeIdx = -1;
        while (searchFrom < len) {
          const candidate = input.indexOf('\\]', searchFrom);
          if (candidate === -1) break;
          // Ensure not preceded by unescaped backslash
          let bs = 0;
          let k = candidate - 1;
          while (k >= i + 2 && input.charCodeAt(k) === 92) {
            bs++;
            k--;
          }
          if (bs % 2 === 0) {
            closeIdx = candidate;
            break;
          }
          searchFrom = candidate + 2;
        }
        if (closeIdx !== -1) {
          const inner = input.slice(i + 2, closeIdx);
          const hasLabel = /\\label\{[^}]+\}/.test(inner);
          out1.push(input.slice(last, i), registerDisplayMath(inner, hasLabel));
          i = closeIdx + 2;
          last = i;
          continue;
        }
      }

      // Check \( ... \)
      if (input.charCodeAt(i + 1) === 40 /* ( */) {
        const closeIdx = input.indexOf('\\)', i + 2);
        if (closeIdx !== -1) {
          const inner = input.slice(i + 2, closeIdx);
          const slotIdx = mathSlots.length;
          mathSlots.push({
            tex: inner.trim(),
            display: false,
            html: renderKatex(inner, false),
          });
          out1.push(input.slice(last, i), `<span data-math-inline="${slotIdx}"></span>`);
          i = closeIdx + 2;
          last = i;
          continue;
        }
      }

      // Skip escaped character (e.g. \$ or \\)
      i += 2;
      continue;
    }

    if (ch === 36 /* $ */) {
      // Check $$ ... $$
      if (input.charCodeAt(i + 1) === 36) {
        let searchFrom = i + 2;
        let closeIdx = -1;
        while (searchFrom < len) {
          const candidate = input.indexOf('$$', searchFrom);
          if (candidate === -1) break;
          if (input.charCodeAt(candidate - 1) !== 92) {
            closeIdx = candidate;
            break;
          }
          searchFrom = candidate + 2;
        }
        if (closeIdx !== -1) {
          let tex = input.slice(i + 2, closeIdx);
          let endPos = closeIdx + 2;
          // Optional {#eq:label} immediately after $$
          const tail = input.slice(endPos, endPos + 128);
          const hashMatch = tail.match(/^\s*\{#([^}\n]+)\}/);
          if (hashMatch) {
            if (!/\\label\{/.test(tex)) {
              tex = `${tex}\n\\label{${hashMatch[1]}}`;
            }
            endPos += hashMatch[0].length;
          }
          const hasLabel = /\\label\{[^}]+\}/.test(tex);
          out1.push(input.slice(last, i), registerDisplayMath(tex, hasLabel));
          i = endPos;
          last = i;
          continue;
        }
        i += 2;
        continue;
      }

      // Single $ ... $ inline math (within same line, not preceded by \, not followed by whitespace)
      const afterOpen = input.charCodeAt(i + 1);
      if (
        afterOpen !== undefined &&
        afterOpen !== 32 &&
        afterOpen !== 9 &&
        afterOpen !== 10 &&
        afterOpen !== 36
      ) {
        const lineEnd = input.indexOf('\n', i + 1);
        const rawLimit = lineEnd === -1 ? len : lineEnd;
        const limit = Math.min(rawLimit, i + 1 + MAX_INLINE_MATH_SCAN_LEN);
        let j = i + 1;
        let closeIdx = -1;
        while (j < limit) {
          const c = input.charCodeAt(j);
          if (c === 92 /* \ */) {
            j += 2;
            continue;
          }
          if (c === 36 /* $ */) {
            const beforeClose = input.charCodeAt(j - 1);
            if (beforeClose !== 32 && beforeClose !== 9 && input.charCodeAt(j + 1) !== 36) {
              closeIdx = j;
              break;
            }
            break;
          }
          j++;
        }

        if (closeIdx !== -1) {
          const inner = input.slice(i + 1, closeIdx);
          if (!/^\d+(?:[.,]\d+)?$/.test(inner.trim())) {
            const slotIdx = mathSlots.length;
            mathSlots.push({
              tex: inner.trim(),
              display: false,
              html: renderKatex(inner, false),
            });
            out1.push(input.slice(last, i), `<span data-math-inline="${slotIdx}"></span>`);
            i = closeIdx + 1;
            last = i;
            continue;
          }
        }
      }
    }

    i++;
  }

  if (last === 0) return input;
  out1.push(input.slice(last));
  return out1.join('');
}

/**
 * Linear-time line-by-line extractor for [^id]: footnote definitions.
 */
function extractFootnotesLinear(input: string): {
  text: string;
  footnotes: Map<string, string>;
} {
  const footnotes = new Map<string, string>();
  if (!input.includes('[^')) {
    return { text: input, footnotes };
  }

  const lines = input.split('\n');
  const keptLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^\[\^([A-Za-z0-9_-]+)\]:\s*(.+)$/);
    if (m) {
      const id = m[1];
      const parts = [m[2].trim()];
      let j = i + 1;
      while (j < lines.length && /^(?: {2,}|\t)\S/.test(lines[j])) {
        parts.push(lines[j].trim());
        j++;
      }
      footnotes.set(id, parts.join(' ').trim());
      i = j;
      continue;
    }
    keptLines.push(line);
    i++;
  }

  return { text: keptLines.join('\n'), footnotes };
}

const ENV_LABELS: Record<string, { label: string; italic: boolean }> = {
  theorem: { label: 'Theorem', italic: true },
  lemma: { label: 'Lemma', italic: true },
  proposition: { label: 'Proposition', italic: true },
  corollary: { label: 'Corollary', italic: true },
  definition: { label: 'Definition', italic: false },
  remark: { label: 'Remark', italic: false },
  example: { label: 'Example', italic: false },
};

const ENV_KINDS = new Set([
  'theorem',
  'lemma',
  'proposition',
  'corollary',
  'definition',
  'remark',
  'example',
  'proof',
]);

/**
 * Linear-time line scanner for :::theorem / :::proof fenced blocks.
 */
function extractTheoremEnvsLinear(input: string): {
  text: string;
  envSlots: string[];
} {
  if (!input.includes(':::')) {
    return { text: input, envSlots: [] };
  }

  const envCounters: Record<string, number> = {};
  const envSlots: string[] = [];
  const lines = input.split('\n');
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith(':::')) {
      const rest = line.slice(3);
      const spaceIdx = rest.search(/[ \t]/);
      const kind = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();
      if (ENV_KINDS.has(kind)) {
        const rawTitle = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
        let closeIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
          if (/^:::[ \t]*$/.test(lines[j])) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          const innerMd = lines.slice(i + 1, closeIdx).join('\n').trim();
          const idx = envSlots.length;
          const innerHtml = marked.parse(innerMd, { async: false }) as string;

          if (kind === 'proof') {
            const proofLabel = rawTitle ? `Proof (${rawTitle}).` : 'Proof.';
            envSlots.push(
              `<div class="latex-proof"><span class="latex-proof-label">${proofLabel}</span><div class="latex-proof-body">${innerHtml}</div><span class="latex-qed" title="Q.E.D.">∎</span></div>`
            );
          } else {
            envCounters[kind] = (envCounters[kind] || 0) + 1;
            const cfg = ENV_LABELS[kind];
            const titlePart = rawTitle
              ? ` <span class="latex-env-title">(${rawTitle})</span>`
              : '';
            envSlots.push(
              `<section class="latex-env ${cfg.italic ? 'latex-env--italic' : ''}"><span class="latex-env-header">${cfg.label} ${envCounters[kind]}${titlePart}.</span><div class="latex-env-body">${innerHtml}</div></section>`
            );
          }

          outLines.push('', `@@ENV_SLOT_${idx}@@`, '');
          i = closeIdx + 1;
          continue;
        }
      }
    }

    outLines.push(line);
    i++;
  }

  return { text: outLines.join('\n'), envSlots };
}

function hydrateMathSlots(input: string, mathSlots: MathSlot[]): string {
  let out = input.replace(
    /(?:<p>)?<div data-math-block="(\d+)"><\/div>(?:<\/p>)?/g,
    (_, idxStr: string) => {
      const slot = mathSlots[Number(idxStr)];
      if (!slot) return '';
      const idAttr = slot.eqId ? ` id="${slot.eqId}"` : '';
      const numSpan = slot.eqNumber ? `<span class="eq-num">(${slot.eqNumber})</span>` : '';
      const encodedTex = encodeURIComponent(slot.tex);
      return `<div class="eq-row"${idAttr}><div class="eq-math">${slot.html}</div>${numSpan}<button type="button" class="eq-copy-btn" data-copy-tex="${encodedTex}" aria-label="Copy LaTeX source">Copy TeX</button></div>`;
    }
  );
  out = out.replace(/<span data-math-inline="(\d+)"><\/span>/g, (_, idxStr: string) => {
    const slot = mathSlots[Number(idxStr)];
    return slot ? slot.html : '';
  });
  return out;
}

function sanitizeChunkCached(rawHtml: string): string {
  if (typeof window === 'undefined') return rawHtml;
  const cached = lruGet(sanitizeLruCache, rawHtml);
  if (cached !== undefined) return cached;

  const clean = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true, svg: true },
    ADD_TAGS: ['figure', 'figcaption', 'marker', 'defs', 'video', 'source'],
    ADD_ATTR: [
      'data-math-block',
      'data-math-inline',
      'marker-end',
      'marker-mid',
      'refX',
      'refY',
      'markerWidth',
      'markerHeight',
      'orient',
      'role',
      'aria-label',
      'aria-hidden',
      'controls',
      'loop',
      'muted',
      'playsinline',
      'autoplay',
      'preload',
      'poster',
      'loading',
    ],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'foreignObject'],
  });

  lruSet(sanitizeLruCache, rawHtml, clean, MAX_SANITIZE_CACHE);
  return clean;
}

export function sanitizeAndHydrateBlock(
  rawHtml: string,
  mathSlots: MathSlot[],
  mediaPreviews?: MediaPreviewMap
): string {
  let clean = sanitizeChunkCached(rawHtml);

  if (mediaPreviews) {
    clean = clean.replace(
      /(<(?:img|video)\b[^>]*\bsrc=")([^"]+)(")/g,
      (full, prefix: string, srcVal: string, suffix: string) => {
        const key = normalizeMediaKey(srcVal);
        const preview = mediaPreviews[key];
        if (!preview || !preview.url.startsWith('blob:')) return full;
        return `${prefix}${escapeHtmlAttr(preview.url)}${suffix}`;
      }
    );
  }

  return hydrateMathSlots(clean, mathSlots);
}

export function hydrateTocHeadings(toc: TocHeading[], mathSlots: MathSlot[]): TocHeading[] {
  return toc.map((item) => {
    const safeHeadingHtml =
      typeof window !== 'undefined'
        ? DOMPurify.sanitize(item.html, {
            USE_PROFILES: { html: true },
            ADD_ATTR: ['data-math-inline'],
            FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed'],
          })
        : item.html;
    return {
      ...item,
      text: item.text.trim(),
      html: hydrateMathSlots(safeHeadingHtml, mathSlots),
    };
  });
}

export function makeBlockKeys(htmlBlocks: string[]): CompiledBlock[] {
  const seen = new Map<string, number>();
  return htmlBlocks.map((html) => {
    const h = fnv1aHash(html);
    const count = (seen.get(h) || 0) + 1;
    seen.set(h, count);
    return {
      key: `blk-${h}-${count}`,
      html,
    };
  });
}

/**
 * Worker-safe compilation pass (no DOM APIs required).
 * Splits Markdown tokens into small logical chunks for incremental sanitization & rendering.
 */
export function compileLatexMarkdownPreSanitized(
  raw: string,
  fallbackSlug = 'draft'
): PreSanitizedCompileResult {
  const { meta, body } = parseFrontmatter(raw, fallbackSlug);

  // 1. Protect code blocks & inline code in O(N)
  const { text: codeProtected, codeSlots } = protectCodeLinear(body);

  // 2. Extract math in O(N) with LRU-cached KaTeX rendering
  const mathSlots: MathSlot[] = [];
  const labelMap = new Map<string, { num: number; eqId: string }>();
  let working = extractMathLinear(codeProtected, mathSlots, labelMap);

  // 3. Extract footnote definitions in O(N)
  const fnResult = extractFootnotesLinear(working);
  working = fnResult.text;
  const footnotes = fnResult.footnotes;
  const footnoteOrder: string[] = [];

  // 4. Process theorem/proof environments in O(N)
  const envResult = extractTheoremEnvsLinear(working);
  working = envResult.text;
  const envSlots = envResult.envSlots;

  // 5. Restore code slots before marked lexing
  if (codeSlots.length > 0) {
    working = working.replace(
      /@@CODE_SLOT_(\d+)@@/g,
      (_, idxStr: string) => codeSlots[Number(idxStr)] ?? ''
    );
  }

  // 6. Configure marked renderer
  const toc: TocHeading[] = [];
  const usedIds = new Set<string>();
  const renderer = new Renderer();

  renderer.heading = ({ tokens, depth }) => {
    const renderedText = marked.Parser.parseInline(tokens);
    const plainText = renderedText.replace(/<[^>]+>/g, '').trim() || 'Section';
    if (depth === 2 || depth === 3) {
      const baseSlug = slugifyHeading(plainText);
      let id = baseSlug;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseSlug}-${suffix++}`;
      }
      usedIds.add(id);
      toc.push({ id, text: plainText, html: renderedText, level: depth });
      return `<h${depth} id="${id}">${renderedText}</h${depth}>\n`;
    }
    return `<h${depth}>${renderedText}</h${depth}>\n`;
  };

  renderer.table = function (token) {
    const headerCells = token.header
      .map((cell, i) => {
        const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
        return `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`;
      })
      .join('');
    const bodyRows = token.rows
      .map((row) => {
        const cells = row
          .map((cell, i) => {
            const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
            return `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`;
          })
          .join('');
        return `<tr>${cells}</tr>`;
      })
      .join('');
    return `<div class="table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>\n`;
  };

  renderer.image = ({ href, title, text }) => {
    const cleanHref = (href || '').trim();
    if (!cleanHref) return '';
    const cleanPath = cleanHref.split(/[?#]/)[0].toLowerCase();
    const isVideo = /\.(mp4|webm|mov|ogg)$/.test(cleanPath);
    const altText = (text || '').trim();
    const captionText = (title || altText).trim();
    const safeHref = escapeHtmlAttr(cleanHref);
    const safeAlt = escapeHtmlAttr(altText || 'Figure');
    const safeCaption = captionText
      ? `<figcaption>${escapeHtmlAttr(captionText)}</figcaption>`
      : '';

    if (isVideo) {
      return `<figure class="latex-figure"><video src="${safeHref}" controls loop muted playsinline preload="none"></video>${safeCaption}</figure>\n`;
    }
    return `<figure class="latex-figure"><img src="${safeHref}" alt="${safeAlt}" loading="lazy" />${safeCaption}</figure>\n`;
  };

  // 7. Lex into top-level tokens and group into bounded chunks
  const allTokens = marked.lexer(working, { gfm: true, breaks: false });
  const tokenChunks: Token[][] = [];
  let currentChunk: Token[] = [];

  for (const token of allTokens) {
    if (token.type === 'space') {
      continue;
    }
    if (
      currentChunk.length > 0 &&
      ((token.type === 'heading' && currentChunk.length >= MIN_TOKENS_BEFORE_HEADING_SPLIT) ||
        currentChunk.length >= TOKENS_PER_BLOCK)
    ) {
      tokenChunks.push(currentChunk);
      currentChunk = [];
    }
    currentChunk.push(token);
  }
  if (currentChunk.length > 0) {
    tokenChunks.push(currentChunk);
  }

  const resolveRefsAndSlots = (chunkHtml: string): string => {
    let out = chunkHtml.replace(
      /<p>\s*(<figure class="latex-figure">[\s\S]*?<\/figure>)\s*<\/p>/g,
      '$1'
    );

    if (envSlots.length > 0) {
      out = out.replace(
        /(?:<p>)?@@ENV_SLOT_(\d+)@@(?:<\/p>)?/g,
        (_, idxStr: string) => envSlots[Number(idxStr)] ?? ''
      );
    }

    if (footnotes.size > 0) {
      out = out.replace(/\[\^([A-Za-z0-9_-]+)\]/g, (full, id: string) => {
        if (!footnotes.has(id)) return full;
        let orderIdx = footnoteOrder.indexOf(id);
        if (orderIdx === -1) {
          footnoteOrder.push(id);
          orderIdx = footnoteOrder.length - 1;
        }
        const num = orderIdx + 1;
        return `<a href="#fn-${id}" id="fnref-${id}" class="footnote-ref" aria-label="Footnote ${num}">[${num}]</a>`;
      });
    }

    if (labelMap.size > 0) {
      out = out.replace(
        /\\(eq)?ref\{([^}]+)\}/g,
        (full, isEq: string | undefined, label: string) => {
          const entry = labelMap.get(label.trim());
          if (!entry) return full;
          const text = isEq ? `(${entry.num})` : `${entry.num}`;
          return `<a href="#${entry.eqId}" class="eq-ref">${text}</a>`;
        }
      );
    }

    return out;
  };

  const rawBlocks: string[] = [];
  for (const chunk of tokenChunks) {
    const tokenList = Object.assign([...chunk], { links: allTokens.links }) as TokensList;
    const chunkHtml = marked.parser(tokenList, { renderer });
    const resolved = resolveRefsAndSlots(chunkHtml);
    if (resolved.trim()) {
      rawBlocks.push(resolved);
    }
  }

  // Append footnotes section as its own final block
  if (footnoteOrder.length > 0) {
    const items = footnoteOrder
      .map((id, i) => {
        const rawNote = footnotes.get(id) || '';
        let noteHtml = marked.parseInline(rawNote, { async: false }) as string;
        if (labelMap.size > 0) {
          noteHtml = noteHtml.replace(
            /\\(eq)?ref\{([^}]+)\}/g,
            (full, isEq: string | undefined, label: string) => {
              const entry = labelMap.get(label.trim());
              if (!entry) return full;
              const text = isEq ? `(${entry.num})` : `${entry.num}`;
              return `<a href="#${entry.eqId}" class="eq-ref">${text}</a>`;
            }
          );
        }
        return `<li id="fn-${id}"><span class="font-sans text-xs text-stone-500 dark:text-stone-400 mr-1.5 tabular-nums">[${i + 1}]</span>${noteHtml} <a href="#fnref-${id}" class="footnote-backref font-sans text-xs ml-1" aria-label="Back to reference">↩</a></li>`;
      })
      .join('\n');
    rawBlocks.push(
      `<section class="latex-footnotes" aria-label="Footnotes"><h2>Notes &amp; References</h2><ol class="list-none !ml-0 !pl-0">${items}</ol></section>`
    );
  }

  // Reading time estimate without creating giant intermediate regex copies
  let wordCount = 0;
  let inWord = false;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    const isSpace = c === 32 || c === 10 || c === 13 || c === 9;
    if (isSpace) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      wordCount++;
    }
  }
  const readingMinutes = Math.max(2, Math.round(wordCount / 185));

  return {
    meta,
    rawBlocks,
    mathSlots,
    toc,
    readingMinutes,
    equationCount: mathSlots.filter((m) => m.display).length,
  };
}

/**
 * Synchronous convenience entry point (uses the same linear-time pipeline + chunk caching).
 */
export function compileLatexMarkdown(
  raw: string,
  fallbackSlug = 'draft',
  mediaPreviews?: MediaPreviewMap
): CompiledPost {
  const pre = compileLatexMarkdownPreSanitized(raw, fallbackSlug);
  const hydratedHtmlBlocks = pre.rawBlocks.map((blockHtml) =>
    sanitizeAndHydrateBlock(blockHtml, pre.mathSlots, mediaPreviews)
  );
  const blocks = makeBlockKeys(hydratedHtmlBlocks);
  const hydratedToc = hydrateTocHeadings(pre.toc, pre.mathSlots);

  return {
    meta: pre.meta,
    html: hydratedHtmlBlocks.join('\n'),
    blocks,
    toc: hydratedToc,
    readingMinutes: pre.readingMinutes,
    equationCount: pre.equationCount,
  };
}
