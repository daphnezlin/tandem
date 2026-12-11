import { ChangeRecorder, Mirror, shapeOf, splitSnapshot } from "../src/index.ts";

export async function frame(html: string, sandboxed = false): Promise<Document> {
  const iframe = document.createElement("iframe");
  if (sandboxed) iframe.setAttribute("sandbox", "allow-same-origin");
  const loaded = new Promise((resolve) => iframe.addEventListener("load", resolve, { once: true }));
  iframe.srcdoc = html;
  document.body.appendChild(iframe);
  await loaded;
  return iframe.contentDocument!;
}

export async function pair(html: string, options: { split?: boolean; height?: number } = {}) {
  const host = await frame(html);
  if (options.height) host.defaultView!.frameElement!.setAttribute("style", `width:400px;height:${options.height}px`);
  const viewer = await frame("<!doctype html><html><body></body></html>", true);
  const recorder = new ChangeRecorder(host, { schedule: () => {} });
  const mirror = new Mirror(viewer);
  const snapshot = recorder.start();
  const fills = options.split ? splitSnapshot(snapshot, (id) => recorder.registry.node(id), host.defaultView!) : [];
  mirror.applySnapshot(snapshot);
  mirror.applyFills(fills);
  const sync = () => {
    const batch = recorder.flush();
    if (batch) mirror.applyBatch(batch);
    return batch;
  };
  const same = () =>
    JSON.stringify(shapeOf(host.documentElement)) === JSON.stringify(shapeOf(viewer.documentElement));
  const dispose = () => {
    recorder.stop();
    host.defaultView?.frameElement?.remove();
    viewer.defaultView?.frameElement?.remove();
  };
  return { host, viewer, recorder, mirror, sync, same, dispose, snapshot, fills };
}
