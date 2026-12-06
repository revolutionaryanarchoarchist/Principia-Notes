import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import {
  decryptJsonEnvelope,
  EncryptedEnvelope,
  encryptJsonEnvelope,
  importCollabKey,
  normalizeWorkerUrl,
  toWorkerWebSocketUrl,
} from './collabCrypto';
import { isDesktopTauri } from './desktopFs';

export type CollabConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface DecryptedDocPayload {
  type: 'doc';
  name: string;
  content: string;
  updatedAt: number;
}

export interface DecryptedPresencePayload {
  type: 'presence';
  name: string;
  color: string;
  line?: number;
}

export interface CollabPeerInfo {
  clientId: string;
  name: string;
  color: string;
  line?: number;
  lastSeen: number;
}

export interface InitialRoomSnapshot {
  name: string;
  content: string;
  version: number;
  updatedAt: number;
}

const PEER_COLORS = [
  '#1E3A8A',
  '#0F766E',
  '#9A3412',
  '#6D28D9',
  '#B45309',
  '#0369A1',
  '#BE123C',
];

function createClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `peer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function pickPeerColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PEER_COLORS[hash % PEER_COLORS.length];
}

export interface WorkerHealthInfo {
  storage: 'durable-object' | 'kv' | 'unconfigured' | 'unknown';
  workerVersion?: number;
}

export interface CollabDiagnosticEntry {
  at: string;
  action: 'TEST' | 'UPLOAD' | 'FETCH';
  method: string;
  endpoint: string;
  outcome: string;
}

const MAX_DIAG_ENTRIES = 12;
const collabDiagLog: CollabDiagnosticEntry[] = [];

function recordCollabDiag(
  action: CollabDiagnosticEntry['action'],
  method: string,
  endpoint: string,
  outcome: string
) {
  const at = new Date().toISOString().slice(11, 19);
  collabDiagLog.push({ at, action, method, endpoint, outcome });
  if (collabDiagLog.length > MAX_DIAG_ENTRIES) {
    collabDiagLog.splice(0, collabDiagLog.length - MAX_DIAG_ENTRIES);
  }
}

export function getCollabDiagnostics(): CollabDiagnosticEntry[] {
  return [...collabDiagLog];
}

function extractHeaderValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) || undefined;
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === target);
    return found?.[1];
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

async function collabFetch(
  endpoint: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs = 15_000, ...requestInit } = init;
  if (isDesktopTauri()) {
    const method = (requestInit.method || 'GET').toUpperCase();
    const contentType = extractHeaderValue(requestInit.headers, 'Content-Type');
    const bodyStr = typeof requestInit.body === 'string' ? requestInit.body : undefined;

    try {
      const res = await invoke<{ status: number; body: string }>('collab_http_request', {
        req: {
          url: endpoint,
          method,
          contentType,
          body: bodyStr,
          timeoutMs,
        },
      });
      const isNullBodyStatus = res.status === 204 || res.status === 205 || res.status === 304;
      return new Response(isNullBodyStatus ? null : res.body, {
        status: res.status,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/command\s+collab_http_request\s+not\s+found/i.test(msg)) {
        throw new Error(msg);
      }
    }

    try {
      return await tauriFetch(endpoint, {
        ...requestInit,
        connectTimeout: timeoutMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/plugin.*http.*not\s+found|command.*http.*not\s+found/i.test(msg)) {
        return fetch(endpoint, requestInit);
      }
      throw err;
    }
  }
  return fetch(endpoint, requestInit);
}

async function readWorkerError(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    if (typeof data?.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // ignore non-JSON body
  }
  return `${fallback} (HTTP ${res.status}).`;
}

function formatFetchFailure(err: unknown, actionLabel: string, endpointUrl: string): string {
  if (err instanceof DOMException && err.name === 'AbortError') {
    return `${actionLabel} timed out reaching ${endpointUrl}. Check that the Worker is running and reachable.`;
  }
  const errName = err instanceof Error ? err.name : 'Error';
  const detail = err instanceof Error ? err.message : String(err);
  const modeTag = isDesktopTauri() ? 'desktop-http' : 'web-fetch';
  return `${actionLabel} failed reaching ${endpointUrl} [${modeTag}] (${errName}: ${detail}). Verify the Worker URL, CORS/network access, and that cloudflare-worker/index.js is deployed with COLLAB_ROOMS or COLLAB_KV.`;
}

export async function testWorkerHealth(workerUrl: string): Promise<WorkerHealthInfo> {
  const base = normalizeWorkerUrl(workerUrl);
  const endpoint = `${base}/health`;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    let res: Response;
    try {
      res = await collabFetch(endpoint, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        signal: controller.signal,
        timeoutMs: 8000,
      });
    } catch (err) {
      const msg = formatFetchFailure(err, 'Health check', endpoint);
      recordCollabDiag('TEST', 'GET', endpoint, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      throw new Error(msg);
    }

    if (!res.ok) {
      const errMsg = await readWorkerError(res, `Worker health check returned HTTP ${res.status}`);
      recordCollabDiag('TEST', 'GET', endpoint, `HTTP ${res.status}: ${errMsg}`);
      throw new Error(errMsg);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      service?: string;
      workerVersion?: number;
      storage?: string;
    };
    if (!data?.ok) {
      recordCollabDiag('TEST', 'GET', endpoint, 'Invalid JSON (ok !== true)');
      throw new Error('Unexpected response from Cloudflare Worker.');
    }
    if (data.storage === 'unconfigured') {
      recordCollabDiag('TEST', 'GET', endpoint, 'HTTP 200 (storage: unconfigured)');
      throw new Error(
        'Worker is reachable, but has no storage binding yet. Bind COLLAB_ROOMS (via wrangler deploy) or bind a KV Namespace named COLLAB_KV in Cloudflare Dashboard.'
      );
    }
    const storage =
      data.storage === 'durable-object' || data.storage === 'kv'
        ? data.storage
        : 'unknown';
    recordCollabDiag(
      'TEST',
      'GET',
      endpoint,
      `HTTP ${res.status} OK (storage=${storage}, v=${data.workerVersion ?? 1})`
    );
    return {
      storage,
      workerVersion: typeof data.workerVersion === 'number' ? data.workerVersion : undefined,
    };
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function fetchEncryptedSnapshot(opts: {
  workerUrl: string;
  roomId: string;
  keyB64: string;
}): Promise<InitialRoomSnapshot> {
  const base = normalizeWorkerUrl(opts.workerUrl);
  const endpoint = `${base}/room/${encodeURIComponent(opts.roomId)}`;
  const key = await importCollabKey(opts.keyB64);

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  let res: Response;
  try {
    res = await collabFetch(endpoint, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-store',
      signal: controller.signal,
      timeoutMs: 15_000,
    });
  } catch (err) {
    recordCollabDiag('FETCH', 'GET', endpoint, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    throw new Error(formatFetchFailure(err, 'Room fetch', endpoint));
  } finally {
    window.clearTimeout(timeout);
  }

  if (res.status === 404) {
    recordCollabDiag('FETCH', 'GET', endpoint, 'HTTP 404 (not found)');
    throw new Error('Shared document not found on this Worker (or expired).');
  }
  if (!res.ok) {
    const errMsg = await readWorkerError(res, 'Failed to fetch encrypted document');
    recordCollabDiag('FETCH', 'GET', endpoint, `HTTP ${res.status}: ${errMsg}`);
    throw new Error(errMsg);
  }

  recordCollabDiag('FETCH', 'GET', endpoint, `HTTP ${res.status} OK`);

  const data = (await res.json()) as {
    version?: number;
    doc?: (EncryptedEnvelope & { version?: number; updatedAt?: number }) | null;
  };

  if (!data?.doc?.iv || !data?.doc?.ciphertext) {
    throw new Error('Shared room does not contain an encrypted document yet.');
  }

  let decrypted: DecryptedDocPayload;
  try {
    decrypted = await decryptJsonEnvelope<DecryptedDocPayload>(key, opts.roomId, {
      iv: data.doc.iv,
      ciphertext: data.doc.ciphertext,
    });
  } catch {
    throw new Error('Decryption failed. Check that the full link (including key) was pasted.');
  }

  if (decrypted?.type !== 'doc' || typeof decrypted.content !== 'string') {
    throw new Error('Decrypted payload is not a valid Principia document.');
  }

  return {
    name: typeof decrypted.name === 'string' && decrypted.name ? decrypted.name : 'shared.md',
    content: decrypted.content,
    version: typeof data.version === 'number' ? data.version : data.doc.version || 1,
    updatedAt: typeof data.doc.updatedAt === 'number' ? data.doc.updatedAt : Date.now(),
  };
}

export async function uploadEncryptedSnapshot(opts: {
  workerUrl: string;
  roomId: string;
  keyB64: string;
  senderId: string;
  name: string;
  content: string;
}): Promise<{ version: number; updatedAt: number }> {
  const base = normalizeWorkerUrl(opts.workerUrl);
  const endpoint = `${base}/room/${encodeURIComponent(opts.roomId)}`;
  const key = await importCollabKey(opts.keyB64);
  const envelope = await encryptJsonEnvelope<DecryptedDocPayload>(key, opts.roomId, {
    type: 'doc',
    name: opts.name,
    content: opts.content,
    updatedAt: Date.now(),
  });

  const payloadJson = JSON.stringify({
    senderId: opts.senderId,
    iv: envelope.iv,
    ciphertext: envelope.ciphertext,
  });

  const sendUpload = async (method: 'POST' | 'PUT', contentType: string): Promise<Response> => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    try {
      return await collabFetch(endpoint, {
        method,
        mode: 'cors',
        cache: 'no-store',
        headers: { 'Content-Type': contentType },
        body: payloadJson,
        signal: controller.signal,
        timeoutMs: 15_000,
      });
    } finally {
      window.clearTimeout(timeout);
    }
  };

  let methodUsed: 'POST' | 'PUT' = 'POST';
  let res: Response;
  try {
    // Use POST with text/plain first (CORS simple request — avoids preflight & WAF PUT blocks).
    // Automatically fall back to PUT if targeting an older deployed Worker that only handles PUT.
    res = await sendUpload('POST', 'text/plain;charset=UTF-8');
    if (res.status === 405) {
      recordCollabDiag('UPLOAD', 'POST', endpoint, 'HTTP 405 (retrying PUT)');
      methodUsed = 'PUT';
      res = await sendUpload('PUT', 'application/json');
    }
  } catch (err) {
    recordCollabDiag(
      'UPLOAD',
      methodUsed,
      endpoint,
      err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    );
    throw new Error(formatFetchFailure(err, 'Encrypted upload', endpoint));
  }

  if (!res.ok) {
    const errMsg = await readWorkerError(res, 'Failed to upload encrypted snapshot');
    recordCollabDiag('UPLOAD', methodUsed, endpoint, `HTTP ${res.status}: ${errMsg}`);
    throw new Error(errMsg);
  }

  recordCollabDiag('UPLOAD', methodUsed, endpoint, `HTTP ${res.status} OK`);

  const data = (await res.json()) as { version?: number; updatedAt?: number };
  return {
    version: typeof data.version === 'number' ? data.version : 1,
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : Date.now(),
  };
}

interface DiffSpan {
  start: number;
  endOld: number;
  insert: string;
}

function computeSingleEditSpan(oldText: string, newText: string): DiffSpan {
  const minLen = Math.min(oldText.length, newText.length);
  let start = 0;
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start++;
  }

  let endOld = oldText.length;
  let endNew = newText.length;
  while (
    endOld > start &&
    endNew > start &&
    oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)
  ) {
    endOld--;
    endNew--;
  }

  return {
    start,
    endOld,
    insert: newText.slice(start, endNew),
  };
}

/**
 * Deterministic 3-way merge for concurrent edits on non-overlapping regions,
 * plus cursor offset preservation so remote edits above the caret don't jump the cursor.
 */
export function mergeConcurrentText(
  baseText: string,
  localText: string,
  remoteText: string,
  cursorStart: number,
  cursorEnd: number
): { text: string; cursorStart: number; cursorEnd: number } {
  if (localText === remoteText) {
    return { text: remoteText, cursorStart, cursorEnd };
  }

  const remoteSpan = computeSingleEditSpan(baseText, remoteText);
  const remoteDelta = remoteSpan.insert.length - (remoteSpan.endOld - remoteSpan.start);

  const adjustCursor = (pos: number): number => {
    if (pos <= remoteSpan.start) return pos;
    if (pos >= remoteSpan.endOld) return Math.max(0, pos + remoteDelta);
    return remoteSpan.start + remoteSpan.insert.length;
  };

  // No unsent local edits relative to base: take remote directly and keep caret steady
  if (localText === baseText) {
    const nextStart = Math.min(remoteText.length, adjustCursor(cursorStart));
    const nextEnd = Math.min(remoteText.length, adjustCursor(cursorEnd));
    return { text: remoteText, cursorStart: nextStart, cursorEnd: nextEnd };
  }

  const localSpan = computeSingleEditSpan(baseText, localText);

  // Non-overlapping concurrent edits: apply both cleanly
  if (remoteSpan.endOld <= localSpan.start) {
    // Remote edit is strictly before local edit
    const exactMerged =
      baseText.slice(0, remoteSpan.start) +
      remoteSpan.insert +
      baseText.slice(remoteSpan.endOld, localSpan.start) +
      localSpan.insert +
      baseText.slice(localSpan.endOld);

    return {
      text: exactMerged,
      cursorStart: Math.min(exactMerged.length, adjustCursor(cursorStart)),
      cursorEnd: Math.min(exactMerged.length, adjustCursor(cursorEnd)),
    };
  }

  if (localSpan.endOld <= remoteSpan.start) {
    // Local edit is strictly before remote edit
    const exactMerged =
      baseText.slice(0, localSpan.start) +
      localSpan.insert +
      baseText.slice(localSpan.endOld, remoteSpan.start) +
      remoteSpan.insert +
      baseText.slice(remoteSpan.endOld);

    return {
      text: exactMerged,
      cursorStart: Math.min(exactMerged.length, cursorStart),
      cursorEnd: Math.min(exactMerged.length, cursorEnd),
    };
  }

  // Overlapping edits on the exact same line/characters: server-ordered remote state wins
  const clampedStart = Math.min(remoteText.length, adjustCursor(cursorStart));
  const clampedEnd = Math.min(remoteText.length, adjustCursor(cursorEnd));
  return {
    text: remoteText,
    cursorStart: clampedStart,
    cursorEnd: clampedEnd,
  };
}

export interface CollabSessionCallbacks {
  onStatusChange: (status: CollabConnectionStatus, message?: string) => void;
  onRemoteDocument: (payload: DecryptedDocPayload, version: number) => void;
  onPeersChange: (peerCount: number, peers: CollabPeerInfo[]) => void;
}

export class CollabSessionClient {
  public readonly clientId: string;
  public readonly color: string;
  public readonly workerUrl: string;
  public readonly roomId: string;
  public readonly keyB64: string;

  private cryptoKey: CryptoKey | null = null;
  private ws: WebSocket | null = null;
  private transportMode: 'ws' | 'poll' = 'ws';
  private wsOpenedOnce = false;
  private disposed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pollTimer: number | null = null;
  private pollInFlight = false;
  private sendDebounceTimer: number | null = null;
  private lastPresenceSentAt = 0;
  private clientSeq = 0;

  private pendingOutbound: { name: string; content: string } | null = null;
  private latestKnownVersion = 0;
  private peerCount = 1;
  private peersMap = new Map<string, CollabPeerInfo>();
  private displayName: string;
  private callbacks: CollabSessionCallbacks;

  constructor(opts: {
    workerUrl: string;
    roomId: string;
    keyB64: string;
    displayName: string;
    initialVersion?: number;
    callbacks: CollabSessionCallbacks;
  }) {
    this.clientId = createClientId();
    this.color = pickPeerColor(this.clientId);
    this.workerUrl = normalizeWorkerUrl(opts.workerUrl);
    this.roomId = opts.roomId;
    this.keyB64 = opts.keyB64;
    this.displayName = opts.displayName || 'Collaborator';
    this.latestKnownVersion = opts.initialVersion || 0;
    this.callbacks = opts.callbacks;
  }

  public setDisplayName(name: string) {
    this.displayName = name.trim() || 'Collaborator';
  }

  public async connect(): Promise<void> {
    if (this.disposed) return;
    this.callbacks.onStatusChange(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting'
    );

    if (!this.cryptoKey) {
      this.cryptoKey = await importCollabKey(this.keyB64);
    }

    if (this.disposed) return;

    try {
      const health = await testWorkerHealth(this.workerUrl);
      if (this.disposed) return;
      if (health.storage === 'kv') {
        this.startPollingMode();
        return;
      }
    } catch {
      // Proceed to WebSocket attempt if health check briefly failed
    }

    if (this.disposed) return;

    this.transportMode = 'ws';
    const wsUrl = toWorkerWebSocketUrl(this.workerUrl, this.roomId, this.clientId);
    const socket = new WebSocket(wsUrl);
    this.ws = socket;
    let openedThisAttempt = false;

    socket.onopen = () => {
      if (this.disposed || this.ws !== socket) return;
      openedThisAttempt = true;
      this.wsOpenedOnce = true;
      this.reconnectAttempt = 0;
      this.callbacks.onStatusChange('connected');
      this.startHeartbeat();
      void this.sendPresence(undefined, true);

      if (this.pendingOutbound) {
        const toSend = this.pendingOutbound;
        this.pendingOutbound = null;
        void this.transmitUpdate(toSend.name, toSend.content);
      }
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.disposed || typeof event.data !== 'string') return;
      void this.handleSocketMessage(event.data);
    };

    socket.onerror = () => {
      // Close event handles reconnect/fallback cleanly
    };

    socket.onclose = () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.stopHeartbeat();
      if (this.disposed) return;
      if (!openedThisAttempt && !this.wsOpenedOnce) {
        this.startPollingMode();
        return;
      }
      this.scheduleReconnect();
    };
  }

  private startPollingMode() {
    if (this.disposed) return;
    this.transportMode = 'poll';
    this.stopPolling();
    this.callbacks.onStatusChange('connected');

    if (this.pendingOutbound) {
      const toSend = this.pendingOutbound;
      this.pendingOutbound = null;
      void this.transmitUpdate(toSend.name, toSend.content);
    }

    this.pollTimer = window.setInterval(() => {
      void this.pollRemoteSnapshot();
    }, 1800);
  }

  private stopPolling() {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollRemoteSnapshot() {
    if (this.disposed || this.pollInFlight || !this.cryptoKey) return;
    this.pollInFlight = true;
    try {
      const res = await collabFetch(
        `${this.workerUrl}/room/${encodeURIComponent(this.roomId)}?sinceVersion=${this.latestKnownVersion}`,
        { method: 'GET', mode: 'cors', cache: 'no-store', timeoutMs: 10_000 }
      );
      if (!res.ok || this.disposed) return;
      const data = (await res.json()) as {
        unchanged?: boolean;
        version?: number;
        doc?: (EncryptedEnvelope & { version?: number; senderId?: string }) | null;
      };
      if (data.unchanged || !data.doc?.iv || !data.doc?.ciphertext) return;

      const incomingVersion =
        typeof data.version === 'number' ? data.version : data.doc.version || 0;
      if (data.doc.senderId === this.clientId) {
        this.latestKnownVersion = Math.max(this.latestKnownVersion, incomingVersion);
        return;
      }
      if (incomingVersion > 0 && incomingVersion <= this.latestKnownVersion) {
        return;
      }

      const decrypted = await decryptJsonEnvelope<DecryptedDocPayload>(
        this.cryptoKey,
        this.roomId,
        { iv: data.doc.iv, ciphertext: data.doc.ciphertext }
      );
      if (decrypted?.type === 'doc' && typeof decrypted.content === 'string') {
        this.latestKnownVersion = Math.max(this.latestKnownVersion, incomingVersion);
        this.callbacks.onRemoteDocument(decrypted, incomingVersion);
      }
    } catch {
      // ignore transient poll errors
    } finally {
      this.pollInFlight = false;
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // ignore
        }
      }
      this.pruneStalePeers();
    }, 15_000);
  }

  private stopHeartbeat() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private pruneStalePeers() {
    const cutoff = Date.now() - 35_000;
    let changed = false;
    for (const [id, peer] of this.peersMap) {
      if (peer.lastSeen < cutoff) {
        this.peersMap.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.emitPeers();
    }
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer !== null) return;
    const delayMs = Math.min(15_000, 1000 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.callbacks.onStatusChange('reconnecting');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private emitPeers() {
    this.callbacks.onPeersChange(this.peerCount, Array.from(this.peersMap.values()));
  }

  private async handleSocketMessage(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = msg.type;
    if (typeof msg.peerCount === 'number') {
      this.peerCount = Math.max(1, msg.peerCount);
    }

    if (type === 'peer:count') {
      this.emitPeers();
      void this.sendPresence(undefined, true);
      return;
    }

    if (type === 'peer:left') {
      if (typeof msg.clientId === 'string') {
        this.peersMap.delete(msg.clientId);
      }
      this.emitPeers();
      return;
    }

    if (type === 'doc:ack') {
      if (typeof msg.version === 'number' && msg.version > this.latestKnownVersion) {
        this.latestKnownVersion = msg.version;
      }
      return;
    }

    if (type === 'presence:update') {
      const peerId = typeof msg.clientId === 'string' ? msg.clientId : '';
      if (!peerId || peerId === this.clientId || !this.cryptoKey) return;
      if (typeof msg.iv !== 'string' || typeof msg.ciphertext !== 'string') return;
      try {
        const presence = await decryptJsonEnvelope<DecryptedPresencePayload>(
          this.cryptoKey,
          this.roomId,
          { iv: msg.iv, ciphertext: msg.ciphertext }
        );
        if (presence?.type === 'presence') {
          this.peersMap.set(peerId, {
            clientId: peerId,
            name: typeof presence.name === 'string' ? presence.name.slice(0, 48) : 'Collaborator',
            color: typeof presence.color === 'string' ? presence.color : pickPeerColor(peerId),
            line: typeof presence.line === 'number' ? presence.line : undefined,
            lastSeen: Date.now(),
          });
          this.emitPeers();
        }
      } catch {
        // Ignore tampered or undecryptable presence frame
      }
      return;
    }

    if (type === 'doc:init' || type === 'doc:update') {
      const docObj = (type === 'doc:init' ? msg.doc : msg) as {
        version?: number;
        senderId?: string;
        iv?: string;
        ciphertext?: string;
      } | null;

      if (type === 'doc:init') {
        this.emitPeers();
        void this.sendPresence(undefined, true);
      }

      if (!docObj || typeof docObj.iv !== 'string' || typeof docObj.ciphertext !== 'string') {
        return;
      }

      const incomingVersion = typeof docObj.version === 'number' ? docObj.version : 0;
      if (docObj.senderId === this.clientId) {
        if (incomingVersion > this.latestKnownVersion) {
          this.latestKnownVersion = incomingVersion;
        }
        return;
      }

      if (incomingVersion > 0 && incomingVersion <= this.latestKnownVersion) {
        return;
      }

      if (!this.cryptoKey) return;
      try {
        const decrypted = await decryptJsonEnvelope<DecryptedDocPayload>(
          this.cryptoKey,
          this.roomId,
          { iv: docObj.iv, ciphertext: docObj.ciphertext }
        );
        if (decrypted?.type === 'doc' && typeof decrypted.content === 'string') {
          this.latestKnownVersion = Math.max(this.latestKnownVersion, incomingVersion);
          this.callbacks.onRemoteDocument(decrypted, incomingVersion);
        }
      } catch {
        // Ignore undecryptable frame
      }
    }
  }

  public queueUpdate(name: string, content: string) {
    if (this.disposed) return;
    this.pendingOutbound = { name, content };
    if (this.sendDebounceTimer !== null) {
      window.clearTimeout(this.sendDebounceTimer);
    }
    this.sendDebounceTimer = window.setTimeout(() => {
      this.sendDebounceTimer = null;
      if (!this.pendingOutbound) return;
      const next = this.pendingOutbound;
      this.pendingOutbound = null;
      void this.transmitUpdate(next.name, next.content);
    }, 140);
  }

  private async transmitUpdate(name: string, content: string) {
    if (this.disposed) return;
    if (!this.cryptoKey) {
      this.cryptoKey = await importCollabKey(this.keyB64);
    }
    if (this.disposed) return;

    if (this.transportMode === 'poll') {
      try {
        const res = await uploadEncryptedSnapshot({
          workerUrl: this.workerUrl,
          roomId: this.roomId,
          keyB64: this.keyB64,
          senderId: this.clientId,
          name,
          content,
        });
        this.latestKnownVersion = Math.max(this.latestKnownVersion, res.version);
      } catch {
        this.pendingOutbound = { name, content };
      }
      return;
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.pendingOutbound = { name, content };
      return;
    }

    const envelope = await encryptJsonEnvelope<DecryptedDocPayload>(
      this.cryptoKey,
      this.roomId,
      {
        type: 'doc',
        name,
        content,
        updatedAt: Date.now(),
      }
    );

    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.pendingOutbound = { name, content };
      return;
    }

    this.clientSeq += 1;
    this.ws.send(
      JSON.stringify({
        type: 'doc:update',
        clientSeq: this.clientSeq,
        senderId: this.clientId,
        iv: envelope.iv,
        ciphertext: envelope.ciphertext,
      })
    );
  }

  public async sendPresence(line?: number, force = false): Promise<void> {
    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.cryptoKey) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastPresenceSentAt < 1500) {
      return;
    }
    this.lastPresenceSentAt = now;

    try {
      const envelope = await encryptJsonEnvelope<DecryptedPresencePayload>(
        this.cryptoKey,
        this.roomId,
        {
          type: 'presence',
          name: this.displayName,
          color: this.color,
          line,
        }
      );
      if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      this.ws.send(
        JSON.stringify({
          type: 'presence:update',
          iv: envelope.iv,
          ciphertext: envelope.ciphertext,
        })
      );
    } catch {
      // ignore non-critical presence failure
    }
  }

  public dispose() {
    this.disposed = true;
    this.stopHeartbeat();
    this.stopPolling();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sendDebounceTimer !== null) {
      window.clearTimeout(this.sendDebounceTimer);
      this.sendDebounceTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.peersMap.clear();
  }
}
