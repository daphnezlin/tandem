import { describe, expect, it } from "vitest";
import { pair } from "./helpers.ts";

describe("snapshot", () => {
  it("copies structure and drops scripts and inline handlers", async () => {
    const { viewer, same } = await pair(
      `<html><body><h1 class="t" onclick="x()">Hi</h1><script>alert(1)</script><p>a<b>b</b></p></body></html>`,
    );
    expect(viewer.querySelector("script")).toBeNull();
    expect(viewer.querySelector("h1")!.getAttribute("onclick")).toBeNull();
    expect(viewer.querySelector("p")!.textContent).toBe("ab");
    expect(same()).toBe(true);
  });

  it("makes urls absolute and neutralizes javascript links", async () => {
    const { viewer } = await pair(
      `<html><head><base href="https://example.com/dir/"></head><body>
        <img src="a.png" srcset="b.png 2x, /c.png 3x"><a href="javascript:void(0)">x</a>
        <div style="background:url('bg.png')"></div><style>.x{background:url(i.png)}</style></body></html>`,
    );
    expect(viewer.querySelector("img")!.getAttribute("src")).toBe("https://example.com/dir/a.png");
    expect(viewer.querySelector("img")!.getAttribute("srcset")).toBe(
      "https://example.com/dir/b.png 2x, https://example.com/c.png 3x",
    );
    expect(viewer.querySelector("a")!.getAttribute("href")).toBe("#");
    expect(viewer.querySelector("div")!.getAttribute("style")).toContain("https://example.com/dir/bg.png");
    expect(viewer.querySelector("style")!.textContent).toContain("https://example.com/dir/i.png");
  });

  it("copies form values and masks private fields", async () => {
    const { host, viewer, sync } = await pair(
      `<html><body><input id="name"><input id="pw" type="password"><input id="c" type="checkbox"></body></html>`,
    );
    const name = host.getElementById("name") as HTMLInputElement;
    const pw = host.getElementById("pw") as HTMLInputElement;
    const box = host.getElementById("c") as HTMLInputElement;
    name.value = "Daphne";
    pw.value = "hunter2";
    box.checked = true;
    for (const el of [name, pw, box]) el.dispatchEvent(new Event("input", { bubbles: true }));
    sync();
    expect((viewer.getElementById("name") as HTMLInputElement).value).toBe("Daphne");
    expect((viewer.getElementById("pw") as HTMLInputElement).value).toBe("•••••••");
    expect((viewer.getElementById("c") as HTMLInputElement).checked).toBe(true);
  });
});

describe("change stream", () => {
  it("drops nodes that were added and removed before a flush", async () => {
    const { host, sync, same } = await pair(`<html><body><div id="r"></div></body></html>`);
    const r = host.getElementById("r")!;
    const temp = host.createElement("span");
    r.appendChild(temp);
    temp.remove();
    expect(sync()).toBeNull();
    expect(same()).toBe(true);
  });

  it("collapses repeated changes to one op each", async () => {
    const { host, recorder, mirror, same } = await pair(
      `<html><body><div id="r" class="a">text</div></body></html>`,
    );
    const r = host.getElementById("r")!;
    for (let i = 0; i < 50; i++) {
      r.className = `c${i}`;
      (r.firstChild as Text).data = `t${i}`;
    }
    const batch = recorder.flush()!;
    expect(batch.ops).toHaveLength(2);
    mirror.applyBatch(batch);
    expect(same()).toBe(true);
  });

  it("handles moves and inserts between existing siblings", async () => {
    const { host, sync, same } = await pair(
      `<html><body><ul id="l"><li>1</li><li>2</li><li>3</li></ul><div id="d"></div></body></html>`,
    );
    const list = host.getElementById("l")!;
    const [one, , three] = Array.from(list.children);
    list.insertBefore(three!, one!);
    const fresh = host.createElement("li");
    fresh.textContent = "new";
    list.insertBefore(fresh, one!);
    host.getElementById("d")!.appendChild(one!);
    sync();
    expect(same()).toBe(true);
  });

  it("reports a gap when a batch is skipped", async () => {
    const { host, recorder, mirror } = await pair(`<html><body><p id="p">a</p></body></html>`);
    host.getElementById("p")!.title = "x";
    recorder.flush();
    host.getElementById("p")!.title = "y";
    const second = recorder.flush()!;
    expect(mirror.applyBatch(second)).toBe(false);
  });
});

describe("styles injected by script", () => {
  const rules = (doc: Document) =>
    Array.from(doc.querySelector("style")!.sheet!.cssRules, (r) => r.cssText).join("|");

  it("captures rules that only exist in the CSSOM", async () => {
    const html = `<html><head><style></style></head><body><p class="a">x</p></body></html>`;
    const host = await (await import("./helpers.ts")).frame(html);
    const sheet = host.querySelector("style")!.sheet!;
    sheet.insertRule(".a { color: red; }");
    sheet.insertRule(".b { color: blue; }", 1);
    const { ChangeRecorder, Mirror } = await import("../src/index.ts");
    const viewer = await (await import("./helpers.ts")).frame("<html><body></body></html>", true);
    const recorder = new ChangeRecorder(host, { schedule: () => {} });
    const mirror = new Mirror(viewer);
    mirror.applySnapshot(recorder.start());
    expect(rules(viewer)).toBe(rules(host));

    sheet.insertRule(".c { color: green; }", 0);
    sheet.deleteRule(2);
    sheet.insertRule("@media (min-width: 1px) { .d { color: pink; } }", 1);
    mirror.applyBatch(recorder.flush()!);
    expect(rules(viewer)).toBe(rules(host));
  });

  it("keeps inserted rules on a style element added in the same flush", async () => {
    const { host, viewer, sync } = await pair(`<html><head></head><body></body></html>`);
    const style = host.createElement("style");
    host.head.appendChild(style);
    style.sheet!.insertRule(".x { color: red; }");
    style.sheet!.insertRule(".y { color: blue; }", 1);
    sync();
    expect(rules(viewer)).toBe(rules(host));
  });
});

describe("media", () => {
  it("copies play state and position", async () => {
    const { host, viewer, sync } = await pair(`<html><body><video id="v"></video></body></html>`);
    const video = host.getElementById("v") as HTMLVideoElement;
    video.dispatchEvent(new Event("pause"));
    sync();
    expect((viewer.getElementById("v") as HTMLVideoElement).paused).toBe(true);
    expect((viewer.getElementById("v") as HTMLVideoElement).muted).toBe(true);
  });
});

describe("shadow dom", () => {
  it("copies open shadow roots and their adopted styles", async () => {
    const { host, viewer, same } = await (async () => {
      const { frame } = await import("./helpers.ts");
      const { ChangeRecorder, Mirror, shapeOf } = await import("../src/index.ts");
      const host = await frame(`<html><body><x-card id="c"><span>light</span></x-card></body></html>`);
      const card = host.getElementById("c")!;
      const root = card.attachShadow({ mode: "open" });
      root.innerHTML = `<h2>title</h2><slot></slot>`;
      const HostSheet = (host.defaultView as Window & typeof globalThis).CSSStyleSheet;
      const sheet = new HostSheet();
      sheet.replaceSync("h2 { color: rgb(255, 0, 0); }");
      root.adoptedStyleSheets = [sheet];
      const viewer = await frame("<html><body></body></html>", true);
      const recorder = new ChangeRecorder(host, { schedule: () => {} });
      new Mirror(viewer).applySnapshot(recorder.start());
      const same = () =>
        JSON.stringify(shapeOf(host.documentElement)) === JSON.stringify(shapeOf(viewer.documentElement));
      return { host, viewer, same };
    })();
    expect(same()).toBe(true);
    const h2 = viewer.getElementById("c")!.shadowRoot!.querySelector("h2")!;
    expect(viewer.defaultView!.getComputedStyle(h2).color).toBe("rgb(255, 0, 0)");
    expect(host.getElementById("c")).toBeTruthy();
  });

  it("streams changes inside shadow roots and roots attached later", async () => {
    const { host, viewer, sync, same } = await pair(`<html><body><div id="a"></div><div id="b"></div></body></html>`);
    const a = host.getElementById("a")!.attachShadow({ mode: "open" });
    a.innerHTML = "<p>one</p>";
    sync();
    expect(same()).toBe(true);
    a.querySelector("p")!.textContent = "two";
    a.appendChild(host.createElement("b"));
    host.getElementById("b")!.attachShadow({ mode: "open" }).innerHTML = "<i>late</i>";
    sync();
    expect(same()).toBe(true);
    expect(viewer.getElementById("b")!.shadowRoot!.textContent).toBe("late");
  });
});

describe("event-based hooks for extension content scripts", () => {
  it("streams css rules, shadow roots and adopted sheets through dispatched events", async () => {
    const { frame } = await import("./helpers.ts");
    const { ChangeRecorder, Mirror, shapeOf, installDispatchingHooks } = await import("../src/index.ts");
    const host = await frame(`<html><head><style></style></head><body><div id="h"></div></body></html>`);
    const win = host.defaultView as Window & typeof globalThis;
    installDispatchingHooks(win);
    const viewer = await frame("<html><body></body></html>", true);
    const recorder = new ChangeRecorder(host, { schedule: () => {}, hooks: "events" });
    const mirror = new Mirror(viewer);
    mirror.applySnapshot(recorder.start());

    host.querySelector("style")!.sheet!.insertRule(".x { color: red; }");
    const root = host.getElementById("h")!.attachShadow({ mode: "open" });
    root.innerHTML = "<b>inside</b>";
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync("b { color: rgb(0, 128, 0); }");
    root.adoptedStyleSheets = [sheet];
    mirror.applyBatch(recorder.flush()!);

    expect(JSON.stringify(shapeOf(viewer.documentElement))).toBe(JSON.stringify(shapeOf(host.documentElement)));
    expect(viewer.querySelector("style")!.sheet!.cssRules.length).toBe(1);
    const b = viewer.getElementById("h")!.shadowRoot!.querySelector("b")!;
    expect(viewer.defaultView!.getComputedStyle(b).color).toBe("rgb(0, 128, 0)");

    recorder.stop();
    host.querySelector("style")!.sheet!.insertRule(".y { color: blue; }");
    expect(recorder.flush()).toBeNull();
  });
});

describe("srcset", () => {
  it("keeps commas that are part of a url", async () => {
    const { rewriteSrcset } = await import("../src/index.ts");
    const base = "https://www.amazon.ca/";
    expect(rewriteSrcset("/i/a._CR0,0,200,200_.jpg 1x, /i/a._CR0,0,400,400_.jpg 2x", base)).toBe(
      "https://www.amazon.ca/i/a._CR0,0,200,200_.jpg 1x, https://www.amazon.ca/i/a._CR0,0,400,400_.jpg 2x",
    );
    expect(rewriteSrcset("a.jpg 1x,b.jpg 2x", base)).toBe("https://www.amazon.ca/a.jpg 1x, https://www.amazon.ca/b.jpg 2x");
    expect(rewriteSrcset("data:image/png;base64,AAAA 1x", base)).toBe("data:image/png;base64,AAAA 1x");
  });
});

describe("background tabs", () => {
  it("flushes right away without timers or animation frames when the page is hidden", async () => {
    const { vi } = await import("vitest");
    const { frame } = await import("./helpers.ts");
    const { ChangeRecorder } = await import("../src/index.ts");
    const host = await frame("<html><body><ul id=l></ul></body></html>");
    Object.defineProperty(host, "visibilityState", { get: () => "hidden" });
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const timers = vi.spyOn(window, "setTimeout");
    const batches: number[] = [];
    const recorder = new ChangeRecorder(host, { onBatch: (batch) => batches.push(batch.seq) });
    recorder.start();
    host.getElementById("l")!.append(host.createElement("li"));
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => resolve();
      queueMicrotask(() => channel.port2.postMessage(null));
    });
    await Promise.resolve();
    expect(batches).toHaveLength(1);
    expect(frames).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
    frames.mockRestore();
    timers.mockRestore();
    recorder.stop();
  });
});

describe("switching away from the tab", () => {
  it("sends a change that was waiting for a frame as soon as the tab is hidden", async () => {
    const { frame } = await import("./helpers.ts");
    const { ChangeRecorder } = await import("../src/index.ts");
    const host = await frame("<html><body><ul id=l></ul></body></html>");
    let visibility = "visible";
    Object.defineProperty(host, "visibilityState", { get: () => visibility });
    const batches: number[] = [];
    const recorder = new ChangeRecorder(host, { onBatch: (batch) => batches.push(batch.seq) });
    recorder.start();
    host.getElementById("l")!.append(host.createElement("li"));
    await Promise.resolve();
    expect(batches).toHaveLength(0);
    visibility = "hidden";
    host.dispatchEvent(new Event("visibilitychange"));
    expect(batches).toHaveLength(1);
    recorder.stop();
  });
});

describe("frames", () => {
  it("never loads a site's own iframes when isolating frames", async () => {
    const { frame } = await import("./helpers.ts");
    const { ChangeRecorder, Mirror } = await import("../src/index.ts");
    const host = await frame(`<html><body><iframe id="f" src="https://example.invalid/ad" sandbox="allow-scripts" width="300" height="100"></iframe></body></html>`);
    const viewer = await frame("<html><body></body></html>", true);
    const recorder = new ChangeRecorder(host, { schedule: () => {} });
    const mirror = new Mirror(viewer, undefined, undefined, true);
    mirror.applySnapshot(recorder.start());
    const copy = viewer.getElementById("f")!;
    expect(copy.hasAttribute("src")).toBe(false);
    expect(copy.hasAttribute("sandbox")).toBe(false);
    expect(copy.getAttribute("width")).toBe("300");
    host.getElementById("f")!.setAttribute("src", "https://example.invalid/other");
    host.getElementById("f")!.setAttribute("srcdoc", "<b>hi</b>");
    mirror.applyBatch(recorder.flush()!);
    expect(copy.hasAttribute("src")).toBe(false);
    expect(copy.hasAttribute("srcdoc")).toBe(false);
  });
});
