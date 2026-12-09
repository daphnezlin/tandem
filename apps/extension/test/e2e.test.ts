import { execSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Frame, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WxtBrowser } from "wxt/browser";

declare const chrome: WxtBrowser;

const pages: Record<string, string> = {
  "/a": `<!doctype html><html><head><style id="s"></style></head><body><h1>Page A</h1><ul id="list"><li>one</li></ul><div id="host"></div><a id="next" href="/b">next</a></body></html>`,
  "/b": `<!doctype html><html><body><h1>Page B</h1><input id="name"></body></html>`,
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
  execSync("pnpm exec wxt build", { cwd: root, stdio: "ignore", env: { ...process.env, WXT_SERVER_URL: SERVER } });
  execSync("pnpm exec vite build", { cwd: web, stdio: "ignore" });
  worker = spawn(
    "pnpm",
    ["exec", "wrangler", "dev", "--ip", "127.0.0.1", "--port", String(SERVER_PORT), "--persist-to", mkdtempSync(join(tmpdir(), "tandem-"))],
    { cwd: web, stdio: "ignore", detached: true },
  );
  await waitFor(SERVER);

  site = createServer((req, res) => {
    const body = pages[new URL(req.url ?? "/", "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "");
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const address = site.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const extension = resolve(root, ".output/chrome-mv3");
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

async function open(): Promise<Page> {
  const host = await context.newPage();
  await host.goto(`${origin}/a?tab=${++opened}`);
  return host;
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
  await page.waitForLoadState();
  const mirror = page.frames().find((f) => f !== page.mainFrame());
  if (!mirror) throw new Error("viewer has no frame");
  return { page, mirror };
}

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
