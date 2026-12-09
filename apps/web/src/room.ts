import { DurableObject } from "cloudflare:workers";

export interface Env {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

type Attachment = { role: "host" } | { role: "viewer"; peer: string; client?: string };

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

const HOST_GRACE_MS = 10 * 60 * 1000;
const MAX_VIEWERS = 20;
const MAX_MESSAGE = 64 * 1024;
const MAX_FRAME = 70 * 1024;
const PEER_ID_LENGTH = 36;

const json = (value: unknown) => JSON.stringify(value);

type RTCIceServer = { urls: string | string[]; username?: string; credential?: string };

const STUN: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];

export class Room extends DurableObject<Env> {
  private async iceServers(): Promise<RTCIceServer[]> {
    const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
    if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return STUN;
    try {
      const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: json({ ttl: 86400 }),
      });
      if (!response.ok) return STUN;
      const { iceServers } = (await response.json()) as { iceServers: RTCIceServer[] };
      return iceServers.map((server) => {
        const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter((url) => !/:53(\?|$)/.test(url));
        return { ...server, urls };
      });
    } catch {
      return STUN;
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a websocket", { status: 426 });
    const url = new URL(request.url);
    const { 0: client, 1: server } = new WebSocketPair();

    if (url.searchParams.get("role") === "host") {
      const token = url.searchParams.get("token") ?? "";
      if (token.length < 16) return new Response("Missing token", { status: 400 });
      const stored = await this.ctx.storage.get<string>("token");
      if (stored && stored !== token) return new Response("Room belongs to someone else", { status: 403 });
      if (!stored) await this.ctx.storage.put("token", token);
      await this.ctx.storage.deleteAlarm();
      const iceServers = await this.iceServers();
      for (const old of this.ctx.getWebSockets("host")) old.close(4000, "Replaced");
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host" } satisfies Attachment);
      server.send(json({ type: "hello", iceServers }));
      for (const viewer of this.open("viewer")) {
        const { peer, client: clientId } = viewer.deserializeAttachment() as Attachment & { role: "viewer" };
        server.send(json({ type: "join", peer, client: clientId }));
        viewer.send(json({ type: "host-back" }));
      }
    } else {
      if (!(await this.ctx.storage.get<string>("token"))) {
        server.accept();
        server.send(json({ type: "ended" }));
        server.close(4001, "Sharing ended");
        return new Response(null, { status: 101, webSocket: client });
      }
      if (this.open("viewer").length >= MAX_VIEWERS) return new Response("Room is full", { status: 429 });
      const iceServers = await this.iceServers();
      const peer = crypto.randomUUID();
      const requested = url.searchParams.get("client") ?? "";
      const clientId = CLIENT_ID.test(requested) ? requested : undefined;
      this.ctx.acceptWebSocket(server, ["viewer", peer]);
      server.serializeAttachment({ role: "viewer", peer, client: clientId } satisfies Attachment);
      const host = this.host();
      server.send(json({ type: "welcome", peer, host: Boolean(host), iceServers }));
      host?.send(json({ type: "join", peer, client: clientId }));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const from = ws.deserializeAttachment() as Attachment;
    if (typeof message !== "string") {
      this.forward(from, message);
      return;
    }
    if (message.length > MAX_MESSAGE) return;
    let parsed: { type?: string; to?: string; data?: unknown };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed.type === "relay" && from.role === "viewer") {
      this.host()?.send(json({ type: "relay", peer: from.peer }));
      return;
    }
    if (parsed.type !== "signal" || parsed.data === undefined) return;
    if (from.role === "host") {
      if (typeof parsed.to !== "string") return;
      this.open(parsed.to)[0]?.send(json({ type: "signal", from: "host", data: parsed.data }));
    } else {
      this.host()?.send(json({ type: "signal", from: from.peer, data: parsed.data }));
    }
  }

  private forward(from: Attachment, frame: ArrayBuffer) {
    if (frame.byteLength > MAX_FRAME + PEER_ID_LENGTH) return;
    if (from.role === "viewer") {
      const addressed = new Uint8Array(PEER_ID_LENGTH + frame.byteLength);
      addressed.set(new TextEncoder().encode(from.peer.padEnd(PEER_ID_LENGTH)));
      addressed.set(new Uint8Array(frame), PEER_ID_LENGTH);
      this.host()?.send(addressed);
      return;
    }
    const peer = new TextDecoder().decode(frame.slice(0, PEER_ID_LENGTH)).trim();
    this.open(peer)[0]?.send(frame.slice(PEER_ID_LENGTH));
  }

  async webSocketClose(ws: WebSocket) {
    await this.left(ws);
  }

  async webSocketError(ws: WebSocket) {
    await this.left(ws);
  }

  async alarm() {
    if (this.host()) return;
    for (const viewer of this.open("viewer")) {
      viewer.send(json({ type: "ended" }));
      viewer.close(4001, "Sharing ended");
    }
    await this.ctx.storage.deleteAll();
  }

  private async left(ws: WebSocket) {
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!who) return;
    if (who.role === "viewer") {
      this.host()?.send(json({ type: "leave", peer: who.peer }));
      return;
    }
    if (this.host(ws)) return;
    for (const viewer of this.open("viewer")) viewer.send(json({ type: "host-left" }));
    await this.ctx.storage.setAlarm(Date.now() + HOST_GRACE_MS);
  }

  private open(tag: string, except?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  private host(except?: WebSocket): WebSocket | undefined {
    return this.open("host", except)[0];
  }
}
