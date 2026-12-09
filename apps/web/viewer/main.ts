import {
  Mirror,
  anchorFor,
  applyScrollPosition,
  elementOf,
  pointFor,
  type Anchor,
  type ControlAction,
  type ScrollPosition,
  type Snapshot,
} from "@tandem/mirror";
import {
  Decoder,
  Encoder,
  ICE_SERVERS,
  now,
  type Cursor,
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
const modeBadge = document.querySelector<HTMLElement>("#mode")!;
const cursorLayer = document.querySelector<HTMLElement>("#cursors")!;
const followButton = document.querySelector<HTMLButtonElement>("#follow")!;

const clientId = (() => {
  try {
    const saved = sessionStorage.getItem("tandem-client");
    if (saved) return saved;
    const created = crypto.randomUUID();
    sessionStorage.setItem("tandem-client", created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
})();

const stats = {
  latencies: [] as number[],
  bytes: 0,
  batches: 0,
  snapshots: 0,
  upgraded: 0,
  rtt: 0,
  pointerdowns: {} as Record<string, number>,
  tapsSent: 0,
};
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
for (const type of ["auxclick", "submit"]) {
  doc.addEventListener(type, (event) => event.preventDefault(), true);
}

let control = false;
let me = "";
let following = true;
let hostScroll: ScrollPosition | null = null;
let followFrame = 0;

const follow = () => {
  followFrame = 0;
  if (following && hostScroll) applyScrollPosition(doc, hostScroll, (id) => mirror.nodeOf(id));
};

const followSoon = () => {
  if (following && hostScroll && !followFrame) followFrame = requestAnimationFrame(follow);
};

const setFollowing = (on: boolean) => {
  following = on;
  followButton.hidden = on;
  if (on) follow();
};

followButton.addEventListener("click", () => setFollowing(true));

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", " ", "ArrowUp", "ArrowDown"]);

doc.addEventListener("wheel", () => setFollowing(false), { capture: true, passive: true });
doc.addEventListener("touchmove", () => setFollowing(false), { capture: true, passive: true });
doc.addEventListener(
  "keydown",
  (event) => {
    const typing = (event.composedPath()[0] as Element).closest?.("input, textarea, select, [contenteditable]");
    if (!typing && SCROLL_KEYS.has(event.key)) setFollowing(false);
  },
  true,
);

let channel: RTCDataChannel | null = null;
let peer: RTCPeerConnection | null = null;
let socket: WebSocket;
let ended = false;
let watchdog: ReturnType<typeof setTimeout> | undefined;
const forced = new URLSearchParams(location.search).has("relay");
let relayed = forced;
let relayReason = forced ? "forced" : "";

const DIRECT_TIMEOUT_MS = 3000;
let offset: number | null = null;
let iceServers: RTCIceServer[] = ICE_SERVERS;
const pongs: { rtt: number; offset: number }[] = [];
const encoder = new Encoder();

const send = (message: ViewerMessage) => {
  if (relayed || channel?.readyState !== "open") {
    const relay = socket;
    if (relay?.readyState !== WebSocket.OPEN) return;
    encoder.send(message, (frames) => {
      if (relay.readyState === WebSocket.OPEN) for (const part of frames) relay.send(part as Uint8Array<ArrayBuffer>);
    });
    return;
  }
  const open = channel;
  if (open?.readyState !== "open") return;
  encoder.send(message, (frames) => {
    if (open.readyState === "open") for (const part of frames) open.send(part as Uint8Array<ArrayBuffer>);
  });
};

const mirror = new Mirror(
  doc,
  () => send({ type: "resync" }),
  (el) => control && el === doc.activeElement,
);

const idOf = (node: Node) => mirror.idFor(node);

const act = (action: ControlAction) => {
  if (control) send({ type: "control", action });
};

const ARROW = `<svg width="18" height="22" viewBox="0 0 18 22"><path d="M2 2l14 8.5-6.5 1.8L6.6 19z" fill="currentColor" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
const cursors = new Map<string, Cursor>();
const drawn = new Map<string, HTMLElement>();
let cursorFrame = 0;

const drawCursors = () => {
  cursorFrame = 0;
  const frameBox = frame.getBoundingClientRect();
  const stageBox = stage.getBoundingClientRect();
  const scale = viewport.width ? frameBox.width / viewport.width : 1;
  for (const [peer, el] of drawn) {
    if (cursors.has(peer)) continue;
    el.remove();
    drawn.delete(peer);
  }
  for (const cursor of cursors.values()) {
    let el = drawn.get(cursor.peer);
    if (!el) {
      el = document.createElement("div");
      el.className = "cursor";
      el.innerHTML = `${ARROW}<span class="name"></span>`;
      cursorLayer.append(el);
      drawn.set(cursor.peer, el);
    }
    el.style.color = cursor.color;
    const name = el.querySelector<HTMLElement>(".name")!;
    name.textContent = cursor.name;
    name.style.background = cursor.color;
    const target = elementOf(mirror.nodeOf(cursor.id));
    el.hidden = !target?.isConnected;
    if (!target?.isConnected) continue;
    const point = pointFor(target, cursor.fx, cursor.fy);
    const x = frameBox.left - stageBox.left + point.x * scale;
    const y = frameBox.top - stageBox.top + point.y * scale;
    el.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
  }
  if (cursors.size) cursorFrame = requestAnimationFrame(drawCursors);
};

const showTap = (cursor: Cursor) => {
  const target = elementOf(mirror.nodeOf(cursor.id));
  if (!target?.isConnected) return;
  const frameBox = frame.getBoundingClientRect();
  const stageBox = stage.getBoundingClientRect();
  const scale = viewport.width ? frameBox.width / viewport.width : 1;
  const point = pointFor(target, cursor.fx, cursor.fy);
  const el = document.createElement("div");
  el.className = "tap";
  el.style.color = cursor.color;
  el.style.transform = `translate(${frameBox.left - stageBox.left + point.x * scale}px, ${frameBox.top - stageBox.top + point.y * scale}px)`;
  el.innerHTML = `<div class="ring"></div><span class="name"></span>`;
  const name = el.querySelector<HTMLElement>(".name")!;
  name.textContent = cursor.name;
  name.style.background = cursor.color;
  cursorLayer.append(el);
  setTimeout(() => el.remove(), 900);
};

const showCursors = () => {
  if (!cursorFrame) cursorFrame = requestAnimationFrame(drawCursors);
};

const setControl = (allowed: boolean) => {
  control = allowed;
  modeBadge.hidden = false;
  modeBadge.textContent = allowed ? "You can click and type" : "View only";
  modeBadge.classList.toggle("watching", !allowed);
};

let lastPointer = 0;
let pendingPointer: Anchor | null | undefined;
let pointerTimer: ReturnType<typeof setTimeout> | undefined;

const flushPointer = () => {
  pointerTimer = undefined;
  if (pendingPointer === undefined) return;
  lastPointer = performance.now();
  send({ type: "pointer", anchor: pendingPointer });
  pendingPointer = undefined;
};

const queuePointer = (anchor: Anchor | null) => {
  pendingPointer = anchor;
  const wait = 40 - (performance.now() - lastPointer);
  if (wait <= 0) flushPointer();
  else pointerTimer ??= setTimeout(flushPointer, wait);
};

doc.addEventListener(
  "pointermove",
  (event) => {
    if (event.pointerType === "touch") return;
    const target = event.composedPath()[0] as Node | undefined;
    if (target) queuePointer(anchorFor(target, event.clientX, event.clientY, idOf));
  },
  { capture: true, passive: true },
);
doc.addEventListener(
  "pointerdown",
  (event) => {
    stats.pointerdowns[event.pointerType] = (stats.pointerdowns[event.pointerType] ?? 0) + 1;
    if (event.pointerType !== "touch") return;
    const target = event.composedPath()[0] as Node | undefined;
    const anchor = target && anchorFor(target, event.clientX, event.clientY, idOf);
    if (!anchor) return;
    stats.tapsSent++;
    send({ type: "tap", anchor });
  },
  { capture: true, passive: true },
);

doc.addEventListener(
  "mouseout",
  (event) => {
    if (!event.relatedTarget) queuePointer(null);
  },
  true,
);

doc.addEventListener(
  "click",
  (event) => {
    event.preventDefault();
    const target = event.composedPath()[0] as Node | undefined;
    const anchor = target && anchorFor(target, event.clientX, event.clientY, idOf);
    if (anchor) act({ kind: "click", ...anchor });
  },
  true,
);

doc.addEventListener(
  "input",
  (event) => {
    const field = event.composedPath()[0] as HTMLInputElement;
    const id = idOf(field);
    if (id !== undefined && (field.tagName === "INPUT" || field.tagName === "TEXTAREA")) act({ kind: "input", id, value: field.value });
  },
  true,
);

doc.addEventListener(
  "change",
  (event) => {
    const field = event.composedPath()[0] as HTMLElement;
    const id = idOf(field);
    if (id === undefined) return;
    if (field.tagName === "SELECT") act({ kind: "select", id, index: (field as HTMLSelectElement).selectedIndex });
    else if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
      act({ kind: "input", id, value: (field as HTMLInputElement).value, commit: true });
    }
  },
  true,
);

doc.addEventListener(
  "keydown",
  (event) => {
    if (!control) {
      if (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete") event.preventDefault();
      return;
    }
    const target = event.composedPath()[0] as Node;
    const id = idOf(target);
    if (id === undefined || !["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    if (event.key === "Enter") event.preventDefault();
    act({ kind: "key", id, key: event.key });
  },
  true,
);

doc.addEventListener(
  "beforeinput",
  (event) => {
    if (!control) event.preventDefault();
  },
  true,
);

const showSnapshot = (snapshot: Snapshot) => {
  mirror.applySnapshot(snapshot);
  stats.snapshots++;
  viewport = snapshot.viewport;
  url.textContent = snapshot.url;
  document.title = `Tandem ${new URL(snapshot.url).hostname}`;
  setStatus(relayed ? "Live, relayed" : "Live", true);
  status.title = relayReason;
  hostScroll = null;
  Object.assign(stats, { relayReason });
  fit();
};

const onMessage = (message: HostMessage) => {
  if (message.type === "snapshot") showSnapshot(message.snapshot);
  else if (message.type === "batch") {
    if (!mirror.applyBatch(message.batch)) return;
    stats.batches++;
    followSoon();
    if (message.replay) return;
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
    const best = pongs.reduce((low, pong) => (pong.rtt < low.rtt ? pong : low));
    offset = best.offset;
    stats.rtt = best.rtt;
  } else if (message.type === "waiting") setStatus("Page is loading");
  else if (message.type === "control") setControl(message.allowed);
  else if (message.type === "cursor") {
    if (message.cursor.peer === me) return;
    cursors.set(message.cursor.peer, message.cursor);
    showCursors();
  } else if (message.type === "scroll") {
    hostScroll = message.position;
    if (following) follow();
  } else if (message.type === "tap") {
    if (message.cursor.peer !== me) showTap(message.cursor);
  } else if (message.type === "cursor-gone") {
    cursors.delete(message.peer);
    showCursors();
  } else if (message.type === "ended") {
    ended = true;
    closePeer();
    socket.close();
    cursors.clear();
    showCursors();
    setStatus("Sharing ended");
  }
};

const received = (message: unknown, bytes: number) => {
  stats.bytes += bytes;
  onMessage(message as HostMessage);
};
const decoder = new Decoder(received);
let relayDecoder = new Decoder(received);

const closePeer = () => {
  channel?.close();
  peer?.close();
  channel = null;
  peer = null;
};

const signal = (data: SignalData) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "signal", to: "host", data }));
};

const useRelay = (reason: string) => {
  relayReason = reason;
  clearTimeout(watchdog);
  if (forced) closePeer();
  relayed = true;
  relayDecoder = new Decoder(received);
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "relay" }));
  setStatus("Connecting through relay");
  send({ type: "ping", sent: now() });
};

const expectHost = () => {
  if (forced) {
    useRelay("forced");
    return;
  }
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (channel?.readyState !== "open") useRelay(`no direct connection after ${DIRECT_TIMEOUT_MS / 1000}s`);
  }, DIRECT_TIMEOUT_MS);
};

const newPeer = () => {
  const connection = new RTCPeerConnection({ iceServers });
  connection.onicecandidate = ({ candidate }) => {
    if (candidate) signal({ candidate: candidate.toJSON() });
  };
  connection.onconnectionstatechange = () => {
    if (connection !== peer) return;
    if (connection.connectionState === "failed" && !relayed) useRelay("direct connection failed");
  };
  connection.ondatachannel = ({ channel: opened }) => {
    opened.binaryType = "arraybuffer";
    opened.onmessage = ({ data }) => decoder.push(data as ArrayBuffer);
    opened.onopen = () => {
      clearTimeout(watchdog);
      if (relayed) {
        relayed = false;
        relayReason = "";
        stats.upgraded++;
        pongs.length = 0;
      }
      send({ type: "ping", sent: now() });
    };
    channel = opened;
  };
  return connection;
};

let signals: Promise<void> = Promise.resolve();

const handleSignal = async (data: SignalData) => {
  if (forced) return;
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
  socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/rooms/${room}/ws?role=viewer&client=${clientId}`);
  socket.binaryType = "arraybuffer";
  socket.onmessage = ({ data }) => {
    if (data instanceof ArrayBuffer) {
      if (relayed) relayDecoder.push(data);
      return;
    }
    const message = JSON.parse(data as string) as SignalFromServer;
    if (message.type === "welcome") {
      me = message.peer;
      iceServers = message.iceServers;
      setStatus(message.host ? "Connecting" : "Waiting for the host");
      if (message.host) expectHost();
    } else if (message.type === "host-back") expectHost();
    else if (message.type === "ended") {
      ended = true;
      closePeer();
      setStatus("Sharing ended");
    }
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
    const parts = [];
    if (recent.length) parts.push(`${Math.round(percentile(recent, 50))} ms p50`);
    if (stats.rtt) parts.push(`${Math.round(stats.rtt)} ms rtt`);
    parts.push(`${(stats.bytes / 1024).toFixed(0)} KB`);
    if (relayed) parts.push(relayReason);
    statsLine.textContent = parts.join(", ");
  }, 1000);
} else {
  setStatus("Open a share link to watch");
}

new ResizeObserver(fit).observe(stage);
