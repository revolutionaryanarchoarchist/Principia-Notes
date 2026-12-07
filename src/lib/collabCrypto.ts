const ROOM_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface CollabSharePayload {
  v: 1;
  w: string; // Cloudflare Worker base URL
  r: string; // Room ID
  k: string; // 256-bit AES-GCM key (base64url)
  n?: string; // Optional display filename hint
}

export interface EncryptedEnvelope {
  iv: string;
  ciphertext: string;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  // Chunked conversion avoids call-stack limits on large encrypted documents
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(b64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = b64Url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function normalizeWorkerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Enter your Cloudflare Worker URL first.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Cloudflare Worker URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Worker URL cannot contain embedded credentials.');
  }

  const isLocalDev =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalDev) {
    throw new Error('Cloudflare Worker URL must start with https:// (or http://localhost for local dev).');
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function toWorkerWebSocketUrl(workerBaseUrl: string, roomId: string, clientId: string): string {
  const normalized = normalizeWorkerUrl(workerBaseUrl);
  const wsBase = normalized.startsWith('https://')
    ? `wss://${normalized.slice('https://'.length)}`
    : `ws://${normalized.slice('http://'.length)}`;
  return `${wsBase}/room/${encodeURIComponent(roomId)}/ws?clientId=${encodeURIComponent(clientId)}`;
}

export function generateRoomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateCollabKeyBase64Url(): string {
  const rawKey = new Uint8Array(32);
  crypto.getRandomValues(rawKey);
  return bytesToBase64Url(rawKey);
}

function requireSubtleCrypto(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error(
      'Web Crypto (crypto.subtle) is unavailable in this environment. Ensure Principia Notes runs in a secure context.'
    );
  }
  return crypto.subtle;
}

export async function importCollabKey(keyB64Url: string): Promise<CryptoKey> {
  const subtle = requireSubtleCrypto();
  const raw = base64UrlToBytes(keyB64Url.trim());
  if (raw.byteLength !== 32) {
    throw new Error('Invalid encryption key in share link.');
  }
  const keyBuffer = new ArrayBuffer(raw.byteLength);
  new Uint8Array(keyBuffer).set(raw);
  return subtle.importKey(
    'raw',
    keyBuffer,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptJsonEnvelope<T>(
  key: CryptoKey,
  roomId: string,
  payload: T
): Promise<EncryptedEnvelope> {
  const subtle = requireSubtleCrypto();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const aad = textEncoder.encode(roomId);

  const cipherBuffer = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
    },
    key,
    plaintext
  );

  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(cipherBuffer)),
  };
}

export async function decryptJsonEnvelope<T>(
  key: CryptoKey,
  roomId: string,
  envelope: EncryptedEnvelope
): Promise<T> {
  const subtle = requireSubtleCrypto();
  const iv = base64UrlToBytes(envelope.iv);
  if (iv.byteLength !== 12) {
    throw new Error('Invalid IV length in encrypted payload.');
  }
  const ciphertext = base64UrlToBytes(envelope.ciphertext);
  const aad = textEncoder.encode(roomId);

  const cipherBuffer = new ArrayBuffer(ciphertext.byteLength);
  new Uint8Array(cipherBuffer).set(ciphertext);

  const plainBuffer = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
    },
    key,
    cipherBuffer
  );

  const decoded = textDecoder.decode(plainBuffer);
  return JSON.parse(decoded) as T;
}

export function isLocalWebOrigin(rawUrlOrOrigin: string): boolean {
  if (!rawUrlOrOrigin) return true;
  try {
    const parsed = new URL(rawUrlOrOrigin);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'tauri.localhost' ||
      parsed.protocol === 'tauri:' ||
      parsed.protocol === 'file:'
    );
  } catch {
    return true;
  }
}

export function extractCollabToken(shareUrl: string): string {
  const hashIdx = shareUrl.indexOf('#collab=');
  if (hashIdx !== -1) {
    return shareUrl.slice(hashIdx);
  }
  const collabIdx = shareUrl.indexOf('collab=');
  if (collabIdx !== -1) {
    return `#${shareUrl.slice(collabIdx)}`;
  }
  return shareUrl;
}

export function buildCollabShareLink(opts: {
  appOriginOverride?: string;
  workerUrl: string;
  roomId: string;
  keyB64: string;
  docName?: string;
}): string {
  const payload: CollabSharePayload = {
    v: 1,
    w: normalizeWorkerUrl(opts.workerUrl),
    r: opts.roomId,
    k: opts.keyB64,
    ...(opts.docName ? { n: opts.docName.slice(0, 120) } : {}),
  };

  const encoded = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const fragment = `#collab=${encoded}`;

  const override = opts.appOriginOverride?.trim().replace(/\/+$/, '');
  if (override && /^https?:\/\//i.test(override)) {
    return `${override}/${fragment}`;
  }

  if (typeof window !== 'undefined') {
    const { protocol, origin, pathname } = window.location;
    const isDesktopOrigin =
      protocol === 'tauri:' ||
      window.location.hostname === 'tauri.localhost' ||
      protocol === 'file:';
    if (!isDesktopOrigin && (protocol === 'https:' || protocol === 'http:')) {
      return `${origin}${pathname}${fragment}`;
    }
  }

  return `principia://collab${fragment}`;
}

export function parseCollabShareInput(rawInput: string): CollabSharePayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Paste a shared collaboration link first.');
  }

  let token = '';
  const hashIdx = trimmed.indexOf('#collab=');
  if (hashIdx !== -1) {
    token = trimmed.slice(hashIdx + '#collab='.length);
  } else if (trimmed.startsWith('collab=')) {
    token = trimmed.slice('collab='.length);
  } else {
    token = trimmed;
  }

  // Strip trailing query/hash noise if user copied extra text
  token = token.split(/[&#\s]/)[0] || '';
  if (!token) {
    throw new Error('No collaboration token found in link.');
  }

  let parsed: unknown;
  try {
    const jsonStr = textDecoder.decode(base64UrlToBytes(token));
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error('Could not decode collaboration link.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid collaboration link format.');
  }

  const obj = parsed as Partial<CollabSharePayload>;
  if (obj.v !== 1 || typeof obj.w !== 'string' || typeof obj.r !== 'string' || typeof obj.k !== 'string') {
    throw new Error('Collaboration link is missing required fields.');
  }

  if (!ROOM_ID_RE.test(obj.r)) {
    throw new Error('Invalid room identifier in link.');
  }

  const keyBytes = base64UrlToBytes(obj.k);
  if (keyBytes.byteLength !== 32) {
    throw new Error('Invalid decryption key in link.');
  }

  return {
    v: 1,
    w: normalizeWorkerUrl(obj.w),
    r: obj.r,
    k: obj.k,
    n: typeof obj.n === 'string' ? obj.n.slice(0, 120) : undefined,
  };
}
