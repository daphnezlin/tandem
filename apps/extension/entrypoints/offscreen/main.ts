import {
  Decoder,
  ICE_SERVERS,
  encode,
  now,
  type HostMessage,
  type SignalData,
  type SignalFromServer,
  type ViewerMessage,
} from "@tandem/wire";
import { SERVER_URL } from "../../src/config.ts";
import type { OffscreenRequest, RecorderMessage, Share, ToRecorder } from "../../src/messages.ts";

const MAX_LOG = 1000;
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

type Viewer = {
  connection: RTCPeerConnection;
  channel: RTCDataChannel;
  ready: boolean;
  behind: boolean;
};

class Session {
  private socket: WebSocket | null = null;
  private viewers = new Map<string, Viewer>();
  private snapshot: HostMessage | null = null;
  private log: HostMessage[] = [];
  private resyncing = false;
  private queue: Promise<void> = Promise.resolve();
  private signals: Promise<void> = Promise.resolve();
  private stopped = false;
  recorder: Browser.runtime.Port | null = null;

  constructor(readonly share: Share) {
    this.connect();
  }

  fromRecorder(message: RecorderMessage) {
    if (message.type === "snapshot") {
      this.snapshot = message;
      this.log = [];
      this.resyncing = false;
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

  recorderLeft() {
    this.recorder = null;
    this.snapshot = null;
    this.log = [];
    this.broadcast({ type: "waiting" });
  }

  stop() {
    this.stopped = true;
    this.toRecorder({ type: "stop" });
    this.broadcast({ type: "ended" });
    this.queue = this.queue.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      for (const peer of this.viewers.keys()) this.drop(peer);
      this.socket?.close(1000, "Stopped");
    });
  }

  private toRecorder(message: ToRecorder) {
    this.recorder?.postMessage(message);
  }

  private connect() {
    const { room, token } = this.share;
    const base = SERVER_URL.replace(/^http/, "ws");
    const socket = new WebSocket(`${base}/api/rooms/${room}/ws?role=host&token=${token}`);
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data as string) as SignalFromServer;
      if (message.type === "join") this.join(message.peer);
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

  private join(peer: string) {
    const existing = this.viewers.get(peer);
    if (existing && existing.connection.connectionState !== "failed" && existing.connection.connectionState !== "closed") return;
    this.drop(peer);
    const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const channel = connection.createDataChannel("dom", { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW_WATER;
    const viewer: Viewer = { connection, channel, ready: false, behind: false };
    this.viewers.set(peer, viewer);

    connection.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal(peer, { candidate: candidate.toJSON() });
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed") this.drop(peer);
    };
    channel.onopen = () => this.catchUp(viewer);
    channel.onbufferedamountlow = () => {
      if (!viewer.behind) return;
      viewer.behind = false;
      this.catchUp(viewer);
    };
    const decoder = new Decoder((message) => this.fromViewer(viewer, message as ViewerMessage));
    channel.onmessage = ({ data }) => decoder.push(data as ArrayBuffer);

    this.signals = this.signals
      .then(async () => {
        await connection.setLocalDescription();
        this.signal(peer, { description: connection.localDescription!.toJSON() });
      })
      .catch(() => this.drop(peer));
  }

  private async onSignal(peer: string, data: SignalData) {
    const viewer = this.viewers.get(peer);
    if (!viewer) return;
    if ("description" in data) await viewer.connection.setRemoteDescription(data.description);
    else await viewer.connection.addIceCandidate(data.candidate).catch(() => {});
  }

  private drop(peer: string) {
    const viewer = this.viewers.get(peer);
    if (!viewer) return;
    this.viewers.delete(peer);
    viewer.channel.close();
    viewer.connection.close();
  }

  private fromViewer(viewer: Viewer, message: ViewerMessage) {
    if (message.type === "ping") {
      void encode({ type: "pong", sent: message.sent, host: now() } satisfies HostMessage).then((frames) => this.write(viewer, frames));
    } else if (message.type === "resync") {
      if (this.snapshot) this.catchUp(viewer);
      else this.toRecorder({ type: "resync" });
    }
  }

  private write(viewer: Viewer, frames: Uint8Array[]) {
    if (viewer.channel.readyState !== "open") return;
    for (const frame of frames) viewer.channel.send(frame as Uint8Array<ArrayBuffer>);
    if (viewer.channel.bufferedAmount > HIGH_WATER) {
      viewer.ready = false;
      viewer.behind = true;
    }
  }

  private broadcast(message: HostMessage) {
    const frames = encode(message);
    this.queue = this.queue.then(async () => {
      const encoded = await frames;
      for (const viewer of this.viewers.values()) if (viewer.ready) this.write(viewer, encoded);
    });
  }

  private catchUp(viewer: Viewer) {
    viewer.ready = false;
    const history = this.snapshot ? [this.snapshot, ...this.log] : [{ type: "waiting" } satisfies HostMessage];
    const encoded = history.map((message) => encode(message));
    this.queue = this.queue.then(async () => {
      for (const frames of encoded) this.write(viewer, await frames);
      if (!viewer.behind) viewer.ready = true;
    });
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
  session.recorder = port;
  port.onMessage.addListener((message: RecorderMessage) => session.fromRecorder(message));
  port.onDisconnect.addListener(() => {
    void browser.runtime.lastError;
    if (session.recorder === port) session.recorderLeft();
  });
});
