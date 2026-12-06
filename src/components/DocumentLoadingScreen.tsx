import { BookOpen } from 'lucide-react';

export interface DocumentLoadingState {
  title: string;
  stage: string;
  percent: number;
}

interface DocumentLoadingScreenProps {
  loading: DocumentLoadingState;
  compact?: boolean;
  fullscreen?: boolean;
}

export function DocumentLoadingScreen({
  loading,
  compact = false,
  fullscreen = false,
}: DocumentLoadingScreenProps) {
  const clampedPercent = Math.max(4, Math.min(100, Math.round(loading.percent)));

  const card = (
    <div
      role="status"
      aria-live="polite"
      aria-busy={clampedPercent < 100}
      className={`flex w-full flex-col items-center justify-center rounded-md border border-[#D6CEBE] bg-[#F7F4EE] px-6 text-center dark:border-[#2E2A24] dark:bg-[#181613] ${
        fullscreen
          ? 'max-w-lg py-14 shadow-sm'
          : compact
            ? 'min-h-[420px] py-12'
            : 'min-h-[460px] py-16'
      }`}
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-full border border-[#D6CEBE] bg-[#FBF9F5] text-[#1E3A8A] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#93C5FD]">
        <BookOpen className="h-5 w-5 animate-pulse" aria-hidden="true" />
      </div>

      <p className="mt-5 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#78716C] dark:text-[#8C857B]">
        Opening Document
      </p>

      <h2 className="font-latex-serif mt-2 max-w-[38ch] truncate text-2xl font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
        {loading.title}
      </h2>

      <p className="mt-2 text-sm text-[#57534E] dark:text-[#A8A29E]">
        {loading.stage}
      </p>

      <div className="mt-6 w-full max-w-xs">
        <div
          role="progressbar"
          aria-label="Document loading progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={clampedPercent}
          className="h-1.5 w-full overflow-hidden rounded-full bg-[#E5DFD3] dark:bg-[#2B2722]"
        >
          <div
            className="h-full rounded-full bg-[#1E3A8A] transition-[width] duration-200 ease-out dark:bg-[#93C5FD]"
            style={{ width: `${clampedPercent}%` }}
          />
        </div>
        <p className="font-latex-mono mt-2 text-[11px] text-[#78716C] dark:text-[#8C857B]">
          {clampedPercent}%
        </p>
      </div>

      {fullscreen && (
        <p className="mt-4 text-xs text-[#78716C] dark:text-[#8C857B]">
          Preparing full document layout before opening…
        </p>
      )}
    </div>
  );

  if (fullscreen) {
    return (
      <div
        aria-modal="true"
        role="dialog"
        aria-label={`Loading ${loading.title}`}
        className="no-print fixed inset-0 z-50 flex items-center justify-center overflow-hidden overscroll-none touch-none select-none bg-[#FBF9F5] px-4 dark:bg-[#141311]"
      >
        {card}
      </div>
    );
  }

  return card;
}
