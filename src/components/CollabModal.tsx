import {
  Check,
  Copy,
  Globe,
  Link2,
  Lock,
  Radio,
  RefreshCw,
  Share2,
  ShieldCheck,
  Unplug,
  Users,
  X,
} from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import {
  CollabConnectionStatus,
  CollabDiagnosticEntry,
  CollabPeerInfo,
  getCollabDiagnostics,
  testWorkerHealth,
} from '../lib/collabClient';
import { extractCollabToken, isLocalWebOrigin, normalizeWorkerUrl } from '../lib/collabCrypto';

export interface ActiveCollabView {
  docId: string;
  docName: string;
  workerUrl: string;
  roomId: string;
  shareUrl: string;
  status: CollabConnectionStatus;
  peerCount: number;
  peers: CollabPeerInfo[];
}

interface CollabModalProps {
  open: boolean;
  initialTab?: 'share' | 'join';
  hasActiveDoc: boolean;
  activeDocName?: string;
  activeCollab: ActiveCollabView | null;
  workerUrl: string;
  setWorkerUrl: (url: string) => void;
  displayName: string;
  setDisplayName: (name: string) => void;
  webShareOrigin: string;
  setWebShareOrigin: (origin: string) => void;
  onStartSharing: () => Promise<void>;
  onStopSharing: () => void;
  onJoinLink: (rawLink: string) => Promise<void>;
  onClose: () => void;
}

export const CollabModal = memo(function CollabModal({
  open,
  initialTab,
  hasActiveDoc,
  activeDocName,
  activeCollab,
  workerUrl,
  setWorkerUrl,
  displayName,
  setDisplayName,
  webShareOrigin,
  setWebShareOrigin,
  onStartSharing,
  onStopSharing,
  onJoinLink,
  onClose,
}: CollabModalProps) {
  const [tab, setTab] = useState<'share' | 'join'>(
    initialTab || (hasActiveDoc ? 'share' : 'join')
  );
  const [joinInput, setJoinInput] = useState('');
  const [busyAction, setBusyAction] = useState<'share' | 'join' | 'test' | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [errorTrace, setErrorTrace] = useState<CollabDiagnosticEntry[]>([]);
  const [copiedError, setCopiedError] = useState(false);
  const [testSuccess, setTestSuccess] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [showDeployHelp, setShowDeployHelp] = useState(false);

  useEffect(() => {
    if (!open) return;
    setModalError(null);
    setTestSuccess(null);
    if (initialTab) {
      setTab(initialTab);
    } else {
      setTab(hasActiveDoc ? 'share' : 'join');
    }
  }, [open, initialTab, hasActiveDoc]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const isDesktopProtocol =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'tauri:' ||
      window.location.hostname === 'tauri.localhost' ||
      window.location.protocol === 'file:');

  const handleTestWorker = async () => {
    setModalError(null);
    setErrorTrace([]);
    setTestSuccess(null);
    setBusyAction('test');
    try {
      const normalized = normalizeWorkerUrl(workerUrl);
      const health = await testWorkerHealth(normalized);
      setWorkerUrl(normalized);
      const versionNote = health.workerVersion ? ` · v${health.workerVersion}` : ' · older Worker script';
      setTestSuccess(
        health.storage === 'durable-object'
          ? `Connected to Cloudflare Worker (Durable Object + live WebSockets ready${versionNote}).`
          : health.storage === 'kv'
            ? `Connected to Cloudflare Worker (Workers KV sync mode ready${versionNote}).`
            : `Connected to Cloudflare Worker (E2EE relay ready${versionNote}).`
      );
    } catch (err) {
      setErrorTrace(getCollabDiagnostics().slice(-5));
      setModalError(err instanceof Error ? err.message : 'Unable to reach Cloudflare Worker.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleShareClick = async () => {
    setModalError(null);
    setErrorTrace([]);
    setTestSuccess(null);
    setBusyAction('share');
    try {
      await onStartSharing();
    } catch (err) {
      setErrorTrace(getCollabDiagnostics().slice(-5));
      setModalError(err instanceof Error ? err.message : 'Failed to start encrypted sync.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleJoinClick = async () => {
    setModalError(null);
    setErrorTrace([]);
    setTestSuccess(null);
    setBusyAction('join');
    try {
      await onJoinLink(joinInput);
      setJoinInput('');
      onClose();
    } catch (err) {
      setErrorTrace(getCollabDiagnostics().slice(-5));
      setModalError(err instanceof Error ? err.message : 'Unable to open shared link.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyError = async () => {
    if (!modalError) return;
    const lines = [
      `Error: ${modalError}`,
      ...errorTrace.map((e) => `[${e.at}] ${e.action} ${e.method} ${e.endpoint} -> ${e.outcome}`),
    ];
    try {
      await navigator.clipboard?.writeText(lines.join('\n'));
      setCopiedError(true);
      window.setTimeout(() => setCopiedError(false), 1800);
    } catch {
      // ignore clipboard denial
    }
  };

  const handleCopyShareLink = async () => {
    if (!activeCollab?.shareUrl) return;
    try {
      await navigator.clipboard?.writeText(activeCollab.shareUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setModalError('Clipboard permission denied. Select and copy the link manually.');
    }
  };

  const handleCopyInviteToken = async () => {
    if (!activeCollab?.shareUrl) return;
    const token = extractCollabToken(activeCollab.shareUrl);
    try {
      await navigator.clipboard?.writeText(token);
      setCopiedToken(true);
      window.setTimeout(() => setCopiedToken(false), 1800);
    } catch {
      setModalError('Clipboard permission denied. Select and copy the invite code manually.');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Encrypted Collaboration & Sync"
      className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-5 shadow-xl dark:border-[#36322C] dark:bg-[#181613]">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E7E2D8] pb-3.5 dark:border-[#2C2925]">
          <div>
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-[#1E3A8A] dark:text-[#93C5FD]" aria-hidden="true" />
              <h2 className="font-latex-serif text-lg font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
                Encrypted Sync & Collaboration
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#57534E] dark:text-[#A8A29E]">
              End-to-end encrypted (AES-256-GCM) via your Cloudflare Worker. The decryption key stays inside the shared link fragment.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close collaboration dialog"
            className="rounded p-1 text-[#78716C] hover:bg-[#EFEAE0] hover:text-[#1C1917] dark:hover:bg-[#26231F] dark:hover:text-[#F5F2EB]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Identity + Mode Tabs */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded border border-[#D6CEBE] bg-[#EAE4D8] p-0.5 dark:border-[#36322C] dark:bg-[#12110F]">
            <button
              type="button"
              onClick={() => {
                setModalError(null);
                setTab('share');
              }}
              className={`inline-flex items-center gap-1.5 rounded-xs px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === 'share'
                  ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs dark:bg-[#2C2924] dark:text-[#F5F2EB]'
                  : 'text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]'
              }`}
            >
              <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Share Current File</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setModalError(null);
                setTab('join');
              }}
              className={`inline-flex items-center gap-1.5 rounded-xs px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === 'join'
                  ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs dark:bg-[#2C2924] dark:text-[#F5F2EB]'
                  : 'text-[#57534E] hover:text-[#1C1917] dark:text-[#A8A29E] dark:hover:text-[#F5F2EB]'
              }`}
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Open Shared Link</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <label
              htmlFor="collab-display-name"
              className="text-[11px] font-medium text-[#57534E] dark:text-[#A8A29E]"
            >
              Your name:
            </label>
            <input
              id="collab-display-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Collaborator"
              className="w-32 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
            />
          </div>
        </div>

        {/* Share Tab */}
        {tab === 'share' && (
          <div className="mt-4 space-y-4">
            {/* Worker URL Input */}
            <div className="rounded border border-[#E2DCCF] bg-[#F7F4EE] p-3.5 dark:border-[#2E2A24] dark:bg-[#141311]">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="collab-worker-url"
                  className="text-xs font-semibold text-[#1C1917] dark:text-[#F5F2EB]"
                >
                  Cloudflare Worker URL
                </label>
                <button
                  type="button"
                  onClick={() => setShowDeployHelp((v) => !v)}
                  className="text-[11px] font-medium text-[#1E3A8A] hover:underline dark:text-[#93C5FD]"
                >
                  {showDeployHelp ? 'Hide deploy steps' : 'How to deploy Worker?'}
                </button>
              </div>

              <div className="mt-1.5 flex gap-2">
                <input
                  id="collab-worker-url"
                  type="url"
                  value={workerUrl}
                  onChange={(e) => {
                    setWorkerUrl(e.target.value);
                    setTestSuccess(null);
                  }}
                  placeholder="https://principia-collab-worker.yourname.workers.dev"
                  className="font-latex-mono min-w-0 flex-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
                />
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleTestWorker()}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#EFEAE0] disabled:opacity-50 dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF] dark:hover:bg-[#26231F]"
                >
                  {busyAction === 'test' ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>Test</span>
                </button>
              </div>

              <div className="mt-2.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="collab-web-origin"
                    className="block text-[11px] font-medium text-[#57534E] dark:text-[#A8A29E]"
                  >
                    Public Web App URL (for browser-clickable links):
                  </label>
                  {workerUrl && webShareOrigin !== workerUrl && (
                    <button
                      type="button"
                      onClick={() => setWebShareOrigin(workerUrl)}
                      className="text-[10px] font-medium text-[#1E3A8A] hover:underline dark:text-[#93C5FD]"
                    >
                      Use Worker URL
                    </button>
                  )}
                </div>
                <input
                  id="collab-web-origin"
                  type="url"
                  value={webShareOrigin}
                  onChange={(e) => setWebShareOrigin(e.target.value)}
                  placeholder="https://your-principia.pages.dev (or your Cloudflare Worker URL)"
                  className="font-latex-mono mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1 text-[11px] text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF]"
                />
              </div>

              {showDeployHelp && (
                <div className="mt-3 rounded border border-[#D6CEBE] bg-[#FBF9F5] p-2.5 text-[11px] leading-relaxed text-[#44403C] dark:border-[#322E28] dark:bg-[#1B1916] dark:text-[#C7C1B6]">
                  <p className="font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
                    Deploy the included zero-knowledge Worker (free tier compatible):
                  </p>
                  <pre className="font-latex-mono mt-1.5 overflow-x-auto rounded bg-[#EFEAE0] p-2 text-[11px] text-[#1C1917] dark:bg-[#11100E] dark:text-[#E7E3DC]">
                    {`cd cloudflare-worker\nnpx wrangler deploy`}
                  </pre>
                  <p className="mt-1.5">
                    Copy the printed <code className="font-latex-mono">https://...workers.dev</code>{' '}
                    URL above. Only AES-256-GCM ciphertext ever leaves your device.
                  </p>
                </div>
              )}
            </div>

            {/* Active Document Share Status or Start Sharing */}
            {!hasActiveDoc ? (
              <p className="rounded border border-[#E2DCCF] bg-[#F7F4EE] px-3.5 py-3 text-xs text-[#57534E] dark:border-[#2E2A24] dark:bg-[#141311] dark:text-[#A8A29E]">
                Open or create a document first to generate an encrypted share link, or switch to{' '}
                <strong>Open Shared Link</strong> to join a collaborator’s file.
              </p>
            ) : activeCollab ? (
              <div className="space-y-3.5 rounded border border-[#1E3A8A]/30 bg-[#EFF6FF]/60 p-3.5 dark:border-[#93C5FD]/30 dark:bg-[#172030]/60">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Radio
                      className={`h-4 w-4 ${
                        activeCollab.status === 'connected'
                          ? 'text-[#15803D] dark:text-[#4ADE80]'
                          : 'text-[#B45309] dark:text-[#FBBF24]'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
                      {activeCollab.status === 'connected'
                        ? 'Live Encrypted Sync Active'
                        : activeCollab.status === 'reconnecting'
                          ? 'Reconnecting to Worker…'
                          : 'Connecting…'}
                    </span>
                  </div>

                  <span className="inline-flex items-center gap-1 rounded bg-[#FBF9F5] px-2 py-0.5 text-[11px] font-medium text-[#292524] dark:bg-[#141311] dark:text-[#EAE6DF]">
                    <Users className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {activeCollab.peerCount}{' '}
                      {activeCollab.peerCount === 1 ? 'person' : 'people'} in room
                    </span>
                  </span>
                </div>

                {/* 1. Browser Share Link */}
                <div className="rounded border border-[#D6CEBE]/80 bg-[#FBF9F5] p-2.5 dark:border-[#36322C] dark:bg-[#141311]">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="collab-share-link-out"
                      className="block text-[11px] font-semibold text-[#1C1917] dark:text-[#F5F2EB]"
                    >
                      1. Web Browser Link (for Chrome / Safari / Firefox)
                    </label>
                    <span className="text-[10px] text-[#78716C] dark:text-[#A8A29E]">
                      Clickable by anyone with a web browser
                    </span>
                  </div>
                  <div className="mt-1.5 flex gap-2">
                    <input
                      id="collab-share-link-out"
                      type="text"
                      readOnly
                      value={activeCollab.shareUrl}
                      onFocus={(e) => e.currentTarget.select()}
                      className="font-latex-mono min-w-0 flex-1 rounded border border-[#D6CEBE] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] text-[#1C1917] focus:outline-none dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF]"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyShareLink()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded bg-[#1E3A8A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF] dark:bg-[#93C5FD] dark:text-[#141311] dark:hover:bg-[#BFDBFE]"
                    >
                      {copiedLink ? (
                        <>
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy Web Link</span>
                        </>
                      )}
                    </button>
                  </div>

                  {isLocalWebOrigin(activeCollab.shareUrl) && (
                    <div className="mt-2 rounded border border-[#B45309]/30 bg-[#FFFBEB] p-2 text-[11px] text-[#92400E] dark:border-[#FBBF24]/30 dark:bg-[#2A2010] dark:text-[#FDE68A]">
                      <p className="font-semibold">⚠️ Notice: This link uses localhost:3000</p>
                      <p className="mt-0.5 text-[10px] leading-relaxed">
                        <code className="font-latex-mono font-bold">http://localhost:3000</code> only opens on this computer.
                        To send a clickable link to outside collaborators, enter your public web app URL above (e.g. Cloudflare Pages or your Worker URL), or give them the <strong>Invite Code</strong> below.
                      </p>
                    </div>
                  )}
                </div>

                {/* 2. Portable Invite Code */}
                <div className="rounded border border-[#D6CEBE]/80 bg-[#FBF9F5] p-2.5 dark:border-[#36322C] dark:bg-[#141311]">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="collab-token-out"
                      className="block text-[11px] font-semibold text-[#1C1917] dark:text-[#F5F2EB]"
                    >
                      2. Invite Code (for Principia Notes Desktop or Web App)
                    </label>
                    <span className="text-[10px] text-[#78716C] dark:text-[#A8A29E]">
                      Works across all devices
                    </span>
                  </div>
                  <div className="mt-1.5 flex gap-2">
                    <input
                      id="collab-token-out"
                      type="text"
                      readOnly
                      value={extractCollabToken(activeCollab.shareUrl)}
                      onFocus={(e) => e.currentTarget.select()}
                      className="font-latex-mono min-w-0 flex-1 rounded border border-[#D6CEBE] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] text-[#1C1917] focus:outline-none dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF]"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyInviteToken()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#1E3A8A] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1E3A8A] hover:bg-[#EFF6FF] dark:border-[#93C5FD] dark:bg-[#1B1916] dark:text-[#93C5FD] dark:hover:bg-[#172030]"
                    >
                      {copiedToken ? (
                        <>
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copied Code</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy Invite Code</span>
                        </>
                      )}
                    </button>
                  </div>
                  <p className="mt-1 text-[10px] text-[#57534E] dark:text-[#A8A29E]">
                    Your collaborator opens Principia Notes &rarr; <strong>Collab</strong> &rarr; <strong>Open Shared Link</strong> &rarr; pastes this code to sync directly with your Cloudflare Worker.
                  </p>
                </div>

                {/* Connected Collaborators */}
                {activeCollab.peers.length > 0 && (
                  <div className="border-t border-[#D6CEBE]/70 pt-2.5 dark:border-[#2E3A4D]">
                    <p className="text-[11px] font-medium text-[#44403C] dark:text-[#C7C1B6]">
                      Active collaborators:
                    </p>
                    <ul className="mt-1.5 flex flex-wrap gap-1.5">
                      {activeCollab.peers.map((peer) => (
                        <li
                          key={peer.clientId}
                          className="inline-flex items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 text-[11px] text-[#1C1917] dark:border-[#36322C] dark:bg-[#141311] dark:text-[#EAE6DF]"
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: peer.color }}
                            aria-hidden="true"
                          />
                          <span>{peer.name}</span>
                          {typeof peer.line === 'number' && (
                            <span className="font-latex-mono text-[10px] text-[#78716C]">
                              L{peer.line}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="flex items-center justify-between pt-1">
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#57534E] dark:text-[#A8A29E]">
                    <ShieldCheck className="h-3.5 w-3.5 text-[#15803D] dark:text-[#4ADE80]" aria-hidden="true" />
                    <span>Zero-knowledge AES-256-GCM</span>
                  </span>

                  <button
                    type="button"
                    onClick={onStopSharing}
                    className="inline-flex items-center gap-1.5 rounded border border-[#9A3412]/40 bg-[#FBF9F5] px-2.5 py-1 text-xs font-medium text-[#9A3412] hover:bg-[#FEF2F2] dark:border-[#F87171]/40 dark:bg-[#141311] dark:text-[#FCA5A5] dark:hover:bg-[#2A1515]"
                  >
                    <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Disconnect</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-[#E2DCCF] bg-[#F7F4EE] p-3.5 dark:border-[#2E2A24] dark:bg-[#141311]">
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-[#1C1917] dark:text-[#F5F2EB]">
                    Ready to share: {activeDocName}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#57534E] dark:text-[#A8A29E]">
                    Generates a random 256-bit key locally and encrypts before uploading.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleShareClick()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded bg-[#1E3A8A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50 dark:bg-[#93C5FD] dark:text-[#141311] dark:hover:bg-[#BFDBFE]"
                >
                  {busyAction === 'share' ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>Encrypt & Create Share Link</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Join Tab */}
        {tab === 'join' && (
          <div className="mt-4 space-y-3 rounded border border-[#E2DCCF] bg-[#F7F4EE] p-4 dark:border-[#2E2A24] dark:bg-[#141311]">
            <label
              htmlFor="collab-join-link-in"
              className="block text-xs font-semibold text-[#1C1917] dark:text-[#F5F2EB]"
            >
              Paste Encrypted Collaboration Link
            </label>
            <p className="text-[11px] text-[#57534E] dark:text-[#A8A29E]">
              Paste any shared browser link (<code className="font-latex-mono">https://…/#collab=…</code>), local link (<code className="font-latex-mono">http://localhost:3000/#collab=…</code>), or invite code (<code className="font-latex-mono">#collab=…</code>). Principia Notes extracts the decryption key and room ID, connects directly to the Cloudflare Worker, and enables live two-way sync.
            </p>
            <textarea
              id="collab-join-link-in"
              rows={3}
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="https://.../#collab=... or principia://collab#collab=..."
              className="font-latex-mono w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] p-2.5 text-xs text-[#1C1917] focus:border-[#1E3A8A] focus:outline-none dark:border-[#36322C] dark:bg-[#1B1916] dark:text-[#EAE6DF] dark:focus:border-[#93C5FD]"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={busyAction !== null || !joinInput.trim()}
                onClick={() => void handleJoinClick()}
                className="inline-flex items-center gap-1.5 rounded bg-[#1E3A8A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50 dark:bg-[#93C5FD] dark:text-[#141311] dark:hover:bg-[#BFDBFE]"
              >
                {busyAction === 'join' ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>Decrypt & Open Document</span>
              </button>
            </div>
          </div>
        )}

        {/* Feedback Banners */}
        {testSuccess && (
          <p
            role="status"
            className="mt-3 rounded border border-[#14532D]/30 bg-[#F0FDF4] px-3 py-2 text-xs text-[#14532D] dark:border-[#4ADE80]/30 dark:bg-[#13261A] dark:text-[#86EFAC]"
          >
            {testSuccess}
          </p>
        )}

        {modalError && (
          <div
            role="alert"
            className="mt-3 rounded border border-[#9A3412]/35 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#9A3412] dark:border-[#F87171]/35 dark:bg-[#2A1515] dark:text-[#FCA5A5]"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="break-words">{modalError}</p>
              <button
                type="button"
                onClick={() => void handleCopyError()}
                className="shrink-0 rounded border border-[#9A3412]/30 px-2 py-0.5 text-[10px] font-medium hover:bg-[#9A3412]/10 dark:border-[#FCA5A5]/30 dark:hover:bg-[#FCA5A5]/10"
              >
                {copiedError ? 'Copied' : 'Copy error'}
              </button>
            </div>
            {errorTrace.length > 0 && (
              <ul className="font-latex-mono mt-2 space-y-0.5 border-t border-[#9A3412]/20 pt-1.5 text-[10px] opacity-90 dark:border-[#FCA5A5]/20">
                {errorTrace.map((entry, idx) => (
                  <li key={`${entry.at}-${idx}`} className="break-all">
                    [{entry.at}] {entry.action} {entry.method} → {entry.outcome}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
