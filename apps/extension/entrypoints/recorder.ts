import { ChangeRecorder } from "@tandem/mirror";
import { now } from "@tandem/wire";
import type { RecorderMessage, ToRecorder } from "../src/messages.ts";

const RUNNING = Symbol.for("tandem.recorder");

export default defineUnlistedScript(() => {
  const flags = globalThis as unknown as Record<symbol, boolean>;
  if (flags[RUNNING]) return;
  flags[RUNNING] = true;

  let recorder: ChangeRecorder | null = null;
  let stopped = false;
  let frozen = false;
  let port: Browser.runtime.Port;

  const send = (message: RecorderMessage) => port.postMessage(message);

  const begin = () => {
    recorder?.stop();
    recorder = new ChangeRecorder(document, {
      hooks: "events",
      onBatch: (batch, stats) => send({ type: "batch", batch, since: stats.since }),
    });
    send({ type: "snapshot", snapshot: recorder.start(), since: now() });
  };

  const end = () => {
    stopped = true;
    recorder?.stop();
    recorder = null;
    flags[RUNNING] = false;
  };

  const connect = () => {
    port = browser.runtime.connect({ name: "host" });
    port.onMessage.addListener((message: ToRecorder) => {
      if (message.type === "resync") begin();
      if (message.type === "stop") {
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
