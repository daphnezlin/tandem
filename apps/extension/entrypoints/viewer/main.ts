import { Mirror, type Snapshot } from "@tandem/mirror";
import type { FromViewer, ToViewer } from "../../src/messages.ts";

const tabId = Number(new URLSearchParams(location.search).get("tab"));
const frame = document.querySelector<HTMLIFrameElement>("#frame")!;
const stage = document.querySelector<HTMLElement>("#stage")!;
const status = document.querySelector<HTMLElement>("#status")!;
const url = document.querySelector<HTMLElement>("#url")!;

let viewport = { width: 0, height: 0 };
let ended = false;
let port: Browser.runtime.Port;

const send = (message: FromViewer) => port.postMessage(message);

const setStatus = (text: string, live = false) => {
  status.textContent = text;
  status.classList.toggle("live", live);
};

const fit = () => {
  if (!viewport.width) return;
  const scale = Math.min(stage.clientWidth / viewport.width, stage.clientHeight / viewport.height, 1);
  frame.style.width = `${viewport.width}px`;
  frame.style.height = `${viewport.height}px`;
  frame.style.left = `${Math.max(0, (stage.clientWidth - viewport.width * scale) / 2)}px`;
  frame.style.transform = `scale(${scale})`;
};

await new Promise((resolve) => {
  if (frame.contentDocument?.readyState === "complete" && frame.contentDocument.doctype) resolve(null);
  else frame.addEventListener("load", resolve, { once: true });
});

const doc = frame.contentDocument!;
for (const type of ["click", "auxclick", "submit"]) {
  doc.addEventListener(type, (event) => event.preventDefault(), true);
}

const mirror = new Mirror(doc, () => send({ type: "resync" }));

const showSnapshot = (snapshot: Snapshot) => {
  mirror.applySnapshot(snapshot);
  viewport = snapshot.viewport;
  url.textContent = snapshot.url;
  document.title = `Tandem ${new URL(snapshot.url).hostname}`;
  setStatus("Live", true);
  fit();
};

const connect = () => {
  port = browser.runtime.connect({ name: `viewer:${tabId}` });
  port.onMessage.addListener((message: ToViewer) => {
    if (message.type === "snapshot") showSnapshot(message.snapshot);
    else if (message.type === "batch") mirror.applyBatch(message.batch);
    else if (message.type === "waiting") setStatus("Waiting for the page");
    else if (message.type === "ended") {
      ended = true;
      setStatus("Sharing ended");
      port.disconnect();
    }
  });
  port.onDisconnect.addListener(() => {
    void browser.runtime.lastError;
    if (!ended) setTimeout(connect, 200);
  });
};

connect();
setInterval(() => {
  if (!ended) send({ type: "ping" });
}, 20_000);
new ResizeObserver(fit).observe(stage);
