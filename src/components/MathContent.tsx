import { memo, RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { CompiledBlock } from '../lib/latexMarkdown';

interface MathContentProps {
  blocks?: CompiledBlock[];
  html?: string;
  dropCap?: boolean;
  className?: string;
  scrollContainerRef?: RefObject<HTMLElement | null>;
}

const VIRTUALIZE_THRESHOLD = 28;
const DEFAULT_BLOCK_HEIGHT = 220;
const OVERSCAN_TOP_PX = 1800;
const OVERSCAN_BOTTOM_PX = 2400;

interface MathBlockProps {
  blockKey: string;
  html: string;
  registerNode: (key: string, el: HTMLDivElement | null) => void;
}

const MathBlock = memo(function MathBlock({
  blockKey,
  html,
  registerNode,
}: MathBlockProps) {
  const refCb = useCallback(
    (el: HTMLDivElement | null) => {
      registerNode(blockKey, el);
    },
    [blockKey, registerNode]
  );

  return (
    <div
      ref={refCb}
      data-block-key={blockKey}
      className="math-render-chunk"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function isElementScrollable(el: HTMLElement | null): el is HTMLElement {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  const oy = style.overflowY;
  return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 4;
}

export const MathContent = memo(function MathContent({
  blocks,
  html,
  dropCap = true,
  className = '',
  scrollContainerRef,
}: MathContentProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const timersRef = useRef<Set<number>>(new Set());
  const heightsRef = useRef<Map<string, number>>(new Map());
  const nodeKeyMapRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const rafMeasureRef = useRef<number | null>(null);

  const [isPrinting, setIsPrinting] = useState(false);
  const blockList = blocks || [];
  const shouldVirtualize = !isPrinting && blockList.length > VIRTUALIZE_THRESHOLD;

  const [windowRange, setWindowRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: 30,
  });
  const [layoutVersion, setLayoutVersion] = useState(0);

  const blockListRef = useRef(blockList);
  blockListRef.current = blockList;
  const shouldVirtualizeRef = useRef(shouldVirtualize);
  shouldVirtualizeRef.current = shouldVirtualize;
  const offsetsRef = useRef<Float64Array>(new Float64Array(blockList.length + 1));

  // Prune stale height entries when blocks change
  useEffect(() => {
    if (blockList.length === 0) {
      heightsRef.current.clear();
      offsetsRef.current = new Float64Array(1);
      return;
    }
    const validKeys = new Set<string>();
    for (const b of blockList) {
      validKeys.add(b.key);
    }
    for (const k of heightsRef.current.keys()) {
      if (!validKeys.has(k)) {
        heightsRef.current.delete(k);
      }
    }
  }, [blockList]);

  // Precompute prefix offsets only when blockList or measured heights actually change (NOT on windowRange change)
  const offsets = useMemo(() => {
    const arr = new Float64Array(blockList.length + 1);
    for (let i = 0; i < blockList.length; i++) {
      const h = heightsRef.current.get(blockList[i].key) ?? DEFAULT_BLOCK_HEIGHT;
      arr[i + 1] = arr[i] + h;
    }
    offsetsRef.current = arr;
    return arr;
  }, [blockList, layoutVersion]);

  const computeVisibleRange = useCallback(() => {
    if (!shouldVirtualizeRef.current || !containerRef.current) return;

    const currentBlocks = blockListRef.current;
    const currentOffsets = offsetsRef.current;
    const n = currentBlocks.length;
    if (n === 0 || currentOffsets.length < n + 1) return;

    const scroller = scrollContainerRef?.current ?? null;
    const useContainer = isElementScrollable(scroller);
    const containerRect = containerRef.current.getBoundingClientRect();

    let viewTopInContainer: number;
    let viewBottomInContainer: number;

    if (useContainer && scroller) {
      const scrollerRect = scroller.getBoundingClientRect();
      viewTopInContainer = scrollerRect.top - containerRect.top;
      viewBottomInContainer = scrollerRect.bottom - containerRect.top;
    } else {
      viewTopInContainer = -containerRect.top;
      viewBottomInContainer = window.innerHeight - containerRect.top;
    }

    const targetTop = Math.max(0, viewTopInContainer - OVERSCAN_TOP_PX);
    const targetBottom = Math.max(0, viewBottomInContainer + OVERSCAN_BOTTOM_PX);

    // Binary search for start index
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (currentOffsets[mid + 1] < targetTop) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const start = lo;

    // Binary search for end index
    lo = start;
    hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (currentOffsets[mid] <= targetBottom) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const end = Math.min(n, Math.max(start + 1, lo));

    setWindowRange((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end }
    );
  }, [scrollContainerRef]);

  const computeVisibleRangeRef = useRef(computeVisibleRange);
  computeVisibleRangeRef.current = computeVisibleRange;

  // Single persistent ResizeObserver tracking mounted block heights without teardown churn
  useEffect(() => {
    if (!shouldVirtualize || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const key = nodeKeyMapRef.current.get(entry.target);
        if (!key) continue;
        const h = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        const prev = heightsRef.current.get(key) ?? 0;
        if (h > 0 && Math.abs(prev - h) > 4) {
          heightsRef.current.set(key, h);
          changed = true;
        }
      }
      if (changed && rafMeasureRef.current === null) {
        rafMeasureRef.current = window.requestAnimationFrame(() => {
          rafMeasureRef.current = null;
          setLayoutVersion((v) => v + 1);
          computeVisibleRangeRef.current();
        });
      }
    });
    resizeObserverRef.current = observer;
    return () => {
      observer.disconnect();
      resizeObserverRef.current = null;
      if (rafMeasureRef.current !== null) {
        window.cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = null;
      }
    };
  }, [shouldVirtualize]);

  const registerNode = useCallback((key: string, el: HTMLDivElement | null) => {
    const obs = resizeObserverRef.current;
    if (!el) return;
    nodeKeyMapRef.current.set(el, key);
    const measured = el.offsetHeight;
    if (measured > 0) {
      heightsRef.current.set(key, measured);
    }
    obs?.observe(el);
  }, []);

  // Recompute visible range when block list or measured heights change
  useEffect(() => {
    if (!shouldVirtualize) return;
    computeVisibleRangeRef.current();
  }, [shouldVirtualize, blockList.length, layoutVersion]);

  // Passive rAF-throttled scroll listener mounted once while virtualized
  useEffect(() => {
    if (!shouldVirtualize) return;

    let scrollRaf: number | null = null;
    const onScrollOrResize = () => {
      if (scrollRaf !== null) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null;
        computeVisibleRangeRef.current();
      });
    };

    const scroller = scrollContainerRef?.current ?? null;
    scroller?.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });

    return () => {
      scroller?.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf);
      }
    };
  }, [shouldVirtualize, scrollContainerRef]);

  // Scroll to any anchor ID (including unmounted offscreen virtualized blocks)
  const scrollToAnchorId = useCallback(
    (elId: string) => {
      const existing = document.getElementById(elId);
      if (existing) {
        existing.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      if (!shouldVirtualize || !containerRef.current) return;

      const idx = blockList.findIndex((b) => b.html.includes(`id="${elId}"`));
      if (idx === -1) return;

      const approxY = offsets[idx];
      const scroller = scrollContainerRef?.current ?? null;
      if (isElementScrollable(scroller) && scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        const containerRect = containerRef.current.getBoundingClientRect();
        const containerTopInScroller = containerRect.top - scrollerRect.top + scroller.scrollTop;
        scroller.scrollTo({ top: containerTopInScroller + approxY, behavior: 'auto' });
      } else {
        const containerTop = containerRef.current.getBoundingClientRect().top + window.scrollY;
        window.scrollTo({ top: containerTop + approxY, behavior: 'auto' });
      }

      window.requestAnimationFrame(() => {
        computeVisibleRange();
        window.requestAnimationFrame(() => {
          document.getElementById(elId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      });
    },
    [blockList, computeVisibleRange, offsets, scrollContainerRef, shouldVirtualize]
  );

  // Listen for external TOC navigation events & print lifecycle
  useEffect(() => {
    const onTocJump = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id) scrollToAnchorId(id);
    };
    const onBeforePrint = () => {
      flushSync(() => setIsPrinting(true));
    };
    const onAfterPrint = () => {
      setIsPrinting(false);
    };

    window.addEventListener('principia-scroll-to', onTocJump);
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('afterprint', onAfterPrint);
    return () => {
      window.removeEventListener('principia-scroll-to', onTocJump);
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('afterprint', onAfterPrint);
    };
  }, [scrollToAnchorId]);

  // Single-mount delegated click listener (Copy TeX + internal anchors)
  const scrollToRef = useRef(scrollToAnchorId);
  scrollToRef.current = scrollToAnchorId;

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const copyBtn = target.closest<HTMLButtonElement>('[data-copy-tex]');
      if (copyBtn) {
        const encoded = copyBtn.getAttribute('data-copy-tex');
        if (encoded) {
          const tex = decodeURIComponent(encoded);
          navigator.clipboard?.writeText(tex).then(() => {
            if (!copyBtn.isConnected) return;
            const original = copyBtn.textContent;
            copyBtn.textContent = 'Copied';
            const timerId = window.setTimeout(() => {
              timersRef.current.delete(timerId);
              if (copyBtn.isConnected) {
                copyBtn.textContent = original || 'Copy TeX';
              }
            }, 1400);
            timersRef.current.add(timerId);
          });
        }
        return;
      }

      const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (anchor) {
        const href = anchor.getAttribute('href') || '';
        if (href.startsWith('#') && !href.startsWith('#/')) {
          const elId = href.slice(1);
          if (elId) {
            e.preventDefault();
            scrollToRef.current(elId);
          }
        }
      }
    };

    root.addEventListener('click', handleClick);
    const timers = timersRef.current;
    return () => {
      root.removeEventListener('click', handleClick);
      for (const id of timers) {
        window.clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  if (blocks && blocks.length > 0) {
    if (!shouldVirtualize) {
      return (
        <div
          ref={containerRef}
          className={`latex-prose ${dropCap ? 'drop-cap' : ''} ${className}`}
        >
          {blockList.map((block) => (
            <MathBlock
              key={block.key}
              blockKey={block.key}
              html={block.html}
              registerNode={registerNode}
            />
          ))}
        </div>
      );
    }

    const safeStart = Math.min(windowRange.start, blockList.length - 1);
    const safeEnd = Math.min(Math.max(safeStart + 1, windowRange.end), blockList.length);
    const topHeight = offsets[safeStart] || 0;
    const totalHeight = offsets[blockList.length] || 0;
    const renderedEndHeight = offsets[safeEnd] || 0;
    const bottomHeight = Math.max(0, totalHeight - renderedEndHeight);
    const visibleSlice = blockList.slice(safeStart, safeEnd);

    return (
      <div
        ref={containerRef}
        className={`latex-prose ${dropCap && safeStart === 0 ? 'drop-cap' : ''} ${className}`}
      >
        {topHeight > 0 && (
          <div style={{ height: `${topHeight}px` }} aria-hidden="true" />
        )}
        {visibleSlice.map((block) => (
          <MathBlock
            key={block.key}
            blockKey={block.key}
            html={block.html}
            registerNode={registerNode}
          />
        ))}
        {bottomHeight > 0 && (
          <div style={{ height: `${bottomHeight}px` }} aria-hidden="true" />
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`latex-prose ${dropCap ? 'drop-cap' : ''} ${className}`}
      dangerouslySetInnerHTML={{ __html: html || '' }}
    />
  );
});
