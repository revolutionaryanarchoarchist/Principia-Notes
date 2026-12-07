import { DurableObject } from "cloudflare:workers";

const ROOM_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MB ciphertext limit

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function htmlCollabLanding(storageMode) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Principia Notes — Collaboration Relay</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #FBF9F5; color: #1C1917; margin: 0; padding: 2.5rem 1rem; display: flex; justify-content: center; }
    .card { max-width: 560px; width: 100%; background: #FFFFFF; border: 1px solid #D6CEBE; border-radius: 8px; padding: 2rem; box-shadow: 0 4px 14px rgba(0,0,0,0.06); }
    h1 { font-size: 1.35rem; margin-top: 0; color: #1E3A8A; }
    p { font-size: 0.92rem; line-height: 1.55; color: #44403C; }
    code { font-family: monospace; background: #F2EFE9; padding: 0.15rem 0.35rem; border-radius: 4px; font-size: 0.85rem; word-break: break-all; }
    .btn { display: inline-block; background: #1E3A8A; color: white; border: none; padding: 0.55rem 1.1rem; border-radius: 5px; font-weight: 500; font-size: 0.88rem; cursor: pointer; text-decoration: none; margin-top: 0.75rem; }
    .btn:hover { background: #1E40AF; }
    .box { background: #F7F4EE; border: 1px solid #E2DCCF; border-radius: 6px; padding: 1rem; margin-top: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Principia Notes — Encrypted Relay</h1>
    <p>This Cloudflare Worker provides zero-knowledge AES-256-GCM relay storage for Principia Notes documents.</p>
    <div id="collab-box" class="box" style="display:none;">
      <strong>Encrypted Collaboration Invite</strong>
      <p style="margin: 0.5rem 0 0;">This link contains an encrypted document invite key. To open it:</p>
      <ol style="font-size: 0.88rem; margin: 0.5rem 0; padding-left: 1.25rem; color: #44403C;">
        <li>Open <strong>Principia Notes</strong> on your desktop or browser.</li>
        <li>Click <strong>Collab</strong> &rarr; <strong>Open Shared Link</strong>.</li>
        <li>Paste this full link or click copy below.</li>
      </ol>
      <button class="btn" id="copy-btn" onclick="navigator.clipboard.writeText(window.location.href); this.innerText='Copied full link!';">Copy Invite Link</button>
    </div>
    <div id="status-box" style="margin-top: 1.25rem; font-size: 0.85rem; color: #78716C;">
      Status: Online &middot; Mode: <code>${storageMode}</code> &middot; E2EE Active
    </div>
  </div>
  <script>
    if (window.location.hash.includes('collab=')) {
      document.getElementById('collab-box').style.display = 'block';
    }
  </script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function validateEncryptedBody(rawText) {
  if (rawText.length > MAX_PAYLOAD_BYTES) {
    return { error: "Encrypted document exceeds 4 MB limit", status: 413 };
  }
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return { error: "Invalid JSON payload", status: 400 };
  }
  if (
    !body ||
    typeof body.iv !== "string" ||
    typeof body.ciphertext !== "string" ||
    body.iv.length < 12 ||
    body.iv.length > 128 ||
    body.ciphertext.length === 0
  ) {
    return { error: "Malformed encrypted envelope", status: 400 };
  }
  return { body };
}

export class CollabRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cachedDoc = undefined;
  }

  async loadDoc() {
    if (this.cachedDoc !== undefined) {
      return this.cachedDoc;
    }
    const stored = await this.ctx.storage.get("doc");
    this.cachedDoc = stored || null;
    return this.cachedDoc;
  }

  async saveDoc(doc) {
    this.cachedDoc = doc;
    await this.ctx.storage.put("doc", doc);
  }

  broadcast(messageObj, excludeWs = null) {
    const encoded = JSON.stringify(messageObj);
    const sockets = this.ctx.getWebSockets();
    for (const peer of sockets) {
      if (peer === excludeWs) continue;
      try {
        peer.send(encoded);
      } catch {
        // Ignore broken sockets; hibernation runtime cleans them up
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomId = url.searchParams.get("roomId") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Real-time WebSocket endpoint
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const rawClientId = (url.searchParams.get("clientId") || "").slice(0, 64);
      const clientId = rawClientId || crypto.randomUUID();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ clientId });

      const doc = await this.loadDoc();
      const peerCount = this.ctx.getWebSockets().length;

      server.send(
        JSON.stringify({
          type: "doc:init",
          roomId,
          version: doc ? doc.version : 0,
          doc,
          peerCount,
        })
      );

      this.broadcast({ type: "peer:count", peerCount }, server);

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    }

    try {
      // Encrypted snapshot fetch
      if (request.method === "GET") {
        const doc = await this.loadDoc();
        if (!doc) {
          return jsonResponse({ error: "Room not found or empty" }, 404);
        }
        const sinceVersion = Number(url.searchParams.get("sinceVersion") || "0");
        if (sinceVersion > 0 && doc.version <= sinceVersion) {
          return jsonResponse({
            roomId,
            version: doc.version,
            unchanged: true,
            peerCount: this.ctx.getWebSockets().length,
          });
        }
        return jsonResponse({
          roomId,
          version: doc.version,
          doc,
          peerCount: this.ctx.getWebSockets().length,
        });
      }

      // Encrypted snapshot upload (accepts both POST and PUT)
      if (request.method === "POST" || request.method === "PUT") {
        const rawText = await request.text();
        const validated = validateEncryptedBody(rawText);
        if (validated.error) {
          return jsonResponse({ error: validated.error }, validated.status);
        }
        const body = validated.body;

        const prev = await this.loadDoc();
        const nextVersion = (prev?.version || 0) + 1;
        const nextDoc = {
          version: nextVersion,
          senderId: typeof body.senderId === "string" ? body.senderId.slice(0, 64) : "anon",
          iv: body.iv,
          ciphertext: body.ciphertext,
          updatedAt: Date.now(),
        };

        await this.saveDoc(nextDoc);
        this.broadcast({ type: "doc:update", ...nextDoc });

        return jsonResponse({
          ok: true,
          version: nextDoc.version,
          updatedAt: nextDoc.updatedAt,
        });
      }

      return jsonResponse({ error: "Method not allowed" }, 405);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Durable Object storage error" },
        500
      );
    }
  }

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== "string" || rawMessage.length > MAX_PAYLOAD_BYTES) {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      return;
    }

    if (!msg || typeof msg.type !== "string") return;
    const attachment = ws.deserializeAttachment() || {};
    const clientId = typeof attachment.clientId === "string" ? attachment.clientId : "anon";

    if (msg.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {
        // ignore
      }
      return;
    }

    if (msg.type === "sync:request") {
      const doc = await this.loadDoc();
      try {
        ws.send(
          JSON.stringify({
            type: "doc:init",
            version: doc ? doc.version : 0,
            doc,
            peerCount: this.ctx.getWebSockets().length,
          })
        );
      } catch {
        // ignore
      }
      return;
    }

    if (msg.type === "doc:update") {
      if (
        typeof msg.iv !== "string" ||
        typeof msg.ciphertext !== "string" ||
        msg.iv.length < 12 ||
        msg.iv.length > 128 ||
        msg.ciphertext.length === 0
      ) {
        return;
      }

      const prev = await this.loadDoc();
      const nextVersion = (prev?.version || 0) + 1;
      const nextDoc = {
        version: nextVersion,
        senderId: typeof msg.senderId === "string" ? msg.senderId.slice(0, 64) : clientId,
        iv: msg.iv,
        ciphertext: msg.ciphertext,
        updatedAt: Date.now(),
      };

      await this.saveDoc(nextDoc);

      try {
        ws.send(
          JSON.stringify({
            type: "doc:ack",
            clientSeq: typeof msg.clientSeq === "number" ? msg.clientSeq : 0,
            version: nextDoc.version,
            updatedAt: nextDoc.updatedAt,
          })
        );
      } catch {
        // ignore
      }

      this.broadcast({ type: "doc:update", ...nextDoc }, ws);
      return;
    }

    if (msg.type === "presence:update") {
      if (
        typeof msg.iv !== "string" ||
        typeof msg.ciphertext !== "string" ||
        msg.ciphertext.length > 4096
      ) {
        return;
      }
      this.broadcast(
        {
          type: "presence:update",
          clientId,
          iv: msg.iv,
          ciphertext: msg.ciphertext,
        },
        ws
      );
    }
  }

  async webSocketClose(ws) {
    const attachment = ws.deserializeAttachment() || {};
    const clientId = typeof attachment.clientId === "string" ? attachment.clientId : undefined;
    const remaining = this.ctx.getWebSockets().filter((peer) => peer !== ws);
    const payload = JSON.stringify({
      type: "peer:left",
      clientId,
      peerCount: remaining.length,
    });
    for (const peer of remaining) {
      try {
        peer.send(payload);
      } catch {
        // ignore
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

async function handleKvRoom(request, url, env, roomId, isWs) {
  if (isWs || request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return jsonResponse(
      { error: "WebSockets require COLLAB_ROOMS Durable Object; using HTTP sync", code: "KV_NO_WS" },
      426
    );
  }

  const kvKey = `room:${roomId}`;

  if (request.method === "GET") {
    const doc = await env.COLLAB_KV.get(kvKey, "json");
    if (!doc) {
      return jsonResponse({ error: "Room not found or empty" }, 404);
    }
    const sinceVersion = Number(url.searchParams.get("sinceVersion") || "0");
    if (sinceVersion > 0 && doc.version <= sinceVersion) {
      return jsonResponse({
        roomId,
        version: doc.version,
        unchanged: true,
        peerCount: 1,
      });
    }
    return jsonResponse({
      roomId,
      version: doc.version,
      doc,
      peerCount: 1,
    });
  }

  if (request.method === "POST" || request.method === "PUT") {
    const rawText = await request.text();
    const validated = validateEncryptedBody(rawText);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status);
    }
    const body = validated.body;

    const prev = await env.COLLAB_KV.get(kvKey, "json");
    const nextVersion = (prev?.version || 0) + 1;
    const nextDoc = {
      version: nextVersion,
      senderId: typeof body.senderId === "string" ? body.senderId.slice(0, 64) : "anon",
      iv: body.iv,
      ciphertext: body.ciphertext,
      updatedAt: Date.now(),
    };

    await env.COLLAB_KV.put(kvKey, JSON.stringify(nextDoc));

    return jsonResponse({
      ok: true,
      version: nextDoc.version,
      updatedAt: nextDoc.updatedAt,
    });
  }

  return jsonResponse({ error: "Method not allowed" }, 405);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const storageMode = env?.COLLAB_ROOMS
        ? "durable-object"
        : env?.COLLAB_KV
          ? "kv"
          : "unconfigured";

      // Serve static assets if [assets] directory is bundled (e.g. built web app)
      if (env?.ASSETS) {
        const isApiRoute = path.startsWith("/room/") || path === "/health";
        if (!isApiRoute) {
          const assetRes = await env.ASSETS.fetch(request);
          if (assetRes.status !== 404) {
            return assetRes;
          }
        }
      }

      if (path === "/" || path === "/health") {
        const accept = request.headers.get("Accept") || "";
        if (path === "/" && accept.includes("text/html")) {
          return htmlCollabLanding(storageMode);
        }
        return jsonResponse({
          ok: true,
          service: "principia-collab-worker",
          workerVersion: 2,
          e2ee: true,
          storage: storageMode,
        });
      }

      const match = path.match(/^\/room\/([A-Za-z0-9_-]{12,64})(?:\/(ws))?$/);
      if (!match) {
        return jsonResponse({ error: "Unknown route" }, 404);
      }

      const roomId = match[1];
      const isWs = Boolean(match[2]);
      if (!ROOM_ID_RE.test(roomId)) {
        return jsonResponse({ error: "Invalid room id" }, 400);
      }

      if (env?.COLLAB_ROOMS) {
        const id = env.COLLAB_ROOMS.idFromName(roomId);
        const stub = env.COLLAB_ROOMS.get(id);
        const forwardUrl = new URL(request.url);
        forwardUrl.searchParams.set("roomId", roomId);

        if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
          return await stub.fetch(forwardUrl.toString(), request);
        }

        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;
        return await stub.fetch(forwardUrl.toString(), {
          method: request.method,
          headers: request.headers,
          body: bodyBuffer,
        });
      }

      if (env?.COLLAB_KV) {
        return await handleKvRoom(request, url, env, roomId, isWs);
      }

      return jsonResponse(
        {
          error:
            "Worker has no storage binding configured. Bind COLLAB_ROOMS (Durable Object via wrangler deploy) or bind a KV Namespace named COLLAB_KV.",
        },
        503
      );
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Worker internal error" },
        500
      );
    }
  },
};
