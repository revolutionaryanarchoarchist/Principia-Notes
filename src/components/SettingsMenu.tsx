import { Moon, RotateCcw, Sun, X } from 'lucide-react';
import { Dispatch, memo, SetStateAction } from 'react';

export interface DesktopSettings {
  theme: 'light' | 'dark';
  defaultOpenMode: 'editor' | 'view';
  defaultAuthor: string;
  readerWidth: 'standard' | 'wide' | 'full';
  readerFontPx: number;
  editorFontPx: number;
  dropCap: boolean;
  showToc: boolean;
}

export const DEFAULT_SETTINGS: DesktopSettings = {
  theme: 'light',
  defaultOpenMode: 'editor',
  defaultAuthor: 'Author',
  readerWidth: 'standard',
  readerFontPx: 17,
  editorFontPx: 13,
  dropCap: true,
  showToc: true,
};

interface SettingsMenuProps {
  settings: DesktopSettings;
  setSettings: Dispatch<SetStateAction<DesktopSettings>>;
  onClose: () => void;
  onClearRecent: () => void;
}

export const SettingsMenu = memo(function SettingsMenu({
  settings,
  setSettings,
  onClose,
  onClearRecent,
}: SettingsMenuProps) {
  return (
    <div
      role="dialog"
      aria-label="Application settings"
      className="absolute right-0 z-50 mt-2 w-80 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4 shadow-lg dark:border-[#36322C] dark:bg-[#1B1916]"
    >
      <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-2.5 dark:border-[#2C2925]">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-[#57534E] dark:text-[#A8A29E]">
          Settings
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close settings"
          className="rounded p-0.5 text-[#78716C] hover:text-[#1C1917] dark:hover:text-[#F5F2EB]"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-3 space-y-3.5 text-xs">
        {/* Theme */}
        <div>
          <label className="block font-medium text-[#292524] dark:text-[#D6D3CD]">
            Appearance
          </label>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setSettings((s) => ({ ...s, theme: 'light' }))}
              className={`inline-flex items-center justify-center gap-1.5 rounded border px-2.5 py-1.5 font-medium transition-colors ${
                settings.theme === 'light'
                  ? 'border-[#1E3A8A] bg-[#EFF6FF] text-[#1E3A8A]'
                  : 'border-[#D6CEBE] bg-[#F7F4EE] text-[#57534E] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#A8A29E]'
              }`}
            >
              <Sun className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Paper</span>
            </button>
            <button
              type="button"
              onClick={() => setSettings((s) => ({ ...s, theme: 'dark' }))}
              className={`inline-flex items-center justify-center gap-1.5 rounded border px-2.5 py-1.5 font-medium transition-colors ${
                settings.theme === 'dark'
                  ? 'border-[#93C5FD] bg-[#1E293B] text-[#93C5FD]'
                  : 'border-[#D6CEBE] bg-[#F7F4EE] text-[#57534E] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#A8A29E]'
              }`}
            >
              <Moon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Dark</span>
            </button>
          </div>
        </div>

        {/* Default behavior when opening a file */}
        <div>
          <label className="block font-medium text-[#292524] dark:text-[#D6D3CD]">
            When Opening a File
          </label>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setSettings((s) => ({ ...s, defaultOpenMode: 'editor' }))}
              className={`rounded border px-2 py-1.5 font-medium transition-colors ${
                settings.defaultOpenMode === 'editor'
                  ? 'border-[#1E3A8A] bg-[#EFF6FF] text-[#1E3A8A] dark:border-[#93C5FD] dark:bg-[#1E293B] dark:text-[#93C5FD]'
                  : 'border-[#D6CEBE] bg-[#F7F4EE] text-[#57534E] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#A8A29E]'
              }`}
            >
              Pop up Editor
            </button>
            <button
              type="button"
              onClick={() => setSettings((s) => ({ ...s, defaultOpenMode: 'view' }))}
              className={`rounded border px-2 py-1.5 font-medium transition-colors ${
                settings.defaultOpenMode === 'view'
                  ? 'border-[#1E3A8A] bg-[#EFF6FF] text-[#1E3A8A] dark:border-[#93C5FD] dark:bg-[#1E293B] dark:text-[#93C5FD]'
                  : 'border-[#D6CEBE] bg-[#F7F4EE] text-[#57534E] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#A8A29E]'
              }`}
            >
              View Only
            </button>
          </div>
        </div>

        {/* Default Author for New Files */}
        <div>
          <label
            htmlFor="setting-default-author"
            className="block font-medium text-[#292524] dark:text-[#D6D3CD]"
          >
            Default Author (New Files)
          </label>
          <input
            id="setting-default-author"
            type="text"
            value={settings.defaultAuthor}
            onChange={(e) =>
              setSettings((s) => ({ ...s, defaultAuthor: e.target.value }))
            }
            className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
          />
        </div>

        {/* Reader Width */}
        <div>
          <label
            htmlFor="setting-reader-width"
            className="block font-medium text-[#292524] dark:text-[#D6D3CD]"
          >
            Reader Measure
          </label>
          <select
            id="setting-reader-width"
            value={settings.readerWidth}
            onChange={(e) =>
              setSettings((s) => ({
                ...s,
                readerWidth: e.target.value as DesktopSettings['readerWidth'],
              }))
            }
            className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF]"
          >
            <option value="standard">Standard (68ch)</option>
            <option value="wide">Wide (82ch)</option>
            <option value="full">Full Width</option>
          </select>
        </div>

        {/* Font Sizes */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label
              htmlFor="setting-editor-font"
              className="block font-medium text-[#292524] dark:text-[#D6D3CD]"
            >
              Editor Font
            </label>
            <select
              id="setting-editor-font"
              value={settings.editorFontPx}
              onChange={(e) =>
                setSettings((s) => ({ ...s, editorFontPx: Number(e.target.value) }))
              }
              className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF]"
            >
              <option value={12}>12 px</option>
              <option value={13}>13 px</option>
              <option value={14}>14 px</option>
              <option value={15}>15 px</option>
            </select>
          </div>
          <div>
            <label
              htmlFor="setting-reader-font"
              className="block font-medium text-[#292524] dark:text-[#D6D3CD]"
            >
              Reader Font
            </label>
            <select
              id="setting-reader-font"
              value={settings.readerFontPx}
              onChange={(e) =>
                setSettings((s) => ({ ...s, readerFontPx: Number(e.target.value) }))
              }
              className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF]"
            >
              <option value={15}>15 px</option>
              <option value={17}>17 px</option>
              <option value={19}>19 px</option>
            </select>
          </div>
        </div>

        {/* Checkboxes */}
        <label className="flex cursor-pointer items-center justify-between gap-2">
          <span className="font-medium text-[#292524] dark:text-[#D6D3CD]">
            Drop cap on first paragraph
          </span>
          <input
            type="checkbox"
            checked={settings.dropCap}
            onChange={(e) => setSettings((s) => ({ ...s, dropCap: e.target.checked }))}
            className="accent-[#1E3A8A]"
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between gap-2">
          <span className="font-medium text-[#292524] dark:text-[#D6D3CD]">
            Section outline in View Only
          </span>
          <input
            type="checkbox"
            checked={settings.showToc}
            onChange={(e) => setSettings((s) => ({ ...s, showToc: e.target.checked }))}
            className="accent-[#1E3A8A]"
          />
        </label>

        {/* Footer actions inside settings */}
        <div className="flex items-center justify-between border-t border-[#E7E2D8] pt-3 dark:border-[#2C2925]">
          <button
            type="button"
            onClick={onClearRecent}
            className="text-xs text-[#78716C] hover:text-[#9A3412] dark:hover:text-[#FCA5A5]"
          >
            Clear Recent Files
          </button>

          <button
            type="button"
            onClick={() => setSettings(DEFAULT_SETTINGS)}
            className="inline-flex items-center gap-1 text-xs text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </div>
    </div>
  );
});
