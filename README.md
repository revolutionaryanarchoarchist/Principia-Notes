# Principia Notes Desktop

**Principia Notes** is a high-performance Linux desktop and web workspace built with **Tauri v2**, **React 19**, **Vite**, **Tailwind CSS**, and **KaTeX** for authoring, reading, and printing local Markdown + LaTeX documents.

It focuses strictly on local files: a top bar for opening/creating/saving files, a collapsible **Files** sidebar, a toggleable **Editor / View Only** mode (`Ctrl+E`), and a **Settings** menu (`Ctrl+,`).

---

## Features

- **Top File Bar & Files Workspace**
  - Open one or multiple `.md`, `.markdown`, `.tex`, or `.txt` files (`Ctrl+O`), drag and drop files onto the window, or reopen items from **Recent Files**.
  - Create new documents (`Ctrl+N`) pre-populated with YAML frontmatter and equation scaffolding.
  - Save (`Ctrl+S`) or **Save As…** (`Ctrl+Shift+S`) directly to disk with unsaved indicators (`●`).
- **Off-Main-Thread Compilation & Chunked Rendering**
  - Compiles Markdown and LaTeX inside a dedicated Web Worker (`compiler.worker.ts`) with job coalescing and adaptive debouncing so typing and pasting large documents never blocks the UI thread.
  - Uses linear-time `O(N)` scanners for math, code blocks, footnotes, and theorem environments (avoiding regex backtracking crashes on large or unclosed inputs).
  - Caches KaTeX and sanitized HTML chunks with bounded LRU caches and renders memoized document blocks progressively using `content-visibility: auto`.
- **Toggleable Editor & View-Only Reader (`Ctrl+E`)**
  - Split-pane LaTeX/Markdown editor beside the live KaTeX preview.
  - Switch to **View Only** anytime to read documents in a distraction-free typeset layout with an optional section outline.
- **LaTeX-First Mathematical Typesetting (`KaTeX`)**
  - Supports `$...$`, `\(...\)`, `$$...$$`, `\[...\]`, `equation`, `align`, `gather`, automatic display equation numbering, `\label{...}` anchors, clickable `\eqref{...}` / `\ref{...}`, and one-click **Copy TeX**.
  - Includes theorem-like environments (`:::theorem`, `:::lemma`, `:::proposition`, `:::corollary`, `:::definition`, `:::remark`, `:::example`, `:::proof`), booktabs tables, and `[^1]` footnotes.
  - Preloaded macros: `\R`, `\C`, `\N`, `\Z`, `\Q`, `\F`, `\E`, `\P`, `\H`, `\L`, `\O`, `\Var`, `\Cov`, `\tr`, `\rank`, `\supp`, `\argmax`, `\argmin`, `\norm{x}`, `\abs{x}`, `\inner{x}{y}`, `\dd{x}`, `\pdv{f}{x}`, `\dv{y}{t}`.
- **GIF, Image & Video Support**
  - Paste (`Ctrl+V`), drag-and-drop, or attach **GIF**, **PNG**, **JPG**, **WebP**, **MP4**, and **WebM** files (up to 8 MB each). Pasted media is automatically written to `./media/` beside your `.md` file when saving in the desktop app.
- **Settings Menu (`Ctrl+,`)**
  - Switch between **Paper** (light) and **Dark** themes.
  - Choose whether opening a file launches in **Pop up Editor** or **View Only** mode by default.
  - Configure default author name for new files, reader width (`68ch`, `82ch`, or full width), editor/reader font sizes, drop caps, and section outline visibility.
- **Typeset Print / PDF Export**
  - Clean `@media print` stylesheet with zeroed browser headers/footers, consistent margins across pages, and page-break protection around equations, proofs, and figures.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+O` | Open files from disk |
| `Ctrl+N` | Create a new file |
| `Ctrl+S` | Save active file |
| `Ctrl+Shift+S` | Save As… |
| `Ctrl+E` | Toggle **Editor** / **View Only** |
| `Ctrl+,` | Open or close **Settings** |

---

## Repository Structure

```text
.
├── .github/
│   └── workflows/
│       └── release.yml           # GitHub Actions Linux release workflow (.AppImage & .deb)
├── src/
│   ├── components/
│   │   ├── FilesSidebar.tsx      # Memoized open-files & media sidebar
│   │   ├── MathContent.tsx       # Chunked math block renderer, Copy TeX & anchor scroll
│   │   └── SettingsMenu.tsx      # Memoized settings popover
│   ├── lib/
│   │   ├── compilerClient.ts     # Web Worker client with progressive frame hydration
│   │   ├── desktopFs.ts          # Tauri v2 + browser file dialogs, disk I/O & ./media resolver
│   │   └── latexMarkdown.ts      # Linear-time LaTeX/Markdown compiler, KaTeX & DOMPurify LRU
│   ├── workers/
│   │   └── compiler.worker.ts    # Off-main-thread compilation worker with job coalescing
│   ├── App.tsx                   # Top bar, workspace state, shortcuts & editor/reader layout
│   ├── index.css                 # Tailwind CSS, academic serif styles & @media print rules
│   └── main.tsx                  # React entry point
├── src-tauri/
│   ├── capabilities/
│   │   └── default.json          # Tauri v2 dialog & filesystem scope permissions
│   ├── icons/                    # Application icons
│   ├── src/
│   │   ├── lib.rs                # Initializes dialog & fs plugins
│   │   └── main.rs               # Binary entry point
│   ├── Cargo.toml                # Rust crate & Tauri v2 dependencies
│   └── tauri.conf.json           # Window, build, & AppImage/deb bundle configuration
├── index.html
├── LICENSE                       # GNU General Public License v2.0
├── package.json
├── tsconfig.json
└── vite.config.ts
```

---

## Build Instructions

### 1. Prerequisites

1. **Node.js 20.19+ or 22 LTS** and **npm**
2. **Rust & Cargo** (required only for native Tauri desktop builds; install via [rustup.rs](https://rustup.rs/)):
   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   source "$HOME/.cargo/env"
   ```
3. **Tauri v2 Linux system libraries** (for native desktop builds):

   **Debian / Ubuntu:**
   ```bash
   sudo apt update
   sudo apt install -y \
     libwebkit2gtk-4.1-dev \
     gstreamer1.0-plugins-base \
     gstreamer1.0-plugins-good \
     gstreamer1.0-plugins-bad \
     gstreamer1.0-libav \
     build-essential \
     curl \
     wget \
     file \
     libxdo-dev \
     libssl-dev \
     libayatana-appindicator3-dev \
     librsvg2-dev \
     patchelf
   ```

   **Fedora:**
   ```bash
   sudo dnf check-update
   sudo dnf install -y \
     webkit2gtk4.1-devel \
     gstreamer1 \
     gstreamer1-plugins-base \
     gstreamer1-plugins-good \
     gstreamer1-plugins-bad-free \
     openssl-devel \
     curl \
     wget \
     file \
     libappindicator-gtk3-devel \
     librsvg2-devel \
     libxdo-dev \
     @development-tools
   ```

   **Arch Linux:**
   ```bash
   sudo pacman -Syu --needed \
     webkit2gtk-4.1 \
     gstreamer \
     gst-plugins-base \
     gst-plugins-good \
     gst-plugins-bad \
     base-devel \
     curl \
     wget \
     file \
     openssl \
     appmenu-gtk-module \
     libappindicator-gtk3 \
     librsvg \
     xdotool
   ```

### 2. Install Dependencies

```bash
npm install
```

### 3. Run or Build the Web App

```bash
# Start Vite dev server on http://localhost:3000
npm run dev

# Typecheck and build static production assets into dist/
npm run lint
npm run build
```

### 4. Run or Build the Desktop App (Tauri v2)

```bash
# Launch native desktop app with live Vite dev server
npm run tauri:dev

# Build release Linux installers (.AppImage & .deb)
npm run tauri:build
```

Compiled binaries and Linux installers are written to:

- Binary: `src-tauri/target/release/principia-notes`
- `.AppImage`: `src-tauri/target/release/bundle/appimage/`
- `.deb`: `src-tauri/target/release/bundle/deb/`

---

## Releases Workflow

Automated Linux releases are configured in [`.github/workflows/release.yml`](./.github/workflows/release.yml).

- **Tag-based release:** Push a semantic version tag matching `v*` (for example `v0.1.0`):
  ```bash
  git tag v0.1.0
  git push origin v0.1.0
  ```
- **Manual release:** Trigger **Release Desktop Installers** from the GitHub **Actions** tab (`workflow_dispatch`).

The workflow verifies TypeScript (`npm run lint`) and the Vite build (`npm run build`), then uses `tauri-apps/tauri-action` on `ubuntu-22.04` to compile and upload `.AppImage` and `.deb` bundles to a draft GitHub Release.

---

## Encrypted Sync & Collaboration (Cloudflare Worker)

Principia Notes supports zero-knowledge real-time collaboration using your own Cloudflare Worker (`cloudflare-worker/`):

1. Deploy the included Worker (compatible with Cloudflare's free tier SQLite-backed Durable Objects):
   ```bash
   cd cloudflare-worker
   npx wrangler deploy
   ```
2. In Principia Notes, click **Share & Sync**, paste your deployed `https://...workers.dev` URL, and click **Encrypt & Create Share Link**.
3. The document is encrypted in your browser/app with **AES-256-GCM** using a random 256-bit key stored strictly inside the link's `#collab=...` URL fragment. The Worker only stores and relays encrypted ciphertext.
4. Anyone opening that link (or pasting it via **Open Shared Link…**) decrypts the document locally and edits live in real time over WebSockets.

---

## License

This project is licensed under the **GNU General Public License v2.0** (`GPL-2.0`). See [`LICENSE`](./LICENSE) for the full license text.
