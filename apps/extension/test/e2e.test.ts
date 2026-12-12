import { execSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { chromium, webkit, type BrowserContext, type Frame, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WxtBrowser } from "wxt/browser";

declare const chrome: WxtBrowser;

const rows = Array.from({ length: 300 }, (_, i) => `<p id="r${i}" style="height:${30 + (i % 9)}px;margin:0">row ${i}</p>`).join("");

const font = readFileSync(resolve(import.meta.dirname, "fixtures/wide.ttf"));
const requested: { path: string; origin: string }[] = [];

const posts = Array.from(
  { length: 4000 },
  (_, i) => `<article id="p${i}" style="padding:8px;border-bottom:1px solid #ddd"><h3>Post ${i}</h3><p>Some text for post number ${i}, with <a href="/x${i}">a link</a> and <b>bold words</b>.</p></article>`,
).join("");

const pages: Record<string, string> = {
  "/framed": `<!doctype html><html><body><h1>outer</h1><iframe id="f" width="500" height="300"></iframe><iframe id="pixel" width="1" height="1" src="/pixel"></iframe></body></html>`,
  "/inner": `<!doctype html><html><body><h2 id="inner">inside</h2><button id="b">add</button> <span id="n">0</span><iframe id="deep" width="300" height="120" src="/deep"></iframe>
    <script>document.getElementById("b").addEventListener("click", () => { const n = document.getElementById("n"); n.textContent = String(Number(n.textContent) + 1); });</script></body></html>`,
  "/canvas": `<!doctype html><html><body style="margin:0"><canvas id="flat" width="300" height="150"></canvas><div style="height:2000px"></div><canvas id="gl" width="200" height="200"></canvas>
    <script>
      const flat = document.getElementById("flat").getContext("2d");
      flat.fillStyle = "rgb(255,0,0)"; flat.fillRect(0, 0, 300, 150);
      window.paint = (color) => { flat.fillStyle = color; flat.fillRect(0, 0, 300, 150); };
      const gl = document.getElementById("gl").getContext("webgl");
      const loop = () => { gl.clearColor(0, 0.8, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    </script></body></html>`,
  "/player": `<!doctype html><html><body style="margin:0"><canvas id="source" width="320" height="180" style="display:none"></canvas><video id="clip" muted playsinline style="width:320px;height:180px"></video>
    <script>
      const source = document.getElementById("source"); const paint = source.getContext("2d");
      const loop = () => { paint.fillStyle = "rgb(0,0,255)"; paint.fillRect(0, 0, 320, 180); requestAnimationFrame(loop); }; loop();
      const clip = document.getElementById("clip"); clip.srcObject = source.captureStream(30); clip.play();
    </script></body></html>`,
  "/embed": `<!doctype html><html><body><h1>embed</h1><vimeo-like id="host"></vimeo-like></body></html>`,
  "/busy": `<!doctype html><html><body style="margin:0"><div id="videos"></div><ul id="list"><li>start</li></ul>
    <script>
      for (let v = 0; v < 4; v++) {
        const source = document.createElement("canvas"); source.width = 640; source.height = 360;
        const paint = source.getContext("2d");
        const loop = () => { for (let i = 0; i < 60; i++) { paint.fillStyle = "hsl(" + Math.random() * 360 + ",80%,50%)"; paint.fillRect(Math.random() * 640, Math.random() * 360, 80, 80); } requestAnimationFrame(loop); }; loop();
        const video = document.createElement("video"); video.muted = true; video.style.width = "320px"; video.style.height = "180px";
        video.srcObject = source.captureStream(30); document.getElementById("videos").append(video); video.play();
      }
    </script></body></html>`,
  "/notes": `<!doctype html><html><body><div id="notes" contenteditable="true" style="width:400px;min-height:100px"><p id="first">start</p></div><div id="widget"></div>
    <script>document.getElementById("widget").attachShadow({ mode: "open" }).innerHTML = '<div id="inner" contenteditable="true" style="width:400px;min-height:60px">deep</div>';</script></body></html>`,
  "/shadowed": `<!doctype html><html><body><h1>outer</h1><div id="widget"></div>
    <script>const root = document.getElementById("widget").attachShadow({ mode: "open" }); root.innerHTML = '<div id="side" style="height:100px;overflow:auto">' + "<p>row</p>".repeat(40) + '</div><iframe id="out" width="400" height="200"></iframe>';</script></body></html>`,
  "/runner": `<!doctype html><html><body><script>
    addEventListener("message", (event) => { if (event.data === "reload") location.reload(); });
    const n = Number(localStorage.getItem("runs") ?? 0) + 1;
    localStorage.setItem("runs", String(n));
    setTimeout(() => { document.body.innerHTML = '<p id="out">run ' + n + '</p>'; }, 30);
  </script></body></html>`,
  "/deep": `<!doctype html><html><body><p id="deepest">two levels down</p></body></html>`,
  "/inner2": `<!doctype html><html><body><h2 id="inner">navigated</h2></body></html>`,
  "/pixel": `<!doctype html><html><body><p id="tracker">pixel</p></body></html>`,
  "/huge": `<!doctype html><html><body style="margin:0"><header style="height:80px">feed</header>${posts}</body></html>`,
  "/icons.css": `@font-face { font-family: TandemIcons; src: url(fonts/icons.woff) format("woff"), url(fonts/icons.ttf) format("truetype"); }`,
  "/g": `<!doctype html><html><head><link rel="stylesheet" href="/icons.css"></head><body><span id="w" style="font: 20px TandemIcons, monospace">xxx</span></body></html>`,
  "/m": `<!doctype html><html><body><span id="icon" style="display:inline-block;width:40px;height:40px;background:rgb(255,0,0);mask-image:url(/icon.svg);mask-size:cover"></span></body></html>`,
  "/f": `<!doctype html><html><head><style>@font-face { font-family: TandemTest; src: url(/wide.ttf); }</style></head><body><span id="w" style="font: 20px TandemTest, monospace">xxx</span></body></html>`,
  "/box": `<!doctype html><html><body><div id="box" style="height:200px;overflow:auto">${rows}</div></body></html>`,
  "/long": `<!doctype html><html><body style="margin:0"><header style="position:sticky;top:0;height:60px;background:#eee">menu</header>${rows}</body></html>`,
  "/a": `<!doctype html><html><head><style id="s"></style></head><body><h1>Page A</h1><ul id="list"><li>one</li></ul><div id="host"></div><a id="next" href="/b">next</a></body></html>`,
  "/b": `<!doctype html><html><body><h1>Page B</h1><input id="name"></body></html>`,
  "/c": `<!doctype html><html><body style="margin:0">
    <button id="add" style="width:120px;height:40px">add</button> <span id="count">0</span>
    <form id="search"><input id="q" autocomplete="off"></form>
    <p id="echo"></p><p id="submitted"></p>
    <div id="menu-button" style="width:120px;height:40px;background:#ddd">menu</div>
    <div id="menu" style="display:none">opened</div>
    <input id="secret" type="password">
    <script>
      const count = document.getElementById("count");
      document.getElementById("add").addEventListener("click", () => count.textContent = String(Number(count.textContent) + 1));
      const q = document.getElementById("q");
      q.addEventListener("input", () => document.getElementById("echo").textContent = "typed " + q.value);
      document.getElementById("search").addEventListener("submit", (event) => {
        event.preventDefault();
        document.getElementById("submitted").textContent = "searched " + q.value;
      });
      const button = document.getElementById("menu-button");
      button.addEventListener("mouseenter", () => document.getElementById("menu").style.display = "block");
      button.addEventListener("mouseleave", () => document.getElementById("menu").style.display = "none");
    </script>
  </body></html>`,
};

const SERVER_PORT = 8800 + Math.floor(Math.random() * 100);
const SERVER = `http://127.0.0.1:${SERVER_PORT}`;

let site: Server;
let origin: string;
let worker: ChildProcess;
let context: BrowserContext;
let extensionId: string;

async function waitFor(url: string) {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`${url} never came up`);
}

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  const web = resolve(root, "../web");
  execSync("pnpm exec wxt build", { cwd: root, stdio: "ignore", env: { ...process.env, WXT_SERVER_URL: SERVER, TANDEM_TEST_BUILD: "1" } });
  execSync("pnpm exec vite build", { cwd: web, stdio: "ignore" });
  worker = spawn(
    "pnpm",
    ["exec", "wrangler", "dev", "--ip", "127.0.0.1", "--port", String(SERVER_PORT), "--persist-to", mkdtempSync(join(tmpdir(), "tandem-"))],
    { cwd: web, stdio: "ignore", detached: true },
  );
  await waitFor(SERVER);

  site = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    requested.push({ path, origin: String(req.headers.origin ?? "") });
    if (path.endsWith(".woff")) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (path.endsWith(".ttf")) {
      res.writeHead(200, { "content-type": "font/ttf" });
      res.end(font);
      return;
    }
    if (path.endsWith(".svg")) {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>`);
      return;
    }
    if (path.endsWith(".css")) {
      res.writeHead(200, { "content-type": "text/css" });
      res.end(pages[path]);
      return;
    }
    const body = pages[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "");
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const address = site.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const extension = resolve(root, ".output-test/chrome-mv3");
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    executablePath: process.env.CHROME_PATH,
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const background = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  extensionId = new URL(background.url()).host;
});

afterAll(async () => {
  await context?.close();
  site?.close();
  if (worker?.pid) process.kill(-worker.pid);
});

let opened = 0;

async function open(path = "/a"): Promise<Page> {
  const host = await context.newPage();
  await host.goto(`${origin}${path}?tab=${++opened}`);
  return host;
}

async function allowControl(host: Page, allowed: boolean) {
  const control = await context.newPage();
  await control.goto(`chrome-extension://${extensionId}/popup.html`);
  await control.evaluate(
    async ([url, allowed]) => {
      const [tab] = await chrome.tabs.query({ url: url as string });
      await chrome.runtime.sendMessage({ type: "control", tabId: tab!.id, allowed });
    },
    [host.url(), allowed] as const,
  );
  await control.close();
}

async function share(host: Page): Promise<string> {
  const control = await context.newPage();
  await control.goto(`chrome-extension://${extensionId}/popup.html`);
  const link = await control.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const share = (await chrome.runtime.sendMessage({ type: "share", tabId: tab!.id })) as { link: string };
    return share.link;
  }, host.url());
  await control.close();
  return link;
}

async function watch(link: string, from: BrowserContext = context): Promise<{ page: Page; mirror: Frame }> {
  const page = await from.newPage();
  await page.goto(link);
  return { page, mirror: await mirrorOf(page) };
}

async function mirrorOf(page: Page): Promise<Frame> {
  const mirror = await (await page.waitForSelector("#frame", { state: "attached" })).contentFrame();
  if (!mirror) throw new Error("viewer has no frame");
  return mirror;
}

const scrollViewerTo = async (viewer: { page: Page; mirror: Frame }, selector: string) => {
  if (!(await viewer.page.locator("#follow").isVisible())) {
    await viewer.mirror.locator("body").hover({ position: { x: 5, y: 5 } });
    await viewer.page.mouse.wheel(0, 120);
    await expect.poll(() => viewer.page.locator("#follow").isVisible()).toBe(true);
  }
  await viewer.mirror.locator(selector).evaluate((el) => el.scrollIntoView());
};

describe("shared control", () => {
  it("lets a viewer click, type, submit and open hover menus when the host allows it", async () => {
    const host = await open("/c");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#count").textContent(), { timeout: 15_000 }).toBe("0");
    await expect.poll(() => viewer.page.locator("#mode").textContent()).toBe("View only");

    await viewer.mirror.locator("#add").click();
    await new Promise((done) => setTimeout(done, 300));
    expect(await host.locator("#count").textContent()).toBe("0");

    await allowControl(host, true);
    await expect.poll(() => viewer.page.locator("#mode").textContent()).toBe("You can click and type");

    await viewer.mirror.locator("#add").click();
    await viewer.mirror.locator("#add").click();
    await expect.poll(() => host.locator("#count").textContent()).toBe("2");
    await expect.poll(() => viewer.mirror.locator("#count").textContent()).toBe("2");

    await viewer.mirror.locator("#q").click();
    await viewer.mirror.locator("#q").pressSequentially("tandem", { delay: 20 });
    await expect.poll(() => host.locator("#q").inputValue()).toBe("tandem");
    await expect.poll(() => host.locator("#echo").textContent()).toBe("typed tandem");
    await viewer.mirror.locator("#q").press("Enter");
    await expect.poll(() => host.locator("#submitted").textContent()).toBe("searched tandem");
    await expect.poll(() => viewer.mirror.locator("#submitted").textContent()).toBe("searched tandem");

    await viewer.mirror.locator("#menu-button").hover();
    await expect.poll(() => host.locator("#menu").isVisible()).toBe(true);
    await expect.poll(() => viewer.mirror.locator("#menu").isVisible()).toBe(true);

    await viewer.mirror.locator("#secret").click();
    await viewer.mirror.locator("#secret").pressSequentially("hunter2");
    await new Promise((done) => setTimeout(done, 300));
    expect(await host.locator("#secret").inputValue()).toBe("");

    await allowControl(host, false);
    await expect.poll(() => viewer.page.locator("#mode").textContent()).toBe("View only");
    await viewer.mirror.locator("#add").click();
    await new Promise((done) => setTimeout(done, 300));
    expect(await host.locator("#count").textContent()).toBe("2");
    await friend.close();
  });

  it("types into contenteditable areas in order, even when typing fast", async () => {
    const host = await open("/notes");
    const link = await share(host);
    await allowControl(host, true);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.page.locator("#mode").textContent(), { timeout: 15_000 }).toBe("You can click and type");
    const notes = viewer.mirror.locator("#notes");
    await viewer.mirror.locator("#first").click();
    await notes.press("End");
    await notes.pressSequentially(" and then some more words");
    await expect.poll(() => host.locator("#first").textContent()).toBe("start and then some more words");
    await notes.press("Enter");
    await notes.pressSequentially("next");
    await notes.press("Backspace");
    await expect.poll(() => host.locator("#notes").evaluate((el) => (el as HTMLElement).innerText.trim().replace(/\n+/g, "\n"))).toBe("start and then some more words\nnex");
    await expect.poll(() => notes.evaluate((el) => (el as HTMLElement).innerText.trim().replace(/\n+/g, "\n"))).toBe("start and then some more words\nnex");

    const inner = viewer.mirror.locator("#inner");
    await inner.click();
    await inner.press("End");
    await inner.pressSequentially(" in a shadow root");
    await expect.poll(() => host.locator("#inner").textContent()).toBe("deep in a shadow root");
    await expect.poll(() => inner.textContent()).toBe("deep in a shadow root");

    await allowControl(host, false);
    await expect.poll(() => viewer.page.locator("#mode").textContent()).toBe("View only");
    await notes.pressSequentially("zz");
    await new Promise((done) => setTimeout(done, 300));
    expect(await notes.evaluate((el) => (el as HTMLElement).innerText.trim().replace(/\n+/g, "\n"))).toBe("start and then some more words\nnex");
    await friend.close();
  });

  it.skipIf(!existsSync(webkit.executablePath()))("works from Safari's engine, including taps", async () => {
    const host = await open("/c");
    const link = await share(host);
    await allowControl(host, true);
    const safari = await webkit.launch();
    const viewer = await watch(link, await safari.newContext({ hasTouch: true }));
    await expect.poll(() => viewer.page.locator("#mode").textContent(), { timeout: 15_000 }).toBe("You can click and type");
    await viewer.mirror.locator("#add").click();
    await expect.poll(() => host.locator("#count").textContent()).toBe("1");
    await viewer.mirror.locator("#add").tap();
    await expect.poll(() => host.locator("#count").textContent()).toBe("2");
    await viewer.mirror.locator("#q").click();
    await viewer.mirror.locator("#q").pressSequentially("safari");
    await expect.poll(() => host.locator("#q").inputValue()).toBe("safari");
    await safari.close();
  });

  it("never runs scripts or loads frames inside the mirror", async () => {
    const host = await open("/c");
    const link = await share(host);
    const viewer = await watch(link);
    await expect.poll(() => viewer.mirror.locator("#count").textContent(), { timeout: 15_000 }).toBe("0");
    await host.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.id = "embedded";
      frame.src = "/a";
      document.body.append(frame);
    });
    await expect.poll(() => viewer.mirror.locator("#embedded").count()).toBe(1);
    const ran = await viewer.page.evaluate(async () => {
      const doc = (document.querySelector("#frame") as HTMLIFrameElement).contentDocument!;
      const flags = window as unknown as Record<string, boolean>;
      const script = doc.createElement("script");
      script.textContent = "parent.scriptRan = true";
      doc.body.append(script);
      const img = doc.createElement("img");
      img.setAttribute("onerror", "parent.handlerRan = true");
      img.src = "data:,broken";
      doc.body.append(img);
      const link = doc.createElement("a");
      link.href = "javascript:parent.linkRan=true";
      doc.body.append(link);
      link.click();
      await new Promise((done) => setTimeout(done, 300));
      return { script: Boolean(flags.scriptRan), handler: Boolean(flags.handlerRan), link: Boolean(flags.linkRan) };
    });
    expect(ran).toEqual({ script: false, handler: false, link: false });
    const loaded = viewer.page.frames().some((frame) => new URL(frame.url(), "http://x").pathname === "/a");
    expect(loaded).toBe(false);
  });

  it("shows each person's cursor to everyone else", async () => {
    const host = await open("/c");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#count").textContent(), { timeout: 15_000 }).toBe("0");

    await viewer.mirror.locator("#menu-button").hover();
    const guestOnHost = () =>
      host.evaluate(() => document.querySelector("tandem-overlay")?.shadowRoot?.querySelector(".cursor:not([hidden]) .name")?.textContent ?? null);
    await expect.poll(guestOnHost).toMatch(/^Guest \d+$/);

    const touch = await friend.newContext({ hasTouch: true, isMobile: true });
    const phone = await watch(link, touch);
    await expect.poll(() => phone.mirror.locator("#count").textContent(), { timeout: 15_000 }).toBe("0");
    await host.evaluate(() => {
      const root = document.querySelector("tandem-overlay")!.shadowRoot!;
      const taps: string[] = [];
      Object.assign(window, { taps });
      new MutationObserver(() => {
        const name = root.querySelector(".tap .name")?.textContent;
        if (name && taps.at(-1) !== name) taps.push(name);
      }).observe(root, { childList: true, subtree: true });
    });
    await phone.mirror.locator("#add").tap();
    try {
      await expect.poll(() => host.evaluate(() => (window as unknown as { taps: string[] }).taps[0])).toMatch(/^Guest \d+$/);
    } catch (error) {
      const phoneStats = await phone.page.evaluate(() => {
        const { pointerdowns, tapsSent, upgraded } = (window as unknown as { tandem: Record<string, unknown> }).tandem;
        return { pointerdowns, tapsSent, upgraded, status: document.querySelector("#status")?.textContent };
      });
      const hostStats = await host.evaluate(() => ({ ...document.querySelector<HTMLElement>("tandem-overlay")?.dataset }));
      console.log("tap diagnostics", JSON.stringify({ phone: phoneStats, host: hostStats }));
      throw error;
    }
    await new Promise((done) => setTimeout(done, 1200));
    expect(await host.evaluate(() => document.querySelector("tandem-overlay")?.shadowRoot?.querySelectorAll(".tap, .cursor:not([hidden])").length)).toBe(1);

    await host.bringToFront();
    const box = (await host.locator("#add").boundingBox())!;
    await host.mouse.move(box.x + 10, box.y + 10);
    await host.mouse.move(box.x + 20, box.y + 20);
    await expect.poll(() => viewer.page.locator("#cursors .cursor:not([hidden]) .name").first().textContent()).toBe("Host");
    expect(await viewer.mirror.locator("tandem-overlay").count()).toBe(0);
    await friend.close();
  });
});

describe("asset proxy", () => {
  it("gets fonts the viewer isn't allowed to load from the host instead", async () => {
    const host = await open("/f");
    await host.evaluate(() => document.fonts.ready);
    const hostWidth = await host.locator("#w").evaluate((el) => el.getBoundingClientRect().width);
    expect(hostWidth).toBeGreaterThan(100);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#w").count(), { timeout: 15_000 }).toBe(1);
    await expect
      .poll(() => viewer.mirror.locator("#w").evaluate((el) => Math.round(el.getBoundingClientRect().width)), { timeout: 10_000 })
      .toBe(Math.round(hostWidth));
    await friend.close();
  });

  it("gets icons drawn with CSS masks from the host, since masks need CORS", async () => {
    const host = await open("/m");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#icon").count(), { timeout: 15_000 }).toBe(1);
    const red = async () => {
      const shot = (await viewer.mirror.locator("#icon").screenshot()).toString("base64");
      return viewer.page.evaluate(async (data) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        const [r, g, b] = context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data;
        return r! > 200 && g! < 50 && b! < 50;
      }, shot);
    };
    await expect.poll(red, { timeout: 10_000 }).toBe(true);
    await friend.close();
  });

  it("works for fonts declared in a separate stylesheet with fallbacks", async () => {
    const host = await open("/g");
    await host.evaluate(() => document.fonts.ready);
    const hostWidth = await host.locator("#w").evaluate((el) => el.getBoundingClientRect().width);
    expect(hostWidth).toBeGreaterThan(100);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#w").count(), { timeout: 15_000 }).toBe(1);
    await expect
      .poll(() => viewer.mirror.locator("#w").evaluate((el) => Math.round(el.getBoundingClientRect().width)), { timeout: 10_000 })
      .toBe(Math.round(hostWidth));
    await friend.close();
  });

  it("still finds fonts after the page's list of loaded files has filled up", async () => {
    const host = await open("/g");
    await host.evaluate(() => document.fonts.ready);
    await host.evaluate(() => performance.clearResourceTimings());
    const hostWidth = await host.locator("#w").evaluate((el) => el.getBoundingClientRect().width);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#w").count(), { timeout: 15_000 }).toBe(1);
    await expect
      .poll(() => viewer.mirror.locator("#w").evaluate((el) => Math.round(el.getBoundingClientRect().width)), { timeout: 10_000 })
      .toBe(Math.round(hostWidth));
    await friend.close();
  });

  it("refuses to fetch anything the host page didn't load itself", async () => {
    const host = await open("/f");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#w").count(), { timeout: 15_000 }).toBe(1);
    const secret = `${origin}/secret.ttf`;
    const status = await viewer.page.evaluate(async (url) => {
      const doc = (document.querySelector("#frame") as HTMLIFrameElement).contentDocument!;
      const style = doc.createElement("style");
      style.textContent = `@font-face { font-family: Secret; src: url(${url}); }`;
      doc.head.append(style);
      const face = [...doc.fonts].find((f) => f.family === "Secret")!;
      try {
        await face.load();
        return face.status;
      } catch {
        return face.status;
      }
    }, secret);
    expect(status).toBe("error");
    expect(requested.filter((r) => r.path === "/secret.ttf" && r.origin !== SERVER)).toEqual([]);
    await friend.close();
  });
});

describe("iframes", () => {
  it("mirrors frames from other origins, nested frames, live changes, clicks and navigation", async () => {
    const host = await open("/framed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    await host.evaluate((url) => {
      const frame = document.getElementById("f") as HTMLIFrameElement;
      frame.src = url;
      return new Promise((done) => frame.addEventListener("load", done, { once: true }));
    }, `${crossOrigin}/inner`);
    const link = await share(host);
    await allowControl(host, true);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("outer");

    const inner = viewer.mirror.frameLocator("#f");
    await expect.poll(() => inner.locator("#inner").textContent(), { timeout: 15_000 }).toBe("inside");
    await expect.poll(() => inner.frameLocator("#deep").locator("#deepest").textContent(), { timeout: 15_000 }).toBe("two levels down");

    const hostInner = host.frameLocator("#f");
    await hostInner.locator("#inner").evaluate((el) => (el.textContent = "changed live"));
    await expect.poll(() => inner.locator("#inner").textContent()).toBe("changed live");

    await inner.locator("#b").click();
    await expect.poll(() => hostInner.locator("#n").textContent()).toBe("1");
    await expect.poll(() => inner.locator("#n").textContent()).toBe("1");

    const pixel = await viewer.mirror.locator("#pixel").evaluate((el) => (el as HTMLIFrameElement).contentDocument?.body?.textContent ?? "");
    expect(pixel).not.toContain("pixel");

    await host.evaluate((url) => ((document.getElementById("f") as HTMLIFrameElement).src = url), `${crossOrigin}/inner2`);
    await expect.poll(() => inner.locator("#inner").textContent(), { timeout: 15_000 }).toBe("navigated");
    await friend.close();
  });

  it("keeps showing a frame that reloads itself, like a code playground's output", async () => {
    const host = await open("/shadowed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    const out = () => host.locator("#out").contentFrame();
    await host.evaluate((url) => {
      const frame = document.getElementById("widget")!.shadowRoot!.getElementById("out") as HTMLIFrameElement;
      frame.src = url;
      return new Promise((done) => frame.addEventListener("load", done, { once: true }));
    }, `${crossOrigin}/runner`);
    await expect.poll(() => out().locator("#out").textContent()).toContain("run");
    const first = await out().locator("#out").textContent();
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    const mirrored = () => viewer.mirror.frameLocator("#out").locator("#out").textContent();
    await expect.poll(mirrored, { timeout: 15_000 }).toBe(first);
    for (let i = 0; i < 3; i++) {
      const before = await out().locator("#out").textContent();
      await host.locator("#out").evaluate((el) => (el as HTMLIFrameElement).contentWindow!.postMessage("reload", "*"));
      await expect.poll(() => out().locator("#out").textContent().catch(() => before)).not.toBe(before);
      const now = await out().locator("#out").textContent();
      await expect.poll(mirrored, { timeout: 15_000 }).toBe(now);
    }
    await friend.close();
  });

  it("picks up a frame that replaces the old one and stays hidden until it loads", async () => {
    const host = await open("/framed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("outer");
    await host.evaluate((url) => {
      const fresh = document.createElement("iframe");
      fresh.id = "swapped";
      fresh.width = "500";
      fresh.height = "300";
      fresh.style.display = "none";
      fresh.src = url;
      fresh.addEventListener("load", () => setTimeout(() => {
        document.getElementById("f")!.remove();
        fresh.style.display = "";
      }, 300), { once: true });
      document.body.prepend(fresh);
    }, `${crossOrigin}/inner`);
    await expect.poll(() => viewer.mirror.frameLocator("#swapped").locator("#inner").textContent(), { timeout: 15_000 }).toBe("inside");
    await friend.close();
  });

  it("mirrors frames and scrolled boxes inside shadow roots", async () => {
    const host = await open("/shadowed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    await host.evaluate((url) => {
      const frame = document.getElementById("widget")!.shadowRoot!.getElementById("out") as HTMLIFrameElement;
      frame.src = url;
      return new Promise((done) => frame.addEventListener("load", done, { once: true }));
    }, `${crossOrigin}/inner`);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("outer");
    await expect.poll(() => viewer.mirror.frameLocator("#out").locator("#inner").textContent(), { timeout: 15_000 }).toBe("inside");
    await host.locator("#side").evaluate((el) => (el.scrollTop = 300));
    await expect.poll(() => viewer.mirror.locator("#side").evaluate((el) => el.scrollTop)).toBe(300);
    await friend.close();
  });
});

describe("canvas", () => {
  const colorOf = (viewer: Awaited<ReturnType<typeof watch>>, selector: string) =>
    viewer.mirror.locator(selector).evaluate((el) => {
      const canvas = el as HTMLCanvasElement;
      const context = canvas.getContext("2d");
      if (!context) return "no context";
      const [r, g, b, a] = context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
      return `${Math.round(r! / 51)}${Math.round(g! / 51)}${Math.round(b! / 51)}${Math.round(a! / 51)}`;
    });

  it("sends lighter video to a viewer on the relay and full quality once everyone is direct", async () => {
    const host = await open("/busy");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const blocked = await friend.newContext();
    await blocked.addInitScript(() => {
      const Original = RTCPeerConnection;
      window.RTCPeerConnection = class extends Original {
        constructor(config?: RTCConfiguration) {
          super({ ...config, iceServers: [], iceTransportPolicy: "relay" });
        }
      };
    });
    const quality = () => host.evaluate(() => (window as unknown as { __tandemCanvas?: { quality: string; size: string } }).__tandemCanvas);
    const relayed = await watch(link, blocked);
    await expect.poll(() => relayed.page.locator("#status").textContent(), { timeout: 20_000 }).toBe("Live, relayed");
    await expect.poll(async () => (await quality())?.quality, { timeout: 10_000 }).toBe("low");
    await expect.poll(() => relayed.page.evaluate(() => (window as unknown as { tandem: { video: { decoded: number } } }).tandem.video.decoded), { timeout: 15_000 }).toBeGreaterThan(10);
    await relayed.page.close();
    await expect.poll(async () => (await quality())?.quality, { timeout: 15_000 }).toBe("high");
    const direct = await watch(link, await friend.newContext());
    await expect.poll(() => direct.page.evaluate(() => (window as unknown as { tandem: { video: { decoded: number } } }).tandem.video.decoded), { timeout: 15_000 }).toBeGreaterThan(10);
    expect((await quality())?.quality).toBe("high");
    await friend.close();
  });

  it("streams a video the viewer can't load itself, inside a shadow root and a frame from another site", async () => {
    const host = await open("/embed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    await host.evaluate((url) => {
      const root = document.getElementById("host")!.attachShadow({ mode: "open" });
      const frame = document.createElement("iframe");
      frame.id = "player";
      frame.width = "360";
      frame.height = "220";
      frame.src = url;
      root.append(frame);
      return new Promise((done) => frame.addEventListener("load", done, { once: true }));
    }, `${crossOrigin}/player`);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    const clip = viewer.mirror.frameLocator("#player").locator("#clip");
    await expect.poll(() => clip.count(), { timeout: 15_000 }).toBe(1);
    const shown = () =>
      clip.evaluate((el) => {
        const video = el as HTMLVideoElement;
        if (video.readyState < 2) return "not playing";
        const probe = document.createElement("canvas");
        probe.width = 8;
        probe.height = 8;
        const context = probe.getContext("2d")!;
        context.drawImage(video, 0, 0, 8, 8);
        const [r, g, b] = context.getImageData(4, 4, 1, 1).data;
        return `${Math.round(r! / 51)}${Math.round(g! / 51)}${Math.round(b! / 51)}`;
      });
    await expect.poll(shown, { timeout: 15_000 }).toBe("005");
    await friend.close();
  });

  it("loads a lazy frame on the host once a viewer scrolls to it, without the host scrolling", async () => {
    const host = await open("/embed");
    const crossOrigin = origin.replace("127.0.0.1", "localhost");
    await host.evaluate((url) => {
      const spacer = document.createElement("div");
      spacer.style.height = "8000px";
      const frame = document.createElement("iframe");
      frame.id = "later";
      frame.loading = "lazy";
      frame.width = "400";
      frame.height = "200";
      frame.src = url;
      document.body.append(spacer, frame);
    }, `${crossOrigin}/inner`);
    await new Promise((done) => setTimeout(done, 500));
    const loaded = () => host.frames().some((frame) => frame.url().endsWith("/inner"));
    expect(loaded()).toBe(false);
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#later").count(), { timeout: 15_000 }).toBe(1);
    await scrollViewerTo(viewer, "#later");
    const state = async () =>
      JSON.stringify({
        hostLoading: await host.locator("#later").getAttribute("loading"),
        hostLoaded: loaded(),
        hostFrames: host.frames().map((frame) => frame.url()),
        viewerLoading: await viewer.mirror.locator("#later").getAttribute("loading"),
        viewerBox: await viewer.mirror.locator("#later").boundingBox(),
      });
    await expect.poll(async () => (loaded() ? "loaded" : await state()), { timeout: 15_000 }).toBe("loaded");
    await expect
      .poll(() => viewer.mirror.frameLocator("#later").locator("#inner").textContent({ timeout: 1000 }).catch(state), { timeout: 15_000 })
      .toBe("inside");
    expect(loaded()).toBe(true);
    expect(await host.evaluate(() => scrollY)).toBe(0);
    await friend.close();
  });

  it("keeps DOM changes fast while several busy videos stream", async () => {
    const host = await open("/busy");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("video").count(), { timeout: 15_000 }).toBe(4);
    await expect.poll(() => viewer.page.evaluate(() => (window as unknown as { tandem: { videoMessages: number } }).tandem.videoMessages), { timeout: 15_000 }).toBeGreaterThan(40);
    await host.bringToFront();
    const before = await viewer.page.evaluate(() => (window as unknown as { tandem: { latencies: number[] } }).tandem.latencies.length);
    for (let i = 0; i < 40; i++) {
      await host.evaluate((n) => {
        const li = document.createElement("li");
        li.textContent = `tick ${n}`;
        document.getElementById("list")!.append(li);
      }, i);
      await new Promise((done) => setTimeout(done, 50));
    }
    await expect.poll(() => viewer.mirror.locator("#list li").count()).toBe(41);
    const latencies = (await viewer.page.evaluate(() => (window as unknown as { tandem: { latencies: number[] } }).tandem.latencies)).slice(before);
    const sorted = [...latencies].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)]!;
    const shown = () => viewer.page.evaluate(() => (window as unknown as { tandem: { video: { decoded: number } } }).tandem.video.decoded);
    const start = await shown();
    await new Promise((done) => setTimeout(done, 2000));
    const fps = (await shown() - start) / 2 / 4;
    const frames = await viewer.page.evaluate(() => (window as unknown as { tandem: { videoMessages: number } }).tandem.videoMessages);
    const encoder = await host.evaluate(() => (window as unknown as { __tandemCanvas: { codec: string; size: string } }).__tandemCanvas);
    console.log(`encoder ${encoder.codec} at ${encoder.size}`);
    console.log(`with 4 videos streaming: latency p50 ${p50.toFixed(1)} ms, p95 ${sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1)} ms, ${frames} video messages, ${fps.toFixed(1)} fps per video`);
    expect(p50).toBeLessThan(100);
    expect(fps).toBeGreaterThan(10);
    await friend.close();
  });

  it("streams 2D and WebGL canvases as video, only once a viewer can see them, including ones below the host's screen and for late joiners", async () => {
    const host = await open("/canvas");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#flat").count(), { timeout: 15_000 }).toBe(1);
    await expect.poll(() => colorOf(viewer, "#flat"), { timeout: 10_000 }).toBe("5005");
    await new Promise((done) => setTimeout(done, 1500));
    expect(await colorOf(viewer, "#gl")).toBe("0000");
    await scrollViewerTo(viewer, "#gl");
    await expect.poll(() => colorOf(viewer, "#gl"), { timeout: 10_000 }).toBe("0405");
    await scrollViewerTo(viewer, "#flat");
    await host.evaluate(() => (window as unknown as { paint: (color: string) => void }).paint("rgb(0,0,255)"));
    await expect.poll(() => colorOf(viewer, "#flat"), { timeout: 10_000 }).toBe("0055");
    const late = await watch(link, await friend.newContext());
    await expect.poll(() => colorOf(late, "#flat"), { timeout: 15_000 }).toBe("0055");
    await scrollViewerTo(late, "#gl");
    await expect.poll(() => colorOf(late, "#gl"), { timeout: 10_000 }).toBe("0405");
    await friend.close();
  });
});

describe("window size", () => {
  it("follows the host resizing their window, including for people who join later", async () => {
    const host = await open("/a");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("Page A");
    await host.setViewportSize({ width: 600, height: 700 });
    const frameWidth = (page: Page) => page.locator("#frame").evaluate((el) => (el as HTMLElement).style.width);
    await expect.poll(() => frameWidth(viewer.page)).toBe("600px");
    expect(await viewer.mirror.evaluate(() => innerWidth)).toBe(600);
    const late = await watch(link, await friend.newContext());
    await expect.poll(() => frameWidth(late.page), { timeout: 15_000 }).toBe("600px");
    await friend.close();
  });
});

describe("first view", () => {
  it("shows what's on screen first on a huge page and fills in the rest right after", async () => {
    const host = await open("/huge");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#p3999").count(), { timeout: 15_000 }).toBe(1);
    expect(await viewer.mirror.locator("article").count()).toBe(4000);
    const timing = await viewer.page.evaluate(() => (window as unknown as { tandem: { timing: Record<string, number> } }).tandem.timing);
    console.log(`huge page ready in ${timing.painted} ms, rest by ${timing.complete} ms`, JSON.stringify(timing));
    expect(timing.painted).toBeLessThanOrEqual(timing.complete!);
    await host.evaluate(() => document.getElementById("p3990")!.append(" edited"));
    await expect.poll(() => viewer.mirror.locator("#p3990").textContent()).toContain("edited");
    await friend.close();
  });
});

describe("follow mode", () => {
  const topOf = (target: Page | Frame, selector: string) => target.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().top));

  it("keeps viewers on the host's spot until they scroll on their own", async () => {
    const host = await open("/long");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#r0").count(), { timeout: 15_000 }).toBe(1);

    await host.evaluate(() => document.getElementById("r150")!.scrollIntoView());
    const hostTop = await topOf(host, "#r150");
    await expect.poll(async () => Math.abs((await topOf(viewer.mirror, "#r150")) - hostTop)).toBeLessThanOrEqual(2);
    expect(await viewer.page.locator("#follow").isVisible()).toBe(false);

    await viewer.mirror.locator("#r150").hover();
    await viewer.page.mouse.wheel(0, 400);
    await expect.poll(() => viewer.page.locator("#follow").isVisible()).toBe(true);
    const parked = await topOf(viewer.mirror, "#r200");
    await host.evaluate(() => document.getElementById("r250")!.scrollIntoView());
    await new Promise((done) => setTimeout(done, 400));
    expect(await topOf(viewer.mirror, "#r200")).toBe(parked);

    await viewer.page.locator("#follow").click();
    const hostTopNow = await topOf(host, "#r250");
    await expect.poll(async () => Math.abs((await topOf(viewer.mirror, "#r250")) - hostTopNow)).toBeLessThanOrEqual(2);
    expect(await viewer.page.locator("#follow").isVisible()).toBe(false);
    await friend.close();
  });

  it("follows scrolling inside boxes on the page, including for people who join later", async () => {
    const host = await open("/box");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const first = await watch(link, await friend.newContext());
    await expect.poll(() => first.mirror.locator("#box").count(), { timeout: 15_000 }).toBe(1);
    await host.locator("#box").evaluate((el) => (el.scrollTop = 900));
    await expect.poll(() => first.mirror.locator("#box").evaluate((el) => el.scrollTop)).toBe(900);

    const late = await watch(link, await friend.newContext());
    await expect.poll(() => late.mirror.locator("#box").evaluate((el) => el.scrollTop), { timeout: 15_000 }).toBe(900);
    await friend.close();
  });

  it("keeps a viewer's name when they reconnect", async () => {
    const host = await open("/c");
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("#count").count(), { timeout: 15_000 }).toBe(1);
    const names = () =>
      host.evaluate(() =>
        [...(document.querySelector("tandem-overlay")?.shadowRoot?.querySelectorAll(".cursor:not([hidden]) .name") ?? [])].map((el) => el.textContent),
      );

    await viewer.mirror.locator("#add").hover();
    await expect.poll(names).toHaveLength(1);
    const [before] = await names();

    await viewer.page.reload();
    const mirror = await mirrorOf(viewer.page);
    await expect.poll(() => mirror.locator("#count").count(), { timeout: 15_000 }).toBe(1);
    await mirror.locator("#menu-button").hover();
    await mirror.locator("#add").hover();
    await expect.poll(names).toEqual([before]);
    await friend.close();
  });
});

describe("sharing a tab over WebRTC", () => {
  it("mirrors the page live and follows navigation", async () => {
    const host = await open();
    const link = await share(host);
    expect(link.startsWith(`${SERVER}/r/`)).toBe(true);
    const { mirror } = await watch(link);

    await expect.poll(() => mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("Page A");

    await host.evaluate(() => {
      const li = document.createElement("li");
      li.textContent = "two";
      document.getElementById("list")!.append(li);
      (document.getElementById("s") as HTMLStyleElement).sheet!.insertRule("h1 { color: rgb(255, 0, 0); }");
      const root = document.getElementById("host")!.attachShadow({ mode: "open" });
      root.innerHTML = "<p>from shadow</p>";
    });
    await expect.poll(() => mirror.locator("#list li").count()).toBe(2);
    await expect.poll(() => mirror.locator("h1").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(255, 0, 0)");
    await expect.poll(() => mirror.locator("#host p").textContent()).toBe("from shadow");

    await host.click("#next");
    await host.waitForURL(`${origin}/b`);
    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page B");

    await host.fill("#name", "daphne");
    await expect.poll(() => mirror.locator("#name").inputValue()).toBe("daphne");

    await host.goBack();
    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page A");
  });

  it("catches up a viewer who joins late and keeps viewer clicks local", async () => {
    const host = await open();
    const link = await share(host);
    const first = await watch(link);
    await expect.poll(() => first.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("Page A");

    await host.evaluate(() => {
      for (let i = 0; i < 50; i++) {
        const li = document.createElement("li");
        li.textContent = `item ${i}`;
        document.getElementById("list")!.append(li);
      }
    });
    await expect.poll(() => first.mirror.locator("#list li").count()).toBe(51);

    const late = await watch(link);
    await expect.poll(() => late.mirror.locator("#list li").count(), { timeout: 15_000 }).toBe(51);

    await late.mirror.locator("#next").click();
    await new Promise((done) => setTimeout(done, 300));
    expect(await late.mirror.locator("h1").textContent()).toBe("Page A");
  });

  it("measures latency from a DOM change on the host to a paint on the viewer", async () => {
    const host = await open();
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(link, await friend.newContext());
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("Page A");
    const timing = await viewer.page.evaluate(() => (window as unknown as { tandem: { timing: Record<string, number> } }).tandem.timing);
    console.log(`viewer ready in ${timing.painted} ms`, JSON.stringify(timing));
    await host.bringToFront();
    await new Promise((done) => setTimeout(done, 2500));

    for (let i = 0; i < 40; i++) {
      await host.evaluate((n) => {
        const li = document.createElement("li");
        li.textContent = `tick ${n}`;
        document.getElementById("list")!.append(li);
      }, i);
      await new Promise((done) => setTimeout(done, 50));
    }
    await expect.poll(() => viewer.mirror.locator("#list li").count()).toBe(41);
    const latencies = await viewer.page.evaluate(() => (window as unknown as { tandem: { latencies: number[] } }).tandem.latencies);
    expect(latencies.length).toBeGreaterThan(10);
    const sorted = [...latencies].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)]!;
    console.log(`latency p50 ${p50.toFixed(1)} ms, p95 ${sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1)} ms`);
    expect(p50).toBeLessThan(200);
    await friend.close();
  });

  it("falls back to the relay when a direct connection is blocked", async () => {
    const host = await open();
    const link = await share(host);
    const strict = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const blocked = await strict.newContext();
    await blocked.addInitScript(() => {
      const Original = RTCPeerConnection;
      window.RTCPeerConnection = class extends Original {
        constructor(config?: RTCConfiguration) {
          super({ ...config, iceServers: [], iceTransportPolicy: "relay" });
        }
      };
    });
    const viewer = await watch(link, blocked);
    await expect.poll(() => viewer.page.locator("#status").textContent(), { timeout: 20_000 }).toBe("Live, relayed");
    expect(await viewer.mirror.locator("h1").textContent()).toBe("Page A");
    const timing = await viewer.page.evaluate(() => (window as unknown as { tandem: { timing: Record<string, number> } }).tandem.timing);
    console.log(`blocked viewer ready in ${timing.painted} ms`, JSON.stringify(timing));
    expect(timing.painted).toBeLessThan(2500);

    await host.evaluate(() => {
      const li = document.createElement("li");
      li.textContent = "through the relay";
      document.getElementById("list")!.append(li);
    });
    await expect.poll(() => viewer.mirror.locator("#list li").last().textContent()).toBe("through the relay");
    await strict.close();
  });

  it("starts on the relay and switches to direct once it connects", async () => {
    const host = await open();
    const link = await share(host);
    const slow = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const delayed = await slow.newContext();
    await delayed.addInitScript(() => {
      const setRemote = RTCPeerConnection.prototype.setRemoteDescription as (description?: RTCSessionDescriptionInit) => Promise<void>;
      Object.defineProperty(RTCPeerConnection.prototype, "setRemoteDescription", {
        value: async function (this: RTCPeerConnection, description?: RTCSessionDescriptionInit) {
          await new Promise((done) => setTimeout(done, 5000));
          return setRemote.call(this, description);
        },
      });
    });
    const viewer = await watch(link, delayed);
    await expect.poll(() => viewer.page.locator("#status").textContent(), { timeout: 10_000 }).toBe("Live, relayed");
    await expect.poll(() => viewer.page.locator("#status").textContent(), { timeout: 20_000 }).toBe("Live");
    expect(await viewer.page.evaluate(() => (window as unknown as { tandem: { upgraded: number } }).tandem.upgraded)).toBe(1);

    await host.evaluate(() => {
      const li = document.createElement("li");
      li.textContent = "after the switch";
      document.getElementById("list")!.append(li);
    });
    await expect.poll(() => viewer.mirror.locator("#list li").last().textContent()).toBe("after the switch");
    expect(await viewer.mirror.locator("#list li").count()).toBe(2);
    await slow.close();
  });

  it("measures latency through the relay", async () => {
    const host = await open();
    const link = await share(host);
    const friend = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    const viewer = await watch(`${link}?relay`, await friend.newContext());
    await expect.poll(() => viewer.page.locator("#status").textContent(), { timeout: 15_000 }).toBe("Live, relayed");
    await host.bringToFront();
    await new Promise((done) => setTimeout(done, 2500));
    for (let i = 0; i < 40; i++) {
      await host.evaluate((n) => {
        const li = document.createElement("li");
        li.textContent = `tick ${n}`;
        document.getElementById("list")!.append(li);
      }, i);
      await new Promise((done) => setTimeout(done, 50));
    }
    await expect.poll(() => viewer.mirror.locator("#list li").count()).toBe(41);
    const latencies = await viewer.page.evaluate(() => (window as unknown as { tandem: { latencies: number[] } }).tandem.latencies);
    const sorted = [...latencies].sort((a, b) => a - b);
    console.log(`relay latency p50 ${sorted[Math.floor(sorted.length / 2)]!.toFixed(1)} ms`);
    expect(latencies.length).toBeGreaterThan(10);
    await friend.close();
  });

  it("shows sharing ended for a room that does not exist", async () => {
    const page = await context.newPage();
    await page.goto(`${SERVER}/r/nobodyIsSharingThisRoom`);
    await expect.poll(() => page.locator("#status").textContent()).toBe("Sharing ended");
  });

  it("tells viewers when sharing stops", async () => {
    const host = await open();
    const link = await share(host);
    const viewer = await watch(link);
    await expect.poll(() => viewer.mirror.locator("h1").textContent(), { timeout: 15_000 }).toBe("Page A");
    const control = await context.newPage();
    await control.goto(`chrome-extension://${extensionId}/popup.html`);
    await control.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.runtime.sendMessage({ type: "stop", tabId: tab!.id });
    }, host.url());
    await expect.poll(() => viewer.page.locator("#status").textContent()).toBe("Sharing ended");
  });
});
