import { Mirror, type Snapshot } from "@tandem/mirror";
import {
  Decoder,
  Encoder,
  ICE_SERVERS,
  now,
  type HostMessage,
  type SignalData,
  type SignalFromServer,
  type ViewerMessage,
} from "@tandem/wire";

const frame = document.querySelector<HTMLIFrameElement>("#frame")!;
const stage = document.querySelector<HTMLElement>("#stage")!;
const status = document.querySelector<HTMLElement>("#status")!;
const url = document.querySelector<HTMLElement>("#url")!;
const statsLine = document.querySelector<HTMLElement>("#stats")!;

const stats = { latencies: [] as number[], bytes: 0, batches: 0, snapshots: 0 };
Object.assign(window, { tandem: stats });

const setStatus = (text: string, live = false) => {
  status.textContent = text;
  status.classList.toggle("live", live);
};

let viewport = { width: 0, height: 0 };

const fit = () => {
  if (!viewport.width) return;
  const scale = Math.min(stage.clientWidth / viewport.width, stage.clientHeight / viewport.height, 1);
  frame.style.width = `${viewport.width}px`;
  frame.style.height = `${viewport.height}px`;
  frame.style.left = `${Math.max(0, (stage.clientWidth - viewport.width * scale) / 2)}px`;
  frame.style.transform = `scale(${scale})`;
};

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
};

const room = location.pathname.match(/^\/r\/([A-Za-z0-9_-]{16,64})$/)?.[1];

await new Promise((resolve) => {
  if (frame.contentDocument?.readyState === "complete" && frame.contentDocument.doctype) resolve(null);
  else frame.addEventListener("load", resolve, { once: true });
});

const doc = frame.contentDocument!;
for (const type of ["click", "auxclick", "submit"]) {
  doc.addEventListener(type, (event) => event.preventDefault(), true);
}

let channel: RTCDataChannel | null = null;
let peer: RTCPeerConnection | null = null;
let socket: WebSocket;
let ended = false;
let watchdog: ReturnType<typeof setTimeout> | undefined;

const retrySoon = () => {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (channel?.readyState !== "open") socket.close();
  }, 8000);
};
let offset: number | null = null;
const pongs: { rtt: number; offset: number }[] = [];
const encoder = new Encoder();

const send = (message: ViewerMessage) => {
  const open = channel;
  if (open?.readyState !== "open") return;
  encoder.send(message, (frames) => {
    if (open.readyState === "open") for (const part of frames) open.send(part as Uint8Array<ArrayBuffer>);
  });
};

const mirror = new Mirror(doc, () => send({ type: "resync" }));

const showSnapshot = (snapshot: Snapshot) => {
  mirror.applySnapshot(snapshot);
  stats.snapshots++;
  viewport = snapshot.viewport;
  url.textContent = snapshot.url;
  document.title = `Tandem ${new URL(snapshot.url).hostname}`;
  setStatus("Live", true);
  fit();
};

const onMessage = (message: HostMessage) => {
  if (message.type === "snapshot") showSnapshot(message.snapshot);
  else if (message.type === "batch") {
    if (!mirror.applyBatch(message.batch)) return;
    stats.batches++;
    requestAnimationFrame(() => {
      if (offset === null) return;
      stats.latencies.push(now() + offset - message.since);
      if (stats.latencies.length > 10_000) stats.latencies.splice(0, 5_000);
    });
  } else if (message.type === "pong") {
    const received = now();
    const rtt = received - message.sent;
    pongs.push({ rtt, offset: message.host + rtt / 2 - received });
    if (pongs.length > 20) pongs.shift();
    offset = pongs.reduce((best, pong) => (pong.rtt < best.rtt ? pong : best)).offset;
  } else if (message.type === "waiting") setStatus("Page is loading");
  else if (message.type === "ended") {
    ended = true;
    closePeer();
    socket.close();
    setStatus("Sharing ended");
  }
};

const decoder = new Decoder((message, bytes) => {
  stats.bytes += bytes;
  onMessage(message as HostMessage);
});

const closePeer = () => {
  channel?.close();
  peer?.close();
  channel = null;
  peer = null;
};

const signal = (data: SignalData) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "signal", to: "host", data }));
};

const newPeer = () => {
  const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  connection.onicecandidate = ({ candidate }) => {
    if (candidate) signal({ candidate: candidate.toJSON() });
  };
  connection.onconnectionstatechange = () => {
    if (connection !== peer) return;
    if (connection.connectionState === "failed") {
      setStatus("Reconnecting");
      closePeer();
      socket.close();
    }
  };
  connection.ondatachannel = ({ channel: opened }) => {
    opened.binaryType = "arraybuffer";
    opened.onmessage = ({ data }) => decoder.push(data as ArrayBuffer);
    opened.onopen = () => {
      clearTimeout(watchdog);
      send({ type: "ping", sent: now() });
    };
    channel = opened;
  };
  return connection;
};

let signals: Promise<void> = Promise.resolve();

const handleSignal = async (data: SignalData) => {
  if ("description" in data) {
    if (data.description.type === "offer") {
      closePeer();
      peer = newPeer();
    }
    if (!peer) return;
    await peer.setRemoteDescription(data.description);
    if (data.description.type === "offer") {
      await peer.setLocalDescription();
      signal({ description: peer.localDescription!.toJSON() });
    }
  } else if (peer) {
    await peer.addIceCandidate(data.candidate).catch(() => {});
  }
};

const connect = () => {
  socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/rooms/${room}/ws?role=viewer`);
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data as string) as SignalFromServer;
    if (message.type === "welcome") {
      setStatus(message.host ? "Connecting" : "Waiting for the host");
      if (message.host) retrySoon();
    } else if (message.type === "host-back") retrySoon();
    else if (message.type === "host-left") {
      closePeer();
      setStatus("Host disconnected");
    } else if (message.type === "signal") {
      signals = signals.then(() => handleSignal(message.data)).catch(() => {});
    }
  };
  socket.onclose = ({ code }) => {
    clearTimeout(watchdog);
    if (code === 4001) {
      ended = true;
      closePeer();
      setStatus("Sharing ended");
    }
    if (!ended) {
      closePeer();
      setTimeout(connect, 1000);
    }
  };
};

if (room) {
  connect();
  setInterval(() => send({ type: "ping", sent: now() }), 2000);
  setInterval(() => {
    const recent = stats.latencies.slice(-200);
    statsLine.textContent = recent.length
      ? `${Math.round(percentile(recent, 50))} ms p50, ${(stats.bytes / 1024).toFixed(0)} KB received`
      : "";
  }, 1000);
} else {
  setStatus("Open a share link to watch");
}

new ResizeObserver(fit).observe(stage);
