import { FileText, Trash2, X } from 'lucide-react';
import { memo } from 'react';
import type { PendingMediaAttachment } from '../lib/desktopFs';

export interface SidebarDocSummary {
  id: string;
  name: string;
  isDirty: boolean;
}

interface FilesSidebarProps {
  docs: SidebarDocSummary[];
  activeDocId: string;
  pendingMedia: PendingMediaAttachment[];
  onSelectDoc: (docId: string) => void;
  onCloseDoc: (docId: string) => void;
  onCreateNew: () => void;
  onRemoveMedia: (filename: string) => void;
}

export const FilesSidebar = memo(function FilesSidebar({
  docs,
  activeDocId,
  pendingMedia,
  onSelectDoc,
  onCloseDoc,
  onCreateNew,
  onRemoveMedia,
}: FilesSidebarProps) {
  return (
    <aside className="no-print rounded-md border border-[#E2DCCF] bg-[#F7F4EE] p-3 dark:border-[#2E2A24] dark:bg-[#181613]">
      <div className="flex items-center justify-between border-b border-[#E2DCCF] pb-2 dark:border-[#2E2A24]">
        <span className="text-[11px] font-semibold uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
          Files ({docs.length})
        </span>
        <button
          type="button"
          onClick={onCreateNew}
          title="Create new document"
          className="text-xs font-medium text-[#1E3A8A] hover:underline dark:text-[#93C5FD]"
        >
          + New
        </button>
      </div>

      <ul className="mt-2 space-y-1">
        {docs.map((doc) => {
          const isActive = doc.id === activeDocId;
          return (
            <li key={doc.id} className="group flex items-center gap-1">
              <button
                type="button"
                onClick={() => onSelectDoc(doc.id)}
                className={`flex min-w-0 flex-1 items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs transition-colors ${
                  isActive
                    ? 'bg-[#FBF9F5] font-medium text-[#1C1917] shadow-xs dark:bg-[#2C2924] dark:text-[#F5F2EB]'
                    : 'text-[#57534E] hover:bg-[#EFEAE0]/70 hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:bg-[#24211C] dark:hover:text-[#F5F2EB]'
                }`}
              >
                <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{doc.name}</span>
                {doc.isDirty && (
                  <span
                    className="ml-auto shrink-0 text-[#9A3412] dark:text-[#FCA5A5]"
                    title="Unsaved changes"
                  >
                    ●
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => onCloseDoc(doc.id)}
                aria-label={`Close ${doc.name}`}
                className="rounded p-1 text-[#78716C] opacity-0 transition-opacity group-hover:opacity-100 hover:text-[#9A3412] dark:hover:text-[#FCA5A5]"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>

      {pendingMedia.length > 0 && (
        <div className="mt-5 border-t border-[#E2DCCF] pt-3 dark:border-[#2E2A24]">
          <p className="text-[11px] font-semibold uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
            Attached Media
          </p>
          <ul className="mt-2 space-y-1">
            {pendingMedia.map((m) => (
              <li
                key={m.filename}
                className="flex items-center justify-between gap-1 text-[11px] text-[#57534E] dark:text-[#A8A29E]"
              >
                <span className="font-latex-mono truncate">{m.filename}</span>
                <button
                  type="button"
                  aria-label={`Remove ${m.filename}`}
                  onClick={() => onRemoveMedia(m.filename)}
                  className="text-[#78716C] hover:text-[#9A3412] dark:hover:text-[#FCA5A5]"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
});
