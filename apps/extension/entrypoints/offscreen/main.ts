import {
  Decoder,
  ICE_SERVERS,
  PEER_ID_LENGTH,
  encode,
  now,
  type Cursor,
  type HostMessage,
  type SignalData,
  type SignalFromServer,
  type ViewerMessage,
} from "@tandem/wire";
import type { Anchor } from "@tandem/mirror";
import { assetType, fetchBytes, headOf, toBase64 } from "../../src/assets.ts";
import { SERVER_URL } from "../../src/config.ts";
import type { OffscreenRequest, RecorderMessage, Share, ToRecorder } from "../../src/messages.ts";

const MAX_LOG = 1000;
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const MAX_CACHED_ASSETS = 200;
const VIDEO_WATER = 1024 * 1024;

type Asset = { ok: true; mime: string; data: string } | { ok: false; reason: string };

const COLORS = ["#e5484d", "#3e63dd", "#30a46c", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#ffb224"];

type Link = {
  relayed: boolean;
  open(): boolean;
  send(frame: Uint8Array): void;
  buffered(): number;
  close(): void;
};

type Port = Browser.runtime.Port;

type Child = {
  port: Port;
  snapshot: HostMessage | null;
  opening: Promise<Uint8Array[]>[];
  log: HostMessage[];
  resyncing: boolean;
  link: { parent: number; node: number } | null;
  pendingLink: { parentToken: string; node: number } | null;
};

type Viewer = {
  peer: string;
  link: Link;
  decoder: Decoder;
  relayDecoder?: Decoder;
  connection?: RTCPeerConnection;
  ready: boolean;
  behind: boolean;
  needsKey: Set<string>;
  visible: Set<string>;
};

class Session {
  private socket: WebSocket | null = null;
  private viewers = new Map<string, Viewer>();
  private snapshot: HostMessage | null = null;
  private opening: Promise<Uint8Array[]>[] = [];
  private viewport: HostMessage | null = null;
  private log: HostMessage[] = [];
  private resyncing = false;
  private queue: Promise<void> = Promise.resolve();
  private signals: Promise<void> = Promise.resolve();
  private stopped = false;
  private iceServers: RTCIceServer[] = ICE_SERVERS;
  private cursors = new Map<string, Cursor>();
  private names = new Map<string, { name: string; color: string }>();
  private guests = 0;
  private clients = new Map<string, string>();
  private scroll: HostMessage | null = null;
  private boxes = new Map<number, HostMessage>();
  private assets = new Map<string, Promise<Asset>>();
  private pageFetches = new Map<number, (result: Extract<RecorderMessage, { type: "asset-data" }>) => void>();
  private nextFetch = 1;
  recorder: Browser.runtime.Port | null = null;
  private children = new Map<number, Child>();
  private tokens = new Map<string, number>();

  constructor(public share: Share) {
    this.connect();
  }

  fromRecorder(message: RecorderMessage) {
    if (message.type === "token") {
      this.tokens.set(message.token, 0);
      this.resolveLinks();
      return;
    }
    if (message.type === "link") return;
    if (message.type === "viewport") {
      this.viewport = { type: "viewport", width: message.width, height: message.height };
      this.broadcast(this.viewport);
      return;
    }
    if (message.type === "pointer") {
      this.moveCursor("host", message.anchor);
      return;
    }
    if (message.type === "asset-data") {
      this.pageFetches.get(message.id)?.(message);
      this.pageFetches.delete(message.id);
      return;
    }
    if (message.type === "caret") {
      this.sendTo(message.peer, { type: "caret", caret: message.caret });
      return;
    }
    if (message.type === "canvas") {
      if (this.snapshot) this.broadcastVideo({ type: "canvas", id: message.id, message: message.message });
      return;
    }
    if (message.type === "box-scroll") {
      const box: HostMessage = { type: "box-scroll", id: message.id, top: message.top, left: message.left };
      this.boxes.set(message.id, box);
      this.broadcast(box);
      return;
    }
    if (message.type === "scroll") {
      this.scroll = { type: "scroll", position: message.position };
      this.broadcast(this.scroll);
      return;
    }
    if (message.type === "snapshot") {
      this.boxes.clear();
      this.snapshot = { type: "snapshot", snapshot: message.snapshot, since: message.since };
      this.viewport = null;
      this.opening = [encode(this.snapshot), encode({ type: "fills", fills: message.fills } satisfies HostMessage)];
      this.log = [];
      this.resyncing = false;
      this.broadcastEncoded(this.opening);
      this.forgetShown(0);
      if (!this.highQuality) this.toRecorder({ type: "canvas-quality", high: false });
      if (this.viewers.size) this.askForKeyframes();
      return;
    } else {
      if (!this.snapshot) return;
      this.log.push(message);
      if (this.log.length > MAX_LOG && !this.resyncing) {
        this.resyncing = true;
        this.toRecorder({ type: "resync" });
      }
    }
    this.broadcast(message);
  }

  addChild(frame: number, port: Port) {
    this.childLeft(frame);
    this.children.set(frame, { port, snapshot: null, opening: [], log: [], resyncing: false, link: null, pendingLink: null });
  }

  fromChild(frame: number, message: RecorderMessage) {
    const child = this.children.get(frame);
    if (!child) return;
    if (message.type === "token") {
      this.tokens.set(message.token, frame);
      this.resolveLinks();
    } else if (message.type === "link") {
      child.pendingLink = { parentToken: message.parentToken, node: message.node };
      this.resolveLinks();
    } else if (message.type === "asset-data") {
      this.pageFetches.get(message.id)?.(message);
      this.pageFetches.delete(message.id);
    } else if (message.type === "caret") {
      if (child.link) this.sendTo(message.peer, { type: "caret", caret: message.caret, frame });
    } else if (message.type === "canvas") {
      if (child.link && child.snapshot) this.broadcastVideo({ type: "canvas", id: message.id, message: message.message, frame });
    } else if (message.type === "snapshot") {
      child.snapshot = { type: "snapshot", snapshot: message.snapshot, since: message.since, frame };
      child.opening = [encode(child.snapshot), encode({ type: "fills", fills: message.fills, frame } satisfies HostMessage)];
      child.log = [];
      child.resyncing = false;
      if (child.link) this.broadcastEncoded(child.opening);
      this.forgetShown(frame);
      if (!this.highQuality) child.port.postMessage({ type: "canvas-quality", high: false } satisfies ToRecorder);
      if (this.viewers.size) child.port.postMessage({ type: "canvas-key" } satisfies ToRecorder);
    } else if (message.type === "batch") {
      if (!child.snapshot) return;
      const batch: HostMessage = { type: "batch", batch: message.batch, since: message.since, frame };
      child.log.push(batch);
      if (child.log.length > MAX_LOG && !child.resyncing) {
        child.resyncing = true;
        child.port.postMessage({ type: "resync" } satisfies ToRecorder);
      }
      if (child.link) this.broadcast(batch);
    }
  }

  childLeft(frame: number, port?: Port) {
    const child = this.children.get(frame);
    if (!child || (port && child.port !== port)) return;
    this.children.delete(frame);
    for (const [token, owner] of this.tokens) if (owner === frame) this.tokens.delete(token);
    this.broadcast({ type: "frame-gone", frame });
  }

  private resolveLinks() {
    for (const [frame, child] of this.children) {
      if (!child.pendingLink) continue;
      const parent = this.tokens.get(child.pendingLink.parentToken);
      if (parent === undefined) continue;
      const announce = !child.link;
      child.link = { parent, node: child.pendingLink.node };
      child.pendingLink = null;
      this.broadcast({ type: "frame", frame, ...child.link });
      if (announce && child.snapshot) this.broadcastEncoded([...child.opening, ...child.log.map((message) => encode(message))]);
    }
  }

  recorderLeft() {
    this.recorder = null;
    this.snapshot = null;
    this.opening = [];
    this.log = [];
    this.broadcast({ type: "waiting" });
  }

  stop() {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.stopped = true;
    this.toRecorder({ type: "stop" });
    for (const child of this.children.values()) child.port.postMessage({ type: "stop" } satisfies ToRecorder);
    this.broadcast({ type: "ended" });
    this.queue = this.queue.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      for (const peer of this.viewers.keys()) this.drop(peer);
      this.socket?.close(1000, "Stopped");
    });
  }

  setControl(allowed: boolean) {
    this.share = { ...this.share, control: allowed };
    this.broadcast({ type: "control", allowed });
  }

  private identity(peer: string) {
    const key = this.clients.get(peer) ?? peer;
    let known = this.names.get(key);
    if (!known) {
      known = peer === "host" ? { name: "Host", color: "#111" } : { name: `Guest ${++this.guests}`, color: COLORS[this.guests % COLORS.length]! };
      this.names.set(key, known);
    }
    return known;
  }

  private moveCursor(peer: string, anchor: Anchor | null) {
    if (!anchor) {
      if (!this.cursors.delete(peer)) return;
      this.broadcast({ type: "cursor-gone", peer });
    } else {
      const cursor: Cursor = { peer, ...this.identity(peer), id: anchor.id, fx: anchor.fx, fy: anchor.fy };
      this.cursors.set(peer, cursor);
      this.broadcast({ type: "cursor", cursor });
    }
    this.toRecorder({ type: "cursors", cursors: [...this.cursors.values()].filter((cursor) => cursor.peer !== "host") });
  }

  private async fetchFromPage(url: string): Promise<Extract<RecorderMessage, { type: "asset-data" }>> {
    const ports = [this.recorder, ...[...this.children.values()].map((child) => child.port)].filter((port): port is Port => Boolean(port));
    let last: Extract<RecorderMessage, { type: "asset-data" }> = { type: "asset-data", id: 0, ok: false, reason: "the page isn't connected", loaded: false };
    for (const port of ports) {
      last = await this.fetchFromFrame(port, url);
      if (last.ok || last.loaded) return last;
    }
    return last;
  }

  private fetchFromFrame(port: Port, url: string): Promise<Extract<RecorderMessage, { type: "asset-data" }>> {
    const id = this.nextFetch++;
    return new Promise((resolve) => {
      this.pageFetches.set(id, resolve);
      port.postMessage({ type: "fetch-asset", id, url } satisfies ToRecorder);
      setTimeout(() => {
        if (this.pageFetches.delete(id)) resolve({ type: "asset-data", id, ok: false, reason: "the page didn't answer", loaded: false });
      }, 8000);
    });
  }

  private asset(url: string): Promise<Asset> {
    let cached = this.assets.get(url);
    if (!cached) {
      cached = this.fetchAsset(url);
      this.assets.set(url, cached);
      if (this.assets.size > MAX_CACHED_ASSETS) this.assets.delete(this.assets.keys().next().value!);
      void cached.then((found) => {
        if (!found.ok) this.assets.delete(url);
      });
    }
    return cached;
  }

  private async fetchAsset(url: string): Promise<Asset> {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) return { ok: false, reason: "not http" };
    } catch {
      return { ok: false, reason: "bad url" };
    }
    const fromPage = await this.fetchFromPage(url);
    let data: string;
    if (fromPage.ok) data = fromPage.data;
    else if (!fromPage.loaded) return { ok: false, reason: fromPage.reason };
    else {
      const fetched = await fetchBytes(url, "omit");
      if (!fetched.ok) return { ok: false, reason: `page: ${fromPage.reason}, extension: ${fetched.reason}` };
      data = toBase64(fetched.bytes);
    }
    const mime = assetType(headOf(data));
    return mime ? { ok: true, mime, data } : { ok: false, reason: "not a font or image" };
  }

  private toRecorder(message: ToRecorder) {
    this.recorder?.postMessage(message);
  }

  private connect() {
    const { room, token } = this.share;
    const base = SERVER_URL.replace(/^http/, "ws");
    const socket = new WebSocket(`${base}/api/rooms/${room}/ws?role=host&token=${token}`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) {
        this.fromRelay(data);
        return;
      }
      const message = JSON.parse(data as string) as SignalFromServer;
      if (message.type === "hello") this.iceServers = message.iceServers;
      else if (message.type === "join") {
        if (message.client) this.clients.set(message.peer, message.client);
        this.join(message.peer);
      }
      else if (message.type === "relay") this.relay(message.peer);
      else if (message.type === "leave") this.drop(message.peer);
      else if (message.type === "signal") {
        this.signals = this.signals.then(() => this.onSignal(message.from, message.data)).catch(() => {});
      }
    };
    socket.onclose = () => {
      if (!this.stopped && this.socket === socket) setTimeout(() => this.connect(), 1000);
    };
  }

  private signal(to: string, data: SignalData) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "signal", to, data }));
  }

  private addViewer(peer: string, link: Link, connection?: RTCPeerConnection): Viewer {
    const viewer: Viewer = {
      peer,
      link,
      connection,
      ready: false,
      behind: false,
      needsKey: new Set(),
      visible: new Set(),
      decoder: new Decoder((message) => this.fromViewer(viewer, message as ViewerMessage)),
    };
    this.viewers.set(peer, viewer);
    return viewer;
  }

  private join(peer: string) {
    const existing = this.viewers.get(peer);
    if (existing?.connection && !["failed", "closed"].includes(existing.connection.connectionState)) return;
    this.drop(peer);
    const connection = new RTCPeerConnection({ iceServers: this.iceServers });
    const channel = connection.createDataChannel("dom", { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW_WATER;
    const direct: Link = {
      relayed: false,
      open: () => channel.readyState === "open",
      send: (frame) => channel.send(frame as Uint8Array<ArrayBuffer>),
      buffered: () => channel.bufferedAmount,
      close: () => {
        channel.close();
        connection.close();
      },
    };
    const viewer = this.addViewer(peer, direct, connection);

    connection.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal(peer, { candidate: candidate.toJSON() });
    };
    channel.onopen = () => {
      viewer.link = direct;
      viewer.behind = false;
      this.catchUp(viewer);
    };
    channel.onbufferedamountlow = () => this.caughtUp(viewer);
    channel.onmessage = ({ data }) => viewer.decoder.push(data as ArrayBuffer);

    this.signals = this.signals
      .then(async () => {
        await connection.setLocalDescription();
        this.signal(peer, { description: connection.localDescription!.toJSON() });
      })
      .catch(() => {});
  }

  private relay(peer: string) {
    const prefix = new TextEncoder().encode(peer.padEnd(PEER_ID_LENGTH));
    const link: Link = {
      relayed: true,
      open: () => this.socket?.readyState === WebSocket.OPEN,
      send: (frame) => {
        const addressed = new Uint8Array(PEER_ID_LENGTH + frame.length);
        addressed.set(prefix);
        addressed.set(frame, PEER_ID_LENGTH);
        this.socket!.send(addressed);
      },
      buffered: () => this.socket?.bufferedAmount ?? 0,
      close: () => {},
    };
    const existing = this.viewers.get(peer);
    if (existing?.connection && existing.link.open()) return;
    const viewer = existing ?? this.addViewer(peer, link);
    viewer.link = existing?.connection ? { ...link, close: existing.link.close } : link;
    viewer.relayDecoder = new Decoder((message) => this.fromViewer(viewer, message as ViewerMessage));
    this.catchUp(viewer);
  }

  private fromRelay(data: ArrayBuffer) {
    const peer = new TextDecoder().decode(data.slice(0, PEER_ID_LENGTH)).trim();
    this.viewers.get(peer)?.relayDecoder?.push(data.slice(PEER_ID_LENGTH));
  }

  private async onSignal(peer: string, data: SignalData) {
    const connection = this.viewers.get(peer)?.connection;
    if (!connection) return;
    if ("description" in data) await connection.setRemoteDescription(data.description);
    else await connection.addIceCandidate(data.candidate).catch(() => {});
  }

  private drop(peer: string) {
    const viewer = this.viewers.get(peer);
    if (!viewer) return;
    this.viewers.delete(peer);
    this.updateVisible();
    this.updateQuality();
    if (this.viewers.size === 0) {
      const stop: ToRecorder = { type: "canvas-stop" };
      this.toRecorder(stop);
      for (const child of this.children.values()) child.port.postMessage(stop);
    }
    this.clients.delete(peer);
    viewer.link.close();
    this.moveCursor(peer, null);
    this.toRecorder({ type: "leave", peer });
  }

  private fromViewer(viewer: Viewer, message: ViewerMessage) {
    if (message.type === "ping") {
      void encode({ type: "pong", sent: message.sent, host: now() } satisfies HostMessage).then((frames) => this.write(viewer, frames));
    } else if (message.type === "resync") {
      if (this.snapshot) this.catchUp(viewer);
      else this.toRecorder({ type: "resync" });
    } else if (message.type === "keyframe") {
      if (message.items) for (const [frame, id] of message.items) this.askForKeyframe(frame, id);
      else this.askForKeyframes();
    } else if (message.type === "visible") {
      viewer.visible = new Set(message.items.map(([frame, id]) => `${frame}:${id}`));
      this.updateVisible();
    } else if (message.type === "pointer") {
      this.moveCursor(viewer.peer, message.anchor);
      if (!this.share.control) return;
      if (message.anchor) this.toRecorder({ type: "control", peer: viewer.peer, action: { kind: "hover", ...message.anchor } });
      else this.toRecorder({ type: "leave", peer: viewer.peer });
    } else if (message.type === "asset") {
      void this.asset(message.url).then((found) =>
        encode({ type: "asset", id: message.id, ...found } satisfies HostMessage).then((frames) => this.write(viewer, frames)),
      );
    } else if (message.type === "tap") {
      const cursor: Cursor = { peer: viewer.peer, ...this.identity(viewer.peer), ...message.anchor };
      this.broadcast({ type: "tap", cursor });
      this.toRecorder({ type: "tap", cursor });
    } else if (message.type === "control") {
      if (!this.share.control) return;
      const control: ToRecorder = { type: "control", peer: viewer.peer, action: message.action };
      if (message.frame) this.children.get(message.frame)?.port.postMessage(control);
      else this.toRecorder(control);
    }
  }

  private write(viewer: Viewer, frames: Uint8Array[]) {
    if (!viewer.link.open()) return;
    for (const frame of frames) viewer.link.send(frame);
    if (viewer.link.buffered() > HIGH_WATER && !viewer.behind) {
      viewer.ready = false;
      viewer.behind = true;
      if (!viewer.connection) this.waitForDrain(viewer);
    }
  }

  private waitForDrain(viewer: Viewer) {
    setTimeout(() => {
      if (viewer.link.buffered() > LOW_WATER) this.waitForDrain(viewer);
      else this.caughtUp(viewer);
    }, 100);
  }

  private caughtUp(viewer: Viewer) {
    if (!viewer.behind) return;
    viewer.behind = false;
    this.catchUp(viewer);
  }

  private broadcast(message: HostMessage) {
    this.broadcastEncoded([encode(message)]);
  }

  private sendTo(peer: string, message: HostMessage) {
    const encoded = encode(message);
    this.queue = this.queue.then(async () => {
      const frames = await encoded;
      const viewer = this.viewers.get(peer);
      if (viewer?.ready) this.write(viewer, frames);
    });
  }

  private broadcastEncoded(messages: Promise<Uint8Array[]>[]) {
    this.queue = this.queue.then(async () => {
      for (const frames of messages) {
        const encoded = await frames;
        for (const viewer of this.viewers.values()) if (viewer.ready) this.write(viewer, encoded);
      }
    });
  }

  private catchUp(viewer: Viewer) {
    viewer.ready = false;
    const history: HostMessage[] = this.snapshot
      ? this.log.map((message) => ({ ...message, replay: true }))
      : [{ type: "waiting" }];
    history.push({ type: "control", allowed: this.share.control });
    if (this.snapshot && this.viewport) history.push(this.viewport);
    if (this.snapshot && this.scroll) history.push(this.scroll);
    if (this.snapshot) history.push(...this.boxes.values());
    for (const cursor of this.cursors.values()) history.push({ type: "cursor", cursor });
    const frames: Promise<Uint8Array[]>[] = [];
    if (this.snapshot) {
      for (const [frame, child] of this.children) {
        if (!child.link || !child.snapshot) continue;
        frames.push(encode({ type: "frame", frame, ...child.link } satisfies HostMessage), ...child.opening);
        frames.push(...child.log.map((message) => encode({ ...message, replay: true })));
      }
    }
    const encoded = [...(this.snapshot ? this.opening : []), ...frames, ...history.map((message) => encode(message))];
    this.queue = this.queue.then(async () => {
      for (const frames of encoded) this.write(viewer, await frames);
      if (!viewer.behind) viewer.ready = true;
      this.updateQuality();
      this.askForKeyframes();
    });
  }

  private broadcastVideo(message: Extract<HostMessage, { type: "canvas" }>) {
    const key = `${message.frame ?? 0}:${message.id}`;
    const startsClean = message.message.kind !== "frame" || message.message.key;
    const encoded = encode(message, false);
    this.queue = this.queue.then(async () => {
      const frames = await encoded;
      let skipped = false;
      const frameId = message.frame ?? 0;
      for (const viewer of this.viewers.values()) {
        if (!viewer.ready) continue;
        if (viewer.needsKey.has(key)) {
          if (!startsClean) continue;
          viewer.needsKey.delete(key);
        }
        if (viewer.link.buffered() > VIDEO_WATER) {
          viewer.needsKey.add(key);
          skipped = true;
          continue;
        }
        this.write(viewer, frames);
      }
      if (skipped) this.askForKeyframe(frameId, message.id);
    });
  }

  private keyframeAsked = new Map<string, number>();

  private askForKeyframe(frame: number, id: number) {
    const key = `${frame}:${id}`;
    const now = performance.now();
    if (now - (this.keyframeAsked.get(key) ?? 0) < 500) return;
    this.keyframeAsked.set(key, now);
    const ask: ToRecorder = { type: "canvas-key", ids: [id] };
    if (frame === 0) this.toRecorder(ask);
    else this.children.get(frame)?.port.postMessage(ask);
  }
  private shown = new Set<string>();

  private updateVisible() {
    const wanted = new Set<string>();
    for (const viewer of this.viewers.values()) for (const key of viewer.visible) wanted.add(key);
    const changes = new Map<number, { show: number[]; hide: number[] }>();
    const change = (key: string, show: boolean) => {
      const [frame, id] = key.split(":").map(Number) as [number, number];
      let entry = changes.get(frame);
      if (!entry) changes.set(frame, (entry = { show: [], hide: [] }));
      (show ? entry.show : entry.hide).push(id);
    };
    for (const key of wanted) if (!this.shown.has(key)) change(key, true);
    for (const key of this.shown) if (!wanted.has(key)) change(key, false);
    this.shown = wanted;
    this.tickVideo();
    for (const [frame, { show, hide }] of changes) {
      const message: ToRecorder = { type: "canvas-visible", show, hide };
      if (frame === 0) this.toRecorder(message);
      else this.children.get(frame)?.port.postMessage(message);
    }
  }

  private ticker: ReturnType<typeof setInterval> | null = null;
  private highQuality = true;

  private updateQuality(force = false) {
    const high = ![...this.viewers.values()].some((viewer) => viewer.ready && viewer.link.relayed);
    if (high === this.highQuality && !force) return;
    this.highQuality = high;
    const message: ToRecorder = { type: "canvas-quality", high };
    this.toRecorder(message);
    for (const child of this.children.values()) child.port.postMessage(message);
  }

  private tickVideo() {
    const frames = new Set<number>();
    for (const key of this.shown) frames.add(Number(key.split(":")[0]));
    if (!frames.size) {
      if (this.ticker) clearInterval(this.ticker);
      this.ticker = null;
      return;
    }
    if (!this.ticker) this.ticker = setInterval(() => this.tickVideo(), 1000 / 15);
    const tick: ToRecorder = { type: "canvas-tick" };
    for (const frame of frames) {
      if (frame === 0) this.toRecorder(tick);
      else this.children.get(frame)?.port.postMessage(tick);
    }
  }

  private forgetShown(frame: number) {
    for (const key of this.shown) if (key.startsWith(`${frame}:`)) this.shown.delete(key);
    this.updateVisible();
  }

  private askForKeyframes() {
    const ask: ToRecorder = { type: "canvas-key" };
    this.toRecorder(ask);
    for (const child of this.children.values()) child.port.postMessage(ask);
  }
}

const sessions = new Map<number, Session>();

browser.runtime.onMessage.addListener((request: OffscreenRequest) => {
  if (request.target !== "offscreen") return;
  if (request.type === "start") {
    if (!sessions.has(request.share.tabId)) sessions.set(request.share.tabId, new Session(request.share));
  } else if (request.type === "stop") {
    sessions.get(request.tabId)?.stop();
    sessions.delete(request.tabId);
  } else if (request.type === "control") {
    sessions.get(request.tabId)?.setControl(request.allowed);
  }
  return Promise.resolve(true);
});

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "host") return;
  const tabId = port.sender?.tab?.id;
  const session = tabId === undefined ? undefined : sessions.get(tabId);
  if (!session) {
    port.postMessage({ type: "stop" } satisfies ToRecorder);
    return;
  }
  const frame = port.sender?.frameId ?? 0;
  if (frame !== 0) {
    session.addChild(frame, port);
    port.onMessage.addListener((message: RecorderMessage) => session.fromChild(frame, message));
    port.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      session.childLeft(frame, port);
    });
    return;
  }
  session.recorder = port;
  port.onMessage.addListener((message: RecorderMessage) => session.fromRecorder(message));
  port.onDisconnect.addListener(() => {
    void browser.runtime.lastError;
    if (session.recorder === port) session.recorderLeft();
  });
});
