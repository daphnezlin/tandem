import { DurableObject } from "cloudflare:workers";

type Attachment = { role: "host" } | { role: "viewer"; peer: string };

const HOST_GRACE_MS = 10 * 60 * 1000;
const MAX_VIEWERS = 20;
const MAX_MESSAGE = 64 * 1024;

const json = (value: unknown) => JSON.stringify(value);

export class Room extends DurableObject {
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
      for (const old of this.ctx.getWebSockets("host")) old.close(4000, "Replaced");
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host" } satisfies Attachment);
      for (const viewer of this.open("viewer")) {
        const { peer } = viewer.deserializeAttachment() as Attachment & { role: "viewer" };
        server.send(json({ type: "join", peer }));
        viewer.send(json({ type: "host-back" }));
      }
    } else {
      if (this.open("viewer").length >= MAX_VIEWERS) return new Response("Room is full", { status: 429 });
      const peer = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, ["viewer", peer]);
      server.serializeAttachment({ role: "viewer", peer } satisfies Attachment);
      const host = this.host();
      server.send(json({ type: "welcome", peer, host: Boolean(host) }));
      host?.send(json({ type: "join", peer }));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE) return;
    let parsed: { type?: string; to?: string; data?: unknown };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed.type !== "signal" || parsed.data === undefined) return;
    const from = ws.deserializeAttachment() as Attachment;
    if (from.role === "host") {
      if (typeof parsed.to !== "string") return;
      this.open(parsed.to)[0]?.send(json({ type: "signal", from: "host", data: parsed.data }));
    } else {
      this.host()?.send(json({ type: "signal", from: from.peer, data: parsed.data }));
    }
  }

  async webSocketClose(ws: WebSocket) {
    await this.left(ws);
  }

  async webSocketError(ws: WebSocket) {
    await this.left(ws);
  }

  async alarm() {
    if (this.host()) return;
    for (const viewer of this.open("viewer")) viewer.close(4001, "Sharing ended");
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
