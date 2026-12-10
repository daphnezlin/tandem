import { describe, expect, it } from "vitest";
import { ChangeRecorder, Mirror, applyScrollPosition, scrollPosition } from "../src/index.ts";
import { frame } from "./helpers.ts";

const rows = Array.from({ length: 200 }, (_, i) => `<p id="r${i}" style="height:${30 + (i % 7)}px;margin:0">row ${i}</p>`).join("");

async function setup(html: string) {
  const host = await frame(html);
  host.defaultView!.frameElement!.setAttribute("style", "width:400px;height:300px");
  const recorder = new ChangeRecorder(host, { schedule: () => {} });
  const viewer = await frame("<!doctype html><html><body></body></html>", true);
  viewer.defaultView!.frameElement!.setAttribute("style", "width:400px;height:300px");
  const mirror = new Mirror(viewer);
  mirror.applySnapshot(recorder.start());
  return { host, viewer, recorder, mirror };
}

describe("follow scrolling", () => {
  it("puts the same element at the same spot even when the viewer's layout is taller", async () => {
    const { host, viewer, recorder, mirror } = await setup(`<!doctype html><html><body style="margin:0">${rows}</body></html>`);
    host.defaultView!.scrollTo(0, 2345);
    const position = scrollPosition(host, (node) => recorder.registry.get(node));
    expect(position.id).not.toBeNull();

    const style = viewer.createElement("style");
    style.textContent = "p { padding-top: 3px }";
    viewer.head.append(style);
    applyScrollPosition(viewer, position, (id) => mirror.nodeOf(id));

    const hostTarget = recorder.registry.node(position.id!) as Element;
    const viewerTarget = mirror.nodeOf(position.id!) as Element;
    expect(viewerTarget.id).toBe(hostTarget.id);
    expect(viewerTarget.getBoundingClientRect().top).toBeCloseTo(hostTarget.getBoundingClientRect().top, 0);
    expect(viewer.defaultView!.scrollY).toBeGreaterThan(host.defaultView!.scrollY);
  });

  it("ignores fixed and sticky headers when picking the anchor", async () => {
    const { host, recorder } = await setup(
      `<!doctype html><html><body style="margin:0"><header style="position:fixed;top:0;left:0;right:0;height:120px;background:#eee"><b>menu</b></header>${rows}</body></html>`,
    );
    host.defaultView!.scrollTo(0, 1000);
    const position = scrollPosition(host, (node) => recorder.registry.get(node));
    const anchor = recorder.registry.node(position.id!) as Element;
    expect(anchor.tagName).toBe("P");
  });

  it("falls back to the raw offset when the anchor is gone", async () => {
    const { host, viewer, recorder, mirror } = await setup(`<!doctype html><html><body style="margin:0">${rows}</body></html>`);
    host.defaultView!.scrollTo(0, 800);
    const position = scrollPosition(host, (node) => recorder.registry.get(node));
    applyScrollPosition(viewer, { ...position, id: 999_999 }, (id) => mirror.nodeOf(id));
    expect(viewer.defaultView!.scrollY).toBe(800);
  });

  it("goes to the top when the host is at the top, whatever the anchor says", async () => {
    const { host, viewer, recorder, mirror } = await setup(`<!doctype html><html><body style="margin:0">${rows}</body></html>`);
    const position = scrollPosition(host, (node) => recorder.registry.get(node));
    viewer.defaultView!.scrollTo(0, 3000);
    const style = viewer.createElement("style");
    style.textContent = "#r0, #r1, #r2, #r3, #r4, #r5, #r6, #r7, #r8, #r9 { margin-top: 2000px }";
    viewer.head.append(style);
    applyScrollPosition(viewer, position, (id) => mirror.nodeOf(id));
    expect(viewer.defaultView!.scrollY).toBe(0);
  });

  it("ignores an anchor that would land far from the host's real position", async () => {
    const { host, viewer, recorder, mirror } = await setup(`<!doctype html><html><body style="margin:0">${rows}</body></html>`);
    host.defaultView!.scrollTo(0, 1500);
    const position = scrollPosition(host, (node) => recorder.registry.get(node));
    const anchor = mirror.nodeOf(position.id!) as HTMLElement;
    anchor.style.marginTop = "6000px";
    applyScrollPosition(viewer, position, (id) => mirror.nodeOf(id));
    expect(viewer.defaultView!.scrollY).toBe(1500);
  });
});
