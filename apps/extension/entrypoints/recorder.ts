import { CANVAS_CONTROL, CANVAS_EVENT, CANVAS_SHOW, ChangeRecorder, Controller, anchorFor, caretOf, scrollPosition, selectedRange, splitSnapshot, type Anchor, type ControlAction } from "@tandem/mirror";
import { now } from "@tandem/wire";
import type { RecorderMessage, ToRecorder } from "../src/messages.ts";
import { declaredFonts, fetchBytes, toBase64 } from "../src/assets.ts";
import { Overlay } from "../src/overlay.ts";

const RUNNING = Symbol.for("tandem.recorder");
const POINTER_MS = 40;
const MIN_FRAME = 40;

type FrameMessage = { tandem?: string; id?: unknown; token?: unknown };

export default defineUnlistedScript(() => {
  const flags = globalThis as unknown as Record<symbol, boolean>;
  if (flags[RUNNING]) return;
  flags[RUNNING] = true;
  const top = window === window.top;
  const small = () => document.visibilityState === "visible" && (innerWidth < MIN_FRAME || innerHeight < MIN_FRAME);
  if (top || !small()) {
    record(flags, top);
    return;
  }
  const grow = () => {
    if (small()) return;
    removeEventListener("resize", grow);
    document.removeEventListener("visibilitychange", grow);
    record(flags, top);
  };
  addEventListener("resize", grow);
  document.addEventListener("visibilitychange", grow);
});

function record(flags: Record<symbol, boolean>, top: boolean) {
  const token = crypto.randomUUID();
  let linked = false;

  let recorder: ChangeRecorder | null = null;
  let controller: Controller | null = null;
  let stopped = false;
  let frozen = false;
  let port: Browser.runtime.Port;
  const overlay = new Overlay(() => recorder?.registry ?? null);
  const loaded = new Set<string>();
  performance.setResourceTimingBufferSize(5000);
  const resources = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) loaded.add(entry.name);
  });
  resources.observe({ type: "resource", buffered: true });
  for (const entry of performance.getEntriesByType("resource")) loaded.add(entry.name);
  const wasLoaded = (url: string) => {
    if (loaded.has(url)) return true;
    for (const entry of performance.getEntriesByName(url)) loaded.add(entry.name);
    return loaded.has(url) || declaredFonts(document).has(url);
  };

  const send = (message: RecorderMessage) => port.postMessage(message);

  const wake = (frame: HTMLIFrameElement) => {
    if (frame.loading === "lazy") frame.loading = "eager";
  };

  const canvases = (command: "start" | "stop" | "key" | "tick" | "high" | "low") => document.dispatchEvent(new CustomEvent(CANVAS_CONTROL, { detail: command }));

  const onCanvas = (event: Event) => {
    const raw = (event as CustomEvent).detail;
    const id = recorder?.registry.get(event.composedPath()[0] as Node);
    if (id === undefined || typeof raw !== "string") return;
    send({ type: "canvas", id, message: JSON.parse(raw) });
  };
  document.addEventListener(CANVAS_EVENT, onCanvas, true);

  const tick = () =>
    new Promise<void>((done) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => done();
      channel.port2.postMessage(null);
    });

  const control = async (peer: string, action: ControlAction) => {
    const applied = controller?.apply(peer, action) ?? false;
    if (action.kind !== "edit") return;
    if (applied) {
      await tick();
      await tick();
    }
    if (!recorder) return;
    recorder.flush();
    const registry = recorder.registry;
    const root = registry.node(action.id);
    const caret = applied && root ? caretOf(selectedRange(root), (node) => registry.get(node)) : null;
    send({ type: "caret", peer, caret });
  };

  const fetchAsset = async (id: number, url: string) => {
    if (!wasLoaded(url)) {
      send({ type: "asset-data", id, ok: false, reason: "the page never loaded or declared it", loaded: false });
      return;
    }
    const fetched = await fetchBytes(url, "same-origin");
    if (fetched.ok) send({ type: "asset-data", id, ok: true, data: toBase64(fetched.bytes) });
    else send({ type: "asset-data", id, ok: false, reason: fetched.reason, loaded: true });
  };

  const shadowRoots = new Set<ShadowRoot>();

  const watchShadow = (root: ShadowRoot) => {
    if (shadowRoots.has(root)) return;
    shadowRoots.add(root);
    if (top) root.addEventListener("scroll", onBoxScroll, { capture: true, passive: true });
  };

  const begin = () => {
    recorder?.stop();
    recorder = new ChangeRecorder(document, {
      hooks: "events",
      onShadowRoot: watchShadow,
      onBatch: (batch, stats) => send({ type: "batch", batch, since: stats.since, sent: now() }),
    });
    controller = new Controller(recorder.registry);
    const registry = recorder.registry;
    const snapshot = recorder.start();
    const fills = splitSnapshot(snapshot, (id) => registry.node(id), window);
    send({ type: "snapshot", snapshot, fills, since: now() });
    for (const el of frameElements()) tellChild(el);
    if (!top) return;
    sendScroll();
    for (const root of [document, ...shadowRoots]) {
      for (const el of root.querySelectorAll("*")) {
        if (el !== document.documentElement && el !== document.body && (el.scrollTop || el.scrollLeft)) sendBox(el);
      }
    }
  };

  const frameElements = () => {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of shadowRoots) {
      if (root.host.isConnected) roots.push(root);
      else shadowRoots.delete(root);
    }
    return roots.flatMap((root) => [...root.querySelectorAll<HTMLIFrameElement>("iframe, frame")]);
  };

  const tellChild = (el: HTMLIFrameElement) => {
    const id = recorder?.registry.get(el);
    if (id !== undefined) el.contentWindow?.postMessage({ tandem: "frame-id", id, token }, "*");
  };

  const onFrameMessage = (event: MessageEvent) => {
    const data = event.data as FrameMessage | null;
    if (!data || typeof data !== "object") return;
    if (data.tandem === "which-frame") {
      const el = frameElements().find((frame) => frame.contentWindow === event.source);
      if (el) tellChild(el);
    } else if (data.tandem === "frame-id" && !top && event.source === window.parent && typeof data.id === "number") {
      linked = true;
      send({ type: "link", parentToken: String(data.token), node: data.id });
    }
  };

  const askParent = (tries = 10) => {
    if (top || linked || stopped || tries === 0) return;
    window.parent.postMessage({ tandem: "which-frame" }, "*");
    setTimeout(() => askParent(tries - 1), 1000);
  };

  addEventListener("message", onFrameMessage);

  const boxTimers = new Map<Element, ReturnType<typeof setTimeout>>();

  const sendBox = (el: Element) => {
    boxTimers.delete(el);
    const id = recorder?.registry.get(el);
    if (id !== undefined) send({ type: "box-scroll", id, top: el.scrollTop, left: el.scrollLeft });
  };

  const onBoxScroll = (event: Event) => {
    const el = event.target;
    if (!(el instanceof Element) || el === document.documentElement || boxTimers.has(el)) return;
    boxTimers.set(el, setTimeout(() => sendBox(el), POINTER_MS));
  };

  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = 0;

  const sendScroll = () => {
    scrollTimer = undefined;
    if (!recorder) return;
    lastScroll = performance.now();
    const registry = recorder.registry;
    send({ type: "scroll", position: scrollPosition(document, (node) => registry.get(node)) });
  };

  const onScroll = () => {
    const wait = POINTER_MS - (performance.now() - lastScroll);
    if (wait <= 0) sendScroll();
    else scrollTimer ??= setTimeout(sendScroll, wait);
  };

  let lastPointer = 0;
  let pending: Anchor | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flushPointer = () => {
    timer = undefined;
    if (pending === undefined || !recorder) return;
    lastPointer = performance.now();
    send({ type: "pointer", anchor: pending });
    pending = undefined;
  };

  const queuePointer = (anchor: Anchor | null) => {
    pending = anchor;
    const wait = POINTER_MS - (performance.now() - lastPointer);
    if (wait <= 0) flushPointer();
    else timer ??= setTimeout(flushPointer, wait);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!event.isTrusted || !recorder) return;
    const target = event.composedPath()[0] as Node | undefined;
    if (!target) return;
    const registry = recorder.registry;
    queuePointer(anchorFor(target, event.clientX, event.clientY, (node) => registry.get(node)));
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (event.isTrusted) queuePointer(null);
  };

  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => send({ type: "viewport", width: innerWidth, height: innerHeight }), 100);
  };

  if (top) {
    addEventListener("resize", onResize, { passive: true });
    addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("scroll", onBoxScroll, { capture: true, passive: true });
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
  }

  const end = () => {
    stopped = true;
    canvases("stop");
    document.removeEventListener(CANVAS_EVENT, onCanvas, true);
    recorder?.stop();
    recorder = null;
    controller = null;
    overlay.remove();
    resources.disconnect();
    removeEventListener("message", onFrameMessage);
    removeEventListener("resize", onResize);
    removeEventListener("pointermove", onPointerMove, { capture: true });
    removeEventListener("scroll", onScroll);
    document.removeEventListener("scroll", onBoxScroll, { capture: true });
    for (const root of shadowRoots) root.removeEventListener("scroll", onBoxScroll, { capture: true });
    shadowRoots.clear();
    document.documentElement.removeEventListener("pointerleave", onPointerLeave);
    flags[RUNNING] = false;
  };

  const connect = () => {
    try {
      port = browser.runtime.connect({ name: "host" });
    } catch {
      end();
      return;
    }
    port.onMessage.addListener((message: ToRecorder) => {
      if (message.type === "resync") begin();
      else if (message.type === "control") void control(message.peer, message.action);
      else if (message.type === "leave") controller?.leave(message.peer);
      else if (message.type === "cursors") overlay.render(message.cursors);
      else if (message.type === "tap") overlay.tap(message.cursor);
      else if (message.type === "fetch-asset") void fetchAsset(message.id, message.url);
      else if (message.type === "canvas-key" && message.ids) {
        for (const id of message.ids) recorder?.registry.node(id)?.dispatchEvent(new CustomEvent(CANVAS_SHOW, { detail: "key", composed: true }));
      } else if (message.type === "canvas-key") {
        canvases("start");
        canvases("key");
      } else if (message.type === "canvas-stop") canvases("stop");
      else if (message.type === "canvas-tick") canvases("tick");
      else if (message.type === "canvas-quality") canvases(message.high ? "high" : "low");
      else if (message.type === "canvas-visible") {
        for (const [ids, detail] of [[message.show, "show"], [message.hide, "hide"]] as const) {
          for (const id of ids) {
            const node = recorder?.registry.node(id);
            if (node instanceof HTMLIFrameElement) {
              if (detail === "show") wake(node);
            } else node?.dispatchEvent(new CustomEvent(CANVAS_SHOW, { detail, composed: true }));
          }
        }
      }
      else if (message.type === "stop") {
        end();
        port.disconnect();
      }
    });
    port.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      canvases("stop");
      recorder?.stop();
      recorder = null;
      if (!stopped && !frozen) setTimeout(connect, 200);
    });
    send({ type: "token", token });
    begin();
    linked = false;
    askParent();
  };

  addEventListener("pagehide", (event) => {
    if (!event.persisted || stopped) return;
    frozen = true;
    canvases("stop");
    recorder?.stop();
    recorder = null;
    port.disconnect();
  });

  addEventListener("pageshow", (event) => {
    if (!event.persisted || stopped || !frozen) return;
    frozen = false;
    connect();
  });

  connect();
}
