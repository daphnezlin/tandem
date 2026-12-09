import { ChangeRecorder, Controller, anchorFor, scrollPosition, type Anchor } from "@tandem/mirror";
import { now } from "@tandem/wire";
import type { RecorderMessage, ToRecorder } from "../src/messages.ts";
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

  const send = (message: RecorderMessage) => port.postMessage(message);

  const begin = () => {
    recorder?.stop();
    recorder = new ChangeRecorder(document, {
      hooks: "events",
      onBatch: (batch, stats) => send({ type: "batch", batch, since: stats.since }),
    });
    controller = new Controller(recorder.registry);
    send({ type: "snapshot", snapshot: recorder.start(), since: now() });
    sendScroll();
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
  document.documentElement.addEventListener("pointerleave", onPointerLeave);

  const end = () => {
    stopped = true;
    recorder?.stop();
    recorder = null;
    controller = null;
    overlay.remove();
    removeEventListener("pointermove", onPointerMove, { capture: true });
    removeEventListener("scroll", onScroll);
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
