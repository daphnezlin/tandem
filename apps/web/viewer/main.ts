import {
  CanvasPlayer,
  Mirror,
  anchorFor,
  applyScrollPosition,
  editableRoot,
  elementOf,
  placeCaret,
  pointFor,
  pointOf,
  selectedRange,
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

const frame = document.createElement("iframe");
frame.id = "frame";
frame.setAttribute("sandbox", "allow-same-origin allow-scripts");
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
  timing: {} as Record<string, number>,
  hostWaits: [] as number[],
  videoMessages: 0,
};

const mark = (step: string) => {
  stats.timing[step] ??= Math.round(performance.now());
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

const socketUrl = `${location.origin.replace(/^http/, "ws")}/api/rooms/${room}/ws?role=viewer&client=${clientId}`;
let early: { socket: WebSocket; buffered: MessageEvent[] } | null = null;
if (room) {
  const opening = new WebSocket(socketUrl);
  opening.binaryType = "arraybuffer";
  const buffered: MessageEvent[] = [];
  opening.onmessage = (event) => buffered.push(event);
  opening.onopen = () => mark("socket");
  early = { socket: opening, buffered };
}

const MIRROR_POLICY = "script-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const EMPTY_MIRROR = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${MIRROR_POLICY}"></head><body></body></html>`;

const workerReady = (async () => {
  if (!room || !("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("/sw.js");
    if (navigator.serviceWorker.controller) return;
    await Promise.race([
      new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true })),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch {}
})();

await workerReady;
frame.srcdoc = EMPTY_MIRROR;
stage.prepend(frame);

await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));

const doc = frame.contentDocument!;
let control = false;
let me = "";
let following = true;
let hostScroll: ScrollPosition | null = null;
const hostBoxes = new Map<number, { top: number; left: number }>();

const followBox = (id: number) => {
  const box = hostBoxes.get(id);
  const el = mirror.nodeOf(id);
  if (box && el?.nodeType === Node.ELEMENT_NODE) (el as Element).scrollTo({ top: box.top, left: box.left, behavior: "instant" });
};
let followFrame = 0;

const follow = () => {
  followFrame = 0;
  if (!following) return;
  if (hostScroll) applyScrollPosition(doc, hostScroll, (id) => mirror.nodeOf(id));
  for (const id of hostBoxes.keys()) followBox(id);
};

const followSoon = () => {
  if (following && (hostScroll || hostBoxes.size) && !followFrame) followFrame = requestAnimationFrame(follow);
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
  true,
);

const idOf = (node: Node) => mirror.idFor(node);

const act = (action: ControlAction, frameId?: number) => {
  if (control) send({ type: "control", action, frame: frameId });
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

type Edit = {
  root: HTMLElement;
  idIn: (node: Node) => number | undefined;
  fire: (action: ControlAction) => void;
  inputType: string;
  data?: string;
  range?: AbstractRange;
};

const deepActive = (doc: Document): Element | undefined => {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active ?? undefined;
};

const edits: Edit[] = [];
let editing: ReturnType<typeof setTimeout> | undefined;

const queueEdit = (edit: Edit) => {
  const last = edits.at(-1);
  if (last && last.root === edit.root && last.inputType === "insertText" && edit.inputType === "insertText" && edit.data) {
    last.data = (last.data ?? "") + edit.data;
  } else edits.push(edit);
  if (editing === undefined) sendEdit();
};

const sendEdit = () => {
  editing = undefined;
  const edit = edits.shift();
  if (!edit) return;
  const given = edit.range && edit.root.contains(edit.range.startContainer) ? edit.range : undefined;
  const range = given ?? selectedRange(edit.root);
  const id = edit.idIn(edit.root);
  const start = range && pointOf(range.startContainer, range.startOffset, edit.idIn);
  const end = range && pointOf(range.endContainer, range.endOffset, edit.idIn);
  if (id === undefined || !start || !end) {
    sendEdit();
    return;
  }
  edit.fire({ kind: "edit", id, inputType: edit.inputType, data: edit.data, start, end });
  editing = setTimeout(sendEdit, 2000);
};

const editDone = () => {
  clearTimeout(editing);
  editing = undefined;
  sendEdit();
};

const CONTROL_KEYS = ["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];

const captureInput = (target: Document, idIn: (node: Node) => number | undefined, frameId?: number) => {
  for (const type of ["auxclick", "submit"]) {
    target.addEventListener(type, (event) => event.preventDefault(), true);
  }
  const fire = (action: ControlAction) => act(action, frameId);
  target.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      const node = event.composedPath()[0] as Node | undefined;
      const anchor = node && anchorFor(node, event.clientX, event.clientY, idIn);
      if (anchor) fire({ kind: "click", ...anchor });
    },
    true,
  );
  target.addEventListener(
    "input",
    (event) => {
      const field = event.composedPath()[0] as HTMLInputElement;
      const id = idIn(field);
      if (id !== undefined && (field.tagName === "INPUT" || field.tagName === "TEXTAREA")) fire({ kind: "input", id, value: field.value });
    },
    true,
  );
  target.addEventListener(
    "change",
    (event) => {
      const field = event.composedPath()[0] as HTMLElement;
      const id = idIn(field);
      if (id === undefined) return;
      if (field.tagName === "SELECT") fire({ kind: "select", id, index: (field as HTMLSelectElement).selectedIndex });
      else if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
        fire({ kind: "input", id, value: (field as HTMLInputElement).value, commit: true });
      }
    },
    true,
  );
  target.addEventListener(
    "keydown",
    (event) => {
      if (!control) {
        if (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete") event.preventDefault();
        return;
      }
      const node = event.composedPath()[0] as Node;
      const id = idIn(node);
      if (id === undefined || !CONTROL_KEYS.includes(event.key)) return;
      if (event.key === "Enter" && editableRoot(node)) return;
      if (event.key === "Enter") event.preventDefault();
      fire({ kind: "key", id, key: event.key });
    },
    true,
  );
  target.addEventListener(
    "beforeinput",
    (event) => {
      if (!control) {
        event.preventDefault();
        return;
      }
      const input = event as InputEvent;
      const root = editableRoot(input.composedPath()[0] as Node);
      if (!root) return;
      event.preventDefault();
      const data = input.data ?? input.dataTransfer?.getData("text/plain") ?? undefined;
      queueEdit({ root, idIn, fire, inputType: input.inputType, data, range: input.getTargetRanges()[0] });
    },
    true,
  );
};

captureInput(doc, idOf);

type MirroredFrame = {
  parent: number | null;
  node: number | null;
  el: Element | null;
  mirror: Mirror | null;
  history: HostMessage[];
};

const childFrames = new Map<number, MirroredFrame>();

const mirrorOf = (frameId: number | null): Mirror | null => (frameId === 0 ? mirror : (childFrames.get(frameId ?? -1)?.mirror ?? null));

const frameEntry = (frameId: number) => {
  let entry = childFrames.get(frameId);
  if (!entry) {
    entry = { parent: null, node: null, el: null, mirror: null, history: [] };
    childFrames.set(frameId, entry);
  }
  return entry;
};

const applyToFrame = (entry: MirroredFrame, message: HostMessage) => {
  if (!entry.mirror) return;
  if (message.type === "snapshot") entry.mirror.applySnapshot(message.snapshot);
  else if (message.type === "fills") entry.mirror.applyFills(message.fills);
  else if (message.type === "batch") entry.mirror.applyBatch(message.batch);
};

const attachFrame = async (frameId: number, entry: MirroredFrame) => {
  const el = elementOf(mirrorOf(entry.parent)?.nodeOf(entry.node ?? -1));
  if (!el || (el.tagName !== "IFRAME" && el.tagName !== "FRAME") || entry.el === el) return;
  entry.el = el;
  entry.mirror = null;
  const box = el as HTMLIFrameElement;
  box.setAttribute("sandbox", "allow-same-origin allow-scripts");
  const loaded = new Promise((resolve) => box.addEventListener("load", resolve, { once: true }));
  box.srcdoc = EMPTY_MIRROR;
  await loaded;
  if (entry.el !== el || childFrames.get(frameId) !== entry || !box.contentDocument) return;
  const nested = box.contentDocument;
  entry.mirror = new Mirror(nested, () => send({ type: "resync" }), (field) => control && field === nested.activeElement, true);
  const nestedMirror = entry.mirror;
  captureInput(nested, (node) => nestedMirror.idFor(node), frameId);
  for (const message of entry.history) applyToFrame(entry, message);
  attachFrames();
  setTimeout(watchMedia, 0);
};

const attachFrames = () => {
  for (const [frameId, entry] of childFrames) void attachFrame(frameId, entry);
};

const onFrameMessage = (message: Extract<HostMessage, { type: "snapshot" | "fills" | "batch" }>, frameId: number) => {
  const entry = frameEntry(frameId);
  if (message.type === "snapshot") entry.history = [message];
  else if (entry.history.length < 5000) entry.history.push(message);
  applyToFrame(entry, message);
  attachFrames();
};

const primed = new WeakSet<HTMLVideoElement>();

const primeVideos = () => {
  for (const video of doc.querySelectorAll("video")) {
    if (primed.has(video)) continue;
    primed.add(video);
    video.muted = true;
    video.playsInline = true;
    if (video.readyState >= 2) continue;
    const stayPaused = video.paused;
    void video
      .play()
      .then(() => {
        if (stayPaused) video.pause();
      })
      .catch(() => {});
  }
};

const canvasPlayer = new CanvasPlayer((key) => send({ type: "keyframe", items: [key.split(":").map(Number) as [number, number]] }));
Object.assign(stats, { video: canvasPlayer.stats });

const canvasIn = (frameId: number, id: number) => () => {
  const el = elementOf(mirrorOf(frameId)?.nodeOf(id));
  return el?.tagName === "CANVAS" || el?.tagName === "VIDEO" ? (el as HTMLCanvasElement | HTMLVideoElement) : null;
};

const onScreen = new Set<string>();
const keyOf = new WeakMap<Element, string>();
const elementOfKey = new Map<string, Element>();
let lastVisible = "";
let visibleTimer: ReturnType<typeof setTimeout> | undefined;

const sendVisible = () => {
  visibleTimer = undefined;
  const items = [...onScreen].map((key) => key.split(":").map(Number) as [number, number]);
  const encoded = JSON.stringify(items);
  if (encoded === lastVisible) return;
  lastVisible = encoded;
  send({ type: "visible", items });
};

const visibility = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const key = keyOf.get(entry.target);
      if (!key) continue;
      if (entry.isIntersecting) onScreen.add(key);
      else onScreen.delete(key);
    }
    visibleTimer ??= setTimeout(sendVisible, 100);
  },
  { rootMargin: "300px" },
);

const watchMedia = () => {
  const roots: [number, Mirror, Document][] = [[0, mirror, doc]];
  for (const [frameId, entry] of childFrames) {
    const nested = (entry.el as HTMLIFrameElement | null)?.contentDocument;
    if (entry.mirror && nested) roots.push([frameId, entry.mirror, nested]);
  }
  const seen = new Set<string>();
  const walk = (frameId: number, owner: Mirror, root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.tagName === "CANVAS" || el.tagName === "VIDEO" || el.tagName === "IFRAME") {
        const id = owner.idFor(el);
        if (id === undefined) continue;
        const key = `${frameId}:${id}`;
        seen.add(key);
        if (keyOf.get(el) !== key) {
          keyOf.set(el, key);
          elementOfKey.set(key, el);
          visibility.observe(el);
        }
      }
      if (el.shadowRoot) walk(frameId, owner, el.shadowRoot);
    }
  };
  for (const [frameId, owner, root] of roots) walk(frameId, owner, root);
  for (const [key, el] of elementOfKey) {
    if (seen.has(key) && el.isConnected) continue;
    elementOfKey.delete(key);
    visibility.unobserve(el);
    onScreen.delete(key);
  }
  visibleTimer ??= setTimeout(sendVisible, 100);
};
setInterval(watchMedia, 1000);

const showSnapshot = (snapshot: Snapshot) => {
  mark("snapshot");
  mirror.applySnapshot(snapshot);
  stats.snapshots++;
  setTimeout(watchMedia, 0);
  viewport = snapshot.viewport;
  url.textContent = snapshot.url;
  document.title = `Tandem ${new URL(snapshot.url).hostname}`;
  setStatus(relayed ? "Live, relayed" : "Live", true);
  status.title = relayReason;
  primeVideos();
  hostScroll = null;
  mark("applied");
  if (document.visibilityState === "visible") requestAnimationFrame(() => mark("painted"));
  else mark("painted");
  hostBoxes.clear();
  Object.assign(stats, { relayReason });
  fit();
};

const assetRequests = new Map<number, { port: MessagePort; url: string }>();
let nextAsset = 1;

navigator.serviceWorker?.addEventListener("message", (event) => {
  const port = event.ports[0];
  const data = event.data as { type?: string; url?: string };
  if (data?.type !== "asset" || !port || typeof data.url !== "string") return;
  const id = nextAsset++;
  assetRequests.set(id, { port, url: data.url });
  setTimeout(() => assetRequests.delete(id), 15000);
  send({ type: "asset", id, url: data.url });
});

const answerAsset = (message: Extract<HostMessage, { type: "asset" }>) => {
  const request = assetRequests.get(message.id);
  assetRequests.delete(message.id);
  if (!request) return;
  const { port } = request;
  if (!message.ok || !message.data) {
    console.warn(`tandem couldn't get ${request.url} from the host: ${message.reason ?? "unknown"}`);
    port.postMessage(null);
    return;
  }
  const binary = atob(message.data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  port.postMessage({ bytes: bytes.buffer, mime: message.mime }, [bytes.buffer]);
};

const onMessage = (message: HostMessage) => {
  if ((message.type === "snapshot" || message.type === "fills" || message.type === "batch") && message.frame) {
    onFrameMessage(message, message.frame);
    return;
  }
  if (message.type === "frame") {
    const entry = frameEntry(message.frame);
    if (entry.parent !== message.parent || entry.node !== message.node) {
      entry.parent = message.parent;
      entry.node = message.node;
      entry.el = null;
    }
    attachFrames();
    return;
  }
  if (message.type === "frame-gone") {
    childFrames.delete(message.frame);
    return;
  }
  if (message.type === "snapshot") {
    showSnapshot(message.snapshot);
    attachFrames();
  }
  else if (message.type === "batch") {
    if (!mirror.applyBatch(message.batch)) return;
    if (childFrames.size) attachFrames();
    stats.batches++;
    if (message.sent && !message.replay) {
      stats.hostWaits.push(message.sent - message.since);
      if (stats.hostWaits.length > 1000) stats.hostWaits.splice(0, 500);
    }
    followSoon();
    primeVideos();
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
  } else if (message.type === "fills") {
    mirror.applyFills(message.fills);
    attachFrames();
    setTimeout(watchMedia, 0);
    mark("complete");
    primeVideos();
    followSoon();
  } else if (message.type === "asset") {
    answerAsset(message);
  } else if (message.type === "canvas") {
    stats.videoMessages++;
    canvasPlayer.play(`${message.frame ?? 0}:${message.id}`, message.message, canvasIn(message.frame ?? 0, message.id));
  } else if (message.type === "caret") {
    const target = mirrorOf(message.frame ?? 0);
    const node = message.caret ? target?.nodeOf(message.caret.anchor.id) : undefined;
    const root = editableRoot(node);
    const owner = node?.ownerDocument;
    if (target && owner && root && editableRoot(deepActive(owner)) === root) {
      placeCaret(owner.getSelection(), message.caret!, (id) => target.nodeOf(id));
    }
    for (const edit of edits) edit.range = undefined;
    editDone();
  } else if (message.type === "box-scroll") {
    hostBoxes.set(message.id, { top: message.top, left: message.left });
    if (following) followBox(message.id);
  } else if (message.type === "viewport") {
    viewport = { width: message.width, height: message.height };
    fit();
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

let inbox: Promise<void> = Promise.resolve();

const afterPaint = () =>
  document.visibilityState === "visible"
    ? new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
    : Promise.resolve();

const received = (message: unknown, bytes: number) => {
  stats.bytes += bytes;
  const hostMessage = message as HostMessage;
  if (hostMessage.type === "pong" || hostMessage.type === "asset") {
    onMessage(hostMessage);
    return;
  }
  if (hostMessage.type === "fills") inbox = inbox.then(afterPaint);
  inbox = inbox.then(() => onMessage(hostMessage)).catch(() => {});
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
  setStatus("Connecting");
  send({ type: "ping", sent: now() });
};

const expectHost = () => {
  if (forced) {
    useRelay("forced");
    return;
  }
  if (channel?.readyState === "open") return;
  useRelay("connecting directly");
  watchdog = setTimeout(() => {
    if (relayed) relayReason = `no direct connection after ${DIRECT_TIMEOUT_MS / 1000}s`;
  }, DIRECT_TIMEOUT_MS);
};

const newPeer = () => {
  const connection = new RTCPeerConnection({ iceServers });
  connection.onicecandidate = ({ candidate }) => {
    if (candidate) signal({ candidate: candidate.toJSON() });
  };
  connection.onconnectionstatechange = () => {
    if (connection !== peer) return;
    if (connection.connectionState !== "failed") return;
    if (relayed) relayReason = "direct connection failed";
    else useRelay("direct connection failed");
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
  const reuse = early && early.socket.readyState <= WebSocket.OPEN ? early : null;
  early = null;
  socket = reuse?.socket ?? new WebSocket(socketUrl);
  socket.binaryType = "arraybuffer";
  socket.onmessage = ({ data }) => {
    if (data instanceof ArrayBuffer) {
      if (relayed) relayDecoder.push(data);
      return;
    }
    const message = JSON.parse(data as string) as SignalFromServer;
    if (message.type === "welcome") {
      mark("welcome");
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
  for (const event of reuse?.buffered ?? []) socket.onmessage(event);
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

let showTiming = false;
statsLine.addEventListener("click", () => {
  showTiming = !showTiming;
});

if (room) {
  connect();
  setInterval(() => send({ type: "ping", sent: now() }), 2000);
  setInterval(() => {
    const recent = stats.latencies.slice(-200);
    const parts = [];
    if (showTiming) {
      const { socket, welcome, snapshot, painted, complete } = stats.timing;
      const waits = stats.hostWaits.slice(-200);
      const hostWait = waits.length ? `, host wait ${Math.round(percentile(waits, 50))}` : "";
      const video = canvasPlayer.stats;
      statsLine.textContent = `page ${socket ?? "-"}, joined ${welcome ?? "-"}, data ${snapshot ?? "-"}, ready ${painted ?? "-"}, rest ${complete ?? "-"}${hostWait} ms, video ${stats.videoMessages} in, ${video.decoded} shown, ${video.errors} errors${video.lastError ? ` (${video.lastError})` : ""}`;
      return;
    }
    if (!recent.length && stats.timing.painted) parts.push(`ready in ${stats.timing.painted} ms`);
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
