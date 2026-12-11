import { ChangeRecorder, Controller, anchorFor, scrollPosition, splitSnapshot, type Anchor } from "@tandem/mirror";
import { now } from "@tandem/wire";
import type { RecorderMessage, ToRecorder } from "../src/messages.ts";
import { declaredFonts, fetchBytes, toBase64 } from "../src/assets.ts";
import { Overlay } from "../src/overlay.ts";

const RUNNING = Symbol.for("tandem.recorder");
const POINTER_MS = 40;

export default defineUnlistedScript(() => {
  const flags = globalThis as unknown as Record<symbol, boolean>;
  if (flags[RUNNING]) return;
  flags[RUNNING] = true;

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

  const fetchAsset = async (id: number, url: string) => {
    if (!wasLoaded(url)) {
      send({ type: "asset-data", id, ok: false, reason: "the page never loaded or declared it", loaded: false });
      return;
    }
    const fetched = await fetchBytes(url, "same-origin");
    if (fetched.ok) send({ type: "asset-data", id, ok: true, data: toBase64(fetched.bytes) });
    else send({ type: "asset-data", id, ok: false, reason: fetched.reason, loaded: true });
  };

  const begin = () => {
    recorder?.stop();
    recorder = new ChangeRecorder(document, {
      hooks: "events",
      onBatch: (batch, stats) => send({ type: "batch", batch, since: stats.since }),
    });
    controller = new Controller(recorder.registry);
    const registry = recorder.registry;
    const snapshot = recorder.start();
    const fills = splitSnapshot(snapshot, (id) => registry.node(id), window);
    send({ type: "snapshot", snapshot, fills, since: now() });
    sendScroll();
    for (const el of document.querySelectorAll("*")) {
      if (el !== document.documentElement && el !== document.body && (el.scrollTop || el.scrollLeft)) sendBox(el);
    }
  };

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

  addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("scroll", onBoxScroll, { capture: true, passive: true });
  document.documentElement.addEventListener("pointerleave", onPointerLeave);

  const end = () => {
    stopped = true;
    recorder?.stop();
    recorder = null;
    controller = null;
    overlay.remove();
    resources.disconnect();
    removeEventListener("pointermove", onPointerMove, { capture: true });
    removeEventListener("scroll", onScroll);
    document.removeEventListener("scroll", onBoxScroll, { capture: true });
    document.documentElement.removeEventListener("pointerleave", onPointerLeave);
    flags[RUNNING] = false;
  };

  const connect = () => {
    port = browser.runtime.connect({ name: "host" });
    port.onMessage.addListener((message: ToRecorder) => {
      if (message.type === "resync") begin();
      else if (message.type === "control") controller?.apply(message.peer, message.action);
      else if (message.type === "leave") controller?.leave(message.peer);
      else if (message.type === "cursors") overlay.render(message.cursors);
      else if (message.type === "tap") overlay.tap(message.cursor);
      else if (message.type === "fetch-asset") void fetchAsset(message.id, message.url);
      else if (message.type === "stop") {
        end();
        port.disconnect();
      }
    });
    port.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      recorder?.stop();
      recorder = null;
      if (!stopped && !frozen) setTimeout(connect, 200);
    });
    begin();
  };

  addEventListener("pagehide", (event) => {
    if (!event.persisted || stopped) return;
    frozen = true;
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
});
