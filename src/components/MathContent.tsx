import { memo, useEffect, useRef } from 'react';
import type { CompiledBlock } from '../lib/latexMarkdown';

interface MathContentProps {
  blocks?: CompiledBlock[];
  html?: string;
  dropCap?: boolean;
  className?: string;
}

const MathBlock = memo(function MathBlock({ html }: { html: string }) {
  return (
    <div
      className="math-render-chunk"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

export const MathContent = memo(function MathContent({
  blocks,
  html,
  dropCap = true,
  className = '',
}: MathContentProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const timersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      // 1. Handle Copy TeX button on display equations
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

      // 2. Intercept internal document anchors (#eq-..., #fn-..., #fnref-...)
      const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (anchor) {
        const href = anchor.getAttribute('href') || '';
        if (href.startsWith('#') && !href.startsWith('#/')) {
          const elId = href.slice(1);
          const el = document.getElementById(elId);
          if (el) {
            e.preventDefault();
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
    return (
      <div
        ref={containerRef}
        className={`latex-prose ${dropCap ? 'drop-cap' : ''} ${className}`}
      >
        {blocks.map((block) => (
          <MathBlock key={block.key} html={block.html} />
        ))}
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
